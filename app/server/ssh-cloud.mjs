import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import ipaddr from 'ipaddr.js';
import { formatLocalTimeZone, statTimestamps } from './scan-files.mjs';
import {
  applySshPasswordFlags,
  buildRemoteSudoCommand,
  buildSshAuthPrompt,
  createSshAskpassSession,
  detectSshAuthFailure,
  detectSudoPasswordIncorrect,
  detectSudoPasswordRequired,
  redactSshSecrets,
} from './ssh-auth.mjs';
import { joinRemotePath, mapSshScanFailure, resolveSshExecutable } from './ssh-scan.mjs';
import { abortError, boundedString, checkAbort, HttpError, requireObject, samePath, waitForChildExit, workspacePath } from './util.mjs';

export const MAX_SSH_DOWNLOAD_FILES = 1_000;
export const MAX_SSH_DOWNLOAD_FILE_BYTES = 100 * 1024 * 1024;
export const MAX_SSH_DOWNLOAD_TOTAL_BYTES = 250 * 1024 * 1024;

export const DEFAULT_SSH_CLOUD_TIMEOUT_MS = 60_000;
export const DEFAULT_SSH_DOWNLOAD_TIMEOUT_MS = 120_000;
export const MIN_SSH_CLOUD_TIMEOUT_MS = 1_000;
export const MAX_SSH_CLOUD_TIMEOUT_MS = 300_000;
export const MAX_SSH_COMMAND_TIMEOUT_MS = 600_000;
export const MAX_REMOTE_READ_BYTES = 200_000;
export const MAX_REMOTE_WRITE_CHARS = 1_000_000;
export const MAX_REMOTE_DELETE_ITEMS = 10_000;
export const MAX_SSH_COMMAND_OUTPUT_BYTES = 100_000;

export const WORKSPACE_EDIT_ONLY_LOOPBACK_ERROR =
  '已开启「仅在工作区编辑文件」：禁止通过 SSH 连接本机地址执行修改或远程命令，以防绕过本地工作区限制。请连接真实的云端/远程服务器。';
const DEFAULT_WORKSPACE_EDIT_ONLY_DOWNLOAD_ERROR =
  '已开启「仅在工作区编辑文件」：无权限将文件下载或保存到工作目录之外的位置（含符号链接指向的外部路径）。';

const SFTP_IO_CHUNK_BYTES = 32 * 1024;
const MAX_SSH_STDERR_BYTES = 32 * 1024;
const MAX_SFTP_PACKET_BYTES = 8 * 1024 * 1024;
const MAX_SFTP_EXTENDED_ATTRS = 1024;

const SSH_HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,251}[A-Za-z0-9])?$/;
const USERNAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const MANAGE_ACTIONS = new Set(['read_file', 'write_file', 'mkdir', 'rename', 'delete']);

// SFTP v3 packet types (draft-ietf-secsh-filexfer-02 + OpenSSH posix-rename extension).
const SSH_FXP_INIT = 1;
const SSH_FXP_VERSION = 2;
const SSH_FXP_OPEN = 3;
const SSH_FXP_CLOSE = 4;
const SSH_FXP_READ = 5;
const SSH_FXP_WRITE = 6;
const SSH_FXP_LSTAT = 7;
const SSH_FXP_FSTAT = 8;
const SSH_FXP_OPENDIR = 11;
const SSH_FXP_READDIR = 12;
const SSH_FXP_REMOVE = 13;
const SSH_FXP_MKDIR = 14;
const SSH_FXP_RMDIR = 15;
const SSH_FXP_REALPATH = 16;
const SSH_FXP_STAT = 17;
const SSH_FXP_RENAME = 18;
const SSH_FXP_STATUS = 101;
const SSH_FXP_HANDLE = 102;
const SSH_FXP_DATA = 103;
const SSH_FXP_NAME = 104;
const SSH_FXP_ATTRS = 105;
const SSH_FXP_EXTENDED = 200;

const SSH_FX_OK = 0;
const SSH_FX_EOF = 1;
const SSH_FX_NO_SUCH_FILE = 2;
const SSH_FX_PERMISSION_DENIED = 3;
const SSH_FX_FAILURE = 4;
const SSH_FX_OP_UNSUPPORTED = 8;

const SSH_FXF_READ = 0x00000001;
const SSH_FXF_WRITE = 0x00000002;
const SSH_FXF_CREAT = 0x00000008;
const SSH_FXF_TRUNC = 0x00000010;
const SSH_FXF_EXCL = 0x00000020;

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

class SshCloudTimeoutError extends Error {
  constructor() {
    super('SSH cloud operation timed out');
    this.name = 'SshCloudTimeoutError';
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

async function existingLstat(filename) {
  try { return await fs.lstat(filename); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function normalizeSshTarget(args, { defaultTimeoutMs = DEFAULT_SSH_CLOUD_TIMEOUT_MS, maxTimeoutMs = MAX_SSH_CLOUD_TIMEOUT_MS } = {}) {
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

  let identityFile = '';
  if (args.identityFile !== undefined && args.identityFile !== '') {
    identityFile = boundedString(args.identityFile, 'SSH 私钥路径', { max: 4_096 }).trim();
  }

  let timeoutMs = defaultTimeoutMs;
  if (args.timeoutMs !== undefined) {
    const v = integerArg(args.timeoutMs);
    if (v === null) throw new HttpError(400, 'timeoutMs 必须是整数毫秒。');
    timeoutMs = clampInt(v, MIN_SSH_CLOUD_TIMEOUT_MS, maxTimeoutMs);
  }

  let passwordAuth = false;
  if (args.passwordAuth !== undefined) {
    if (typeof args.passwordAuth !== 'boolean') throw new HttpError(400, 'passwordAuth 必须是布尔值。');
    passwordAuth = args.passwordAuth;
  }

  return { host, displayHost, user, port, identityFile, timeoutMs, passwordAuth };
}

function normalizeRemotePathArg(raw, label = '远程路径') {
  let value = boundedString(raw, label, { max: 4_096 }).trim();
  if (CONTROL_CHARS_RE.test(value)) throw new HttpError(400, `${label} 不能包含控制字符。`);
  if (/^~[^/\\]/.test(value)) {
    throw new HttpError(400, `${label} 暂不支持 ~其他用户 语法，请改用 ~/子路径 或绝对路径（例如 /data/cloud/file.txt）。`);
  }
  if (/^[A-Za-z]:\\/.test(value)) {
    value = `/${value.replaceAll('\\', '/')}`;
  } else if (/^[A-Za-z]:\//.test(value)) {
    value = `/${value}`;
  } else if (value.startsWith('~\\')) {
    value = `~/${value.slice(2).replaceAll('\\', '/')}`;
  }
  return value;
}

// --- Local-Machine Loopback Guard (for workspaceEditOnly) ---

function normalizeIpLiteral(ip) {
  const clean = String(ip ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (!clean) return '';
  try {
    let parsed = ipaddr.parse(clean);
    if (parsed.kind() === 'ipv6' && parsed.isIPv4MappedAddress()) {
      parsed = parsed.toIPv4Address();
    }
    return parsed.toNormalizedString().toLowerCase();
  } catch {
    const mappedV4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(clean);
    return mappedV4 ? mappedV4[1] : clean;
  }
}

export function isLoopbackOrLocalIp(address, localIps = null) {
  const clean = String(address ?? '').trim().replace(/^\[|\]$/g, '').split('%')[0];
  if (!clean) return false;
  try {
    let parsed = ipaddr.parse(clean);
    if (parsed.kind() === 'ipv6' && parsed.isIPv4MappedAddress()) {
      parsed = parsed.toIPv4Address();
    }
    const range = parsed.range();
    if (range === 'loopback' || range === 'unspecified') return true;
    const norm = parsed.toNormalizedString().toLowerCase();
    if (localIps?.has(norm)) return true;
    return false;
  } catch {
    const ip = normalizeIpLiteral(clean);
    if (ip === '::1' || ip === '::' || ip === '0.0.0.0' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip)) return true;
    return Boolean(localIps?.has(ip));
  }
}

function collectLocalInterfaceIps(interfacesFn = os.networkInterfaces) {
  const set = new Set();
  try {
    const map = interfacesFn?.() ?? {};
    for (const entries of Object.values(map)) {
      for (const entry of entries ?? []) {
        if (entry?.address) set.add(normalizeIpLiteral(entry.address));
      }
    }
  } catch { /* ignore */ }
  return set;
}

async function resolveSshConfigHostname(host, { executable = null, run = spawn } = {}) {
  const bin = executable ?? await resolveSshExecutable();
  return new Promise(resolve => {
    let child;
    try {
      child = run(bin, ['-G', '--', host], { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      resolve(null);
      return;
    }
    let out = '';
    let done = false;
    const finish = val => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish(null);
    }, 3_000);
    timer.unref?.();
    child.stdout?.on('data', chunk => {
      if (out.length < 32_768) out += chunk.toString('utf8');
    });
    child.once('error', () => finish(null));
    child.once('close', () => {
      const m = /^hostname\s+(\S+)/im.exec(out);
      finish(m ? m[1].trim() : null);
    });
  });
}

/**
 * Prevent SSH write/exec tools from connecting back to THIS local machine (localhost / loopback /
 * own network interface IP / ~/.ssh/config alias pointing to localhost) when workspaceEditOnly is on.
 */
export async function assertRemoteHostNotLocal(host, {
  workspaceEditOnly = false,
  lookup = dnsLookup,
  resolveConfigHost = resolveSshConfigHostname,
  localInterfaces = os.networkInterfaces,
  localHostname = os.hostname,
  skipSshConfig = false,
} = {}) {
  if (workspaceEditOnly !== true) return;
  const localIps = collectLocalInterfaceIps(localInterfaces);
  const selfName = String(localHostname?.() ?? '').trim().toLowerCase();

  const checkName = async candidate => {
    const raw = String(candidate ?? '').trim().replace(/^\[|\]$/g, '');
    const lower = raw.toLowerCase().replace(/\.+$/, '');
    if (!lower) return;
    if (lower === 'localhost' || lower.endsWith('.localhost') || (selfName && (lower === selfName || lower === `${selfName}.local`))) {
      throw new HttpError(403, WORKSPACE_EDIT_ONLY_LOOPBACK_ERROR);
    }
    if (net.isIP(raw)) {
      if (isLoopbackOrLocalIp(raw, localIps)) {
        throw new HttpError(403, WORKSPACE_EDIT_ONLY_LOOPBACK_ERROR);
      }
      return;
    }
    if (typeof lookup === 'function') {
      let records = null;
      try {
        records = await Promise.race([
          lookup(raw, { all: true, verbatim: true }),
          new Promise((_, reject) => { const t = setTimeout(() => reject(new Error('timeout')), 3_000); t.unref?.(); }),
        ]);
      } catch {
        records = null;
      }
      if (Array.isArray(records) && records.some(rec => isLoopbackOrLocalIp(rec?.address, localIps))) {
        throw new HttpError(403, WORKSPACE_EDIT_ONLY_LOOPBACK_ERROR);
      }
    }
  };

  await checkName(host);
  if (!skipSshConfig && !net.isIP(String(host ?? '').replace(/^\[|\]$/g, '')) && typeof resolveConfigHost === 'function') {
    const resolved = await resolveConfigHost(host);
    if (resolved && resolved.toLowerCase() !== String(host).toLowerCase()) {
      await checkName(resolved);
    }
  }
}

// --- Normalizers & CLI Builders ---

export function normalizeSshManageArgs(args) {
  const base = normalizeSshTarget(args, { defaultTimeoutMs: DEFAULT_SSH_CLOUD_TIMEOUT_MS, maxTimeoutMs: MAX_SSH_CLOUD_TIMEOUT_MS });
  const action = boundedString(args.action, '操作类型 action', { max: 32 }).trim().toLowerCase();
  if (!MANAGE_ACTIONS.has(action)) {
    throw new HttpError(400, 'action 仅支持 read_file、write_file、mkdir、rename 或 delete。');
  }
  const remotePath = normalizeRemotePathArg(args.remotePath, '远程路径 remotePath');

  let content = '';
  let offset = 0;
  let limit = MAX_REMOTE_READ_BYTES;
  let overwrite = action === 'write_file';
  let recursive = action === 'mkdir';
  let mkdirParents = true;
  let destinationPath = '';

  if (action === 'read_file') {
    if (args.offset !== undefined) {
      const v = integerArg(args.offset);
      if (v === null || v < 0) throw new HttpError(400, 'offset 必须是大于等于 0 的整数。');
      offset = v;
    }
    if (args.limit !== undefined) {
      const v = integerArg(args.limit);
      if (v === null || v < 1) throw new HttpError(400, 'limit 必须是正整数。');
      limit = clampInt(v, 1, MAX_REMOTE_READ_BYTES);
    }
  }

  if (action === 'write_file') {
    content = boundedString(args.content, '文件内容 content', { max: MAX_REMOTE_WRITE_CHARS, empty: true });
    if (args.overwrite !== undefined) {
      if (typeof args.overwrite !== 'boolean') throw new HttpError(400, 'overwrite 必须是布尔值。');
      overwrite = args.overwrite;
    }
    if (args.mkdirParents !== undefined) {
      if (typeof args.mkdirParents !== 'boolean') throw new HttpError(400, 'mkdirParents 必须是布尔值。');
      mkdirParents = args.mkdirParents;
    }
  }

  if (action === 'mkdir') {
    if (args.recursive !== undefined) {
      if (typeof args.recursive !== 'boolean') throw new HttpError(400, 'recursive 必须是布尔值。');
      recursive = args.recursive;
    }
  }

  if (action === 'rename') {
    destinationPath = normalizeRemotePathArg(args.destinationPath, '远程目标路径 destinationPath');
    if (args.overwrite !== undefined) {
      if (typeof args.overwrite !== 'boolean') throw new HttpError(400, 'overwrite 必须是布尔值。');
      overwrite = args.overwrite;
    }
    if (args.mkdirParents !== undefined) {
      if (typeof args.mkdirParents !== 'boolean') throw new HttpError(400, 'mkdirParents 必须是布尔值。');
      mkdirParents = args.mkdirParents;
    }
  }

  if (action === 'delete') {
    if (args.recursive !== undefined) {
      if (typeof args.recursive !== 'boolean') throw new HttpError(400, 'recursive 必须是布尔值。');
      recursive = args.recursive;
    }
  }

  return {
    ...base,
    action,
    remotePath,
    content,
    offset,
    limit,
    overwrite,
    recursive,
    mkdirParents,
    destinationPath,
  };
}

export function normalizeSshDownloadArgs(args) {
  const base = normalizeSshTarget(args, { defaultTimeoutMs: DEFAULT_SSH_DOWNLOAD_TIMEOUT_MS, maxTimeoutMs: MAX_SSH_CLOUD_TIMEOUT_MS });
  const remotePath = normalizeRemotePathArg(args.remotePath, '远程路径 remotePath');
  const destination = boundedString(args.destination, '本地保存路径 destination', { max: 4_096 }).trim();
  if (args.overwrite !== undefined && typeof args.overwrite !== 'boolean') {
    throw new HttpError(400, 'overwrite 必须是布尔值。');
  }
  return { ...base, remotePath, destination, overwrite: args.overwrite === true };
}

export function normalizeSshRunCommandArgs(args) {
  const base = normalizeSshTarget(args, { defaultTimeoutMs: DEFAULT_SSH_CLOUD_TIMEOUT_MS, maxTimeoutMs: MAX_SSH_COMMAND_TIMEOUT_MS });
  const command = boundedString(args.command, '远程命令 command', { max: 16_000 });
  let sudo = false;
  if (args.sudo !== undefined) {
    if (typeof args.sudo !== 'boolean') throw new HttpError(400, 'sudo 必须是布尔值。');
    sudo = args.sudo;
  }
  return { ...base, command, sudo };
}

function baseHardenedSshFlags(normalized, identityAbsolute = '') {
  const args = [
    '-T',
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ConnectTimeout=15',
    '-o', 'ForwardAgent=no',
    '-o', 'ForwardX11=no',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'PermitLocalCommand=no',
    '-o', 'RequestTTY=no',
    '-o', 'Tunnel=no',
    '-o', 'ControlMaster=no',
    '-o', 'ControlPath=none',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
  ];
  if (normalized.port !== 22) args.push('-p', String(normalized.port));
  if (normalized.user) args.push('-l', normalized.user);
  if (identityAbsolute) args.push('-i', identityAbsolute);
  return args;
}

export function buildSshCloudSftpArgs(normalized, identityAbsolute = '') {
  return [...baseHardenedSshFlags(normalized, identityAbsolute), '-s', '--', normalized.host, 'sftp'];
}

export function buildSshRunCommandArgs(normalized, identityAbsolute = '') {
  return [...baseHardenedSshFlags(normalized, identityAbsolute), '--', normalized.host, normalized.command];
}

// --- Full SFTP v3 Binary Client (Read + Write + Mkdir + Rename + Delete) ---

class PacketReader {
  constructor(buffer, offset = 0) {
    this.buffer = buffer;
    this.offset = offset;
  }
  remaining() { return this.buffer.length - this.offset; }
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

function encodeUint64(value) {
  const buf = Buffer.allocUnsafe(8);
  buf.writeBigUInt64BE(BigInt(value), 0);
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

const EMPTY_ATTRS = encodeUint32(0);

function parseSftpAttrs(reader) {
  const flags = reader.readUint32();
  let size = null;
  let permissions = null;
  let atime = null;
  let mtime = null;
  if (flags & SSH_FILEXFER_ATTR_SIZE) size = reader.readUint64AsNumber();
  if (flags & SSH_FILEXFER_ATTR_UIDGID) { reader.readUint32(); reader.readUint32(); }
  if (flags & SSH_FILEXFER_ATTR_PERMISSIONS) permissions = reader.readUint32();
  if (flags & SSH_FILEXFER_ATTR_ACMODTIME) { atime = reader.readUint32(); mtime = reader.readUint32(); }
  if (flags & SSH_FILEXFER_ATTR_EXTENDED) {
    const count = reader.readUint32();
    if (count > MAX_SFTP_EXTENDED_ATTRS) throw new SftpProtocolError('SFTP 扩展属性数量超出上限。');
    for (let i = 0; i < count; i++) { reader.readBytes(); reader.readBytes(); }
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

function mapSftpStatusToHttp(err, remotePath, context = '操作远程路径') {
  if (err.code === SSH_FX_NO_SUCH_FILE) return new HttpError(404, `远程路径不存在：${remotePath}`);
  if (err.code === SSH_FX_PERMISSION_DENIED) return new HttpError(403, `无权限访问远程路径：${remotePath}`);
  if (err.code === SSH_FX_OP_UNSUPPORTED) return new HttpError(501, `远程 SFTP 服务器不支持该操作：${remotePath}`);
  return new HttpError(502, `${context}失败（SFTP 错误码 ${err.code}）：${err.message || remotePath}`);
}

class SftpCloudClient {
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
    this.extensions = new Map();
    this.rxBuffer = Buffer.alloc(0);
    this.stderr = '';
    this.stderrBytes = 0;
    this.stderrDecoder = new StringDecoder('utf8');
    this.fatalError = null;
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

    child.stdin?.on('error', () => {});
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
    child.stdout?.once('end', () => { void this.handleDisconnect(); });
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
    await Promise.race([
      this.exitPromise,
      new Promise(resolve => { const t = setTimeout(resolve, 600); t.unref?.(); }),
    ]);
    if (this.closed || this.fatalError) return;
    if (this.signal?.aborted) { this.failAll(abortError()); return; }
    const exitErr = this.exitInfo?.error;
    if (exitErr?.code === 'ENOENT') {
      this.failAll(new HttpError(501, '当前系统未找到 ssh 命令（Windows 请确保已安装 OpenSSH 客户端）。'));
      return;
    }
    const exitCode = this.exitInfo?.exitCode ?? this.child.exitCode;
    const cleanStderr = redactSshSecrets(this.stderr, this.secrets);
    const message = cleanStderr.trim() || (exitCode !== null && exitCode !== 0)
      ? mapSshScanFailure(cleanStderr, exitCode, { hasSshPassword: this.hasSshPassword }).replaceAll('ssh_scan_files', 'SSH/SFTP 工具')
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
      while (reader.remaining() >= 8) {
        try {
          const extName = reader.readString();
          const extData = reader.readString();
          this.extensions.set(extName, extData);
        } catch {
          break;
        }
      }
      if (this.versionWaiter) {
        const waiter = this.versionWaiter;
        this.versionWaiter = null;
        waiter.resolve({ version, extensions: this.extensions });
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
        if (reader.remaining() >= 4) reader.readString();
      }
      waiter.resolve({ type, code, message });
      return;
    }
    if (type === SSH_FXP_HANDLE) {
      waiter.resolve({ type, handle: reader.readBytes() });
      return;
    }
    if (type === SSH_FXP_DATA) {
      waiter.resolve({ type, data: reader.readBytes() });
      return;
    }
    if (type === SSH_FXP_ATTRS) {
      waiter.resolve({ type, attrs: parseSftpAttrs(reader) });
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
    if (remaining <= 0) return Promise.reject(new SshCloudTimeoutError());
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
        done(reject, new SshCloudTimeoutError());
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
      try { this.writePacket(buildSftpPacket(SSH_FXP_INIT, encodeUint32(3))); }
      catch (err) { this.versionWaiter = null; reject(err); }
    }, () => { this.versionWaiter = null; });
  }

  request(type, payloadParts, deadlineMs) {
    const id = this.nextId++;
    return this.awaitWithDeadline(deadlineMs, (resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try { this.writePacket(buildSftpPacket(type, encodeUint32(id), ...payloadParts)); }
      catch (err) { this.pending.delete(id); reject(err); }
    }, () => { this.pending.delete(id); });
  }

  async realpath(remotePath, deadlineMs) {
    const res = await this.request(SSH_FXP_REALPATH, [encodeWireBytes(remotePath)], deadlineMs);
    if (res.type === SSH_FXP_STATUS) throw new SftpStatusError(res.code, res.message);
    if (res.type !== SSH_FXP_NAME || !res.entries.length) throw new SftpProtocolError('SSH_FXP_REALPATH 未返回有效路径。');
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

  async fstat(handle, deadlineMs) {
    const res = await this.request(SSH_FXP_FSTAT, [encodeWireBytes(handle)], deadlineMs);
    if (res.type === SSH_FXP_STATUS) throw new SftpStatusError(res.code, res.message);
    if (res.type !== SSH_FXP_ATTRS) throw new SftpProtocolError('SSH_FXP_FSTAT 未返回属性。');
    return res.attrs;
  }

  async open(remotePath, pflags, deadlineMs) {
    const res = await this.request(SSH_FXP_OPEN, [encodeWireBytes(remotePath), encodeUint32(pflags), EMPTY_ATTRS], deadlineMs);
    if (res.type === SSH_FXP_STATUS) throw new SftpStatusError(res.code, res.message);
    if (res.type !== SSH_FXP_HANDLE) throw new SftpProtocolError('SSH_FXP_OPEN 未返回句柄。');
    return res.handle;
  }

  async read(handle, offset, len, deadlineMs) {
    const res = await this.request(SSH_FXP_READ, [encodeWireBytes(handle), encodeUint64(offset), encodeUint32(len)], deadlineMs);
    if (res.type === SSH_FXP_STATUS) {
      if (res.code === SSH_FX_EOF) return null;
      throw new SftpStatusError(res.code, res.message);
    }
    if (res.type !== SSH_FXP_DATA) throw new SftpProtocolError('SSH_FXP_READ 未返回数据。');
    return res.data;
  }

  async write(handle, offset, data, deadlineMs) {
    const res = await this.request(SSH_FXP_WRITE, [encodeWireBytes(handle), encodeUint64(offset), encodeWireBytes(data)], deadlineMs);
    if (res.type !== SSH_FXP_STATUS) throw new SftpProtocolError('SSH_FXP_WRITE 未返回状态。');
    if (res.code !== SSH_FX_OK) throw new SftpStatusError(res.code, res.message);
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

  async mkdir(remotePath, deadlineMs) {
    const res = await this.request(SSH_FXP_MKDIR, [encodeWireBytes(remotePath), EMPTY_ATTRS], deadlineMs);
    if (res.type !== SSH_FXP_STATUS) throw new SftpProtocolError('SSH_FXP_MKDIR 未返回状态。');
    if (res.code !== SSH_FX_OK) throw new SftpStatusError(res.code, res.message);
  }

  async remove(remotePath, deadlineMs) {
    const res = await this.request(SSH_FXP_REMOVE, [encodeWireBytes(remotePath)], deadlineMs);
    if (res.type !== SSH_FXP_STATUS) throw new SftpProtocolError('SSH_FXP_REMOVE 未返回状态。');
    if (res.code !== SSH_FX_OK) throw new SftpStatusError(res.code, res.message);
  }

  async rmdir(remotePath, deadlineMs) {
    const res = await this.request(SSH_FXP_RMDIR, [encodeWireBytes(remotePath)], deadlineMs);
    if (res.type !== SSH_FXP_STATUS) throw new SftpProtocolError('SSH_FXP_RMDIR 未返回状态。');
    if (res.code !== SSH_FX_OK) throw new SftpStatusError(res.code, res.message);
  }

  async rename(oldPath, newPath, deadlineMs) {
    const res = await this.request(SSH_FXP_RENAME, [encodeWireBytes(oldPath), encodeWireBytes(newPath)], deadlineMs);
    if (res.type !== SSH_FXP_STATUS) throw new SftpProtocolError('SSH_FXP_RENAME 未返回状态。');
    if (res.code !== SSH_FX_OK) throw new SftpStatusError(res.code, res.message);
  }

  async posixRename(oldPath, newPath, deadlineMs) {
    const res = await this.request(
      SSH_FXP_EXTENDED,
      [encodeWireBytes('posix-rename@openssh.com'), encodeWireBytes(oldPath), encodeWireBytes(newPath)],
      deadlineMs,
    );
    if (res.type !== SSH_FXP_STATUS) throw new SftpProtocolError('posix-rename 未返回状态。');
    if (res.code !== SSH_FX_OK) throw new SftpStatusError(res.code, res.message);
  }

  async closeHandle(handle, deadlineMs) {
    if (!handle || this.fatalError || this.closed) return;
    try {
      await this.request(SSH_FXP_CLOSE, [encodeWireBytes(handle)], Math.min(deadlineMs, Date.now() + 2_000));
    } catch { /* best effort */ }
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

// --- Remote Path & Directory Helpers ---

function normalizeRemotePosix(value) {
  const clean = path.posix.normalize(value);
  if (clean.length > 1 && clean.endsWith('/')) return clean.slice(0, -1);
  return clean;
}

function remoteParent(p) {
  const clean = normalizeRemotePosix(p);
  if (clean === '/' || /^\/[A-Za-z]:$/.test(clean)) return clean;
  const parent = path.posix.dirname(clean);
  if (/^\/[A-Za-z]:$/.test(parent)) return parent;
  return parent;
}

function isProtectedRemoteRoot(p, homeDir = '') {
  const clean = normalizeRemotePosix(p);
  if (clean === '/' || clean === '.' || /^\/[A-Za-z]:$/.test(clean)) return true;
  if (homeDir && clean === normalizeRemotePosix(homeDir)) return true;
  return false;
}

async function resolveRemotePathLexical(client, rawPath, deadlineMs, cachedHome = null) {
  let home = cachedHome;
  const getHome = async () => {
    home ??= await client.realpath('.', deadlineMs);
    return home;
  };
  let target;
  if (rawPath === '~') {
    target = await getHome();
  } else if (rawPath.startsWith('~/')) {
    const tail = rawPath.slice(2);
    const h = await getHome();
    target = tail ? joinRemotePath(h, tail) : h;
  } else if (rawPath.startsWith('/')) {
    target = rawPath;
  } else {
    const h = await getHome();
    target = rawPath === '.' ? h : joinRemotePath(h, rawPath);
  }
  return { resolved: normalizeRemotePosix(target), home };
}

async function tryLstat(client, remotePath, deadlineMs) {
  try { return await client.lstat(remotePath, deadlineMs); }
  catch (err) {
    if (err instanceof SftpStatusError && err.code === SSH_FX_NO_SUCH_FILE) return null;
    throw err;
  }
}

async function tryStat(client, remotePath, deadlineMs) {
  try { return await client.stat(remotePath, deadlineMs); }
  catch (err) {
    if (err instanceof SftpStatusError && err.code === SSH_FX_NO_SUCH_FILE) return null;
    throw err;
  }
}

async function ensureRemoteDirectory(client, dirPath, deadlineMs, { recursive = true } = {}) {
  const clean = normalizeRemotePosix(dirPath);
  if (clean === '/' || /^\/[A-Za-z]:$/.test(clean)) return { created: [] };

  const existing = await tryStat(client, clean, deadlineMs);
  if (existing) {
    const kind = classifySftpEntry(existing);
    if (kind !== 'directory' && kind !== 'unknown') {
      throw new HttpError(400, `远程路径已存在且不是文件夹：${clean}`);
    }
    return { created: [] };
  }

  if (!recursive) {
    await client.mkdir(clean, deadlineMs);
    return { created: [clean] };
  }

  const missing = [clean];
  let cursor = remoteParent(clean);
  while (cursor && cursor !== '/' && !/^\/[A-Za-z]:$/.test(cursor)) {
    const stat = await tryStat(client, cursor, deadlineMs);
    if (stat) {
      const kind = classifySftpEntry(stat);
      if (kind !== 'directory' && kind !== 'unknown') {
        throw new HttpError(400, `远程父路径已存在且不是文件夹：${cursor}`);
      }
      break;
    }
    missing.push(cursor);
    const next = remoteParent(cursor);
    if (next === cursor) break;
    cursor = next;
  }

  missing.reverse();
  const created = [];
  for (const dir of missing) {
    try {
      await client.mkdir(dir, deadlineMs);
      created.push(dir);
    } catch (err) {
      if (err instanceof SftpStatusError) {
        const raced = await tryStat(client, dir, deadlineMs);
        if (raced && classifySftpEntry(raced) === 'directory') continue;
      }
      throw err;
    }
  }
  return { created };
}

function utf8SeqLength(leadByte) {
  if (leadByte < 0x80) return 1;
  if ((leadByte & 0xe0) === 0xc0) return 2;
  if ((leadByte & 0xf0) === 0xe0) return 3;
  if ((leadByte & 0xf8) === 0xf0) return 4;
  return 1;
}

async function resolveIdentityAbsolute(identityFile, workspace, access = {}) {
  if (!identityFile) return '';
  const allowIdentityExternal = access.allowIdentityExternal !== undefined
    ? access.allowIdentityExternal === true
    : access.allowExternal !== false;
  const identity = await workspacePath(workspace, expandLocalTilde(identityFile), {
    allowExternal: allowIdentityExternal,
    ...(access.expectedIdentity ? { expectedPath: access.expectedIdentity } : {}),
  });
  const idStat = await fs.stat(identity.absolute);
  if (!idStat.isFile()) throw new HttpError(400, 'identityFile 不是普通文件。');
  return identity.absolute;
}

async function openSftpSession(normalized, identityAbsolute, { signal, terminate, run, executable, sshCredentials = null }) {
  const bin = executable ?? await resolveSshExecutable();
  const sshPassword = typeof sshCredentials?.sshPassword === 'string' ? sshCredentials.sshPassword : '';
  const hasSshPassword = sshPassword.length > 0;
  const sshArgs = applySshPasswordFlags(buildSshCloudSftpArgs(normalized, identityAbsolute), hasSshPassword);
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
  const client = new SftpCloudClient({
    child,
    signal,
    terminate,
    secrets: hasSshPassword ? [sshPassword] : [],
    hasSshPassword,
    onClose: askpass ? () => askpass.cleanup() : null,
  });
  return client;
}

// --- Tool 1: ssh_manage_files ---

export async function planSshManageFiles(args, { workspace, approvalMode = 'ask', workspaceEditOnly = false, hostGuardOptions = {}, sshAuthStatus = null } = {}) {
  const normalized = normalizeSshManageArgs(args);
  if (normalized.action !== 'read_file') {
    await assertRemoteHostNotLocal(normalized.host, { workspaceEditOnly, ...hostGuardOptions });
  }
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
    return { requiresApproval: false, reason: '完全访问权限允许通过 SSH/SFTP 管理云端/远程服务器文件。', access, sshAuthPrompt };
  }
  if (sshAuthPrompt.needsSshPassword) {
    return {
      requiresApproval: true,
      reason: '需要输入云端服务器 SSH 登录密码或私钥口令后才能继续操作（免密可留空批准）。',
      access,
      sshAuthPrompt,
    };
  }
  return {
    requiresApproval: true,
    reason: normalized.action === 'read_file'
      ? '将通过 SSH/SFTP 读取远程服务器文件内容，需要批准。'
      : '将通过 SSH/SFTP 修改远程/云端服务器文件或目录（不修改本机文件），需要批准。',
    access,
    sshAuthPrompt,
  };
}

export async function executeSshManageFiles(args, {
  workspace,
  signal,
  access = {},
  workspaceEditOnly = false,
  terminate = null,
  run = spawn,
  executable = null,
  hostGuardOptions = {},
  sshCredentials = null,
} = {}) {
  checkAbort(signal);
  const normalized = normalizeSshManageArgs(args);
  const enforceNoLoopback = workspaceEditOnly === true || access.workspaceEditOnly === true;
  if (normalized.action !== 'read_file' && enforceNoLoopback) {
    await assertRemoteHostNotLocal(normalized.host, {
      workspaceEditOnly: true,
      skipSshConfig: run !== spawn,
      ...hostGuardOptions,
    });
  }
  const identityAbsolute = await resolveIdentityAbsolute(normalized.identityFile, workspace, access);
  const deadline = Date.now() + normalized.timeoutMs;
  const client = await openSftpSession(normalized, identityAbsolute, { signal, terminate, run, executable, sshCredentials });

  try {
    await client.init(deadline);
    const { resolved: targetPath, home } = await resolveRemotePathLexical(client, normalized.remotePath, deadline);

    if (normalized.action === 'read_file') {
      const attrs = await client.stat(targetPath, deadline);
      const kind = classifySftpEntry(attrs);
      if (kind === 'directory') throw new HttpError(400, `远程路径是文件夹，不能用 read_file 读取：${targetPath}`);
      if (kind !== 'file' && kind !== 'unknown') throw new HttpError(400, `远程路径不是普通文件：${targetPath}`);

      const handle = await client.open(targetPath, SSH_FXF_READ, deadline);
      try {
        let effectiveAttrs = attrs;
        try { effectiveAttrs = await client.fstat(handle, deadline); } catch { /* fallback to stat attrs */ }
        const totalSize = Number.isFinite(effectiveAttrs?.size) ? effectiveAttrs.size : null;
        const ts = attrsToTimestamps(effectiveAttrs);

        if (totalSize === 0) {
          return {
            action: 'read_file',
            protocol: 'sftp',
            host: normalized.host,
            ...(normalized.user ? { user: normalized.user } : {}),
            port: normalized.port,
            remotePath: targetPath,
            content: '',
            truncated: false,
            offset: 0,
            bytesRead: 0,
            totalBytes: 0,
            size: 0,
            nextOffset: null,
            timeZone: formatLocalTimeZone(),
            ...ts,
          };
        }

        if (totalSize !== null && normalized.offset >= totalSize) {
          const probe = await client.read(handle, 0, Math.min(totalSize, 4096), deadline);
          if (probe && probe.includes(0)) throw new HttpError(415, '该远程文件是二进制文件，请改用 ssh_download 下载到工作区。');
          return {
            action: 'read_file',
            protocol: 'sftp',
            host: normalized.host,
            ...(normalized.user ? { user: normalized.user } : {}),
            port: normalized.port,
            remotePath: targetPath,
            content: '',
            truncated: false,
            offset: totalSize,
            bytesRead: 0,
            totalBytes: totalSize,
            size: totalSize,
            nextOffset: null,
            timeZone: formatLocalTimeZone(),
            ...ts,
          };
        }

        // Align starting offset back to UTF-8 code-point start if caller landed mid-sequence.
        let actualOffset = normalized.offset;
        if (actualOffset > 0) {
          const lookback = Math.min(3, actualOffset);
          const probe = await client.read(handle, actualOffset - lookback, lookback + 1, deadline);
          if (probe && probe.length === lookback + 1 && (probe[lookback] & 0xc0) === 0x80) {
            for (let back = 1; back <= lookback; back++) {
              const b = probe[lookback - back];
              if ((b & 0xc0) !== 0x80) {
                if (b >= 0xc2 && b <= 0xf4 && utf8SeqLength(b) > back) actualOffset -= back;
                break;
              }
            }
          }
        }

        const wantBytes = normalized.limit + 3;
        const chunks = [];
        let collected = 0;
        let hitEof = false;
        while (collected < wantBytes) {
          checkAbort(signal);
          const toRead = Math.min(SFTP_IO_CHUNK_BYTES, wantBytes - collected);
          const chunk = await client.read(handle, actualOffset + collected, toRead, deadline);
          if (!chunk || chunk.length === 0) { hitEof = true; break; }
          chunks.push(chunk);
          collected += chunk.length;
        }
        const rawBuf = Buffer.concat(chunks, collected);
        if (rawBuf.includes(0)) throw new HttpError(415, '该远程文件是二进制文件，请改用 ssh_download 下载到工作区。');

        let endInBuf = Math.min(rawBuf.length, normalized.limit);
        const hasMoreBytes = totalSize !== null
          ? actualOffset + endInBuf < totalSize
          : (!hitEof || rawBuf.length > endInBuf);
        if (hasMoreBytes && endInBuf > 0) {
          let leadIdx = endInBuf - 1;
          const minIdx = Math.max(0, endInBuf - 4);
          while (leadIdx > minIdx && (rawBuf[leadIdx] & 0xc0) === 0x80) leadIdx--;
          if ((rawBuf[leadIdx] & 0xc0) !== 0x80) {
            const needed = utf8SeqLength(rawBuf[leadIdx]);
            const have = endInBuf - leadIdx;
            if (needed > 1 && have < needed) {
              if (leadIdx > 0) endInBuf = leadIdx;
              else if (rawBuf.length >= needed) endInBuf = needed;
            }
          }
        }

        const slice = rawBuf.subarray(0, endInBuf);
        let content;
        try { content = new TextDecoder('utf-8', { fatal: true }).decode(slice); }
        catch { throw new HttpError(415, '该远程文件不是有效的 UTF-8 文本文件，请改用 ssh_download 下载。'); }

        const nextPos = actualOffset + slice.length;
        const truncated = totalSize !== null ? nextPos < totalSize : (!hitEof || rawBuf.length > slice.length);
        return {
          action: 'read_file',
          protocol: 'sftp',
          host: normalized.host,
          ...(normalized.user ? { user: normalized.user } : {}),
          port: normalized.port,
          remotePath: targetPath,
          content,
          truncated,
          offset: actualOffset,
          bytesRead: slice.length,
          totalBytes: totalSize ?? nextPos,
          size: totalSize ?? nextPos,
          nextOffset: truncated ? nextPos : null,
          timeZone: formatLocalTimeZone(),
          ...ts,
        };
      } finally {
        await client.closeHandle(handle, deadline);
      }
    }

    if (normalized.action === 'write_file') {
      if (isProtectedRemoteRoot(targetPath, home)) {
        throw new HttpError(400, `不能将远程根目录或主目录覆盖为文件：${targetPath}`);
      }
      const existing = await tryLstat(client, targetPath, deadline);
      if (existing) {
        const kind = classifySftpEntry(existing);
        if (kind === 'directory') throw new HttpError(400, `远程目标路径已是文件夹，不能写入文件：${targetPath}`);
        if (!normalized.overwrite) throw new HttpError(409, `远程文件已存在：${targetPath}；如需覆盖请设置 overwrite: true。`);
      }
      if (normalized.mkdirParents) {
        await ensureRemoteDirectory(client, remoteParent(targetPath), deadline, { recursive: true });
      }
      const data = Buffer.from(normalized.content, 'utf8');
      const pflags = normalized.overwrite
        ? (SSH_FXF_WRITE | SSH_FXF_CREAT | SSH_FXF_TRUNC)
        : (SSH_FXF_WRITE | SSH_FXF_CREAT | SSH_FXF_EXCL);
      let handle;
      try {
        handle = await client.open(targetPath, pflags, deadline);
      } catch (err) {
        if (!normalized.overwrite && err instanceof SftpStatusError && (err.code === SSH_FX_FAILURE || err.code === SSH_FX_PERMISSION_DENIED)) {
          const raced = await tryLstat(client, targetPath, deadline);
          if (raced) throw new HttpError(409, `远程文件已存在：${targetPath}；如需覆盖请设置 overwrite: true。`);
        }
        throw err;
      }
      try {
        for (let offset = 0; offset < data.length; offset += SFTP_IO_CHUNK_BYTES) {
          checkAbort(signal);
          const chunk = data.subarray(offset, Math.min(data.length, offset + SFTP_IO_CHUNK_BYTES));
          await client.write(handle, offset, chunk, deadline);
        }
      } finally {
        await client.closeHandle(handle, deadline);
      }
      return {
        action: 'write_file',
        protocol: 'sftp',
        written: true,
        host: normalized.host,
        ...(normalized.user ? { user: normalized.user } : {}),
        port: normalized.port,
        remotePath: targetPath,
        bytes: data.length,
        overwrite: normalized.overwrite,
      };
    }

    if (normalized.action === 'mkdir') {
      const { created } = await ensureRemoteDirectory(client, targetPath, deadline, { recursive: normalized.recursive });
      return {
        action: 'mkdir',
        protocol: 'sftp',
        created: created.length > 0,
        alreadyExists: created.length === 0,
        createdDirectories: created,
        host: normalized.host,
        ...(normalized.user ? { user: normalized.user } : {}),
        port: normalized.port,
        remotePath: targetPath,
      };
    }

    if (normalized.action === 'rename') {
      const { resolved: dstPath } = await resolveRemotePathLexical(client, normalized.destinationPath, deadline, home);
      if (targetPath === dstPath) throw new HttpError(400, '远程源路径与目标路径相同。');
      const srcStat = await tryLstat(client, targetPath, deadline);
      if (!srcStat) throw new HttpError(404, `远程源路径不存在：${targetPath}`);
      if (normalized.mkdirParents) {
        await ensureRemoteDirectory(client, remoteParent(dstPath), deadline, { recursive: true });
      }
      const dstStat = await tryLstat(client, dstPath, deadline);
      if (dstStat) {
        if (!normalized.overwrite) {
          throw new HttpError(409, `远程目标路径已存在：${dstPath}；如需覆盖请设置 overwrite: true。`);
        }
        const dstKind = classifySftpEntry(dstStat);
        if (dstKind === 'directory') {
          throw new HttpError(409, `远程目标路径已是现有文件夹，无法直接覆盖：${dstPath}`);
        }
        if (client.extensions.has('posix-rename@openssh.com')) {
          await client.posixRename(targetPath, dstPath, deadline);
        } else {
          await client.remove(dstPath, deadline);
          await client.rename(targetPath, dstPath, deadline);
        }
      } else {
        await client.rename(targetPath, dstPath, deadline);
      }
      return {
        action: 'rename',
        protocol: 'sftp',
        renamed: true,
        host: normalized.host,
        ...(normalized.user ? { user: normalized.user } : {}),
        port: normalized.port,
        from: targetPath,
        to: dstPath,
        overwrite: normalized.overwrite,
      };
    }

    // action === 'delete'
    if (isProtectedRemoteRoot(targetPath, home)) {
      throw new HttpError(400, `安全保护：禁止直接删除远程根目录或主目录：${targetPath}`);
    }
    const targetStat = await tryLstat(client, targetPath, deadline);
    if (!targetStat) throw new HttpError(404, `远程路径不存在：${targetPath}`);
    const targetKind = classifySftpEntry(targetStat);
    if (targetKind !== 'directory') {
      await client.remove(targetPath, deadline);
      return {
        action: 'delete',
        protocol: 'sftp',
        deleted: true,
        kind: targetKind === 'symlink' ? 'symlink' : 'file',
        host: normalized.host,
        ...(normalized.user ? { user: normalized.user } : {}),
        port: normalized.port,
        remotePath: targetPath,
        filesDeleted: 1,
        directoriesDeleted: 0,
      };
    }

    if (!normalized.recursive) {
      try {
        await client.rmdir(targetPath, deadline);
      } catch (err) {
        if (err instanceof SftpStatusError && err.code === SSH_FX_FAILURE) {
          throw new HttpError(409, `远程文件夹非空或无法直接删除：${targetPath}；如需递归删除整个文件夹，请设置 recursive: true。`);
        }
        throw err;
      }
      return {
        action: 'delete',
        protocol: 'sftp',
        deleted: true,
        kind: 'directory',
        host: normalized.host,
        ...(normalized.user ? { user: normalized.user } : {}),
        port: normalized.port,
        remotePath: targetPath,
        filesDeleted: 0,
        directoriesDeleted: 1,
      };
    }

    // Safe non-symlink-following recursive delete (BFS collect, delete files/symlinks, then rmdir bottom-up).
    const dirsToRemove = [targetPath];
    const filesToRemove = [];
    const seenDirs = new Set([targetPath]);
    const queue = [targetPath];
    let totalItems = 1;

    while (queue.length) {
      checkAbort(signal);
      const currentDir = queue.shift();
      const handle = await client.opendir(currentDir, deadline);
      try {
        for (;;) {
          checkAbort(signal);
          const batch = await client.readdir(handle, deadline);
          if (!batch) break;
          for (const item of batch) {
            if (!item.filename || item.filename === '.' || item.filename === '..') continue;
            totalItems++;
            if (totalItems > MAX_REMOTE_DELETE_ITEMS) {
              throw new HttpError(413, `单次递归删除条目数超过上限（${MAX_REMOTE_DELETE_ITEMS}），请分批删除或改用 ssh_run_command。`);
            }
            const childPath = joinRemotePath(currentDir, item.filename);
            let kind = classifySftpEntry(item.attrs, item.longname);
            if (kind === 'unknown') {
              const st = await client.lstat(childPath, deadline);
              kind = classifySftpEntry(st, item.longname);
            }
            if (kind === 'directory') {
              if (!seenDirs.has(childPath)) {
                seenDirs.add(childPath);
                dirsToRemove.push(childPath);
                queue.push(childPath);
              }
            } else {
              // Regular files, symlinks, and special files are removed via SSH_FXP_REMOVE without following links.
              filesToRemove.push(childPath);
            }
          }
        }
      } finally {
        await client.closeHandle(handle, deadline);
      }
    }

    for (const file of filesToRemove) {
      checkAbort(signal);
      await client.remove(file, deadline);
    }
    for (let i = dirsToRemove.length - 1; i >= 0; i--) {
      checkAbort(signal);
      await client.rmdir(dirsToRemove[i], deadline);
    }
    return {
      action: 'delete',
      protocol: 'sftp',
      deleted: true,
      kind: 'directory',
      recursive: true,
      host: normalized.host,
      ...(normalized.user ? { user: normalized.user } : {}),
      port: normalized.port,
      remotePath: targetPath,
      filesDeleted: filesToRemove.length,
      directoriesDeleted: dirsToRemove.length,
    };
  } catch (error) {
    if (error instanceof SshCloudTimeoutError) {
      throw new HttpError(504, `SSH/SFTP 云端操作超时（超过 ${Math.round(normalized.timeoutMs / 1000)} 秒）。`);
    }
    if (error instanceof SftpStatusError) {
      throw mapSftpStatusToHttp(error, normalized.remotePath);
    }
    throw error;
  } finally {
    await client.close();
  }
}

export function sshManageApprovalSummary(args, plan = {}) {
  const access = plan.access ?? plan;
  let serverLabel = `${args.user ? `${args.user}@` : ''}${args.host ?? ''}`;
  let port = args.port ?? 22;
  try {
    const normalized = normalizeSshManageArgs(args);
    serverLabel = `${normalized.user ? `${normalized.user}@` : ''}${normalized.displayHost}`;
    port = normalized.port;
  } catch { /* fallback above */ }
  const actionLabels = {
    read_file: '读取远程文本文件',
    write_file: '新建/写入远程文本文件',
    mkdir: '创建远程文件夹',
    rename: '重命名/移动远程文件或文件夹',
    delete: args.recursive === true ? '递归删除远程文件夹' : '删除远程文件或空文件夹',
  };
  const label = actionLabels[String(args.action ?? '').toLowerCase()] ?? String(args.action ?? '');
  const lines = [
    `将通过 SSH/SFTP 执行云端操作：${label}`,
    `服务器：${serverLabel}（端口 ${port}）`,
    `远程路径：${args.remotePath ?? ''}`,
  ];
  if (args.destinationPath) lines.push(`目标路径：${args.destinationPath}`);
  if (args.action === 'write_file' && typeof args.content === 'string') {
    lines.push(`写入大小：${Buffer.byteLength(args.content, 'utf8')} 字节（${args.overwrite === false ? '不覆盖已有文件' : '允许覆盖已有文件'}）`);
  }
  if (access.expectedIdentity || args.identityFile) lines.push(`私钥：${access.expectedIdentity ?? args.identityFile}`);
  lines.push('仅操作远程/云端服务器文件，不修改本机文件；使用非交互密钥认证（BatchMode=yes）与严格主机密钥校验（StrictHostKeyChecking=yes）。');
  return lines.join('\n');
}

// --- Tool 2: ssh_download (Cloud -> Local Workspace) ---

async function writeDownloadedSftpFile(client, remoteFilePath, localDestAbs, { overwrite, signal, deadline, checkTarget }) {
  const parent = path.dirname(localDestAbs);
  const remoteHandle = await client.open(remoteFilePath, SSH_FXF_READ, deadline);
  let outHandle = null;
  const tempFile = overwrite ? path.join(parent, `.${path.basename(localDestAbs)}.${randomUUID()}.part`) : localDestAbs;
  let createdFresh = false;
  try {
    outHandle = await fs.open(tempFile, 'wx', 0o600);
    createdFresh = true;
    await checkTarget?.();
    let offset = 0;
    for (;;) {
      checkAbort(signal);
      const chunk = await client.read(remoteHandle, offset, SFTP_IO_CHUNK_BYTES, deadline);
      if (!chunk || chunk.length === 0) break;
      if (offset + chunk.length > MAX_SSH_DOWNLOAD_FILE_BYTES) {
        throw new HttpError(413, `远程文件超过单文件下载上限（100 MB）：${remoteFilePath}`);
      }
      await outHandle.write(chunk, 0, chunk.length, offset);
      offset += chunk.length;
    }
    await outHandle.sync();
    await outHandle.close();
    outHandle = null;
    await checkTarget?.();
    if (overwrite) {
      const existing = await existingLstat(localDestAbs);
      if (existing && !existing.isFile()) throw new HttpError(400, '本地目标已存在且不是普通文件。');
      for (let attempt = 0; ; attempt++) {
        try { await fs.rename(tempFile, localDestAbs); break; }
        catch (error) {
          if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 5) throw error;
          await new Promise(resolve => setTimeout(resolve, 30 * (attempt + 1)));
        }
      }
    }
    return offset;
  } catch (error) {
    await outHandle?.close().catch(() => {});
    if (createdFresh) await fs.unlink(tempFile).catch(e => { if (e.code !== 'ENOENT') throw e; });
    if (error?.code === 'EEXIST') throw new HttpError(409, '本地目标文件已存在；如需覆盖请设置 overwrite: true。');
    throw error;
  } finally {
    await client.closeHandle(remoteHandle, deadline);
  }
}

export async function planSshDownload(args, { workspace, approvalMode = 'ask', workspaceEditOnly = false, externalError = DEFAULT_WORKSPACE_EDIT_ONLY_DOWNLOAD_ERROR, sshAuthStatus = null } = {}) {
  const normalized = normalizeSshDownloadArgs(args);
  const restrictLocal = workspaceEditOnly === true;
  const resolvedExternalError = externalError || DEFAULT_WORKSPACE_EDIT_ONLY_DOWNLOAD_ERROR;
  const dst = await workspacePath(workspace, normalized.destination, {
    allowMissing: true,
    allowExternal: !restrictLocal,
    ...(restrictLocal ? { externalError: resolvedExternalError } : {}),
  });
  if (samePath(dst.root, dst.absolute)) {
    throw new HttpError(400, '不能把工作目录根路径作为下载目标，请指定子路径（例如 downloads/file.pdf）。');
  }
  const existing = await existingLstat(dst.absolute);
  if (existing && existing.isFile() && !normalized.overwrite) {
    throw new HttpError(409, '本地目标文件已存在；如需覆盖请设置 overwrite: true。');
  }
  let identity = null;
  if (normalized.identityFile) {
    identity = await workspacePath(workspace, expandLocalTilde(normalized.identityFile), { allowExternal: true });
    const idStat = await fs.stat(identity.absolute);
    if (!idStat.isFile()) throw new HttpError(400, 'identityFile 不是普通文件。');
  }
  const sshAuthPrompt = buildSshAuthPrompt(normalized, { supportsSudoPassword: false, sshAuthStatus });
  const access = {
    allowExternal: !restrictLocal && (approvalMode === 'full' || dst.external),
    expectedPath: dst.absolute,
    mustBeNew: !normalized.overwrite,
    ...(identity ? { allowIdentityExternal: approvalMode === 'full' || identity.external, expectedIdentity: identity.absolute } : {}),
    ...(restrictLocal ? { workspaceEditOnly: true, externalError: resolvedExternalError } : {}),
  };
  if (approvalMode === 'full' && !sshAuthPrompt.needsSshPassword) {
    return {
      requiresApproval: false,
      reason: restrictLocal
        ? '完全访问权限允许通过 SSH/SFTP 将云端文件下载到当前本地工作目录内。'
        : '完全访问权限允许通过 SSH/SFTP 下载远程文件。',
      access,
      sshAuthPrompt,
    };
  }
  if (sshAuthPrompt.needsSshPassword) {
    return {
      requiresApproval: true,
      reason: '需要输入云端服务器 SSH 登录密码或私钥口令后才能继续下载（免密可留空批准）。',
      access,
      sshAuthPrompt,
    };
  }
  return {
    requiresApproval: true,
    reason: dst.external
      ? '将从远程 SSH 服务器下载文件到本地工作目录之外，需要批准。'
      : '将通过 SSH/SFTP 从远程服务器下载文件到本地工作目录，需要批准。',
    access,
    sshAuthPrompt,
  };
}

export async function executeSshDownload(args, {
  workspace,
  signal,
  access = {},
  workspaceEditOnly = false,
  fileChanges = null,
  externalError,
  terminate = null,
  run = spawn,
  executable = null,
  sshCredentials = null,
} = {}) {
  checkAbort(signal);
  const normalized = normalizeSshDownloadArgs(args);
  const restrictLocal = workspaceEditOnly === true || access.workspaceEditOnly === true;
  const localAccess = restrictLocal
    ? { allowMissing: true, allowExternal: false, externalError: access.externalError || externalError || DEFAULT_WORKSPACE_EDIT_ONLY_DOWNLOAD_ERROR }
    : { allowMissing: true, allowExternal: access.allowExternal === true };
  const dst = await workspacePath(workspace, normalized.destination, {
    ...localAccess,
    ...(access.expectedPath ? { expectedPath: access.expectedPath } : {}),
  });
  if (samePath(dst.root, dst.absolute)) {
    throw new HttpError(400, '不能把工作目录根路径作为下载目标，请指定子路径（例如 downloads/file.pdf）。');
  }
  const overwrite = normalized.overwrite && access.mustBeNew !== true;
  const identityAbsolute = await resolveIdentityAbsolute(normalized.identityFile, workspace, access);
  const deadline = Date.now() + normalized.timeoutMs;
  const client = await openSftpSession(normalized, identityAbsolute, { signal, terminate, run, executable, sshCredentials });

  try {
    await client.init(deadline);
    const { resolved: remoteTarget } = await resolveRemotePathLexical(client, normalized.remotePath, deadline);
    const remoteStat = await client.stat(remoteTarget, deadline);
    const remoteKind = classifySftpEntry(remoteStat);

    if (remoteKind !== 'directory') {
      if (remoteKind !== 'file' && remoteKind !== 'unknown') {
        throw new HttpError(400, `远程路径既不是普通文件也不是文件夹：${remoteTarget}`);
      }
      if (Number.isFinite(remoteStat.size) && remoteStat.size > MAX_SSH_DOWNLOAD_FILE_BYTES) {
        throw new HttpError(413, '远程文件超过单文件下载上限（100 MB）。');
      }
      const existing = await existingLstat(dst.absolute);
      if (existing && !existing.isFile()) throw new HttpError(400, '本地目标已存在且不是普通文件。');
      if (existing && !overwrite) throw new HttpError(409, '本地目标文件已存在；如需覆盖请设置 overwrite: true。');
      await fs.mkdir(path.dirname(dst.absolute), { recursive: true });
      const checkedDst = await workspacePath(workspace, normalized.destination, { ...localAccess, expectedPath: dst.absolute });
      const changeToken = fileChanges ? await fileChanges.before(checkedDst.absolute, { tool: 'ssh_download', relative: checkedDst.relative }) : null;
      const bytes = await writeDownloadedSftpFile(client, remoteTarget, checkedDst.absolute, {
        overwrite,
        signal,
        deadline,
        checkTarget: () => workspacePath(workspace, normalized.destination, { ...localAccess, expectedPath: checkedDst.absolute }),
      });
      if (changeToken) await fileChanges.after(changeToken);
      return {
        downloaded: true,
        protocol: 'sftp',
        kind: 'file',
        host: normalized.host,
        ...(normalized.user ? { user: normalized.user } : {}),
        port: normalized.port,
        remotePath: remoteTarget,
        path: checkedDst.relative,
        files: 1,
        bytes,
      };
    }

    // Recursive remote directory download (pre-scan before mutating local workspace).
    const existingRoot = await existingLstat(dst.absolute);
    if (existingRoot && !existingRoot.isDirectory()) throw new HttpError(400, '本地目标已存在且不是文件夹。');

    const dirs = [];
    const files = [];
    const skippedSymlinks = [];
    let totalBytes = 0;
    const seenDirs = new Set([remoteTarget]);
    const queue = [{ remote: remoteTarget, rel: '' }];

    while (queue.length) {
      checkAbort(signal);
      const current = queue.shift();
      const handle = await client.opendir(current.remote, deadline);
      const rawChildren = [];
      try {
        for (;;) {
          checkAbort(signal);
          const batch = await client.readdir(handle, deadline);
          if (!batch) break;
          for (const item of batch) {
            if (!item.filename || item.filename === '.' || item.filename === '..') continue;
            rawChildren.push(item);
          }
        }
      } finally {
        await client.closeHandle(handle, deadline);
      }
      rawChildren.sort((a, b) => a.filename.localeCompare(b.filename));
      for (const item of rawChildren) {
        if (item.filename.includes('/') || item.filename.includes('\\') || item.filename === '.' || item.filename === '..') continue;
        const childRemote = joinRemotePath(current.remote, item.filename);
        const childRel = current.rel ? `${current.rel}/${item.filename}` : item.filename;
        let attrs = item.attrs;
        let kind = classifySftpEntry(attrs, item.longname);
        if (kind === 'unknown') {
          attrs = await client.lstat(childRemote, deadline);
          kind = classifySftpEntry(attrs, item.longname);
        }
        if (kind === 'symlink') { skippedSymlinks.push(childRel); continue; }
        if (kind === 'directory') {
          if (!seenDirs.has(childRemote)) {
            seenDirs.add(childRemote);
            dirs.push(childRel);
            queue.push({ remote: childRemote, rel: childRel });
          }
        } else if (kind === 'file') {
          if (files.length >= MAX_SSH_DOWNLOAD_FILES) {
            throw new HttpError(413, `远程目录文件数量超过单次下载上限（${MAX_SSH_DOWNLOAD_FILES} 个），请改下载子目录。`);
          }
          const size = Number.isFinite(attrs?.size) ? attrs.size : 0;
          if (size > MAX_SSH_DOWNLOAD_FILE_BYTES) {
            throw new HttpError(413, `远程文件「${childRel}」超过单文件下载上限（100 MB）。`);
          }
          if (totalBytes + size > MAX_SSH_DOWNLOAD_TOTAL_BYTES) {
            throw new HttpError(413, '远程目录总大小超过单次下载上限（250 MB），请改下载子目录。');
          }
          totalBytes += size;
          files.push({ remote: childRemote, rel: childRel });
        }
      }
    }

    for (const rel of dirs) {
      const dirTarget = await workspacePath(workspace, path.join(dst.absolute, rel), localAccess);
      const stat = await existingLstat(dirTarget.absolute);
      if (stat && !stat.isDirectory()) throw new HttpError(400, `本地目标子路径已存在且不是文件夹：${dirTarget.relative}`);
    }
    for (const file of files) {
      const fileTarget = await workspacePath(workspace, path.join(dst.absolute, file.rel), localAccess);
      const stat = await existingLstat(fileTarget.absolute);
      if (stat && !stat.isFile()) throw new HttpError(400, `本地目标子路径已存在且不是普通文件：${fileTarget.relative}`);
      if (stat && !overwrite) throw new HttpError(409, `本地目标文件已存在：${fileTarget.relative}；如需覆盖请设置 overwrite: true。`);
    }

    await fs.mkdir(dst.absolute, { recursive: true });
    await workspacePath(workspace, normalized.destination, { ...localAccess, allowMissing: false, expectedPath: dst.absolute });
    for (const rel of dirs) {
      checkAbort(signal);
      const dirTarget = await workspacePath(workspace, path.join(dst.absolute, rel), localAccess);
      await fs.mkdir(dirTarget.absolute, { recursive: true });
      await workspacePath(workspace, path.join(dst.absolute, rel), { ...localAccess, allowMissing: false, expectedPath: dirTarget.absolute });
    }
    let downloadedBytes = 0;
    for (const file of files) {
      checkAbort(signal);
      const fileTarget = await workspacePath(workspace, path.join(dst.absolute, file.rel), localAccess);
      downloadedBytes += await writeDownloadedSftpFile(client, file.remote, fileTarget.absolute, {
        overwrite,
        signal,
        deadline,
        checkTarget: () => workspacePath(workspace, path.join(dst.absolute, file.rel), { ...localAccess, expectedPath: fileTarget.absolute }),
      });
    }
    return {
      downloaded: true,
      protocol: 'sftp',
      kind: 'directory',
      host: normalized.host,
      ...(normalized.user ? { user: normalized.user } : {}),
      port: normalized.port,
      remotePath: remoteTarget,
      path: dst.relative,
      files: files.length,
      directories: dirs.length,
      bytes: downloadedBytes,
      ...(skippedSymlinks.length ? { skippedSymlinks } : {}),
    };
  } catch (error) {
    if (error instanceof SshCloudTimeoutError) {
      throw new HttpError(504, `SSH/SFTP 下载超时（超过 ${Math.round(normalized.timeoutMs / 1000)} 秒）。`);
    }
    if (error instanceof SftpStatusError) {
      throw mapSftpStatusToHttp(error, normalized.remotePath, '下载远程路径');
    }
    throw error;
  } finally {
    await client.close();
  }
}

export function sshDownloadApprovalSummary(args, plan = {}) {
  const access = plan.access ?? plan;
  let serverLabel = `${args.user ? `${args.user}@` : ''}${args.host ?? ''}`;
  let port = args.port ?? 22;
  try {
    const normalized = normalizeSshDownloadArgs(args);
    serverLabel = `${normalized.user ? `${normalized.user}@` : ''}${normalized.displayHost}`;
    port = normalized.port;
  } catch { /* fallback above */ }
  const dst = access.expectedPath ?? args.destination ?? '';
  const lines = [
    '将通过 SSH/SFTP 从云端/远程服务器下载到本地：',
    `来源：${serverLabel}:${args.remotePath ?? ''}（端口 ${port}）`,
    `保存到：${dst}`,
    args.overwrite === true && !access.mustBeNew ? '允许覆盖本地已有同名文件。' : '不覆盖本地已有同名文件。',
  ];
  if (access.expectedIdentity || args.identityFile) lines.push(`私钥：${access.expectedIdentity ?? args.identityFile}`);
  return lines.join('\n');
}

// --- Tool 3: ssh_run_command (Remote Server Execution Only) ---

export async function planSshRunCommand(args, { workspace, approvalMode = 'ask', workspaceEditOnly = false, hostGuardOptions = {}, sshAuthStatus = null } = {}) {
  const normalized = normalizeSshRunCommandArgs(args);
  await assertRemoteHostNotLocal(normalized.host, { workspaceEditOnly, ...hostGuardOptions });
  let identity = null;
  if (normalized.identityFile) {
    identity = await workspacePath(workspace, expandLocalTilde(normalized.identityFile), { allowExternal: true });
    const idStat = await fs.stat(identity.absolute);
    if (!idStat.isFile()) throw new HttpError(400, 'identityFile 不是普通文件。');
  }
  const sshAuthPrompt = buildSshAuthPrompt(normalized, {
    supportsSudoPassword: true,
    command: normalized.command,
    forceSudo: normalized.sudo,
    sshAuthStatus,
  });
  const access = {
    allowExternal: false,
    ...(identity ? { allowIdentityExternal: approvalMode === 'full' || identity.external, expectedIdentity: identity.absolute } : {}),
    ...(workspaceEditOnly ? { workspaceEditOnly: true } : {}),
  };
  if (approvalMode === 'full' && !sshAuthPrompt.needsSshPassword && !sshAuthPrompt.needsSudoPassword) {
    return { requiresApproval: false, reason: '完全访问权限允许在远程/云端 SSH 服务器上执行命令（不执行本机命令）。', access, sshAuthPrompt };
  }
  if (sshAuthPrompt.needsSshPassword && sshAuthPrompt.needsSudoPassword) {
    return {
      requiresApproval: true,
      reason: '需要输入云端服务器 SSH 登录密码与 sudo 提权密码后才能执行（免密项可留空直接批准）。',
      access,
      sshAuthPrompt,
    };
  }
  if (sshAuthPrompt.needsSudoPassword) {
    return {
      requiresApproval: true,
      reason: '该云端命令需要 sudo 提权：请在审批卡片中输入 sudo 密码（若远端已配置免密 NOPASSWD 可留空直接批准）。',
      access,
      sshAuthPrompt,
    };
  }
  if (sshAuthPrompt.needsSshPassword) {
    return {
      requiresApproval: true,
      reason: '需要输入云端服务器 SSH 登录密码或私钥口令后才能执行远程命令（免密可留空批准）。',
      access,
      sshAuthPrompt,
    };
  }
  return {
    requiresApproval: true,
    reason: '将在远程/云端 SSH 服务器上执行命令（不修改本机文件），执行前需要批准。',
    access,
    sshAuthPrompt,
  };
}

export async function executeSshRunCommand(args, {
  workspace,
  signal,
  access = {},
  workspaceEditOnly = false,
  terminate = null,
  run = spawn,
  executable = null,
  hostGuardOptions = {},
  sshCredentials = null,
} = {}) {
  checkAbort(signal);
  const normalized = normalizeSshRunCommandArgs(args);
  const enforceNoLoopback = workspaceEditOnly === true || access.workspaceEditOnly === true;
  if (enforceNoLoopback) {
    await assertRemoteHostNotLocal(normalized.host, {
      workspaceEditOnly: true,
      skipSshConfig: run !== spawn,
      ...hostGuardOptions,
    });
  }
  const identityAbsolute = await resolveIdentityAbsolute(normalized.identityFile, workspace, access);
  const bin = executable ?? await resolveSshExecutable();
  const sshPassword = typeof sshCredentials?.sshPassword === 'string' ? sshCredentials.sshPassword : '';
  const sudoPassword = typeof sshCredentials?.sudoPassword === 'string' ? sshCredentials.sudoPassword : '';
  const hasSshPassword = sshPassword.length > 0;
  const hasSudoPassword = sudoPassword.length > 0;
  const secrets = [sshPassword, sudoPassword].filter(Boolean);

  const { remoteCommand, stdinPayload, usedSudo } = buildRemoteSudoCommand(normalized.command, {
    forceSudo: normalized.sudo,
    sudoPassword,
  });
  const sshArgs = applySshPasswordFlags(
    buildSshRunCommandArgs({ ...normalized, command: remoteCommand }, identityAbsolute),
    hasSshPassword,
  );
  const askpass = hasSshPassword ? await createSshAskpassSession(sshPassword) : null;

  let child;
  try {
    child = run(bin, sshArgs, {
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: [stdinPayload !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      ...(askpass ? { env: { ...process.env, ...askpass.env } } : {}),
    });
  } catch (error) {
    await askpass?.cleanup?.();
    if (error?.code === 'ENOENT') throw new HttpError(501, '当前系统未找到 ssh 命令（Windows 请确保已安装 OpenSSH 客户端）。');
    throw error;
  }

  if (stdinPayload !== null) {
    child.stdin?.on('error', () => {
      // Ignore EPIPE when ssh closes early (e.g. connection refused or NOPASSWD).
    });
    try {
      child.stdin?.end(Buffer.from(stdinPayload, 'utf8'));
    } catch {
      // Ignore synchronous stream errors; exit status reports real failure.
    }
  }

  let stdout = '';
  let stderr = '';
  let bytes = 0;
  let timedOut = false;
  let truncated = false;
  let stopping;
  const stop = () => {
    stopping ??= terminate ? Promise.resolve(terminate(child)) : Promise.resolve().then(() => { try { child.kill(); } catch { /* ignore */ } });
    return stopping;
  };
  const onAbort = () => { void stop(); };
  const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
  const capture = (chunk, stream) => {
    const remaining = Math.max(0, MAX_SSH_COMMAND_OUTPUT_BYTES - bytes);
    const accepted = remaining > 0 ? decoders[stream].write(chunk.subarray(0, remaining)) : '';
    if (stream === 'stdout') stdout += accepted; else stderr += accepted;
    bytes += chunk.length;
    if (bytes > MAX_SSH_COMMAND_OUTPUT_BYTES) { truncated = true; void stop(); }
  };
  child.stdout?.on('data', chunk => capture(chunk, 'stdout'));
  child.stderr?.on('data', chunk => capture(chunk, 'stderr'));
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => { timedOut = true; void stop(); }, normalized.timeoutMs);
  timer.unref?.();

  try {
    const result = await waitForChildExit(child);
    if (stopping) await stopping;
    checkAbort(signal);
    if (!truncated) { stdout += decoders.stdout.end(); stderr += decoders.stderr.end(); }
    if (stdout.charCodeAt(0) === 0xfeff) stdout = stdout.slice(1);
    if (stderr.charCodeAt(0) === 0xfeff) stderr = stderr.slice(1);
    stdout = redactSshSecrets(stdout, secrets);
    stderr = redactSshSecrets(stderr, secrets);

    if (!timedOut && result.exitCode === 255 && /Host key verification failed|No .* host key is known|REMOTE HOST IDENTIFICATION HAS CHANGED|Permission denied|Connection refused|Connection timed out|Operation timed out|Could not resolve hostname/i.test(stderr)) {
      const mapped = mapSshScanFailure(stderr, result.exitCode, { hasSshPassword }).replaceAll('ssh_scan_files', 'ssh_run_command');
      const err = new HttpError(502, redactSshSecrets(mapped, secrets));
      if (detectSshAuthFailure(stderr, result.exitCode)) err.sshAuthFailed = true;
      throw err;
    }

    const sudoPasswordIncorrect = !timedOut && detectSudoPasswordIncorrect(stderr, result.exitCode);
    const sudoPasswordNeeded = !timedOut && !hasSudoPassword && detectSudoPasswordRequired(stderr, result.exitCode);
    const sudoHint = sudoPasswordIncorrect
      ? '远端 sudo 密码不正确。如需重试，请重新调用 ssh_run_command（设置 sudo: true）由用户在审批卡片的密码框中重新输入。'
      : sudoPasswordNeeded
        ? '远端 sudo 需要密码：请重新调用 ssh_run_command 并设置 sudo: true，由用户在审批卡片的密码框中安全输入 sudo 密码（切勿让用户在聊天消息中发送明文密码）。'
        : '';

    return {
      host: normalized.host,
      ...(normalized.user ? { user: normalized.user } : {}),
      port: normalized.port,
      command: normalized.command,
      exitCode: result.exitCode,
      signal: result.signal,
      stdout,
      stderr,
      truncated,
      timedOut,
      ...(usedSudo ? { usedSudo: true } : {}),
      ...(hasSshPassword ? { usedSshPassword: true } : {}),
      ...(sudoPasswordIncorrect ? { sudoAuthFailed: true } : {}),
      ...(sudoHint ? { sudoHint } : {}),
    };
  } catch (error) {
    if (error?.code === 'ENOENT') throw new HttpError(501, '当前系统未找到 ssh 命令（Windows 请确保已安装 OpenSSH 客户端）。');
    if (error instanceof HttpError) {
      error.message = redactSshSecrets(error.message, secrets);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    if (signal?.aborted) await stop();
    await askpass?.cleanup?.();
  }
}

export function sshRunCommandApprovalSummary(args, plan = {}) {
  const access = plan.access ?? plan;
  let serverLabel = `${args.user ? `${args.user}@` : ''}${args.host ?? ''}`;
  let port = args.port ?? 22;
  try {
    const normalized = normalizeSshRunCommandArgs(args);
    serverLabel = `${normalized.user ? `${normalized.user}@` : ''}${normalized.displayHost}`;
    port = normalized.port;
  } catch { /* fallback above */ }
  const lines = [
    `将在云端/远程 SSH 服务器执行命令（仅在远端执行，不修改本机文件）：`,
    `服务器：${serverLabel}（端口 ${port}）`,
    `命令：${args.sudo === true ? '[sudo] ' : ''}${args.command ?? ''}`,
  ];
  if (access.expectedIdentity || args.identityFile) lines.push(`私钥：${access.expectedIdentity ?? args.identityFile}`);
  if (args.sudo === true || plan.sshAuthPrompt?.usesSudo) {
    lines.push('支持在审批卡片中安全输入 sudo 提权密码（不进入对话历史，可选本次会话临时记住）。');
  }
  lines.push('强制禁用本地命令与端口转发（PermitLocalCommand=no、ClearAllForwardings=yes、StrictHostKeyChecking=yes）；支持免密密钥或审批卡片安全输入 SSH 登录密码。');
  return lines.join('\n');
}
