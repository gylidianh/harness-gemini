import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { HttpError, isObject } from './util.mjs';

export const SSH_TOOL_NAMES = new Set([
  'ssh_scan_files',
  'ssh_manage_files',
  'ssh_download',
  'ssh_run_command',
  'scp_upload',
]);

export const MAX_CREDENTIAL_LENGTH = 1_024;
const CONTROL_IN_CREDENTIAL_RE = /[\u0000\r\n]/;
const HOST_KEY_PROMPT_RE = /continue connecting|fingerprint|authenticity of host|\(yes\/no/i;
const LEADING_SUDO_RE = /^\s*sudo(?=\s|$)/;
const ANY_SUDO_RE = /(?:^|[;&|\n]|\|\||&&)\s*sudo(?=\s|$)/;
const COMPOUND_SHELL_RE = /[;&|<>\r\n`]|(?:\$\()/;

/**
 * Canonical per-host key for in-memory session credential lookup.
 * Never persisted to disk or exposed with secrets.
 */
export function sshCredentialKey({ host = '', user = '', port = 22 } = {}) {
  const cleanHost = String(host ?? '').trim().replace(/^\[|\]$/g, '').toLowerCase();
  const cleanUser = String(user ?? '').trim().toLowerCase();
  const numericPort = Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 22;
  return `${cleanUser}@${cleanHost}:${numericPort}`;
}

export function formatSshServerLabel({ host = '', displayHost = '', user = '', port = 22 } = {}) {
  const shownHost = String(displayHost || host || '').trim();
  const shownUser = String(user || '').trim();
  const numericPort = Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 22;
  const base = shownUser ? `${shownUser}@${shownHost}` : shownHost;
  return numericPort !== 22 ? `${base}:${numericPort}` : base;
}

export function buildSshAuthPrompt(normalized, {
  supportsSudoPassword = false,
  command = '',
  forceSudo = false,
  sshAuthStatus = null,
} = {}) {
  const hostKey = sshCredentialKey(normalized);
  const serverLabel = formatSshServerLabel(normalized);
  const hasRememberedSshPassword = sshAuthStatus?.hasSshPassword === true;
  const hasRememberedSudoPassword = sshAuthStatus?.hasSudoPassword === true;
  const hasRememberedSudoPasswordless = sshAuthStatus?.sudoPasswordless === true;
  const needsSshPassword = normalized?.passwordAuth === true && !hasRememberedSshPassword;
  const usesSudo = supportsSudoPassword && (forceSudo === true || commandUsesSudo(command));
  const needsSudoPassword = usesSudo && !hasRememberedSudoPassword && !hasRememberedSudoPasswordless;
  return {
    hostKey,
    serverLabel,
    supportsSshPassword: true,
    supportsSudoPassword,
    usesSudo,
    needsSshPassword,
    needsSudoPassword,
    hasRememberedSshPassword,
    hasRememberedSudoPassword,
    hasRememberedSudoPasswordless,
  };
}

export function commandUsesSudo(command) {
  if (typeof command !== 'string' || !command.trim()) return false;
  return ANY_SUDO_RE.test(command);
}

export function shellSingleQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

/**
 * Build remote command and optional stdin payload for sudo execution over non-interactive ssh -T.
 * - When sudoPassword is supplied:
 *   - A simple single leading `sudo ...` command is rewritten to `sudo -S -p '' ...` so even
 *     restricted per-command sudoers rules (without `sh`) succeed.
 *   - Any explicit `sudo: true` or compound command (pipes, redirects, `&&`, heredocs, multiple
 *     commands) is wrapped in `sudo -S -p '' -- sh -c '...'` so the whole command runs elevated
 *     and heredocs/redirections do not collide with SSH stdin.
 * - When forceSudo is true without a password: runs `sudo -n -- sh -c '...'` (NOPASSWD).
 */
export function buildRemoteSudoCommand(command, { forceSudo = false, sudoPassword = '' } = {}) {
  const text = String(command ?? '');
  const hasPassword = typeof sudoPassword === 'string' && sudoPassword.length > 0;
  if (hasPassword) {
    const isSimpleLeadingSudo = !forceSudo && LEADING_SUDO_RE.test(text) && !COMPOUND_SHELL_RE.test(text);
    if (isSimpleLeadingSudo) {
      const rest = text.replace(LEADING_SUDO_RE, '');
      const hasStdinFlag = /(?:^|\s)-(?:[A-Za-z]*S[A-Za-z]*|-stdin)(?:\s|$)/.test(rest);
      const remoteCommand = hasStdinFlag ? text.trim() : `sudo -S -p ''${rest}`;
      return { remoteCommand, stdinPayload: `${sudoPassword}\n`, usedSudo: true };
    }
    return {
      remoteCommand: `sudo -S -p '' -- sh -c ${shellSingleQuote(text)}`,
      stdinPayload: `${sudoPassword}\n`,
      usedSudo: true,
    };
  }
  if (forceSudo) {
    return {
      remoteCommand: `sudo -n -- sh -c ${shellSingleQuote(text)}`,
      stdinPayload: null,
      usedSudo: true,
    };
  }
  return { remoteCommand: text, stdinPayload: null, usedSudo: false };
}

/**
 * Validate optional ephemeral credentials attached to POST /api/approvals/:id.
 * Returns null if no credential fields were supplied.
 */
export function normalizeApprovalCredentials(body) {
  if (!isObject(body)) return null;
  const hasAny = 'sshPassword' in body || 'sudoPassword' in body || 'rememberForSession' in body || 'clearRemembered' in body;
  if (!hasAny) return null;

  const validateSecret = (value, label) => {
    if (value === undefined || value === null || value === '') return '';
    if (typeof value !== 'string') throw new HttpError(400, `${label}必须是字符串。`);
    if (value.length > MAX_CREDENTIAL_LENGTH) throw new HttpError(400, `${label}不能超过 ${MAX_CREDENTIAL_LENGTH} 个字符。`);
    if (CONTROL_IN_CREDENTIAL_RE.test(value)) throw new HttpError(400, `${label}不能包含换行符或空字符。`);
    return value;
  };

  const sshPassword = validateSecret(body.sshPassword, 'SSH 密码');
  const sudoPassword = validateSecret(body.sudoPassword, 'sudo 密码');
  if (body.rememberForSession !== undefined && typeof body.rememberForSession !== 'boolean') {
    throw new HttpError(400, 'rememberForSession 必须是布尔值。');
  }
  if (body.clearRemembered !== undefined && typeof body.clearRemembered !== 'boolean') {
    throw new HttpError(400, 'clearRemembered 必须是布尔值。');
  }

  return {
    sshPassword,
    sudoPassword,
    rememberForSession: body.rememberForSession === true,
    clearRemembered: body.clearRemembered === true,
  };
}

/**
 * Adjust hardened SSH/SCP CLI arguments when password/passphrase auth is provided.
 * Keeps StrictHostKeyChecking=yes and all forwarding/local-command lockdowns intact.
 */
export function applySshPasswordFlags(args, hasSshPassword) {
  const list = Array.isArray(args) ? [...args] : [];
  if (!hasSshPassword) return list;
  const out = [];
  let replacedBatch = false;
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (item === '-o' && i + 1 < list.length && /^BatchMode=/i.test(list[i + 1])) {
      out.push('-o', 'BatchMode=no');
      replacedBatch = true;
      i++;
      continue;
    }
    if (/^-oBatchMode=/i.test(item)) {
      out.push('-oBatchMode=no');
      replacedBatch = true;
      continue;
    }
    out.push(item);
  }
  const extra = [
    ...(replacedBatch ? [] : ['-o', 'BatchMode=no']),
    '-o', 'NumberOfPasswordPrompts=1',
    '-o', 'PasswordAuthentication=yes',
    '-o', 'KbdInteractiveAuthentication=yes',
  ];
  const terminator = out.indexOf('--');
  if (terminator >= 0) {
    out.splice(terminator, 0, ...extra);
  } else {
    // Insert right after initial flags (before positional args or at start).
    out.unshift(...extra);
  }
  return out;
}

/**
 * Scrub any supplied SSH/sudo password from stdout, stderr, or error text before returning to the
 * model, UI, or log files.
 */
export function redactSshSecrets(text, secrets = []) {
  let value = String(text ?? '');
  if (!value) return value;
  const unique = [...new Set(
    (Array.isArray(secrets) ? secrets : [secrets])
      .filter(item => typeof item === 'string' && item.length > 0),
  )].sort((a, b) => b.length - a.length);
  for (const secret of unique) {
    value = value.replaceAll(secret, '[REDACTED]');
  }
  return value;
}

export function detectSshAuthFailure(stderr = '', exitCode = null) {
  if (exitCode !== null && exitCode !== 255 && exitCode !== 1) return false;
  return /Permission denied(?:\s*\(|$)|Authentication failed|Too many authentication failures|passphrase/i.test(String(stderr ?? ''));
}

export function detectSudoPasswordRequired(stderr = '', exitCode = null) {
  if (exitCode === 0) return false;
  return /sudo:\s*(?:a terminal is required|a password is required|no askpass program specified|no tty present)/i.test(String(stderr ?? ''));
}

export function detectSudoPasswordIncorrect(stderr = '', exitCode = null) {
  if (exitCode === 0) return false;
  return /sudo:\s*\d+\s+incorrect password attempt|Sorry, try again\./i.test(String(stderr ?? ''));
}

/**
 * Ephemeral local SSH_ASKPASS bridge for OpenSSH `ssh` and `scp`.
 * - Password NEVER touches disk and NEVER enters child process environment variables or argv.
 * - A tiny temp script fetches the password once over 127.0.0.1 using a random 256-bit token.
 * - Host-key confirmation prompts are strictly rejected (403) on top of StrictHostKeyChecking=yes.
 * - Uses ELECTRON_RUN_AS_NODE=1 so packaged Electron executables work without a separate Node install.
 */
export async function createSshAskpassSession(sshPassword, {
  maxUses = 3,
  nodeExecutable = process.execPath,
  tempBaseDir = os.tmpdir(),
} = {}) {
  if (typeof sshPassword !== 'string' || !sshPassword) {
    return { env: {}, cleanup: async () => {}, getUsageCount: () => 0 };
  }
  if (sshPassword.length > MAX_CREDENTIAL_LENGTH || CONTROL_IN_CREDENTIAL_RE.test(sshPassword)) {
    throw new HttpError(400, 'SSH 密码格式不合法。');
  }

  const token = randomBytes(32).toString('hex');
  let usageCount = 0;
  let closed = false;

  const server = http.createServer((req, res) => {
    if (closed || req.method !== 'GET' || req.url !== '/') {
      res.writeHead(404);
      res.end();
      return;
    }
    if (req.headers['x-harness-askpass-token'] !== token) {
      res.writeHead(403);
      res.end();
      return;
    }
    const prompt = String(req.headers['x-harness-askpass-prompt'] ?? '');
    if (HOST_KEY_PROMPT_RE.test(prompt)) {
      res.writeHead(403);
      res.end();
      return;
    }
    if (usageCount >= maxUses) {
      res.writeHead(429);
      res.end();
      return;
    }
    usageCount++;
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(`${sshPassword}\n`);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  server.unref?.();

  let dir = '';
  try {
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    if (!port) throw new Error('Unable to bind ephemeral SSH_ASKPASS port.');

    dir = await fs.mkdtemp(path.join(tempBaseDir, 'hg-ssh-askpass-'));
    if (process.platform !== 'win32') {
      await fs.chmod(dir, 0o700).catch(() => {});
    }

    const scriptPath = path.join(dir, 'askpass.cjs');
    const scriptBody = [
      "const http = require('node:http');",
      'const port = Number(process.env.HARNESS_SSH_ASKPASS_PORT || 0);',
      "const token = String(process.env.HARNESS_SSH_ASKPASS_TOKEN || '');",
      "const prompt = process.argv.slice(2).join(' ').slice(0, 512);",
      'if (!port || !token) process.exit(1);',
      'const req = http.get({',
      "  host: '127.0.0.1',",
      '  port,',
      "  path: '/',",
      "  headers: { 'x-harness-askpass-token': token, 'x-harness-askpass-prompt': prompt },",
      '  timeout: 5000,',
      '}, res => {',
      '  if (res.statusCode !== 200) { res.resume(); process.exit(1); }',
      '  res.pipe(process.stdout);',
      '});',
      "req.on('timeout', () => { req.destroy(); process.exit(1); });",
      "req.on('error', () => process.exit(1));",
      '',
    ].join('\n');
    await fs.writeFile(scriptPath, scriptBody, { encoding: 'utf8', mode: 0o600 });

    let wrapperPath;
    if (process.platform === 'win32') {
      wrapperPath = path.join(dir, 'askpass.cmd');
      const cmdBody = [
        '@echo off',
        'set "ELECTRON_RUN_AS_NODE=1"',
        '"%HARNESS_SSH_ASKPASS_NODE%" "%HARNESS_SSH_ASKPASS_SCRIPT%" %*',
        '',
      ].join('\r\n');
      await fs.writeFile(wrapperPath, cmdBody, { encoding: 'utf8' });
    } else {
      wrapperPath = path.join(dir, 'askpass.sh');
      const shBody = [
        '#!/bin/sh',
        'export ELECTRON_RUN_AS_NODE=1',
        'exec "$HARNESS_SSH_ASKPASS_NODE" "$HARNESS_SSH_ASKPASS_SCRIPT" "$@"',
        '',
      ].join('\n');
      await fs.writeFile(wrapperPath, shBody, { encoding: 'utf8', mode: 0o700 });
      await fs.chmod(wrapperPath, 0o700);
    }

    const env = {
      SSH_ASKPASS: wrapperPath,
      SSH_ASKPASS_REQUIRE: 'force',
      DISPLAY: process.env.DISPLAY || 'harness:0',
      HARNESS_SSH_ASKPASS_NODE: nodeExecutable,
      HARNESS_SSH_ASKPASS_SCRIPT: scriptPath,
      HARNESS_SSH_ASKPASS_PORT: String(port),
      HARNESS_SSH_ASKPASS_TOKEN: token,
    };

    const cleanup = async () => {
      if (closed) return;
      closed = true;
      try { server.closeAllConnections?.(); } catch { /* ignore */ }
      await new Promise(resolve => {
        try { server.close(() => resolve()); } catch { resolve(); }
      });
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    };

    return { env, cleanup, getUsageCount: () => usageCount };
  } catch (error) {
    closed = true;
    try { server.closeAllConnections?.(); } catch { /* ignore */ }
    try { server.close(); } catch { /* ignore */ }
    if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

/**
 * In-memory per-session SSH & sudo credential cache.
 * Strictly volatile: never persisted to disk, never exposed in transcripts or SSE streams.
 */
export class SshSessionCredentials {
  constructor() {
    this.sessions = new Map();
  }

  _sessionKey(sessionId) {
    return String(sessionId ?? '').trim().toLowerCase();
  }

  get(sessionId, hostKey) {
    const sk = this._sessionKey(sessionId);
    const hk = String(hostKey ?? '').trim().toLowerCase();
    if (!sk || !hk) {
      return {
        sshPassword: '',
        sudoPassword: '',
        hasSshPassword: false,
        hasSudoPassword: false,
        sudoPasswordless: false,
      };
    }
    const entry = this.sessions.get(sk)?.get(hk);
    const sshPassword = entry?.sshPassword || '';
    const sudoPassword = entry?.sudoPassword || '';
    const sudoPasswordless = entry?.sudoPasswordless === true;
    return {
      sshPassword,
      sudoPassword,
      hasSshPassword: Boolean(sshPassword),
      hasSudoPassword: Boolean(sudoPassword),
      sudoPasswordless,
    };
  }

  status(sessionId, hostKey) {
    const { hasSshPassword, hasSudoPassword, sudoPasswordless } = this.get(sessionId, hostKey);
    return { hasSshPassword, hasSudoPassword, sudoPasswordless };
  }

  set(sessionId, hostKey, { sshPassword, sudoPassword, sudoPasswordless } = {}) {
    const sk = this._sessionKey(sessionId);
    const hk = String(hostKey ?? '').trim().toLowerCase();
    if (!sk || !hk) return;
    const hasSsh = typeof sshPassword === 'string' && sshPassword.length > 0;
    const hasSudo = typeof sudoPassword === 'string' && sudoPassword.length > 0;
    const hasPasswordlessFlag = typeof sudoPasswordless === 'boolean';
    if (!hasSsh && !hasSudo && !hasPasswordlessFlag) return;
    let hosts = this.sessions.get(sk);
    if (!hosts) {
      hosts = new Map();
      this.sessions.set(sk, hosts);
    }
    const prev = hosts.get(hk) ?? { sshPassword: '', sudoPassword: '', sudoPasswordless: false };
    hosts.set(hk, {
      sshPassword: hasSsh ? sshPassword : prev.sshPassword,
      sudoPassword: hasSudo ? sudoPassword : prev.sudoPassword,
      sudoPasswordless: hasSudo ? false : (hasPasswordlessFlag ? sudoPasswordless : prev.sudoPasswordless),
    });
  }

  clearHost(sessionId, hostKey, { ssh = true, sudo = true } = {}) {
    const sk = this._sessionKey(sessionId);
    const hk = String(hostKey ?? '').trim().toLowerCase();
    const hosts = this.sessions.get(sk);
    if (!hosts || !hk) return false;
    const prev = hosts.get(hk);
    if (!prev) return false;
    const next = {
      sshPassword: ssh ? '' : prev.sshPassword,
      sudoPassword: sudo ? '' : prev.sudoPassword,
      sudoPasswordless: sudo ? false : prev.sudoPasswordless,
    };
    if (!next.sshPassword && !next.sudoPassword && !next.sudoPasswordless) {
      hosts.delete(hk);
      if (hosts.size === 0) this.sessions.delete(sk);
    } else {
      hosts.set(hk, next);
    }
    return true;
  }

  clearSession(sessionId) {
    const sk = this._sessionKey(sessionId);
    if (!sk) return false;
    return this.sessions.delete(sk);
  }

  clearAll() {
    this.sessions.clear();
  }

  listHostKeys(sessionId) {
    const sk = this._sessionKey(sessionId);
    const hosts = this.sessions.get(sk);
    if (!hosts) return [];
    return [...hosts.entries()].map(([hostKey, entry]) => ({
      hostKey,
      hasSshPassword: Boolean(entry.sshPassword),
      hasSudoPassword: Boolean(entry.sudoPassword),
    }));
  }
}
