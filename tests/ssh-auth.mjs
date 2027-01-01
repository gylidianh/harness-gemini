import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import {
  SshSessionCredentials,
  applySshPasswordFlags,
  buildRemoteSudoCommand,
  commandUsesSudo,
  createSshAskpassSession,
  normalizeApprovalCredentials,
  redactSshSecrets,
  sshCredentialKey,
} from '../app/server/ssh-auth.mjs';
import {
  executeSshDownload,
  executeSshManageFiles,
  executeSshRunCommand,
  planSshDownload,
  planSshManageFiles,
  planSshRunCommand,
} from '../app/server/ssh-cloud.mjs';
import {
  executeSshScanFiles,
  planSshScanFiles,
} from '../app/server/ssh-scan.mjs';
import {
  buildScpArgs,
  executeScpUpload,
  normalizeScpUploadArgs,
  planScpUpload,
} from '../app/server/transfer-tools.mjs';
import { ApprovalManager, planToolExecution } from '../app/server/tools.mjs';
import { createApp } from '../app/server/app.mjs';

async function withTempEnv(fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hg-ssh-auth-test-'));
  const dataDir = path.join(root, 'data');
  const workspace = path.join(root, 'workspace');
  await fs.mkdir(dataDir, { recursive: true });
  await fs.mkdir(workspace, { recursive: true });
  try {
    return await fn({ root, dataDir, workspace });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

function createFakeProcess({ stdoutText = '', stderrText = '', exitCode = 0, captureStdin = false } = {}) {
  const proc = new EventEmitter();
  proc.stdin = captureStdin ? new PassThrough() : new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.exitCode = null;
  proc.signalCode = null;
  proc.kill = () => {};
  const stdinChunks = [];
  if (captureStdin) {
    proc.stdin.on('data', chunk => stdinChunks.push(Buffer.from(chunk)));
  }
  const finish = () => {
    proc.exitCode = exitCode;
    if (stdoutText) proc.stdout.write(stdoutText);
    if (stderrText) proc.stderr.write(stderrText);
    proc.stdout.end();
    proc.stderr.end();
    proc.emit('close', exitCode, null);
  };
  if (captureStdin) {
    proc.stdin.once('end', () => setTimeout(finish, 10));
    setTimeout(() => { if (proc.exitCode === null) finish(); }, 150).unref?.();
  } else {
    setTimeout(finish, 10);
  }
  return { proc, getStdin: () => Buffer.concat(stdinChunks).toString('utf8') };
}

test('SshSessionCredentials isolates per session, normalizes host keys, and never exposes raw secrets in status', () => {
  const store = new SshSessionCredentials();
  const keyA = sshCredentialKey({ host: '[2001:db8::1]', user: 'Deploy', port: 22 });
  const keyB = sshCredentialKey({ host: '2001:db8::1', user: 'deploy', port: 22 });
  assert.equal(keyA, keyB);
  assert.equal(keyA, 'deploy@2001:db8::1:22');

  store.set('sess-1', keyA, { sshPassword: 'ssh-secret-1', sudoPassword: 'sudo-secret-1' });
  assert.deepEqual(store.status('sess-1', keyB), {
    hasSshPassword: true,
    hasSudoPassword: true,
    sudoPasswordless: false,
  });
  assert.equal(JSON.stringify(store.status('sess-1', keyB)).includes('secret'), false);
  assert.equal(store.get('sess-2', keyB).hasSshPassword, false);

  store.clearHost('sess-1', keyA, { ssh: false, sudo: true });
  assert.equal(store.get('sess-1', keyA).hasSshPassword, true);
  assert.equal(store.get('sess-1', keyA).hasSudoPassword, false);

  store.set('sess-1', keyA, { sudoPasswordless: true });
  assert.equal(store.status('sess-1', keyA).sudoPasswordless, true);
  store.set('sess-1', keyA, { sudoPassword: 'new-sudo' });
  assert.equal(store.status('sess-1', keyA).sudoPasswordless, false);
  assert.equal(store.get('sess-1', keyA).sudoPassword, 'new-sudo');

  store.clearSession('sess-1');
  assert.equal(store.listHostKeys('sess-1').length, 0);

  // Validation of POST /api/approvals/:id credential fields.
  assert.equal(normalizeApprovalCredentials({ approved: true }), null);
  assert.deepEqual(normalizeApprovalCredentials({ sshPassword: 'p1', sudoPassword: 'p2', rememberForSession: true }), {
    sshPassword: 'p1',
    sudoPassword: 'p2',
    rememberForSession: true,
    clearRemembered: false,
  });
  assert.throws(() => normalizeApprovalCredentials({ sudoPassword: 'bad\nline' }), err => err.status === 400);
  assert.throws(() => normalizeApprovalCredentials({ sshPassword: 'bad\0null' }), err => err.status === 400);
  assert.throws(() => normalizeApprovalCredentials({ rememberForSession: 'yes' }), err => err.status === 400);
});

test('createSshAskpassSession serves special/Unicode passphrases to real OpenSSH, blocks host-key prompts, enforces maxUses, and cleans up', async () => {
  const secret = 'P@ss&w0rd!%"^<>|$ 中文';
  const session = await createSshAskpassSession(secret, { maxUses: 2 });
  const scriptDir = path.dirname(session.env.SSH_ASKPASS);
  const port = Number(session.env.HARNESS_SSH_ASKPASS_PORT);
  const token = session.env.HARNESS_SSH_ASKPASS_TOKEN;

  try {
    // Password must NOT appear anywhere in env vars or temp files on disk.
    assert.equal(JSON.stringify(session.env).includes(secret), false);
    const scriptText = await fs.readFile(session.env.HARNESS_SSH_ASKPASS_SCRIPT, 'utf8');
    const wrapperText = await fs.readFile(session.env.SSH_ASKPASS, 'utf8');
    assert.equal(scriptText.includes(secret), false);
    assert.equal(wrapperText.includes(secret), false);

    // Wrong token -> 403.
    const badTok = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/', headers: { 'x-harness-askpass-token': 'wrong' } }, res => {
        res.resume();
        resolve(res.statusCode);
      }).on('error', reject);
    });
    assert.equal(badTok, 403);

    // Host-key confirmation prompt -> 403 (never leaks password to unknown host confirmation).
    const hostKeyStatus = await new Promise((resolve, reject) => {
      http.get({
        host: '127.0.0.1',
        port,
        path: '/',
        headers: {
          'x-harness-askpass-token': token,
          'x-harness-askpass-prompt': 'Are you sure you want to continue connecting (yes/no/[fingerprint])?',
        },
      }, res => {
        res.resume();
        resolve(res.statusCode);
      }).on('error', reject);
    });
    assert.equal(hostKeyStatus, 403);
    assert.equal(session.getUsageCount(), 0);

    // Real OpenSSH ssh-keygen integration on Windows when available.
    const keygenBin = process.platform === 'win32'
      ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh-keygen.exe')
      : 'ssh-keygen';
    const hasKeygen = await fs.access(keygenBin).then(() => true, () => false);
    if (hasKeygen) {
      await withTempEnv(async ({ root }) => {
        const keyFile = path.join(root, 'id_ed25519');
        await new Promise((resolve, reject) => {
          const kg = spawn(keygenBin, ['-t', 'ed25519', '-N', secret, '-f', keyFile, '-q'], { windowsHide: true });
          kg.on('error', reject);
          kg.on('close', code => code === 0 ? resolve() : reject(new Error(`ssh-keygen exited ${code}`)));
        });
        const unlock = await new Promise((resolve, reject) => {
          const child = spawn(keygenBin, ['-y', '-f', keyFile], {
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, ...session.env },
          });
          let out = '';
          let err = '';
          child.stdout.on('data', d => { out += d.toString('utf8'); });
          child.stderr.on('data', d => { err += d.toString('utf8'); });
          child.on('error', reject);
          child.on('close', code => resolve({ code, out, err }));
        });
        assert.equal(unlock.code, 0, `ssh-keygen -y failed: ${unlock.err}`);
        assert.match(unlock.out, /^ssh-ed25519 /);
        assert.equal(session.getUsageCount(), 1);
      });
    }

    // Consume remaining allowed uses, then verify 429 rate limit.
    while (session.getUsageCount() < 2) {
      const okBody = await new Promise((resolve, reject) => {
        http.get({
          host: '127.0.0.1',
          port,
          path: '/',
          headers: { 'x-harness-askpass-token': token, 'x-harness-askpass-prompt': "deploy@10.0.0.5's password: " },
        }, res => {
          let body = '';
          res.on('data', d => { body += d.toString('utf8'); });
          res.on('end', () => resolve({ status: res.statusCode, body }));
        }).on('error', reject);
      });
      assert.equal(okBody.status, 200);
      assert.equal(okBody.body, `${secret}\n`);
    }
    const overLimit = await new Promise((resolve, reject) => {
      http.get({
        host: '127.0.0.1',
        port,
        path: '/',
        headers: { 'x-harness-askpass-token': token, 'x-harness-askpass-prompt': 'Password: ' },
      }, res => {
        res.resume();
        resolve(res.statusCode);
      }).on('error', reject);
    });
    assert.equal(overLimit, 429);
  } finally {
    await session.cleanup();
  }

  // Temp directory removed after cleanup.
  await assert.rejects(() => fs.stat(scriptDir));
});

test('buildRemoteSudoCommand and executeSshRunCommand handle sudo password stdin, SSH askpass env, and strict secret redaction', async () => {
  assert.equal(commandUsesSudo('sudo systemctl restart nginx'), true);
  assert.equal(commandUsesSudo('echo ok && sudo apt update'), true);
  assert.equal(commandUsesSudo('echo "not a command"'), false);

  // Simple leading sudo keeps single command form (compatible with restricted sudoers).
  const simple = buildRemoteSudoCommand('sudo systemctl restart nginx', { forceSudo: false, sudoPassword: 's3' });
  assert.equal(simple.remoteCommand, "sudo -S -p '' systemctl restart nginx");
  assert.equal(simple.stdinPayload, 's3\n');

  // Compound or explicit sudo: true wraps in `sudo -S -p '' -- sh -c '...'`.
  const compound = buildRemoteSudoCommand("echo 'ok' > /etc/test && systemctl reload nginx", { forceSudo: true, sudoPassword: 's3' });
  assert.equal(compound.remoteCommand, "sudo -S -p '' -- sh -c 'echo '\\''ok'\\'' > /etc/test && systemctl reload nginx'");
  assert.equal(compound.stdinPayload, 's3\n');

  const nopass = buildRemoteSudoCommand('apt update', { forceSudo: true, sudoPassword: '' });
  assert.equal(nopass.remoteCommand, "sudo -n -- sh -c 'apt update'");
  assert.equal(nopass.stdinPayload, null);

  await withTempEnv(async ({ workspace }) => {
    const sshSecret = 'SSH_TOP_SECRET_987!';
    const sudoSecret = 'SUDO_TOP_SECRET_654!';
    let capturedArgs = null;
    let capturedOpts = null;
    let capturedStdin = '';
    let askpassDirDuringRun = '';

    const run = (_bin, args, opts) => {
      capturedArgs = args;
      capturedOpts = opts;
      askpassDirDuringRun = opts.env?.SSH_ASKPASS ? path.dirname(opts.env.SSH_ASKPASS) : '';
      const fake = createFakeProcess({
        stdoutText: `ok root leaked=${sudoSecret} and ${sshSecret}\n`,
        stderrText: `notice ${sudoSecret}\n`,
        exitCode: 0,
        captureStdin: true,
      });
      fake.proc.once('close', () => { capturedStdin = fake.getStdin(); });
      return fake.proc;
    };

    const res = await executeSshRunCommand({
      host: '10.0.0.5',
      user: 'deploy',
      command: 'whoami',
      sudo: true,
      passwordAuth: true,
    }, {
      workspace,
      workspaceEditOnly: true,
      run,
      executable: 'ssh.exe',
      sshCredentials: { sshPassword: sshSecret, sudoPassword: sudoSecret },
    });

    assert.equal(res.exitCode, 0);
    assert.equal(res.usedSudo, true);
    assert.equal(res.usedSshPassword, true);
    assert.equal(capturedStdin, `${sudoSecret}\n`);
    assert.ok(capturedArgs.includes('BatchMode=no'));
    assert.ok(!capturedArgs.includes('BatchMode=yes'));
    assert.ok(capturedArgs.includes('NumberOfPasswordPrompts=1'));
    assert.ok(capturedArgs.includes('StrictHostKeyChecking=yes'));
    assert.ok(capturedArgs.includes('PermitLocalCommand=no'));
    assert.equal(capturedOpts.env.SSH_ASKPASS_REQUIRE, 'force');
    assert.ok(capturedOpts.env.SSH_ASKPASS);
    assert.equal(capturedArgs.at(-1), "sudo -S -p '' -- sh -c 'whoami'");

    // Both secrets strictly scrubbed from stdout & stderr, and askpass temp dir cleaned up.
    assert.equal(res.stdout.includes(sudoSecret), false);
    assert.equal(res.stdout.includes(sshSecret), false);
    assert.equal(res.stderr.includes(sudoSecret), false);
    assert.match(res.stdout, /\[REDACTED\]/);
    assert.ok(askpassDirDuringRun);
    await assert.rejects(() => fs.stat(askpassDirDuringRun));

    // Wrong sudo password sets sudoAuthFailed + sudoHint.
    const wrongSudo = await executeSshRunCommand({
      host: '10.0.0.5',
      user: 'deploy',
      command: 'whoami',
      sudo: true,
    }, {
      workspace,
      run: () => createFakeProcess({
        stderrText: 'sudo: 1 incorrect password attempt\n',
        exitCode: 1,
        captureStdin: true,
      }).proc,
      executable: 'ssh.exe',
      sshCredentials: { sudoPassword: 'wrong-pass' },
    });
    assert.equal(wrongSudo.exitCode, 1);
    assert.equal(wrongSudo.sudoAuthFailed, true);
    assert.match(wrongSudo.sudoHint, /sudo 密码不正确/);

    // Missing sudo password returns actionable hint to retry with sudo: true.
    const needSudo = await executeSshRunCommand({
      host: '10.0.0.5',
      user: 'deploy',
      command: 'sudo whoami',
    }, {
      workspace,
      run: () => createFakeProcess({
        stderrText: 'sudo: a terminal is required to read the password; either use the -S option...\n',
        exitCode: 1,
      }).proc,
      executable: 'ssh.exe',
    });
    assert.equal(needSudo.exitCode, 1);
    assert.match(needSudo.sudoHint, /sudo: true/);
  });
});

test('ssh_scan_files, ssh_manage_files, ssh_download, and scp_upload support sshPassword via askpass, drop -B on scp, and flag sshAuthFailed', async () => {
  await withTempEnv(async ({ workspace }) => {
    await fs.writeFile(path.join(workspace, 'demo.txt'), 'hello');

    // buildScpArgs uses -B without password, BatchMode=no + NumberOfPasswordPrompts=1 with password.
    const normScp = normalizeScpUploadArgs({ source: 'demo.txt', host: '10.0.0.5', user: 'deploy', remotePath: '/cloud/' });
    const noPassScp = buildScpArgs(normScp, path.join(workspace, 'demo.txt'), false, '');
    assert.ok(noPassScp.includes('-B'));
    const withPassScp = buildScpArgs(normScp, path.join(workspace, 'demo.txt'), false, '', { hasSshPassword: true });
    assert.ok(!withPassScp.includes('-B'));
    assert.ok(withPassScp.includes('BatchMode=no'));
    assert.ok(withPassScp.includes('NumberOfPasswordPrompts=1'));
    assert.ok(withPassScp.includes('StrictHostKeyChecking=yes'));

    // scp_upload with sshPassword passes SSH_ASKPASS env and cleans up.
    let scpEnv = null;
    const scpRes = await executeScpUpload({
      source: 'demo.txt',
      host: '10.0.0.5',
      user: 'deploy',
      remotePath: '/cloud/demo.txt',
      passwordAuth: true,
    }, {
      workspace,
      workspaceEditOnly: true,
      executable: 'scp.exe',
      sshCredentials: { sshPassword: 'scp-pass-123' },
      run: (_bin, args, opts) => {
        scpEnv = opts.env;
        assert.ok(args.includes('BatchMode=no'));
        return createFakeProcess({ stdoutText: 'uploaded scp-pass-123', exitCode: 0 }).proc;
      },
    });
    assert.equal(scpRes.uploaded, true);
    assert.equal(scpRes.usedSshPassword, true);
    assert.equal(scpRes.stdout.includes('scp-pass-123'), false);
    assert.equal(scpEnv.SSH_ASKPASS_REQUIRE, 'force');
    await assert.rejects(() => fs.stat(path.dirname(scpEnv.SSH_ASKPASS)));

    // ssh_scan_files auth failure with sshPassword redacts secret and marks sshAuthFailed.
    await assert.rejects(
      () => executeSshScanFiles({ host: '10.0.0.5', user: 'deploy', passwordAuth: true }, {
        workspace,
        executable: 'ssh.exe',
        sshCredentials: { sshPassword: 'bad-scan-secret' },
        run: (_bin, args, opts) => {
          assert.ok(args.includes('BatchMode=no'));
          assert.equal(opts.env.SSH_ASKPASS_REQUIRE, 'force');
          return createFakeProcess({ stderrText: 'deploy@10.0.0.5: Permission denied (publickey,password). bad-scan-secret\n', exitCode: 255 }).proc;
        },
      }),
      err => err.status === 502 && err.sshAuthFailed === true && !err.message.includes('bad-scan-secret') && /密码或私钥口令不正确/.test(err.message),
    );

    // plan* in full mode pauses when passwordAuth=true or sudo=true without cached credentials, then auto-approves once cached.
    const planFullNeedSsh = await planSshScanFiles({ host: '10.0.0.5', user: 'deploy', passwordAuth: true }, { workspace, approvalMode: 'full', workspaceEditOnly: true });
    assert.equal(planFullNeedSsh.requiresApproval, true);
    assert.equal(planFullNeedSsh.sshAuthPrompt.needsSshPassword, true);

    const planFullCachedSsh = await planSshScanFiles({ host: '10.0.0.5', user: 'deploy', passwordAuth: true }, {
      workspace, approvalMode: 'full', workspaceEditOnly: true, sshAuthStatus: { hasSshPassword: true, hasSudoPassword: false },
    });
    assert.equal(planFullCachedSsh.requiresApproval, false);

    const planFullNeedSudo = await planSshRunCommand({ host: '10.0.0.5', user: 'deploy', command: 'apt update', sudo: true }, { workspace, approvalMode: 'full', workspaceEditOnly: true });
    assert.equal(planFullNeedSudo.requiresApproval, true);
    assert.equal(planFullNeedSudo.sshAuthPrompt.needsSudoPassword, true);

    const planFullCachedSudo = await planSshRunCommand({ host: '10.0.0.5', user: 'deploy', command: 'apt update', sudo: true }, {
      workspace, approvalMode: 'full', workspaceEditOnly: true, sshAuthStatus: { hasSshPassword: false, hasSudoPassword: true },
    });
    assert.equal(planFullCachedSudo.requiresApproval, false);

    const planManage = await planSshManageFiles({ action: 'mkdir', host: '10.0.0.5', remotePath: '/cloud/new', passwordAuth: true }, { workspace, approvalMode: 'full', workspaceEditOnly: true });
    assert.equal(planManage.requiresApproval, true);

    const planDownload = await planSshDownload({ host: '10.0.0.5', remotePath: '/cloud/a.txt', destination: 'downloads/a.txt', passwordAuth: true }, { workspace, approvalMode: 'full', workspaceEditOnly: true });
    assert.equal(planDownload.requiresApproval, true);

    const planScp = await planScpUpload({ source: 'demo.txt', host: '10.0.0.5', remotePath: '/cloud/demo.txt', passwordAuth: true }, { workspace, approvalMode: 'full', workspaceEditOnly: true });
    assert.equal(planScp.requiresApproval, true);

    // Ensure ssh_manage_files and ssh_download forward sshPassword & mark sshAuthFailed on failure.
    await assert.rejects(
      () => executeSshManageFiles({ action: 'read_file', host: '10.0.0.5', remotePath: '/cloud/a.txt' }, {
        workspace, executable: 'ssh.exe', sshCredentials: { sshPassword: 'manage-secret' },
        run: (_bin, args, opts) => {
          assert.ok(args.includes('BatchMode=no'));
          assert.equal(opts.env.SSH_ASKPASS_REQUIRE, 'force');
          return createFakeProcess({ stderrText: 'Permission denied (password). manage-secret\n', exitCode: 255 }).proc;
        },
      }),
      err => err.status === 502 && err.sshAuthFailed === true && !err.message.includes('manage-secret'),
    );
    await assert.rejects(
      () => executeSshDownload({ host: '10.0.0.5', remotePath: '/cloud/a.txt', destination: 'downloads/a.txt' }, {
        workspace, executable: 'ssh.exe', sshCredentials: { sshPassword: 'dl-secret' },
        run: (_bin, args, opts) => {
          assert.ok(args.includes('BatchMode=no'));
          assert.equal(opts.env.SSH_ASKPASS_REQUIRE, 'force');
          return createFakeProcess({ stderrText: 'Permission denied (password). dl-secret\n', exitCode: 255 }).proc;
        },
      }),
      err => err.status === 502 && err.sshAuthFailed === true && !err.message.includes('dl-secret'),
    );
  });
});

test('ApprovalManager and createApp approval API keep SSH/sudo passwords in memory only, never persist them, and support clearing', async () => {
  // ApprovalManager backward-compatibility: default returns boolean, withCredentials returns { approved, credentials }.
  const mgr = new ApprovalManager();
  let emittedFrame = null;
  const pBool = mgr.ask({
    runId: 'r1', toolName: 'write_file', args: { path: 'a.txt' }, summary: 'write',
    emit: frame => { emittedFrame = frame; },
  });
  mgr.decide(emittedFrame.id, true);
  assert.equal(await pBool, true);

  let emittedWithMeta = null;
  const pCreds = mgr.ask({
    runId: 'r1', toolName: 'ssh_run_command', args: { host: '10.0.0.5', command: 'whoami', sudo: true }, summary: 'sudo',
    metadata: { sshAuthPrompt: { hostKey: 'deploy@10.0.0.5:22', needsSudoPassword: true } },
    withCredentials: true,
    emit: frame => { emittedWithMeta = frame; },
  });
  assert.equal(emittedWithMeta.metadata.sshAuthPrompt.needsSudoPassword, true);
  mgr.decide(emittedWithMeta.id, true, { sudoPassword: 'ephemeral-pass', rememberForSession: true });
  const decision = await pCreds;
  assert.equal(decision.approved, true);
  assert.equal(decision.credentials.sudoPassword, 'ephemeral-pass');

  await withTempEnv(async ({ dataDir, workspace }) => {
    const app = await createApp({ dataDir, defaultWorkspace: workspace });
    const server = http.createServer(app);
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const created = await fetch(`${base}/api/sessions`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'ssh-auth-e2e' }),
      }).then(r => r.json());
      const sessionId = created.id;

      // Register a pending approval and submit credentials via POST /api/approvals/:id.
      let pendingId = '';
      const waitDecision = app.locals.harness.approvals.ask({
        runId: sessionId,
        toolName: 'ssh_run_command',
        args: { host: '10.0.0.5', user: 'deploy', command: 'apt update', sudo: true, passwordAuth: true },
        summary: 'sudo test',
        withCredentials: true,
        emit: frame => { pendingId = frame.id; },
      });

      // Invalid newline credential rejected with 400.
      const badRes = await fetch(`${base}/api/approvals/${pendingId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ approved: true, sudoPassword: 'bad\npass' }),
      });
      assert.equal(badRes.status, 400);

      // Valid credentials accepted with 200.
      const okRes = await fetch(`${base}/api/approvals/${pendingId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          approved: true,
          sshPassword: 'Ssh!E2E#Secret',
          sudoPassword: 'Sudo!E2E#Secret',
          rememberForSession: true,
        }),
      });
      assert.equal(okRes.status, 200);
      const resolved = await waitDecision;
      assert.equal(resolved.approved, true);
      assert.equal(resolved.credentials.sshPassword, 'Ssh!E2E#Secret');
      assert.equal(resolved.credentials.sudoPassword, 'Sudo!E2E#Secret');
      assert.equal(resolved.credentials.rememberForSession, true);

      // Store in session memory cache & verify GET/DELETE /api/sessions/:id/ssh-credentials.
      const hostKey = sshCredentialKey({ host: '10.0.0.5', user: 'deploy', port: 22 });
      app.locals.harness.sshCredentials.set(sessionId, hostKey, {
        sshPassword: resolved.credentials.sshPassword,
        sudoPassword: resolved.credentials.sudoPassword,
      });

      const statusRes = await fetch(`${base}/api/sessions/${sessionId}/ssh-credentials`).then(r => r.json());
      assert.deepEqual(statusRes.hosts, [{ hostKey, hasSshPassword: true, hasSudoPassword: true }]);
      assert.equal(JSON.stringify(statusRes).includes('Secret'), false);

      // planToolExecution with cached status auto-approves in full mode.
      const planAfterCache = await planToolExecution(
        'ssh_run_command',
        { host: '10.0.0.5', user: 'deploy', command: 'apt update', sudo: true, passwordAuth: true },
        {
          workspace,
          approvalMode: 'full',
          workspaceEditOnly: true,
          sshAuthStatus: app.locals.harness.sshCredentials.status(sessionId, hostKey),
        },
      );
      assert.equal(planAfterCache.requiresApproval, false);

      // Clear via DELETE endpoint.
      const delRes = await fetch(`${base}/api/sessions/${sessionId}/ssh-credentials`, { method: 'DELETE' }).then(r => r.json());
      assert.equal(delRes.cleared, true);
      assert.deepEqual(delRes.hosts, []);

      // Verify nothing containing either secret was written anywhere in dataDir.
      const walkText = async dir => {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) await walkText(full);
          else if (entry.isFile()) {
            const raw = await fs.readFile(full, 'utf8');
            assert.equal(raw.includes('Ssh!E2E#Secret'), false, `SSH secret leaked to ${full}`);
            assert.equal(raw.includes('Sudo!E2E#Secret'), false, `sudo secret leaked to ${full}`);
          }
        }
      };
      await walkText(dataDir);

      // Deleting a session also clears any cached credentials for that session.
      app.locals.harness.sshCredentials.set(sessionId, hostKey, { sudoPassword: 'temp-before-delete' });
      const delSessionRes = await fetch(`${base}/api/sessions/${sessionId}`, { method: 'DELETE' });
      assert.equal(delSessionRes.status, 200);
      assert.equal(app.locals.harness.sshCredentials.listHostKeys(sessionId).length, 0);
    } finally {
      await app.locals.harness.close();
      await new Promise(r => server.close(r));
    }
  });
});

test('applySshPasswordFlags and redactSshSecrets preserve security flags and scrub all occurrences', () => {
  const base = ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'PermitLocalCommand=no', '--', '10.0.0.5', 'ls'];
  const unchanged = applySshPasswordFlags(base, false);
  assert.deepEqual(unchanged, base);

  const upgraded = applySshPasswordFlags(base, true);
  assert.ok(upgraded.includes('BatchMode=no'));
  assert.ok(!upgraded.includes('BatchMode=yes'));
  assert.ok(upgraded.includes('NumberOfPasswordPrompts=1'));
  assert.ok(upgraded.includes('StrictHostKeyChecking=yes'));
  assert.ok(upgraded.includes('PermitLocalCommand=no'));
  assert.ok(upgraded.indexOf('NumberOfPasswordPrompts=1') < upgraded.indexOf('--'));

  const cleaned = redactSshSecrets('err: pass1 and pass123 and pass1', ['pass1', 'pass123']);
  assert.equal(cleaned, 'err: [REDACTED] and [REDACTED] and [REDACTED]');
});
