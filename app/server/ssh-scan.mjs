import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  compareEntries,
  formatLocalTimestamp,
  formatLocalTimeZone,
  matchesFilter,
  parseTimeBound,
  statTimestamps,
} from './scan-files.mjs';
import {
  applySshPasswordFlags,
  buildSshAuthPrompt,
  createSshAskpassSession,
  detectSshAuthFailure,
  redactSshSecrets,
} from './ssh-auth.mjs';
import { abortError, boundedString, checkAbort, HttpError, requireObject, waitForChildExit, workspacePath } from './util.mjs';

export const DEFAULT_SSH_SCAN_DEPTH = 6;
export const MAX_SSH_SCAN_DEPTH = 16;
export const DEFAULT_SSH_SCAN_RESULTS = 500;
export const MAX_SSH_SCAN_RESULTS = 2_000;
export const DEFAULT_SSH_SCAN_VISITED = 20_000;
export const MAX_SSH_SCAN_VISITED = 50_000;
export const DEFAULT_SSH_SCAN_TIMEOUT_MS = 60_000;
export const MIN_SSH_SCAN_TIMEOUT_MS = 1_000;
export const MAX_SSH_SCAN_TIMEOUT_MS = 300_000;

const MAX_SCAN_EXTENSIONS = 32;
const MAX_SCAN_ERRORS = 50;
const MAX_SSH_STDERR_BYTES = 32 * 1024;
const MAX_SFTP_PACKET_BYTES = 8 * 1024 * 1024;
const MAX_SFTP_EXTENDED_ATTRS = 1024;

// Allow standard DNS hostnames, IPv4, and ~/.ssh/config aliases (no leading '-', whitespace, ':', '@', '/').
const SSH_HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,251}[A-Za-z0-9])?$/;
const USERNAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

// SFTP v3 strictly read-only packet types (RFC draft-ietf-secsh-filexfer-02).
// Write/delete/rename/mkdir/setstat opcodes are intentionally absent.
const SSH_FXP_INIT = 1;
const SSH_FXP_VERSION = 2;
const SSH_FXP_CLOSE = 4;
const SSH_FXP_LSTAT = 7;
const SSH_FXP_OPENDIR = 11;
const SSH_FXP_READDIR = 12;
const SSH_FXP_REALPATH = 16;
const SSH_FXP_STAT = 17;
const SSH_FXP_STATUS = 101;
const SSH_FXP_HANDLE = 102;
const SSH_FXP_NAME = 104;
const SSH_FXP_ATTRS = 105;

const SSH_FX_OK = 0;
const SSH_FX_EOF = 1;
const SSH_FX_NO_SUCH_FILE = 2;
const SSH_FX_PERMISSION_DENIED = 3;
const SSH_FX_OP_UNSUPPORTED = 8;

const SSH_FILEXFER_ATTR_SIZE = 0x00000001;
const SSH_FILEXFER_ATTR_UIDGID = 0x00000002;
const SSH_FILEXFER_ATTR_PERMISSIONS = 0x00000004;
const SSH_FILEXFER_ATTR_ACMODTIME = 0x00000008;
const SSH_FILEXFER_ATTR_EXTENDED = 0x80000000;

const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;

class SftpStatusError extends Error {
  constructor(code, message) {
    super(message || `SFTP error ${code}`);
    this.name = 'SftpStatusError';
    this.code = code;
  }
}

class SftpProtocolError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SftpProtocolError';
  }
}

class SshScanTimeoutError extends Error {
  constructor() {
    super('SSH scan timed out');
    this.name = 'SshScanTimeoutError';
  }
}

function integerArg(value) {
  if (typeof value === 'number') return Number.isInteger(value) ? value : null;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function clampInt(value, min, max) {
  return value < min ? min : value > max ? max : value;
}

function expandLocalTilde(value) {
  if (value === '~') return os.homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

export function joinRemotePath(parent, child) {
  if (!parent || parent === '.') return child;
  if (parent === '/') return `/${child}`;
  return `${parent.replace(/\/+$/, '')}/${child}`;
}

export function normalizeSshScanArgs(args) {
  requireObject(args);

  const rawHost = boundedString(args.host, '服务器地址', { max: 253 }).trim();
  if (CONTROL_CHARS_RE.test(rawHost) || /\s/.test(rawHost) || rawHost.startsWith('-')) {
    throw new HttpError(400, 'host 格式不合法。');
  }
  let host = rawHost;
  let displayHost = rawHost;
  const bracketed = /^\[([^\]]+)\]$/.exec(rawHost);
  if (bracketed) {
    if (!net.isIPv6(bracketed[1])) throw new HttpError(400, 'IPv6 服务器地址格式不正确。');
    host = bracketed[1];
    displayHost = `[${host}]`;
  } else if (net.isIPv6(rawHost)) {
    host = rawHost;
    displayHost = `[${host}]`;
  } else {
    if (rawHost.includes(':') || !SSH_HOST_RE.test(rawHost)) {
      throw new HttpError(400, 'host 必须是有效的域名、SSH 配置主机别名、IPv4 或 IPv6 地址。');
    }
    host = rawHost;
    displayHost = rawHost;
  }

  let user = '';
  if (args.user !== undefined && args.user !== '') {
    user = boundedString(args.user, 'SSH 用户名', { max: 64 }).trim();
    if (CONTROL_CHARS_RE.test(user) || user.startsWith('-') || !USERNAME_RE.test(user)) {
      throw new HttpError(400, 'user 用户名格式不合法。');
    }
  }

  let port = 22;
  if (args.port !== undefined) {
    const parsed = integerArg(args.port);
    if (parsed === null || parsed < 1 || parsed > 65535) {
      throw new HttpError(400, 'port 必须是 1 到 65535 之间的整数。');
    }
    port = parsed;
  }

  let remotePath = '.';
  if (args.remotePath !== undefined && args.remotePath !== '') {
    remotePath = boundedString(args.remotePath, '远程目录路径', { max: 4_096 }).trim();
    if (CONTROL_CHARS_RE.test(remotePath)) {
      throw new HttpError(400, 'remotePath 不能包含控制字符。');
    }
    if (/^~[^/\\]/.test(remotePath)) {
      throw new HttpError(400, 'remotePath 暂不支持 ~其他用户 语法，请改用 ~/子目录、. 或绝对路径（例如 /data/cloud）。');
    }
    if (/^[A-Za-z]:\\/.test(remotePath)) {
      remotePath = `/${remotePath.replaceAll('\\', '/')}`;
    } else if (remotePath.startsWith('~\\')) {
      remotePath = `~/${remotePath.slice(2).replaceAll('\\', '/')}`;
    }
  }

  let identityFile = '';
  if (args.identityFile !== undefined && args.identityFile !== '') {
    identityFile = boundedString(args.identityFile, 'SSH 私钥路径', { max: 4_096 }).trim();
  }

  let maxDepth = DEFAULT_SSH_SCAN_DEPTH;
  if (args.maxDepth !== undefined) {
    const v = integerArg(args.maxDepth);
    if (v === null || v < 0) throw new HttpError(400, 'maxDepth 必须是大于等于 0 的整数。');
    maxDepth = clampInt(v, 0, MAX_SSH_SCAN_DEPTH);
  }

  let maxResults = DEFAULT_SSH_SCAN_RESULTS;
  if (args.maxResults !== undefined) {
    const v = integerArg(args.maxResults);
    if (v === null || v < 1) throw new HttpError(400, 'maxResults 必须是正整数。');
    maxResults = clampInt(v, 1, MAX_SSH_SCAN_RESULTS);
  }

  let maxVisited = DEFAULT_SSH_SCAN_VISITED;
  if (args.maxVisited !== undefined) {
    const v = integerArg(args.maxVisited);
    if (v === null || v < 1) throw new HttpError(400, 'maxVisited 必须是正整数。');
    maxVisited = clampInt(v, 1, MAX_SSH_SCAN_VISITED);
  }

  if (args.includeDirectories !== undefined && typeof args.includeDirectories !== 'boolean') {
    throw new HttpError(400, 'includeDirectories 必须是布尔值。');
  }
  const includeDirectories = args.includeDirectories === true;

  let extensions = null;
  if (args.extensions !== undefined) {
    if (!Array.isArray(args.extensions) || args.extensions.length > MAX_SCAN_EXTENSIONS) {
      throw new HttpError(400, `extensions 必须是最多 ${MAX_SCAN_EXTENSIONS} 项的数组。`);
    }
    const normalized = [];
    for (const item of args.extensions) {
      if (typeof item !== 'string') throw new HttpError(400, 'extensions 的每一项必须是字符串。');
      const ext = item.trim().toLowerCase().replace(/^\.+/, '');
      if (!ext || ext.length > 24 || /[\\/\0\s]/.test(ext)) continue;
      if (!normalized.includes(ext)) normalized.push(ext);
    }
    if (normalized.length) extensions = normalized;
  }

  let nameContains = '';
  if (args.nameContains !== undefined) {
    nameContains = boundedString(args.nameContains, 'nameContains', { max: 200, empty: true }).trim();
  }

  const modifiedAfterMs = parseTimeBound(args.modifiedAfter, 'modifiedAfter', { endOfDay: false });
  const modifiedBeforeMs = parseTimeBound(args.modifiedBefore, 'modifiedBefore', { endOfDay: true });
  if (modifiedAfterMs !== null && modifiedBeforeMs !== null && modifiedAfterMs > modifiedBeforeMs) {
    throw new HttpError(400, 'modifiedAfter 不能晚于 modifiedBefore。');
  }

  const sortBy = args.sortBy === undefined ? 'modified' : String(args.sortBy).trim().toLowerCase();
  if (!['modified', 'name', 'size'].includes(sortBy)) {
    throw new HttpError(400, 'sortBy 仅支持 modified、name 或 size。');
  }
  const defaultOrder = sortBy === 'name' ? 'asc' : 'desc';
  const sortOrder = args.sortOrder === undefined ? defaultOrder : String(args.sortOrder).trim().toLowerCase();
  if (!['asc', 'desc'].includes(sortOrder)) {
    throw new HttpError(400, 'sortOrder 仅支持 asc 或 desc。');
  }

  let timeoutMs = DEFAULT_SSH_SCAN_TIMEOUT_MS;
  if (args.timeoutMs !== undefined) {
    const v = integerArg(args.timeoutMs);
    if (v === null) throw new HttpError(400, 'timeoutMs 必须是整数毫秒。');
    timeoutMs = clampInt(v, MIN_SSH_SCAN_TIMEOUT_MS, MAX_SSH_SCAN_TIMEOUT_MS);
  }

  let passwordAuth = false;
  if (args.passwordAuth !== undefined) {
    if (typeof args.passwordAuth !== 'boolean') throw new HttpError(400, 'passwordAuth 必须是布尔值。');
    passwordAuth = args.passwordAuth;
  }

  return {
    host,
    displayHost,
    user,
    port,
    remotePath,
    identityFile,
    passwordAuth,
    maxDepth,
    maxResults,
    maxVisited,
    includeDirectories,
    extensions,
    nameContains,
    modifiedAfterMs,
    modifiedBeforeMs,
    sortBy,
    sortOrder,
    timeoutMs,
  };
}

export async function resolveSshExecutable() {
  if (process.platform === 'win32') {
    const candidate = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe');
    try { await fs.access(candidate); return candidate; } catch { return 'ssh.exe'; }
  }
  return 'ssh';
}

export function buildSshSftpArgs(normalized, identityAbsolute = '') {
  const args = [
    '-T',
    '-s',
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ConnectTimeout=15',
    '-o', 'ForwardAgent=no',
    '-o', 'ForwardX11=no',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'PermitLocalCommand=no',
    '-o', 'RequestTTY=no',
    '-o', 'Tunnel=no',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
  ];
  if (normalized.port !== 22) args.push('-p', String(normalized.port));
  if (normalized.user) args.push('-l', normalized.user);
  if (identityAbsolute) args.push('-i', identityAbsolute);
  args.push('--', normalized.host, 'sftp');
  return args;
}

export function mapSshScanFailure(stderr, exitCode, { hasSshPassword = false } = {}) {
  const text = String(stderr ?? '').trim();
  if (/Host key verification failed|No .* host key is known|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(text)) {
    return 'SSH 主机密钥校验失败：为安全起见已启用 StrictHostKeyChecking=yes，不会自动修改 known_hosts。请先在终端使用 ssh 连接该服务器确认指纹并写入 known_hosts 后重试。';
  }
  if (/Permission denied/i.test(text)) {
    return hasSshPassword
      ? 'SSH 认证被拒绝：提供的 SSH 登录密码或私钥口令不正确（或服务器拒绝密码认证）。请核对用户名/密码后重试，或配置 SSH 免密密钥。'
      : 'SSH 认证被拒绝：ssh_scan_files 默认使用非交互密钥认证（BatchMode=yes）。如需密码登录或私钥口令，请重新调用并设置 passwordAuth: true，由用户在审批卡片的密码框中安全输入（切勿在聊天中发送明文密码），或通过 identityFile 指定免密私钥。';
  }
  if (/subsystem request failed/i.test(text)) {
    return '远程 SSH 服务器未启用 SFTP 子系统（subsystem request failed），无法以只读 SFTP 协议扫描目录。请检查服务器的 sshd_config（Subsystem sftp）。';
  }
  if (/Connection refused/i.test(text)) {
    return '服务器拒绝了 SSH 连接，请检查服务器地址、端口及 SSH 服务状态。';
  }
  if (/Connection timed out|Operation timed out/i.test(text)) {
    return '连接服务器 SSH 超时，请检查网络连通性与防火墙设置。';
  }
  if (/Could not resolve hostname/i.test(text)) {
    return '无法解析服务器主机名，请检查 host 参数。';
  }
  return `SSH/SFTP 连接失败（退出码 ${exitCode ?? '未知'}）${text ? `：${text.slice(0, 500)}` : '。'}`;
}

function mapRootSftpStatusError(err, remotePath) {
  if (err.code === SSH_FX_NO_SUCH_FILE) {
    return new HttpError(404, `远程目录不存在：${remotePath}`);
  }
  if (err.code === SSH_FX_PERMISSION_DENIED) {
    return new HttpError(403, `无权限访问远程目录：${remotePath}`);
  }
  if (err.code === SSH_FX_OP_UNSUPPORTED) {
    return new HttpError(501, `远程 SFTP 服务器不支持读取该目录：${remotePath}`);
  }
  return new HttpError(502, `读取远程目录失败（SFTP 错误码 ${err.code}）：${err.message || remotePath}`);
}

function readableSubdirSftpError(err) {
  if (err.code === SSH_FX_PERMISSION_DENIED) return '无权限访问';
  if (err.code === SSH_FX_NO_SUCH_FILE) return '条目已不存在';
  if (err.code === SSH_FX_OP_UNSUPPORTED) return '服务器不支持该操作';
  return `无法读取（SFTP 错误码 ${err.code}）`;
}

// --- SFTP v3 Binary Wire Encoding / Decoding ---

class PacketReader {
  constructor(buffer, offset = 0) {
    this.buffer = buffer;
    this.offset = offset;
  }

  remaining() {
    return this.buffer.length - this.offset;
  }

  ensure(bytes) {
    if (bytes < 0 || this.offset + bytes > this.buffer.length) {
      throw new SftpProtocolError('SFTP 数据包长度异常或被截断。');
    }
  }

  readUint32() {
    this.ensure(4);
    const val = this.buffer.readUInt32BE(this.offset);
    this.offset += 4;
    return val;
  }

  readUint64AsNumber() {
    this.ensure(8);
    const val = this.buffer.readBigUInt64BE(this.offset);
    this.offset += 8;
    return val > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(val);
  }

  readBytes() {
    const len = this.readUint32();
    this.ensure(len);
    const slice = Buffer.from(this.buffer.subarray(this.offset, this.offset + len));
    this.offset += len;
    return slice;
  }

  readString() {
    const len = this.readUint32();
    this.ensure(len);
    const str = this.buffer.toString('utf8', this.offset, this.offset + len);
    this.offset += len;
    return str;
  }
}

function encodeUint32(value) {
  const buf = Buffer.allocUnsafe(4);
  buf.writeUInt32BE(value >>> 0, 0);
  return buf;
}

function encodeWireBytes(value) {
  const payload = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8');
  return Buffer.concat([encodeUint32(payload.length), payload]);
}

function buildSftpPacket(type, ...parts) {
  const body = parts.length ? Buffer.concat(parts) : Buffer.alloc(0);
  const header = Buffer.allocUnsafe(5);
  header.writeUInt32BE(1 + body.length, 0);
  header.writeUInt8(type, 4);
  return Buffer.concat([header, body]);
}

function parseSftpAttrs(reader) {
  const flags = reader.readUint32();
  let size = null;
  let permissions = null;
  let atime = null;
  let mtime = null;
  if (flags & SSH_FILEXFER_ATTR_SIZE) {
    size = reader.readUint64AsNumber();
  }
  if (flags & SSH_FILEXFER_ATTR_UIDGID) {
    reader.readUint32();
    reader.readUint32();
  }
  if (flags & SSH_FILEXFER_ATTR_PERMISSIONS) {
    permissions = reader.readUint32();
  }
  if (flags & SSH_FILEXFER_ATTR_ACMODTIME) {
    atime = reader.readUint32();
    mtime = reader.readUint32();
  }
  if (flags & SSH_FILEXFER_ATTR_EXTENDED) {
    const count = reader.readUint32();
    if (count > MAX_SFTP_EXTENDED_ATTRS) {
      throw new SftpProtocolError('SFTP 扩展属性数量超出上限。');
    }
    for (let i = 0; i < count; i++) {
      reader.readBytes();
      reader.readBytes();
    }
  }
  return { flags, size, permissions, atime, mtime };
}

function classifySftpEntry(attrs, longname = '') {
  if (attrs && Number.isInteger(attrs.permissions)) {
    const modeType = attrs.permissions & S_IFMT;
    if (modeType === S_IFLNK) return 'symlink';
    if (modeType === S_IFDIR) return 'directory';
    if (modeType === S_IFREG) return 'file';
    if (modeType !== 0) return 'other';
  }
  if (typeof longname === 'string' && longname.length > 0) {
    const ch = longname[0];
    if (ch === 'l') return 'symlink';
    if (ch === 'd') return 'directory';
    if (ch === '-') return 'file';
    if ('cbps'.includes(ch)) return 'other';
  }
  return 'unknown';
}

function attrsToTimestamps(attrs) {
  if (attrs && (attrs.flags & SSH_FILEXFER_ATTR_ACMODTIME) && Number.isFinite(attrs.mtime)) {
    return statTimestamps({ mtimeMs: attrs.mtime * 1000 });
  }
  return { mtimeMs: null, modifiedAt: null, modifiedLocal: null };
}

class ReadOnlySftpClient {
  constructor({ child, signal, terminate, secrets = [], hasSshPassword = false, onClose = null }) {
    this.child = child;
    this.signal = signal;
    this.terminate = terminate;
    this.secrets = Array.isArray(secrets) ? secrets.filter(Boolean) : [];
    this.hasSshPassword = hasSshPassword === true;
    this.onClose = typeof onClose === 'function' ? onClose : null;
    this.nextId = 1;
    this.pending = new Map();
    this.versionWaiter = null;
    this.rxBuffer = Buffer.alloc(0);
    this.stderr = '';
    this.stderrBytes = 0;
    this.stderrDecoder = new StringDecoder('utf8');
    this.fatalError = null;
    this.stdoutEnded = false;
    this.closed = false;
    this.stopping = null;

    this.exitInfo = null;
    this.exitPromise = waitForChildExit(child).then(info => {
      this.exitInfo = info;
      this.stderr += this.stderrDecoder.end();
      return info;
    }).catch(error => {
      this.exitInfo = { error };
      this.stderr += this.stderrDecoder.end();
      return { error };
    });

    child.stdin?.on('error', () => {
      // Ignore EPIPE when ssh exits early; exit/stdout handlers surface the real SSH diagnostic.
    });

    child.stderr?.on('data', chunk => {
      const remaining = Math.max(0, MAX_SSH_STDERR_BYTES - this.stderrBytes);
      if (remaining > 0) this.stderr += this.stderrDecoder.write(chunk.subarray(0, remaining));
      this.stderrBytes += chunk.length;
    });

    child.stdout?.on('data', chunk => {
      if (this.fatalError) return;
      this.rxBuffer = this.rxBuffer.length ? Buffer.concat([this.rxBuffer, chunk]) : Buffer.from(chunk);
      this.drainPackets();
    });

    child.stdout?.once('end', () => {
      this.stdoutEnded = true;
      void this.handleDisconnect();
    });

    child.once('error', error => {
      const mapped = error?.code === 'ENOENT'
        ? new HttpError(501, '当前系统未找到 ssh 命令（Windows 请确保已安装 OpenSSH 客户端）。')
        : new HttpError(502, `启动 ssh 进程失败：${error?.message || String(error)}`);
      this.failAll(mapped);
    });

    this.onAbort = () => {
      void this.stopProcess();
      this.failAll(abortError());
    };
    signal?.addEventListener('abort', this.onAbort, { once: true });
  }

  async handleDisconnect() {
    if (this.closed || this.fatalError) return;
    // Wait briefly for ssh to finish flushing stderr and exit so we report the true OpenSSH error.
    await Promise.race([
      this.exitPromise,
      new Promise(resolve => { const t = setTimeout(resolve, 600); t.unref?.(); }),
    ]);
    if (this.closed || this.fatalError) return;
    if (this.signal?.aborted) {
      this.failAll(abortError());
      return;
    }
    const exitErr = this.exitInfo?.error;
    if (exitErr?.code === 'ENOENT') {
      this.failAll(new HttpError(501, '当前系统未找到 ssh 命令（Windows 请确保已安装 OpenSSH 客户端）。'));
      return;
    }
    const exitCode = this.exitInfo?.exitCode ?? this.child.exitCode;
    const cleanStderr = redactSshSecrets(this.stderr, this.secrets);
    const message = cleanStderr.trim() || (exitCode !== null && exitCode !== 0)
      ? mapSshScanFailure(cleanStderr, exitCode, { hasSshPassword: this.hasSshPassword })
      : 'SSH/SFTP 连接意外中断，未收到完整响应。';
    const err = new HttpError(502, redactSshSecrets(message, this.secrets));
    if (detectSshAuthFailure(cleanStderr, exitCode)) err.sshAuthFailed = true;
    this.failAll(err);
  }

  failAll(error) {
    if (!this.fatalError) this.fatalError = error;
    if (this.versionWaiter) {
      const waiter = this.versionWaiter;
      this.versionWaiter = null;
      waiter.reject(error);
    }
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
  }

  drainPackets() {
    while (this.rxBuffer.length >= 4) {
      const packetLen = this.rxBuffer.readUInt32BE(0);
      if (packetLen < 1 || packetLen > MAX_SFTP_PACKET_BYTES) {
        const sample = this.rxBuffer.subarray(0, Math.min(this.rxBuffer.length, 160))
          .toString('utf8')
          .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
          .trim();
        const looksText = sample.length >= 4 && /^[\x20-\x7e\r\n\t\u4e00-\u9fff]+/.test(sample);
        const detail = looksText
          ? `远程服务器返回了非 SFTP 文本输出（常见于远程 .bashrc/.profile 打印了欢迎信息）：“${sample.slice(0, 120)}”`
          : `收到异常长度的 SFTP 数据包（${packetLen} 字节），请确认远程服务器 SFTP 子系统正常。`;
        void this.stopProcess();
        this.failAll(new HttpError(502, detail));
        return;
      }
      if (this.rxBuffer.length < 4 + packetLen) return;
      const packet = this.rxBuffer.subarray(4, 4 + packetLen);
      this.rxBuffer = this.rxBuffer.subarray(4 + packetLen);
      try {
        this.dispatchPacket(packet);
      } catch (error) {
        void this.stopProcess();
        this.failAll(error instanceof HttpError ? error : new HttpError(502, `解析 SFTP 响应失败：${error.message}`));
        return;
      }
    }
  }

  dispatchPacket(packet) {
    const type = packet[0];
    const reader = new PacketReader(packet, 1);

    if (type === SSH_FXP_VERSION) {
      const version = reader.readUint32();
      if (this.versionWaiter) {
        const waiter = this.versionWaiter;
        this.versionWaiter = null;
        waiter.resolve({ version });
      }
      return;
    }

    const id = reader.readUint32();
    const waiter = this.pending.get(id);
    if (!waiter) return;
    this.pending.delete(id);

    if (type === SSH_FXP_STATUS) {
      const code = reader.readUint32();
      let message = '';
      if (reader.remaining() >= 4) {
        message = reader.readString();
        if (reader.remaining() >= 4) reader.readString(); // language tag
      }
      waiter.resolve({ type, code, message });
      return;
    }

    if (type === SSH_FXP_HANDLE) {
      const handle = reader.readBytes();
      waiter.resolve({ type, handle });
      return;
    }

    if (type === SSH_FXP_ATTRS) {
      const attrs = parseSftpAttrs(reader);
      waiter.resolve({ type, attrs });
      return;
    }

    if (type === SSH_FXP_NAME) {
      const count = reader.readUint32();
      const entries = [];
      for (let i = 0; i < count; i++) {
        const filename = reader.readString();
        const longname = reader.readString();
        const attrs = parseSftpAttrs(reader);
        entries.push({ filename, longname, attrs });
      }
      waiter.resolve({ type, entries });
      return;
    }

    waiter.reject(new SftpProtocolError(`收到意外的 SFTP 数据包类型：${type}`));
  }

  awaitWithDeadline(deadlineMs, executor, onTimeout = null) {
    checkAbort(this.signal);
    if (this.fatalError) return Promise.reject(this.fatalError);
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) return Promise.reject(new SshScanTimeoutError());
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };
      const timer = setTimeout(() => {
        onTimeout?.();
        done(reject, new SshScanTimeoutError());
      }, remaining);
      timer.unref?.();
      executor(
        value => done(resolve, value),
        err => done(reject, err),
      );
    });
  }

  writePacket(packet) {
    if (!this.child.stdin || this.child.stdin.destroyed || this.child.stdin.writableEnded) {
      throw this.fatalError ?? new HttpError(502, 'SSH/SFTP 通道已关闭。');
    }
    this.child.stdin.write(packet);
  }

  init(deadlineMs) {
    return this.awaitWithDeadline(deadlineMs, (resolve, reject) => {
      this.versionWaiter = { resolve, reject };
      try {
        this.writePacket(buildSftpPacket(SSH_FXP_INIT, encodeUint32(3)));
      } catch (err) {
        this.versionWaiter = null;
        reject(err);
      }
    }, () => { this.versionWaiter = null; });
  }

  request(type, payloadParts, deadlineMs) {
    const id = this.nextId++;
    return this.awaitWithDeadline(deadlineMs, (resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.writePacket(buildSftpPacket(type, encodeUint32(id), ...payloadParts));
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    }, () => { this.pending.delete(id); });
  }

  async realpath(remotePath, deadlineMs) {
    const res = await this.request(SSH_FXP_REALPATH, [encodeWireBytes(remotePath)], deadlineMs);
    if (res.type === SSH_FXP_STATUS) throw new SftpStatusError(res.code, res.message);
    if (res.type !== SSH_FXP_NAME || !res.entries.length) {
      throw new SftpProtocolError('SSH_FXP_REALPATH 未返回有效路径。');
    }
    return res.entries[0].filename;
  }

  async stat(remotePath, deadlineMs) {
    const res = await this.request(SSH_FXP_STAT, [encodeWireBytes(remotePath)], deadlineMs);
    if (res.type === SSH_FXP_STATUS) throw new SftpStatusError(res.code, res.message);
    if (res.type !== SSH_FXP_ATTRS) throw new SftpProtocolError('SSH_FXP_STAT 未返回属性。');
    return res.attrs;
  }

  async lstat(remotePath, deadlineMs) {
    const res = await this.request(SSH_FXP_LSTAT, [encodeWireBytes(remotePath)], deadlineMs);
    if (res.type === SSH_FXP_STATUS) throw new SftpStatusError(res.code, res.message);
    if (res.type !== SSH_FXP_ATTRS) throw new SftpProtocolError('SSH_FXP_LSTAT 未返回属性。');
    return res.attrs;
  }

  async opendir(remotePath, deadlineMs) {
    const res = await this.request(SSH_FXP_OPENDIR, [encodeWireBytes(remotePath)], deadlineMs);
    if (res.type === SSH_FXP_STATUS) throw new SftpStatusError(res.code, res.message);
    if (res.type !== SSH_FXP_HANDLE) throw new SftpProtocolError('SSH_FXP_OPENDIR 未返回句柄。');
    return res.handle;
  }

  async readdir(handle, deadlineMs) {
    const res = await this.request(SSH_FXP_READDIR, [encodeWireBytes(handle)], deadlineMs);
    if (res.type === SSH_FXP_STATUS) {
      if (res.code === SSH_FX_EOF) return null;
      throw new SftpStatusError(res.code, res.message);
    }
    if (res.type !== SSH_FXP_NAME) throw new SftpProtocolError('SSH_FXP_READDIR 未返回目录条目。');
    return res.entries;
  }

  async closeHandle(handle, deadlineMs) {
    if (!handle || this.fatalError || this.closed) return;
    try {
      const res = await this.request(SSH_FXP_CLOSE, [encodeWireBytes(handle)], Math.min(deadlineMs, Date.now() + 2_000));
      if (res.type === SSH_FXP_STATUS && res.code !== SSH_FX_OK) {
        // Best effort on handle cleanup.
      }
    } catch {
      // Best effort on handle cleanup.
    }
  }

  stopProcess() {
    this.stopping ??= this.terminate
      ? Promise.resolve(this.terminate(this.child)).catch(() => {})
      : Promise.resolve().then(() => { try { this.child.kill(); } catch { /* ignore */ } });
    return this.stopping;
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.signal?.removeEventListener('abort', this.onAbort);
    try { this.child.stdin?.end(); } catch { /* ignore */ }
    await Promise.race([
      this.exitPromise,
      new Promise(resolve => { const t = setTimeout(resolve, 400); t.unref?.(); }),
    ]);
    if (this.child.exitCode === null && this.child.signalCode === null) {
      await this.stopProcess();
    }
    if (this.onClose) {
      const cleanup = this.onClose;
      this.onClose = null;
      await cleanup().catch(() => {});
    }
  }
}

export async function planSshScanFiles(args, { workspace, approvalMode = 'ask', workspaceEditOnly = false, sshAuthStatus = null } = {}) {
  const normalized = normalizeSshScanArgs(args);
  let identity = null;
  if (normalized.identityFile) {
    identity = await workspacePath(workspace, expandLocalTilde(normalized.identityFile), { allowExternal: true });
    const idStat = await fs.stat(identity.absolute);
    if (!idStat.isFile()) throw new HttpError(400, 'identityFile 不是普通文件。');
  }
  const sshAuthPrompt = buildSshAuthPrompt(normalized, { supportsSudoPassword: false, sshAuthStatus });
  const access = {
    allowExternal: false,
    ...(identity ? { allowIdentityExternal: approvalMode === 'full' || identity.external, expectedIdentity: identity.absolute } : {}),
    ...(workspaceEditOnly ? { workspaceEditOnly: true } : {}),
  };
  if (approvalMode === 'full' && !sshAuthPrompt.needsSshPassword) {
    return { requiresApproval: false, reason: '完全访问权限允许通过 SSH/SFTP 只读扫描远程目录。', access, sshAuthPrompt };
  }
  if (sshAuthPrompt.needsSshPassword) {
    return {
      requiresApproval: true,
      reason: '需要输入云端服务器 SSH 登录密码或私钥口令后才能扫描目录（免密可留空批准）。',
      access,
      sshAuthPrompt,
    };
  }
  return {
    requiresApproval: true,
    reason: identity?.external
      ? '将读取工作目录之外的 SSH 私钥并通过 SSH/SFTP 只读扫描远程服务器目录，需要批准。'
      : '将通过 SSH/SFTP 登录远程服务器并只读扫描目录清单，需要批准。',
    access,
    sshAuthPrompt,
  };
}

export async function executeSshScanFiles(args, { workspace, signal, access = {}, terminate = null, run = spawn, executable = null, sshCredentials = null } = {}) {
  checkAbort(signal);
  const filter = normalizeSshScanArgs(args);

  let identityAbsolute = '';
  if (filter.identityFile) {
    const allowIdentityExternal = access.allowIdentityExternal !== undefined
      ? access.allowIdentityExternal === true
      : access.allowExternal !== false;
    const identity = await workspacePath(workspace, expandLocalTilde(filter.identityFile), {
      allowExternal: allowIdentityExternal,
      ...(access.expectedIdentity ? { expectedPath: access.expectedIdentity } : {}),
    });
    const idStat = await fs.stat(identity.absolute);
    if (!idStat.isFile()) throw new HttpError(400, 'identityFile 不是普通文件。');
    identityAbsolute = identity.absolute;
  }

  const bin = executable ?? await resolveSshExecutable();
  const sshPassword = typeof sshCredentials?.sshPassword === 'string' ? sshCredentials.sshPassword : '';
  const hasSshPassword = sshPassword.length > 0;
  const sshArgs = applySshPasswordFlags(buildSshSftpArgs(filter, identityAbsolute), hasSshPassword);
  const askpass = hasSshPassword ? await createSshAskpassSession(sshPassword) : null;
  let child;
  try {
    child = run(bin, sshArgs, {
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(askpass ? { env: { ...process.env, ...askpass.env } } : {}),
    });
  } catch (error) {
    await askpass?.cleanup?.();
    if (error?.code === 'ENOENT') throw new HttpError(501, '当前系统未找到 ssh 命令（Windows 请确保已安装 OpenSSH 客户端）。');
    throw error;
  }

  const deadline = Date.now() + filter.timeoutMs;
  const client = new ReadOnlySftpClient({
    child,
    signal,
    terminate,
    secrets: hasSshPassword ? [sshPassword] : [],
    hasSshPassword,
    onClose: askpass ? () => askpass.cleanup() : null,
  });

  const needleLower = filter.nameContains.toLowerCase();
  const matchFullRel = filter.nameContains.includes('/') || filter.nameContains.includes('\\');
  const normalizedNeedle = matchFullRel ? needleLower.replaceAll('\\', '/') : needleLower;

  const matched = [];
  const errors = [];
  let errorCount = 0;
  let visited = 0;
  let directoriesScanned = 0;
  let skippedSymlinks = 0;
  let visitLimitReached = false;
  let timedOut = false;

  const pushError = (rel, reason) => {
    errorCount++;
    if (errors.length < MAX_SCAN_ERRORS) errors.push({ path: rel, reason });
  };

  try {
    // Phase 1: Connect, SFTP handshake, resolve and validate remote root directory.
    let canonicalRoot;
    try {
      await client.init(deadline);
      if (filter.remotePath === '~') {
        canonicalRoot = await client.realpath('.', deadline);
      } else if (filter.remotePath.startsWith('~/')) {
        const home = await client.realpath('.', deadline);
        const tail = filter.remotePath.slice(2);
        const target = tail ? joinRemotePath(home, tail) : home;
        canonicalRoot = await client.realpath(target, deadline);
      } else {
        canonicalRoot = await client.realpath(filter.remotePath, deadline);
      }
      const rootAttrs = await client.stat(canonicalRoot, deadline);
      const rootKind = classifySftpEntry(rootAttrs);
      if (rootKind !== 'directory' && rootKind !== 'unknown') {
        throw new HttpError(400, `远程路径不是文件夹：${canonicalRoot}`);
      }
    } catch (error) {
      if (error instanceof SshScanTimeoutError) {
        throw new HttpError(504, `SSH/SFTP 连接或定位远程目录超时（超过 ${Math.round(filter.timeoutMs / 1000)} 秒）。`);
      }
      if (error instanceof SftpStatusError) {
        throw mapRootSftpStatusError(error, filter.remotePath);
      }
      throw error;
    }

    // Phase 2: Iterative BFS directory scan over the single read-only SFTP session.
    const seenDirs = new Set([canonicalRoot]);
    const queue = [{ remotePath: canonicalRoot, rel: '', depth: 0 }];

    while (queue.length) {
      checkAbort(signal);
      if (Date.now() >= deadline) { timedOut = true; break; }
      const current = queue.shift();

      let handle = null;
      const rawChildren = [];
      try {
        handle = await client.opendir(current.remotePath, deadline);
        directoriesScanned++;
        for (;;) {
          checkAbort(signal);
          if (Date.now() >= deadline) { timedOut = true; break; }
          const batch = await client.readdir(handle, deadline);
          if (!batch) break;
          for (const item of batch) {
            if (!item.filename || item.filename === '.' || item.filename === '..') continue;
            rawChildren.push(item);
            if (visited + rawChildren.length >= filter.maxVisited) {
              visitLimitReached = true;
              break;
            }
          }
          if (visitLimitReached) break;
        }
      } catch (error) {
        if (error instanceof SshScanTimeoutError) {
          timedOut = true;
        } else if (error instanceof SftpStatusError) {
          if (current.depth === 0 && !handle) {
            throw mapRootSftpStatusError(error, canonicalRoot);
          }
          pushError(current.rel || '.', readableSubdirSftpError(error));
          continue;
        } else {
          throw error;
        }
      } finally {
        if (handle) await client.closeHandle(handle, deadline);
      }

      // Deterministic ordering per directory (directories first, then name) before processing.
      const prepared = rawChildren.map(item => ({
        item,
        kind: classifySftpEntry(item.attrs, item.longname),
      }));
      prepared.sort((a, b) => Number(b.kind === 'directory') - Number(a.kind === 'directory') || a.item.filename.localeCompare(b.item.filename));

      for (const entryInfo of prepared) {
        checkAbort(signal);
        if (Date.now() >= deadline) { timedOut = true; break; }
        if (visited >= filter.maxVisited) { visitLimitReached = true; break; }
        visited++;

        const name = entryInfo.item.filename;
        const childRemotePath = joinRemotePath(current.remotePath, name);
        const relativePath = current.rel ? `${current.rel}/${name}` : name;

        let attrs = entryInfo.item.attrs;
        let kind = entryInfo.kind;
        if (kind === 'unknown') {
          try {
            attrs = await client.lstat(childRemotePath, deadline);
            kind = classifySftpEntry(attrs, entryInfo.item.longname);
          } catch (error) {
            if (error instanceof SshScanTimeoutError) { timedOut = true; break; }
            if (error instanceof SftpStatusError) {
              pushError(relativePath, readableSubdirSftpError(error));
              continue;
            }
            throw error;
          }
        }

        if (kind === 'symlink') {
          skippedSymlinks++;
          continue;
        }
        if (kind !== 'directory' && kind !== 'file') continue;

        const isDir = kind === 'directory';
        const ts = attrsToTimestamps(attrs);
        const entry = {
          name,
          relativePath,
          remotePath: childRemotePath,
          type: isDir ? 'directory' : 'file',
          ...(!isDir && Number.isFinite(attrs?.size) ? { size: attrs.size } : {}),
          ...ts,
        };
        if (matchesFilter(entry, filter, normalizedNeedle, matchFullRel)) {
          matched.push(entry);
        }
        if (isDir && current.depth < filter.maxDepth && !seenDirs.has(childRemotePath)) {
          seenDirs.add(childRemotePath);
          queue.push({ remotePath: childRemotePath, rel: relativePath, depth: current.depth + 1 });
        }
      }

      if (timedOut || visitLimitReached) break;
    }

    matched.sort((left, right) => compareEntries(left, right, filter.sortBy, filter.sortOrder));
    const entries = matched.slice(0, filter.maxResults);
    const truncated = matched.length > filter.maxResults || visitLimitReached;

    return {
      protocol: 'sftp',
      host: filter.host,
      ...(filter.user ? { user: filter.user } : {}),
      port: filter.port,
      requestedPath: filter.remotePath,
      remotePath: canonicalRoot,
      timeZone: formatLocalTimeZone(),
      entries,
      totalMatched: matched.length,
      returned: entries.length,
      visited,
      directoriesScanned,
      truncated,
      visitLimitReached,
      timedOut,
      skippedSymlinks,
      errorCount,
      ...(errors.length ? { errors } : {}),
      filters: {
        maxDepth: filter.maxDepth,
        maxResults: filter.maxResults,
        maxVisited: filter.maxVisited,
        includeDirectories: filter.includeDirectories,
        ...(filter.extensions ? { extensions: filter.extensions } : {}),
        ...(filter.nameContains ? { nameContains: filter.nameContains } : {}),
        ...(filter.modifiedAfterMs !== null ? { modifiedAfter: new Date(filter.modifiedAfterMs).toISOString(), modifiedAfterLocal: formatLocalTimestamp(filter.modifiedAfterMs) } : {}),
        ...(filter.modifiedBeforeMs !== null ? { modifiedBefore: new Date(filter.modifiedBeforeMs).toISOString(), modifiedBeforeLocal: formatLocalTimestamp(filter.modifiedBeforeMs) } : {}),
        sortBy: filter.sortBy,
        sortOrder: filter.sortOrder,
      },
    };
  } finally {
    await client.close();
  }
}

export function sshScanApprovalSummary(args, plan = {}) {
  const access = plan.access ?? plan;
  let serverLabel = `${args.user ? `${args.user}@` : ''}${args.host ?? ''}`;
  let port = args.port ?? 22;
  let remotePath = args.remotePath ?? '.';
  try {
    const normalized = normalizeSshScanArgs(args);
    serverLabel = `${normalized.user ? `${normalized.user}@` : ''}${normalized.displayHost}`;
    port = normalized.port;
    remotePath = normalized.remotePath;
  } catch { /* fallback above */ }
  const notes = [];
  if (args.maxDepth !== undefined) notes.push(`最大深度 ${args.maxDepth}`);
  if (Array.isArray(args.extensions) && args.extensions.length) notes.push(`后缀 ${args.extensions.join(', ')}`);
  if (args.modifiedAfter) notes.push(`修改时间 >= ${args.modifiedAfter}`);
  if (args.modifiedBefore) notes.push(`修改时间 <= ${args.modifiedBefore}`);
  const lines = [
    '将通过 SSH/SFTP 只读扫描远程目录：',
    `服务器：${serverLabel}（端口 ${port}）`,
    `远程路径：${remotePath}${notes.length ? `（${notes.join('；')}）` : ''}`,
  ];
  if (access.expectedIdentity || args.identityFile) {
    lines.push(`私钥：${access.expectedIdentity ?? args.identityFile}`);
  }
  lines.push('仅使用只读 SFTP 协议获取目录清单与修改时间，不执行远程 shell 命令，跳过符号链接；默认使用非交互密钥认证（BatchMode=yes）与严格主机密钥校验（StrictHostKeyChecking=yes），也支持在审批卡片中安全输入 SSH 登录密码。');
  return lines.join('\n');
}
