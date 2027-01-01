import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { constants as fsConstants, createReadStream, promises as fs } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  buildSshAuthPrompt,
  createSshAskpassSession,
  detectSshAuthFailure,
  redactSshSecrets,
} from './ssh-auth.mjs';
import { assertRemoteHostNotLocal } from './ssh-cloud.mjs';
import { abortError, boundedString, checkAbort, HttpError, inside, isObject, requireObject, samePath, waitForChildExit, workspacePath } from './util.mjs';

export const MAX_COPY_FILES = 1_000;
export const MAX_COPY_FILE_BYTES = 100 * 1024 * 1024;
export const MAX_COPY_TOTAL_BYTES = 250 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
export const MIN_TRANSFER_TIMEOUT_MS = 1_000;
export const MAX_TRANSFER_TIMEOUT_MS = 300_000;
export const DEFAULT_UPLOAD_TIMEOUT_MS = 120_000;
export const DEFAULT_SCP_TIMEOUT_MS = 120_000;

const MAX_RESPONSE_PREVIEW_BYTES = 16 * 1024;
const MAX_SCP_OUTPUT_BYTES = 32 * 1024;
const MAX_HEADER_COUNT = 32;
const MAX_FIELD_COUNT = 32;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'expect', 'te', 'trailer', 'upgrade']);
const FIELD_NAME_RE = /^[A-Za-z0-9_.\[\]-]{1,128}$/;
const HOSTNAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;
const USERNAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const NO_HARD_LINK = new Set(['EISDIR', 'ENOTSUP', 'EPERM', 'EACCES', 'EXDEV', 'ENOSYS', 'EINVAL', 'UNKNOWN']);
const COPY_BUFFER_BYTES = 1024 * 1024;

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

function sameFile(left, right) {
  return left.dev === right.dev && (left.ino || right.ino ? left.ino === right.ino : left.size === right.size && left.mtimeMs === right.mtimeMs);
}

async function existingLstat(filename) {
  try { return await fs.lstat(filename); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function redactSecrets(text, secrets) {
  let output = String(text ?? '');
  for (const secret of secrets) {
    if (secret && secret.length >= 6) output = output.split(secret).join('[已隐藏]');
  }
  return output;
}

function sanitizeDisplayUrl(raw) {
  if (typeof raw !== 'string') return raw;
  try {
    const url = new URL(raw.trim());
    if (url.username || url.password) {
      url.username = '[已隐藏]';
      url.password = '';
      return url.href;
    }
    return raw;
  } catch {
    return raw;
  }
}

/** Mask secret header values before storing tool arguments or showing approvals in the UI. */
export function redactUploadArgsForDisplay(name, args) {
  if (name !== 'upload_file' || !isObject(args)) return args;
  const copy = { ...args };
  if (typeof copy.url === 'string') copy.url = sanitizeDisplayUrl(copy.url);
  if (isObject(copy.headers)) {
    copy.headers = Object.fromEntries(Object.keys(copy.headers).map(key => [key, '[已隐藏]']));
  } else if (copy.headers !== undefined) {
    copy.headers = '[已隐藏]';
  }
  return copy;
}

export function normalizeCopyArgs(args) {
  requireObject(args);
  const source = boundedString(args.source, '源路径', { max: 4_096 });
  const destination = boundedString(args.destination, '工作区目标路径', { max: 4_096 });
  if (args.overwrite !== undefined && typeof args.overwrite !== 'boolean') {
    throw new HttpError(400, 'overwrite 必须是布尔值。');
  }
  return { source, destination, overwrite: args.overwrite === true };
}

function normalizeUploadUrl(value) {
  boundedString(value, '上传地址', { max: 8_192 });
  const input = value.trim();
  if (/[\u0000-\u0020\u007f]/.test(input)) throw new HttpError(400, '上传地址不能包含空白或控制字符。');
  let url;
  try { url = new URL(input); } catch { throw new HttpError(400, '请提供完整的 HTTP 或 HTTPS 上传地址。'); }
  const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(input)?.[1] ?? '';
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password || authority.includes('@')) {
    throw new HttpError(400, 'upload_file 仅支持 HTTP/HTTPS 地址，且地址中不能包含账号或密码；认证信息请通过 headers 传入。');
  }
  if (url.port === '0') throw new HttpError(400, '上传地址端口不正确。');
  url.hash = '';
  return url.href;
}

function normalizeUploadHeaders(headers, format) {
  if (headers === undefined) return { entries: [], headerNames: [], secrets: [] };
  if (!isObject(headers)) throw new HttpError(400, 'headers 必须是键值对对象。');
  const keys = Object.keys(headers);
  if (keys.length > MAX_HEADER_COUNT) throw new HttpError(400, `headers 最多允许 ${MAX_HEADER_COUNT} 项。`);
  const entries = [];
  const headerNames = [];
  const secrets = [];
  const seenLower = new Set();
  for (const rawName of keys) {
    const name = rawName.trim();
    const lower = name.toLowerCase();
    if (!name || !HEADER_NAME_RE.test(name)) throw new HttpError(400, `请求头名称不合法：${rawName.slice(0, 64)}`);
    if (seenLower.has(lower)) throw new HttpError(400, `存在重复的请求头：${name}`);
    if (FORBIDDEN_HEADERS.has(lower)) throw new HttpError(400, `不允许自定义请求头：${name}`);
    if (format === 'multipart' && lower === 'content-type') {
      throw new HttpError(400, 'multipart 上传会自动生成 Content-Type boundary，请勿在 headers 中手动指定 Content-Type；单个文件的类型请用 contentType 参数。');
    }
    const value = headers[rawName];
    if (typeof value !== 'string' || value.length > 4_096 || /[\r\n\0]/.test(value)) {
      throw new HttpError(400, `请求头 ${name} 的值必须是单行文本（不含换行或空字符，且不超过 4096 字符）。`);
    }
    seenLower.add(lower);
    entries.push([name, value]);
    headerNames.push(name);
    const trimmed = value.trim();
    if (trimmed) secrets.push(trimmed);
  }
  return { entries, headerNames, secrets };
}

function normalizeUploadFields(fields) {
  if (fields === undefined) return [];
  if (!isObject(fields)) throw new HttpError(400, 'fields 必须是键值对对象。');
  const keys = Object.keys(fields);
  if (keys.length > MAX_FIELD_COUNT) throw new HttpError(400, `fields 最多允许 ${MAX_FIELD_COUNT} 项。`);
  const entries = [];
  for (const key of keys) {
    if (!FIELD_NAME_RE.test(key)) throw new HttpError(400, `表单字段名不合法：${key.slice(0, 64)}`);
    const value = fields[key];
    if (typeof value !== 'string' || value.length > 8_192 || value.includes('\0')) {
      throw new HttpError(400, `表单字段 ${key} 的值必须是文本且不超过 8192 字符。`);
    }
    entries.push([key, value]);
  }
  return entries;
}

function sanitizeUploadFileName(raw, fallbackPath) {
  const candidate = raw !== undefined ? raw : path.basename(fallbackPath);
  if (typeof candidate !== 'string' || !candidate.trim() || candidate.length > 255 || /[\r\n\0]/.test(candidate)) {
    throw new HttpError(400, 'fileName 必须是非空单行文件名，且不超过 255 个字符。');
  }
  const base = path.basename(candidate.trim().replaceAll('\\', '/'));
  if (!base || base === '.' || base === '..') throw new HttpError(400, 'fileName 不能是空路径或目录占位符。');
  return base;
}

export function normalizeUploadArgs(args) {
  requireObject(args);
  const url = normalizeUploadUrl(args.url);
  const sourcePath = boundedString(args.path, '上传文件路径', { max: 4_096 });
  const method = args.method === undefined ? 'POST' : String(args.method).trim().toUpperCase();
  if (method !== 'POST' && method !== 'PUT') throw new HttpError(400, 'method 仅支持 POST 或 PUT。');
  const format = args.format === undefined ? 'multipart' : String(args.format).trim().toLowerCase();
  if (format !== 'multipart' && format !== 'raw') throw new HttpError(400, 'format 仅支持 multipart 或 raw。');
  const fieldName = args.fieldName === undefined ? 'file' : String(args.fieldName);
  if (!FIELD_NAME_RE.test(fieldName)) throw new HttpError(400, 'fieldName 仅支持字母、数字及 _ . [ ] -，长度 1–128。');
  if (args.contentType !== undefined) {
    if (typeof args.contentType !== 'string' || !args.contentType.trim() || args.contentType.length > 200 || /[\r\n\0]/.test(args.contentType)) {
      throw new HttpError(400, 'contentType 必须是单行 MIME 类型文本。');
    }
  }
  const contentType = args.contentType?.trim() || 'application/octet-stream';
  const fileName = sanitizeUploadFileName(args.fileName, sourcePath);
  const { entries: headers, headerNames, secrets } = normalizeUploadHeaders(args.headers, format);
  if (format === 'raw' && args.fields !== undefined) {
    throw new HttpError(400, 'raw 上传不支持 fields 参数，请改用 multipart。');
  }
  const fields = normalizeUploadFields(args.fields);
  let timeoutMs = DEFAULT_UPLOAD_TIMEOUT_MS;
  if (args.timeoutMs !== undefined) {
    const parsed = integerArg(args.timeoutMs);
    if (parsed === null) throw new HttpError(400, '上传时限必须是整数毫秒。');
    timeoutMs = clampInt(parsed, MIN_TRANSFER_TIMEOUT_MS, MAX_TRANSFER_TIMEOUT_MS);
  }
  return { url, path: sourcePath, method, format, fieldName, fileName, contentType, headers, headerNames, headerSecrets: secrets, fields, timeoutMs };
}

export function normalizeScpUploadArgs(args) {
  requireObject(args);
  const source = boundedString(args.source, '源路径', { max: 4_096 });
  const rawHost = boundedString(args.host, '服务器地址', { max: 253 }).trim();
  if (CONTROL_CHARS_RE.test(rawHost) || /\s/.test(rawHost) || rawHost.startsWith('-')) {
    throw new HttpError(400, 'host 格式不合法。');
  }
  let host = rawHost;
  let hostForTarget = rawHost;
  const bracketed = /^\[([^\]]+)\]$/.exec(rawHost);
  if (bracketed) {
    if (!net.isIPv6(bracketed[1])) throw new HttpError(400, 'IPv6 服务器地址格式不正确。');
    host = bracketed[1];
    hostForTarget = `[${host}]`;
  } else if (net.isIPv6(rawHost)) {
    host = rawHost;
    hostForTarget = `[${host}]`;
  } else {
    if (rawHost.includes(':') || !HOSTNAME_RE.test(rawHost)) {
      throw new HttpError(400, 'host 必须是有效的域名、IPv4 或 IPv6 地址。');
    }
    host = rawHost;
    hostForTarget = rawHost;
  }

  let user = '';
  if (args.user !== undefined && args.user !== '') {
    user = boundedString(args.user, 'SSH 用户名', { max: 64 }).trim();
    if (CONTROL_CHARS_RE.test(user) || user.startsWith('-') || !USERNAME_RE.test(user)) {
      throw new HttpError(400, 'user 用户名格式不合法。');
    }
  }
  if (!user && /^[A-Za-z]$/.test(host)) {
    throw new HttpError(400, '单字母 host 在未指定 user 时易与 Windows 盘符冲突，请填写完整主机名/IP 或提供 user。');
  }

  const remotePath = boundedString(args.remotePath, '远程路径', { max: 1_024 }).trim();
  if (CONTROL_CHARS_RE.test(remotePath) || remotePath.startsWith('-')) {
    throw new HttpError(400, 'remotePath 不能包含控制字符或以 - 开头。');
  }

  let port = 22;
  if (args.port !== undefined) {
    const parsed = integerArg(args.port);
    if (parsed === null || parsed < 1 || parsed > 65535) throw new HttpError(400, 'port 必须是 1 到 65535 之间的整数。');
    port = parsed;
  }

  let identityFile = '';
  if (args.identityFile !== undefined && args.identityFile !== '') {
    identityFile = boundedString(args.identityFile, 'SSH 私钥路径', { max: 4_096 });
  }

  let timeoutMs = DEFAULT_SCP_TIMEOUT_MS;
  if (args.timeoutMs !== undefined) {
    const parsed = integerArg(args.timeoutMs);
    if (parsed === null) throw new HttpError(400, 'SCP 上传时限必须是整数毫秒。');
    timeoutMs = clampInt(parsed, MIN_TRANSFER_TIMEOUT_MS, MAX_TRANSFER_TIMEOUT_MS);
  }

  let passwordAuth = false;
  if (args.passwordAuth !== undefined) {
    if (typeof args.passwordAuth !== 'boolean') throw new HttpError(400, 'passwordAuth 必须是布尔值。');
    passwordAuth = args.passwordAuth;
  }

  const target = `${user ? `${user}@` : ''}${hostForTarget}:${remotePath}`;
  return { source, host, hostForTarget, user, port, remotePath, identityFile, passwordAuth, timeoutMs, target };
}

function encodeContentDispositionFilename(name) {
  const asciiFallback = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return asciiFallback === name
    ? `filename="${asciiFallback}"`
    : `filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

async function copyOpenedFileTo(input, destination, expectedSize, { overwrite = false, signal, checkTarget }) {
  const parent = path.dirname(destination);
  if (!overwrite) {
    let output;
    try { output = await fs.open(destination, 'wx', 0o600); }
    catch (error) {
      if (error.code === 'EEXIST') throw new HttpError(409, '目标文件已存在；如需覆盖请设置 overwrite: true。');
      throw error;
    }
    const created = await output.stat();
    try {
      await checkTarget?.();
      const named = await fs.lstat(destination);
      if (!named.isFile() || !sameFile(created, named)) throw new HttpError(409, '目标文件在创建期间发生变化，已停止复制。');
      const copied = await streamHandleCopy(input, output, expectedSize, signal);
      await output.sync();
      await output.close();
      output = null;
      return copied;
    } catch (error) {
      await output?.close().catch(() => {});
      const named = await fs.lstat(destination).catch(() => null);
      if (named?.isFile() && sameFile(created, named)) await fs.unlink(destination).catch(() => {});
      throw error;
    }
  }

  const temporary = path.join(parent, `.${path.basename(destination)}.${randomUUID()}.part`);
  let output;
  try {
    output = await fs.open(temporary, 'wx', 0o600);
    const copied = await streamHandleCopy(input, output, expectedSize, signal);
    await output.sync();
    await output.close();
    output = null;
    await checkTarget?.();
    const existing = await existingLstat(destination);
    if (existing && !existing.isFile()) throw new HttpError(400, '目标已存在且不是普通文件。');
    for (let attempt = 0; ; attempt++) {
      try { await fs.rename(temporary, destination); break; }
      catch (error) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 5) throw error;
        await new Promise(resolve => setTimeout(resolve, 30 * (attempt + 1)));
      }
    }
    return copied;
  } finally {
    await output?.close().catch(() => {});
    await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

async function streamHandleCopy(input, output, expectedSize, signal) {
  const buffer = Buffer.allocUnsafe(Math.min(COPY_BUFFER_BYTES, Math.max(4096, expectedSize || 4096)));
  let position = 0;
  for (;;) {
    checkAbort(signal);
    const { bytesRead } = await input.read(buffer, 0, buffer.length, position);
    if (!bytesRead) break;
    let offset = 0;
    while (offset < bytesRead) {
      checkAbort(signal);
      const { bytesWritten } = await output.write(buffer, offset, bytesRead - offset, position + offset);
      if (!Number.isSafeInteger(bytesWritten) || bytesWritten <= 0 || bytesWritten > bytesRead - offset) {
        throw new Error('复制文件写入不完整，已中止操作。');
      }
      offset += bytesWritten;
    }
    position += bytesRead;
    if (position > MAX_COPY_FILE_BYTES) throw new HttpError(413, '单个文件超过复制大小上限（100 MB）。');
  }
  return position;
}

async function collectDirectoryEntries(sourceRoot, signal) {
  const dirs = [];
  const files = [];
  const skippedSymlinks = [];
  let totalBytes = 0;
  const queue = [{ abs: sourceRoot, rel: '' }];
  while (queue.length) {
    checkAbort(signal);
    const current = queue.shift();
    const children = await fs.readdir(current.abs, { withFileTypes: true });
    children.sort((a, b) => a.name.localeCompare(b.name));
    for (const child of children) {
      checkAbort(signal);
      const childAbs = path.join(current.abs, child.name);
      const childRel = current.rel ? `${current.rel}/${child.name}` : child.name;
      const stat = await fs.lstat(childAbs);
      if (stat.isSymbolicLink()) {
        skippedSymlinks.push(childRel);
        continue;
      }
      if (stat.isDirectory()) {
        dirs.push(childRel);
        queue.push({ abs: childAbs, rel: childRel });
      } else if (stat.isFile()) {
        if (files.length >= MAX_COPY_FILES) {
          throw new HttpError(413, `目录文件数量超过单次复制上限（${MAX_COPY_FILES} 个）；请改用子目录或打包后再复制。`);
        }
        if (stat.size > MAX_COPY_FILE_BYTES) {
          throw new HttpError(413, `文件「${childRel}」超过单次复制单文件上限（100 MB）。`);
        }
        if (totalBytes + stat.size > MAX_COPY_TOTAL_BYTES) {
          throw new HttpError(413, '目录总大小超过单次复制上限（250 MB）；请改用子目录或打包后再复制。');
        }
        totalBytes += stat.size;
        files.push({ abs: childAbs, rel: childRel, size: stat.size, stat });
      }
    }
  }
  return { dirs, files, skippedSymlinks, totalBytes };
}

export async function planCopyToWorkspace(args, { workspace, approvalMode = 'ask', workspaceEditOnly = false, externalError } = {}) {
  const normalized = normalizeCopyArgs(args);
  const src = await workspacePath(workspace, normalized.source, { allowExternal: true });
  const srcStat = await fs.stat(src.absolute);
  if (!srcStat.isFile() && !srcStat.isDirectory()) throw new HttpError(400, '源路径既不是普通文件也不是文件夹。');
  const dst = await workspacePath(workspace, normalized.destination, { allowMissing: true, allowExternal: false, externalError });
  if (samePath(dst.root, dst.absolute)) throw new HttpError(400, '不能把工作目录根路径作为复制目标，请指定子路径（例如 imported/folder）。');
  if (srcStat.isDirectory() && inside(src.absolute, dst.absolute)) {
    throw new HttpError(400, '不能将文件夹复制到它自身或子目录中。');
  }
  const existing = await existingLstat(dst.absolute);
  if (srcStat.isFile()) {
    if (existing && !existing.isFile()) throw new HttpError(400, '目标已存在且不是普通文件。');
    if (existing && !normalized.overwrite) throw new HttpError(409, '目标文件已存在；如需覆盖请设置 overwrite: true。');
    if (srcStat.size > MAX_COPY_FILE_BYTES) throw new HttpError(413, '源文件超过单次复制单文件上限（100 MB）。');
  } else {
    if (existing && !existing.isDirectory()) throw new HttpError(400, '目标已存在且不是文件夹。');
  }
  const access = {
    allowExternal: false,
    allowSourceExternal: approvalMode === 'full' || src.external,
    expectedSource: src.absolute,
    expectedPath: dst.absolute,
    sourceKind: srcStat.isDirectory() ? 'directory' : 'file',
    mustBeNew: !normalized.overwrite,
    ...(workspaceEditOnly ? { workspaceEditOnly: true, externalError } : {}),
  };
  if (approvalMode === 'full') {
    return { requiresApproval: false, reason: '完全访问权限允许将源路径只读复制到当前工作目录内。', access };
  }
  if (src.external) {
    return { requiresApproval: true, reason: '将只读读取工作目录之外的源路径并复制到当前工作目录内，需要批准。', access };
  }
  if (approvalMode === 'smart' && !existing) {
    return { requiresApproval: false, reason: '帮我批准允许在工作目录内新建复制副本。', access };
  }
  return {
    requiresApproval: true,
    reason: existing && normalized.overwrite ? '复制将覆盖工作目录内已有内容，需要批准。' : '复制文件到工作目录需要批准。',
    access,
  };
}

export async function executeCopyToWorkspace(args, { workspace, signal, access = {}, fileChanges = null, externalError } = {}) {
  checkAbort(signal);
  const normalized = normalizeCopyArgs(args);
  const allowSourceExternal = access.allowSourceExternal !== undefined
    ? access.allowSourceExternal === true
    : access.allowExternal !== false;
  const src = await workspacePath(workspace, normalized.source, {
    allowExternal: allowSourceExternal,
    ...(access.expectedSource ? { expectedPath: access.expectedSource } : {}),
  });
  const srcStat = await fs.stat(src.absolute);
  if (!srcStat.isFile() && !srcStat.isDirectory()) throw new HttpError(400, '源路径既不是普通文件也不是文件夹。');

  // Destination is ALWAYS strictly confined to the session workspace, regardless of workspaceEditOnly.
  const dst = await workspacePath(workspace, normalized.destination, {
    allowMissing: true,
    allowExternal: false,
    externalError,
    ...(access.expectedPath ? { expectedPath: access.expectedPath } : {}),
  });
  if (samePath(dst.root, dst.absolute)) throw new HttpError(400, '不能把工作目录根路径作为复制目标，请指定子路径（例如 imported/folder）。');
  if (srcStat.isDirectory() && inside(src.absolute, dst.absolute)) {
    throw new HttpError(400, '不能将文件夹复制到它自身或子目录中。');
  }
  const overwrite = normalized.overwrite && access.mustBeNew !== true;

  if (srcStat.isFile()) {
    if (srcStat.size > MAX_COPY_FILE_BYTES) throw new HttpError(413, '源文件超过单次复制单文件上限（100 MB）。');
    const existing = await existingLstat(dst.absolute);
    if (existing && !existing.isFile()) throw new HttpError(400, '目标已存在且不是普通文件。');
    if (existing && !overwrite) throw new HttpError(409, '目标文件已存在；如需覆盖请设置 overwrite: true。');
    await fs.mkdir(path.dirname(dst.absolute), { recursive: true });
    const checkedDst = await workspacePath(workspace, normalized.destination, { allowMissing: true, allowExternal: false, expectedPath: dst.absolute, externalError });
    const changeToken = fileChanges ? await fileChanges.before(checkedDst.absolute, { tool: 'copy_to_workspace', relative: checkedDst.relative }) : null;
    const input = await fs.open(src.absolute, fsConstants.O_RDONLY);
    try {
      const openedStat = await input.stat();
      if (!openedStat.isFile() || !sameFile(srcStat, openedStat)) throw new HttpError(409, '源文件在复制前发生变化，请重试。');
      const copiedBytes = await copyOpenedFileTo(input, checkedDst.absolute, openedStat.size, {
        overwrite,
        signal,
        checkTarget: () => workspacePath(workspace, normalized.destination, { allowMissing: true, allowExternal: false, expectedPath: checkedDst.absolute, externalError }),
      });
      if (changeToken) await fileChanges.after(changeToken);
      return { copied: true, kind: 'file', source: src.absolute, path: checkedDst.relative, files: 1, bytes: copiedBytes };
    } finally {
      await input.close();
    }
  }

  // Directory copy: pre-scan everything first so limits and overwrite conflicts fail before mutating the workspace.
  const existingRoot = await existingLstat(dst.absolute);
  if (existingRoot && !existingRoot.isDirectory()) throw new HttpError(400, '目标已存在且不是文件夹。');
  const { dirs, files, skippedSymlinks } = await collectDirectoryEntries(src.absolute, signal);
  for (const rel of dirs) {
    const dirTarget = await workspacePath(workspace, path.join(dst.absolute, rel), { allowMissing: true, allowExternal: false, externalError });
    const stat = await existingLstat(dirTarget.absolute);
    if (stat && !stat.isDirectory()) throw new HttpError(400, `目标子路径已存在且不是文件夹：${dirTarget.relative}`);
  }
  for (const file of files) {
    const fileTarget = await workspacePath(workspace, path.join(dst.absolute, file.rel), { allowMissing: true, allowExternal: false, externalError });
    const stat = await existingLstat(fileTarget.absolute);
    if (stat && !stat.isFile()) throw new HttpError(400, `目标子路径已存在且不是普通文件：${fileTarget.relative}`);
    if (stat && !overwrite) throw new HttpError(409, `目标文件已存在：${fileTarget.relative}；如需覆盖请设置 overwrite: true。`);
  }

  await fs.mkdir(dst.absolute, { recursive: true });
  await workspacePath(workspace, normalized.destination, { allowMissing: false, allowExternal: false, expectedPath: dst.absolute, externalError });
  for (const rel of dirs) {
    checkAbort(signal);
    const dirTarget = await workspacePath(workspace, path.join(dst.absolute, rel), { allowMissing: true, allowExternal: false, externalError });
    await fs.mkdir(dirTarget.absolute, { recursive: true });
    await workspacePath(workspace, path.join(dst.absolute, rel), { allowMissing: false, allowExternal: false, expectedPath: dirTarget.absolute, externalError });
  }
  let copiedBytes = 0;
  for (const file of files) {
    checkAbort(signal);
    const fileTarget = await workspacePath(workspace, path.join(dst.absolute, file.rel), { allowMissing: true, allowExternal: false, externalError });
    const input = await fs.open(file.abs, fsConstants.O_RDONLY);
    try {
      const openedStat = await input.stat();
      if (!openedStat.isFile() || !sameFile(file.stat, openedStat)) {
        throw new HttpError(409, `源文件在复制前发生变化：${file.rel}，请重试。`);
      }
      copiedBytes += await copyOpenedFileTo(input, fileTarget.absolute, openedStat.size, {
        overwrite,
        signal,
        checkTarget: () => workspacePath(workspace, path.join(dst.absolute, file.rel), { allowMissing: true, allowExternal: false, expectedPath: fileTarget.absolute, externalError }),
      });
    } finally {
      await input.close();
    }
  }
  return {
    copied: true,
    kind: 'directory',
    source: src.absolute,
    path: dst.relative,
    files: files.length,
    directories: dirs.length,
    bytes: copiedBytes,
    ...(skippedSymlinks.length ? { skippedSymlinks } : {}),
  };
}

export async function planUploadFile(args, { workspace, approvalMode = 'ask', workspaceEditOnly = false } = {}) {
  const normalized = normalizeUploadArgs(args);
  const src = await workspacePath(workspace, normalized.path, { allowExternal: true });
  const stat = await fs.stat(src.absolute);
  if (stat.isDirectory()) throw new HttpError(400, '该路径是文件夹；upload_file 仅支持上传单个文件，上传文件夹请使用 scp_upload。');
  if (!stat.isFile()) throw new HttpError(400, '上传源路径不是普通文件。');
  if (stat.size > MAX_UPLOAD_BYTES) throw new HttpError(413, '文件超过 HTTP 上传上限（100 MB）。');
  const access = {
    allowExternal: false,
    allowSourceExternal: approvalMode === 'full' || src.external,
    expectedSource: src.absolute,
    bytes: stat.size,
    ...(workspaceEditOnly ? { workspaceEditOnly: true } : {}),
  };
  if (approvalMode === 'full') {
    return { requiresApproval: false, reason: '完全访问权限允许向目标服务器发起只读上传。', access };
  }
  return {
    requiresApproval: true,
    reason: src.external
      ? '将读取工作目录之外的文件并上传至远程 HTTP(S) 服务器，需要批准。'
      : '将把本地文件上传至远程 HTTP(S) 服务器，需要批准。',
    access,
  };
}

function buildMultipartEnvelope(normalized) {
  const boundary = `----HarnessGeminiForm${randomBytes(12).toString('hex')}`;
  const chunks = [];
  for (const [key, value] of normalized.fields) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`, 'utf8'));
  }
  chunks.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${normalized.fieldName}"; ${encodeContentDispositionFilename(normalized.fileName)}\r\nContent-Type: ${normalized.contentType}\r\n\r\n`,
    'utf8',
  ));
  return {
    boundary,
    preamble: Buffer.concat(chunks),
    epilogue: Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'),
  };
}

function readBoundedResponse(response, signal) {
  return new Promise((resolve, reject) => {
    const decoder = new StringDecoder('utf8');
    let preview = '';
    let capturedBytes = 0;
    let truncated = false;
    const onAbort = () => { response.destroy(abortError()); };
    const cleanup = () => { signal?.removeEventListener('abort', onAbort); };
    response.on('data', chunk => {
      const remaining = MAX_RESPONSE_PREVIEW_BYTES - capturedBytes;
      if (remaining > 0) {
        preview += decoder.write(chunk.subarray(0, remaining));
        capturedBytes += Math.min(chunk.length, remaining);
      }
      if (chunk.length > remaining) truncated = true;
    });
    response.once('end', () => {
      cleanup();
      preview += decoder.end();
      resolve({ preview, truncated });
    });
    response.once('error', error => { cleanup(); reject(error); });
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function executeUploadFile(args, { workspace, signal, access = {}, onProgress, requestImpl = null } = {}) {
  checkAbort(signal);
  const normalized = normalizeUploadArgs(args);
  const allowSourceExternal = access.allowSourceExternal !== undefined
    ? access.allowSourceExternal === true
    : access.allowExternal !== false;
  const src = await workspacePath(workspace, normalized.path, {
    allowExternal: allowSourceExternal,
    ...(access.expectedSource ? { expectedPath: access.expectedSource } : {}),
  });
  const lstatBefore = await fs.stat(src.absolute);
  if (lstatBefore.isDirectory()) throw new HttpError(400, '该路径是文件夹；upload_file 仅支持上传单个文件，上传文件夹请使用 scp_upload。');
  if (!lstatBefore.isFile()) throw new HttpError(400, '上传源路径不是普通文件。');
  if (lstatBefore.size > MAX_UPLOAD_BYTES) throw new HttpError(413, '文件超过 HTTP 上传上限（100 MB）。');

  const input = await fs.open(src.absolute, fsConstants.O_RDONLY);
  let timeoutId;
  let timedOut = false;
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(abortError());
  signal?.addEventListener('abort', onParentAbort, { once: true });
  let req;
  let fileStream;
  try {
    const openedStat = await input.stat();
    if (!openedStat.isFile() || !sameFile(lstatBefore, openedStat)) throw new HttpError(409, '待上传文件在读取前发生变化，请重试。');
    if (openedStat.size > MAX_UPLOAD_BYTES) throw new HttpError(413, '文件超过 HTTP 上传上限（100 MB）。');

    const url = new URL(normalized.url);
    const requestFn = requestImpl ?? (url.protocol === 'https:' ? https.request : http.request);
    const requestHeaders = {};
    for (const [name, value] of normalized.headers) requestHeaders[name] = value;

    let envelope = null;
    if (normalized.format === 'multipart') {
      envelope = buildMultipartEnvelope(normalized);
      requestHeaders['Content-Type'] = `multipart/form-data; boundary=${envelope.boundary}`;
      requestHeaders['Content-Length'] = String(envelope.preamble.length + openedStat.size + envelope.epilogue.length);
    } else {
      const hasContentType = normalized.headers.some(([name]) => name.toLowerCase() === 'content-type');
      if (!hasContentType) requestHeaders['Content-Type'] = normalized.contentType;
      requestHeaders['Content-Length'] = String(openedStat.size);
    }

    timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort(new HttpError(504, `上传超时（超过 ${Math.round(normalized.timeoutMs / 1000)} 秒）。`));
    }, normalized.timeoutMs);
    timeoutId.unref?.();

    const response = await new Promise((resolve, reject) => {
      const onAbort = () => {
        const reason = controller.signal.reason ?? abortError();
        fileStream?.destroy(reason);
        req?.destroy(reason);
        reject(reason);
      };
      req = requestFn(url, {
        method: normalized.method,
        agent: false,
        headers: requestHeaders,
        rejectUnauthorized: true,
        signal: controller.signal,
      }, res => resolve(res));
      req.once('error', error => {
        fileStream?.destroy(error);
        reject(error);
      });
      if (controller.signal.aborted) { onAbort(); return; }
      controller.signal.addEventListener('abort', onAbort, { once: true });
      req.once('close', () => controller.signal.removeEventListener('abort', onAbort));

      const finishBody = () => {
        if (envelope) req.write(envelope.epilogue);
        req.end();
      };

      if (envelope) req.write(envelope.preamble);
      if (openedStat.size === 0) {
        onProgress?.({ bytes: 0, totalBytes: 0 });
        finishBody();
        return;
      }

      let sent = 0;
      fileStream = createReadStream('', { fd: input.fd, autoClose: false, start: 0, end: openedStat.size - 1 });
      fileStream.on('data', chunk => {
        sent += chunk.length;
        onProgress?.({ bytes: sent, totalBytes: openedStat.size });
      });
      fileStream.once('error', error => {
        req?.destroy(error);
        reject(error);
      });
      fileStream.once('end', () => {
        if (!controller.signal.aborted) finishBody();
      });
      fileStream.pipe(req, { end: false });
    });

    const { preview, truncated } = await readBoundedResponse(response, controller.signal);
    const status = response.statusCode ?? 0;
    const statusText = String(response.statusMessage ?? '');
    const rawLocation = typeof response.headers?.location === 'string' ? response.headers.location : '';
    const location = rawLocation ? redactSecrets(sanitizeDisplayUrl(rawLocation), normalized.headerSecrets) : '';
    const responsePreview = redactSecrets(preview, normalized.headerSecrets);
    return {
      uploaded: status >= 200 && status < 300,
      status,
      statusText,
      url: normalized.url,
      method: normalized.method,
      format: normalized.format,
      path: src.relative,
      bytes: openedStat.size,
      ...(location ? { location } : {}),
      responsePreview,
      truncated,
      ...(status >= 300 && status < 400 ? { note: '服务器返回重定向；为防止请求头泄露，未自动跟随重定向。' } : {}),
    };
  } catch (error) {
    if (signal?.aborted) throw abortError();
    if (timedOut) throw new HttpError(504, `上传超时（超过 ${Math.round(normalized.timeoutMs / 1000)} 秒）。`);
    if (error instanceof HttpError) {
      throw new HttpError(error.status, redactSecrets(error.message, normalized.headerSecrets));
    }
    throw new HttpError(502, `上传失败：${redactSecrets(error?.message || String(error), normalized.headerSecrets)}`);
  } finally {
    clearTimeout(timeoutId);
    signal?.removeEventListener('abort', onParentAbort);
    fileStream?.destroy();
    req?.destroy();
    await input.close().catch(() => {});
  }
}

export async function resolveScpExecutable() {
  if (process.platform === 'win32') {
    const candidate = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'scp.exe');
    try { await fs.access(candidate); return candidate; } catch { return 'scp.exe'; }
  }
  return 'scp';
}

export function buildScpArgs(normalized, sourceAbsolute, isDirectory, identityAbsolute = '', { hasSshPassword = false } = {}) {
  const args = hasSshPassword
    ? [
        '-o', 'BatchMode=no',
        '-o', 'NumberOfPasswordPrompts=1',
        '-o', 'PasswordAuthentication=yes',
        '-o', 'KbdInteractiveAuthentication=yes',
      ]
    : ['-B'];
  if (isDirectory) args.push('-r');
  if (normalized.port !== 22) args.push('-P', String(normalized.port));
  args.push(
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ConnectTimeout=15',
    '-o', 'ForwardAgent=no',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'PermitLocalCommand=no',
  );
  if (identityAbsolute) args.push('-i', identityAbsolute);
  args.push('--', sourceAbsolute, normalized.target);
  return args;
}

function mapScpFailure(stderr, exitCode, { hasSshPassword = false } = {}) {
  const text = String(stderr ?? '').trim();
  if (/Host key verification failed|No .* host key is known|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(text)) {
    return 'SSH 主机密钥校验失败：为安全起见已启用 StrictHostKeyChecking=yes，不会自动修改 known_hosts。请先在终端使用 ssh 连接该服务器确认指纹并写入 known_hosts 后重试。';
  }
  if (/Permission denied/i.test(text)) {
    return hasSshPassword
      ? 'SSH 认证被拒绝：提供的 SSH 登录密码或私钥口令不正确（或服务器拒绝密码认证）。请核对后重试，或配置 SSH 免密密钥。'
      : 'SSH 认证被拒绝：scp_upload 默认使用非交互批处理模式（-B）。如需密码登录或私钥口令，请重新调用并设置 passwordAuth: true，由用户在审批卡片的密码框中安全输入（切勿在聊天中发送明文密码），或通过 identityFile 指定免密私钥。';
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
  if (/No such file or directory/i.test(text)) {
    return `SCP 报错：远程父目录或本地源路径不存在。${text ? ` 详情：${text.slice(0, 300)}` : ''}`;
  }
  return `SCP 上传失败（退出码 ${exitCode ?? '未知'}）${text ? `：${text.slice(0, 500)}` : '。'}`;
}

export async function planScpUpload(args, { workspace, approvalMode = 'ask', workspaceEditOnly = false, hostGuardOptions = {}, sshAuthStatus = null } = {}) {
  const normalized = normalizeScpUploadArgs(args);
  await assertRemoteHostNotLocal(normalized.host, { workspaceEditOnly, ...hostGuardOptions });
  const src = await workspacePath(workspace, normalized.source, { allowExternal: true });
  const srcStat = await fs.stat(src.absolute);
  if (!srcStat.isFile() && !srcStat.isDirectory()) throw new HttpError(400, '源路径既不是普通文件也不是文件夹。');
  if (path.parse(src.absolute).root === src.absolute) throw new HttpError(400, '不允许直接上传整个磁盘根目录。');
  let identity = null;
  if (normalized.identityFile) {
    identity = await workspacePath(workspace, normalized.identityFile, { allowExternal: true });
    const idStat = await fs.stat(identity.absolute);
    if (!idStat.isFile()) throw new HttpError(400, 'identityFile 不是普通文件。');
  }
  const sshAuthPrompt = buildSshAuthPrompt(normalized, { supportsSudoPassword: false, sshAuthStatus });
  const access = {
    allowExternal: false,
    allowSourceExternal: approvalMode === 'full' || src.external,
    expectedSource: src.absolute,
    ...(identity ? { allowIdentityExternal: approvalMode === 'full' || identity.external, expectedIdentity: identity.absolute } : {}),
    sourceKind: srcStat.isDirectory() ? 'directory' : 'file',
    ...(workspaceEditOnly ? { workspaceEditOnly: true } : {}),
  };
  if (approvalMode === 'full' && !sshAuthPrompt.needsSshPassword) {
    return { requiresApproval: false, reason: '完全访问权限允许通过 SCP 只读上传到远程服务器。', access, sshAuthPrompt };
  }
  if (sshAuthPrompt.needsSshPassword) {
    return {
      requiresApproval: true,
      reason: '需要输入云端服务器 SSH 登录密码或私钥口令后才能继续上传（免密可留空批准）。',
      access,
      sshAuthPrompt,
    };
  }
  return {
    requiresApproval: true,
    reason: src.external || identity?.external
      ? '将只读读取工作目录之外的文件并通过 SSH/SCP 上传到远程服务器，需要批准。'
      : '将通过 SSH/SCP 把本地文件/文件夹上传到远程服务器，需要批准。',
    access,
    sshAuthPrompt,
  };
}

export async function executeScpUpload(args, { workspace, signal, access = {}, workspaceEditOnly = false, terminate = null, run = spawn, executable = null, hostGuardOptions = {}, sshCredentials = null } = {}) {
  checkAbort(signal);
  const normalized = normalizeScpUploadArgs(args);
  if (workspaceEditOnly === true || access.workspaceEditOnly === true) {
    await assertRemoteHostNotLocal(normalized.host, { workspaceEditOnly: true, skipSshConfig: run !== spawn, ...hostGuardOptions });
  }
  const allowSourceExternal = access.allowSourceExternal !== undefined
    ? access.allowSourceExternal === true
    : access.allowExternal !== false;
  const src = await workspacePath(workspace, normalized.source, {
    allowExternal: allowSourceExternal,
    ...(access.expectedSource ? { expectedPath: access.expectedSource } : {}),
  });
  const srcStat = await fs.stat(src.absolute);
  if (!srcStat.isFile() && !srcStat.isDirectory()) throw new HttpError(400, '源路径既不是普通文件也不是文件夹。');
  if (path.parse(src.absolute).root === src.absolute) throw new HttpError(400, '不允许直接上传整个磁盘根目录。');

  let identityAbsolute = '';
  if (normalized.identityFile) {
    const allowIdentityExternal = access.allowIdentityExternal !== undefined
      ? access.allowIdentityExternal === true
      : access.allowExternal !== false;
    const identity = await workspacePath(workspace, normalized.identityFile, {
      allowExternal: allowIdentityExternal,
      ...(access.expectedIdentity ? { expectedPath: access.expectedIdentity } : {}),
    });
    const idStat = await fs.stat(identity.absolute);
    if (!idStat.isFile()) throw new HttpError(400, 'identityFile 不是普通文件。');
    identityAbsolute = identity.absolute;
  }

  const bin = executable ?? await resolveScpExecutable();
  const isDirectory = srcStat.isDirectory();
  const sshPassword = typeof sshCredentials?.sshPassword === 'string' ? sshCredentials.sshPassword : '';
  const hasSshPassword = sshPassword.length > 0;
  const secrets = hasSshPassword ? [sshPassword] : [];
  const scpArgs = buildScpArgs(normalized, src.absolute, isDirectory, identityAbsolute, { hasSshPassword });
  const askpass = hasSshPassword ? await createSshAskpassSession(sshPassword) : null;
  let child;
  try {
    child = run(bin, scpArgs, {
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(askpass ? { env: { ...process.env, ...askpass.env } } : {}),
    });
  } catch (error) {
    await askpass?.cleanup?.();
    if (error?.code === 'ENOENT') throw new HttpError(501, '当前系统未找到 scp 命令（Windows 请确保已安装 OpenSSH 客户端）。');
    throw error;
  }

  let stdout = '';
  let stderr = '';
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let timedOut = false;
  let stopping;
  const stop = () => {
    stopping ??= terminate ? Promise.resolve(terminate(child)) : Promise.resolve(child.kill());
    return stopping;
  };
  const onAbort = () => { void stop(); };
  const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
  child.stdout?.on('data', chunk => {
    const remaining = Math.max(0, MAX_SCP_OUTPUT_BYTES - stdoutBytes);
    if (remaining > 0) stdout += decoders.stdout.write(chunk.subarray(0, remaining));
    stdoutBytes += chunk.length;
  });
  child.stderr?.on('data', chunk => {
    const remaining = Math.max(0, MAX_SCP_OUTPUT_BYTES - stderrBytes);
    if (remaining > 0) stderr += decoders.stderr.write(chunk.subarray(0, remaining));
    stderrBytes += chunk.length;
  });
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => { timedOut = true; void stop(); }, normalized.timeoutMs);
  timer.unref?.();

  try {
    const { exitCode } = await waitForChildExit(child);
    if (stopping) await stopping;
    checkAbort(signal);
    stdout = redactSshSecrets(stdout + decoders.stdout.end(), secrets);
    stderr = redactSshSecrets(stderr + decoders.stderr.end(), secrets);
    if (timedOut) throw new HttpError(504, `SCP 上传超时（超过 ${Math.round(normalized.timeoutMs / 1000)} 秒）。`);
    if (exitCode !== 0) {
      const err = new HttpError(502, redactSshSecrets(mapScpFailure(stderr, exitCode, { hasSshPassword }), secrets));
      if (detectSshAuthFailure(stderr, exitCode)) err.sshAuthFailed = true;
      throw err;
    }
    return {
      uploaded: true,
      kind: isDirectory ? 'directory' : 'file',
      source: src.absolute,
      target: normalized.target,
      port: normalized.port,
      recursive: isDirectory,
      ...(hasSshPassword ? { usedSshPassword: true } : {}),
      ...(stdout.trim() ? { stdout: stdout.trim().slice(0, 2_000) } : {}),
      ...(stderr.trim() ? { stderr: stderr.trim().slice(0, 2_000) } : {}),
    };
  } catch (error) {
    if (error?.code === 'ENOENT') throw new HttpError(501, '当前系统未找到 scp 命令（Windows 请确保已安装 OpenSSH 客户端）。');
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    if (signal?.aborted) await stop();
    await askpass?.cleanup?.();
  }
}

export function copyApprovalSummary(args, plan = {}) {
  const access = plan.access ?? plan;
  const src = access.expectedSource ?? args.source ?? '';
  const dst = access.expectedPath ?? args.destination ?? '';
  const kind = access.sourceKind === 'directory' ? '文件夹' : '文件';
  return `将只读复制${kind}到工作目录：\n来源：${src}\n目标：${dst}\n${args.overwrite === true && !access.mustBeNew ? '允许覆盖同名文件。' : '不覆盖已有同名文件。'}`;
}

export function uploadApprovalSummary(args, plan = {}) {
  const access = plan.access ?? plan;
  const src = access.expectedSource ?? args.path ?? '';
  const method = String(args.method ?? 'POST').toUpperCase();
  const format = String(args.format ?? 'multipart').toLowerCase();
  const headerNames = isObject(args.headers) ? Object.keys(args.headers) : [];
  const fieldNames = isObject(args.fields) ? Object.keys(args.fields) : [];
  const lines = [
    `将通过 HTTP ${method}（${format}）上传本地文件：`,
    `来源：${src}${Number.isFinite(access.bytes) ? `（${access.bytes} 字节）` : ''}`,
    `目标：${sanitizeDisplayUrl(args.url)}`,
  ];
  if (headerNames.length) lines.push(`请求头（值已隐藏）：${headerNames.join('、')}`);
  if (fieldNames.length) lines.push(`附带表单字段：${fieldNames.join('、')}`);
  lines.push('不会自动跟随重定向，且仅只读读取本地文件。');
  return lines.join('\n');
}

export function scpApprovalSummary(args, plan = {}) {
  const access = plan.access ?? plan;
  const src = access.expectedSource ?? args.source ?? '';
  const kind = access.sourceKind === 'directory' ? '文件夹（递归 -r）' : '文件';
  let target = `${args.user ? `${args.user}@` : ''}${args.host ?? ''}:${args.remotePath ?? ''}`;
  let port = args.port ?? 22;
  try {
    const normalized = normalizeScpUploadArgs(args);
    target = normalized.target;
    port = normalized.port;
  } catch { /* fallback above */ }
  const lines = [
    `将通过 SSH/SCP 只读上传本地${kind}：`,
    `来源：${src}`,
    `目标：${target}（端口 ${port}）`,
  ];
  if (access.expectedIdentity || args.identityFile) lines.push(`私钥：${access.expectedIdentity ?? args.identityFile}`);
  lines.push('使用非交互密钥认证（-B）与严格主机密钥校验（StrictHostKeyChecking=yes）。');
  return lines.join('\n');
}
