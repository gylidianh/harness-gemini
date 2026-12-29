import { promises as fs } from 'node:fs';
import path from 'node:path';
import { boundedString, checkAbort, HttpError, inside, requireObject, sameIdentity, workspacePath } from './util.mjs';

export const DEFAULT_SCAN_DEPTH = 6;
export const MAX_SCAN_DEPTH = 16;
export const DEFAULT_SCAN_RESULTS = 500;
export const MAX_SCAN_RESULTS = 2_000;
export const DEFAULT_SCAN_VISITED = 20_000;
export const MAX_SCAN_VISITED = 50_000;
export const DEFAULT_SCAN_TIMEOUT_MS = 30_000;
export const MAX_SCAN_TIMEOUT_MS = 60_000;
const MAX_SCAN_EXTENSIONS = 32;
const MAX_SCAN_ERRORS = 50;
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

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

export function formatLocalTimeZone(date = new Date()) {
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `UTC${sign}${hh}:${mm}`;
}

export function formatLocalTimestamp(mtimeMs) {
  if (!Number.isFinite(mtimeMs)) return null;
  const d = new Date(mtimeMs);
  if (Number.isNaN(d.getTime())) return null;
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function statTimestamps(stat) {
  const mtimeMs = Number.isFinite(stat?.mtimeMs) ? Math.floor(stat.mtimeMs) : null;
  if (mtimeMs === null) return { mtimeMs: null, modifiedAt: null, modifiedLocal: null };
  const date = new Date(mtimeMs);
  return {
    mtimeMs,
    modifiedAt: Number.isNaN(date.getTime()) ? null : date.toISOString(),
    modifiedLocal: formatLocalTimestamp(mtimeMs),
  };
}

export function parseTimeBound(value, label, { endOfDay = false } = {}) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) throw new HttpError(400, `${label} 必须是有效的 ISO 时间字符串或非负毫秒时间戳。`);
    return Math.floor(value);
  }
  if (typeof value !== 'string') throw new HttpError(400, `${label} 必须是 ISO 时间字符串或毫秒时间戳。`);
  const text = value.trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) {
    const parsed = Number(text);
    if (!Number.isSafeInteger(parsed) || parsed < 0) throw new HttpError(400, `${label} 时间戳无效。`);
    return parsed;
  }
  const dateOnly = DATE_ONLY_RE.exec(text);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]) - 1;
    const day = Number(dateOnly[3]);
    const date = endOfDay
      ? new Date(year, month, day, 23, 59, 59, 999)
      : new Date(year, month, day, 0, 0, 0, 0);
    if (Number.isNaN(date.getTime()) || date.getFullYear() !== year || date.getMonth() !== month || date.getDate() !== day) {
      throw new HttpError(400, `${label} 日期无效：${text}`);
    }
    return date.getTime();
  }
  const parsed = Date.parse(text);
  if (!Number.isFinite(parsed)) throw new HttpError(400, `${label} 无法解析，请使用 ISO 8601 时间（如 2026-12-20 或 2026-12-20T08:00:00+08:00）。`);
  return parsed;
}

export function normalizeScanFilesArgs(args) {
  requireObject(args);
  const requestedPath = args.path === undefined ? '.' : boundedString(args.path, '扫描路径', { max: 4_096 });
  let maxDepth = DEFAULT_SCAN_DEPTH;
  if (args.maxDepth !== undefined) {
    const v = integerArg(args.maxDepth);
    if (v === null || v < 0) throw new HttpError(400, 'maxDepth 必须是大于等于 0 的整数。');
    maxDepth = clampInt(v, 0, MAX_SCAN_DEPTH);
  }
  let maxResults = DEFAULT_SCAN_RESULTS;
  if (args.maxResults !== undefined) {
    const v = integerArg(args.maxResults);
    if (v === null || v < 1) throw new HttpError(400, 'maxResults 必须是正整数。');
    maxResults = clampInt(v, 1, MAX_SCAN_RESULTS);
  }
  let maxVisited = DEFAULT_SCAN_VISITED;
  if (args.maxVisited !== undefined) {
    const v = integerArg(args.maxVisited);
    if (v === null || v < 1) throw new HttpError(400, 'maxVisited 必须是正整数。');
    maxVisited = clampInt(v, 1, MAX_SCAN_VISITED);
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

  let timeoutMs = DEFAULT_SCAN_TIMEOUT_MS;
  if (args.timeoutMs !== undefined) {
    const v = integerArg(args.timeoutMs);
    if (v === null) throw new HttpError(400, 'timeoutMs 必须是整数毫秒。');
    timeoutMs = clampInt(v, 1_000, MAX_SCAN_TIMEOUT_MS);
  }

  return {
    path: requestedPath,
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

function displayEntryPath(workspaceRoot, absolute) {
  return inside(workspaceRoot, absolute)
    ? path.relative(workspaceRoot, absolute).split(path.sep).join('/') || '.'
    : absolute;
}

export function matchesFilter(entry, filter, needleLower, matchFullRel) {
  if (entry.type === 'directory' && !filter.includeDirectories) return false;
  if (filter.extensions) {
    if (entry.type !== 'file') return false;
    const ext = path.extname(entry.name).toLowerCase().replace(/^\.+/, '');
    if (!filter.extensions.includes(ext)) return false;
  }
  if (needleLower) {
    const target = (matchFullRel ? entry.relativePath : entry.name).toLowerCase();
    if (!target.includes(needleLower)) return false;
  }
  if (filter.modifiedAfterMs !== null && (entry.mtimeMs === null || entry.mtimeMs < filter.modifiedAfterMs)) return false;
  if (filter.modifiedBeforeMs !== null && (entry.mtimeMs === null || entry.mtimeMs > filter.modifiedBeforeMs)) return false;
  return true;
}

export function compareEntries(left, right, sortBy, sortOrder) {
  const dir = sortOrder === 'asc' ? 1 : -1;
  let delta = 0;
  if (sortBy === 'modified') {
    const a = left.mtimeMs ?? -1;
    const b = right.mtimeMs ?? -1;
    delta = a === b ? left.relativePath.localeCompare(right.relativePath) : (a < b ? -1 : 1) * dir;
  } else if (sortBy === 'size') {
    const a = left.size ?? -1;
    const b = right.size ?? -1;
    delta = a === b ? left.relativePath.localeCompare(right.relativePath) : (a < b ? -1 : 1) * dir;
  } else {
    delta = left.relativePath.localeCompare(right.relativePath) * dir;
  }
  return delta;
}

function readableStatError(error) {
  if (['EPERM', 'EACCES'].includes(error?.code)) return '无权限访问';
  if (error?.code === 'EBUSY') return '文件正被占用';
  if (error?.code === 'ENOENT') return '条目已不存在';
  return `无法读取（${error?.code || '未知错误'}）`;
}

export async function planScanFiles(args, { workspace, approvalMode = 'ask' } = {}) {
  const normalized = normalizeScanFilesArgs(args);
  const resolved = await workspacePath(workspace, normalized.path, { allowExternal: true });
  const stat = await fs.stat(resolved.absolute);
  if (!stat.isDirectory()) throw new HttpError(400, '扫描路径不是文件夹。');
  const access = {
    allowExternal: approvalMode === 'full' || resolved.external,
    expectedPath: resolved.absolute,
  };
  if (approvalMode === 'full') {
    return { requiresApproval: false, reason: '完全访问权限允许只读扫描文件夹。', access };
  }
  if (resolved.external) {
    return { requiresApproval: true, reason: '将只读扫描工作目录之外的文件夹，需要批准。', access };
  }
  return { requiresApproval: false, reason: '只读扫描工作目录内的内容可自动执行。', access };
}

export async function scanFiles(args, { workspace, signal, access = {} } = {}) {
  checkAbort(signal);
  const filter = normalizeScanFilesArgs(args);
  const resolved = await workspacePath(workspace, filter.path, access);
  const before = await fs.stat(resolved.absolute);
  if (!before.isDirectory()) throw new HttpError(400, '扫描路径不是文件夹。');

  const deadline = Date.now() + filter.timeoutMs;
  const needleLower = filter.nameContains.toLowerCase();
  const matchFullRel = filter.nameContains.includes('/') || filter.nameContains.includes('\\');
  const normalizedNeedle = matchFullRel ? needleLower.replaceAll('\\', '/') : needleLower;

  const matched = [];
  const errors = [];
  let errorCount = 0;
  let visited = 0;
  let skippedSymlinks = 0;
  let visitLimitReached = false;
  let timedOut = false;

  const pushError = (rel, error) => {
    errorCount++;
    if (errors.length < MAX_SCAN_ERRORS) errors.push({ path: rel, reason: readableStatError(error) });
  };

  // Iterative BFS keeps traversal predictable and avoids deep call-stack risks.
  const queue = [{ abs: resolved.absolute, rel: '', depth: 0 }];
  while (queue.length) {
    checkAbort(signal);
    if (Date.now() >= deadline) { timedOut = true; break; }
    const current = queue.shift();
    let children;
    try {
      children = await fs.readdir(current.abs, { withFileTypes: true });
    } catch (error) {
      pushError(current.rel || '.', error);
      continue;
    }
    children.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const child of children) {
      checkAbort(signal);
      if (Date.now() >= deadline) { timedOut = true; break; }
      if (visited >= filter.maxVisited) { visitLimitReached = true; break; }
      visited++;
      const childAbs = path.join(current.abs, child.name);
      const relativePath = current.rel ? `${current.rel}/${child.name}` : child.name;
      let stat;
      try {
        stat = await fs.lstat(childAbs);
      } catch (error) {
        pushError(relativePath, error);
        continue;
      }
      if (stat.isSymbolicLink()) {
        skippedSymlinks++;
        continue;
      }
      const isDir = stat.isDirectory();
      const isFile = stat.isFile();
      if (!isDir && !isFile) continue;

      const ts = statTimestamps(stat);
      const entry = {
        name: child.name,
        relativePath,
        path: displayEntryPath(resolved.root, childAbs),
        type: isDir ? 'directory' : 'file',
        ...(isFile ? { size: stat.size } : {}),
        ...ts,
      };
      if (matchesFilter(entry, filter, normalizedNeedle, matchFullRel)) {
        matched.push(entry);
      }
      if (isDir && current.depth < filter.maxDepth) {
        queue.push({ abs: childAbs, rel: relativePath, depth: current.depth + 1 });
      }
    }
    if (timedOut || visitLimitReached) break;
  }

  const checked = await workspacePath(workspace, filter.path, { ...access, expectedPath: resolved.absolute });
  const after = await fs.stat(checked.absolute);
  if (!sameIdentity(before, after, checked.absolute)) throw new HttpError(409, '文件夹在扫描期间发生变化，请重试。');

  matched.sort((left, right) => compareEntries(left, right, filter.sortBy, filter.sortOrder));
  const entries = matched.slice(0, filter.maxResults);
  const truncated = matched.length > filter.maxResults || visitLimitReached;

  return {
    root: resolved.root,
    path: resolved.relative,
    timeZone: formatLocalTimeZone(),
    entries,
    totalMatched: matched.length,
    returned: entries.length,
    visited,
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
}

export function scanApprovalSummary(args, plan = {}) {
  const access = plan.access ?? plan;
  const target = access.expectedPath ?? args.path ?? '.';
  const notes = [];
  if (args.maxDepth !== undefined) notes.push(`最大深度 ${args.maxDepth}`);
  if (Array.isArray(args.extensions) && args.extensions.length) notes.push(`后缀 ${args.extensions.join(', ')}`);
  if (args.modifiedAfter) notes.push(`修改时间 >= ${args.modifiedAfter}`);
  if (args.modifiedBefore) notes.push(`修改时间 <= ${args.modifiedBefore}`);
  return `将只读递归扫描文件夹：${target}${notes.length ? `（${notes.join('；')}）` : ''}。不执行任何命令或脚本，跳过符号链接。`;
}
