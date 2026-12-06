// Offline checks for the remote-connection settings module: what the settings page calls, and
// what the relay client is allowed to keep after each call. No Electron, no network.
//
// Usage: node tests/remote-settings.mjs
import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { createRemoteSettings, normalizeRelayConfig, normalizeRelayUrl } from '../app/desktop/remote-settings.mjs';

const hashSecret = secret => createHash('sha256').update(secret, 'utf8').digest('hex');
const results = [];
const check = (name, ok, note = '') => { results.push({ name, ok: Boolean(ok), note: String(note) }); };
const throws = async (fn) => { try { await fn(); return ''; } catch (error) { return error.message; } };

const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-remote-'));
const file = path.join(dataDir, 'relay-config.json');
const harness = { runs: new Map(), approvals: { pending: new Map() }, questions: { pending: new Map() }, store: { settings: { approvalMode: 'ask' } } };
const settings = createRemoteSettings({
  dataDir,
  getOrigin: () => 'http://127.0.0.1:9',
  getHarness: () => harness,
  log: () => {},
});

// 1. A missing config means the feature is off, not an error.
const initial = await settings.start();
check('starts disabled without a config file', initial.enabled === false && initial.configured === false);

// 2. Address validation refuses what a relay can never be.
check('rejects a url with credentials', (await throws(() => normalizeRelayUrl('https://user:pass@relay.example.com'))).length > 0);
for (const [label, run] of [
  ['non-http scheme', () => normalizeRelayUrl('ftp://relay.example.com')],
  ['query string', () => normalizeRelayUrl('https://relay.example.com/?x=1')],
  ['empty', () => normalizeRelayUrl('   ')],
  ['no token', () => settings.enable({ url: 'https://relay.example.com' })],
]) {
  const message = await throws(run);
  check(`refuses ${label}`, message.length > 0, message);
}
check('trailing slash is normalised', normalizeRelayUrl('https://relay.example.com///') === 'https://relay.example.com');

// 3. Enabling writes a usable config and hands back a pairing link.
const enabled = await settings.enable({ url: 'https://relay.example.com', relayToken: 'token-123' });
check('enable turns the link on', enabled.enabled === true && enabled.configured === true);
const saved = JSON.parse(await fs.readFile(file, 'utf8'));
check('config is written with a secret', /^[A-Za-z0-9_-]{32,128}$/.test(saved.pairSecret));
check('token is stored once', saved.relayToken === 'token-123');
const link = settings.pairLink();
check('pairing link carries the secret in the fragment', link.link.includes('#c=') && link.link.startsWith('https://relay.example.com/'), link.link.replace(/#c=.*/, '#c=<hidden>'));
check('link does not leak the token', !link.link.includes('token-123'));

// 4. Dispatch is off until asked for.
check('dispatch starts off', settings.status().dispatchEnabled === false);
const dispatchOn = await settings.setDispatch(true);
check('dispatch can be switched on', dispatchOn.dispatchEnabled === true);
const dispatchOff = await settings.setDispatch(false);
check('dispatch can be switched off again', dispatchOff.dispatchEnabled === false);

// 5. Devices survive a restart and can be revoked.
const deviceId = '11111111-2222-3333-4444-555555555555';
await fs.writeFile(file, JSON.stringify({ ...saved, devices: [{ deviceId }] }, null, 2));
const restarted = createRemoteSettings({ dataDir, getOrigin: () => 'http://127.0.0.1:9', getHarness: () => harness, log: () => {} });
const revived = await restarted.start();
check('a paired device is listed after a restart', revived.devices.some(device => device.deviceId === deviceId) && revived.devices[0].live === false);
const revivedLink = restarted.pairLink().link;
const revoked = await restarted.revoke(deviceId);
check('revoke removes the device', revoked.devices.length === 0);
check('revoke rejects an unknown device', (await throws(() => restarted.revoke('99999999-8888-7777-6666-555555555555'))).length > 0);

// 6. Rotating the secret invalidates every device and changes the link.
await fs.writeFile(file, JSON.stringify({ ...saved, devices: [{ deviceId }] }, null, 2));
const rotated = createRemoteSettings({ dataDir, getOrigin: () => 'http://127.0.0.1:9', getHarness: () => harness, log: () => {} });
await rotated.start();
const rotatedResult = await rotated.rotateSecret();
check('rotate clears every device', rotatedResult.devices.length === 0);
check('rotate changes the pairing link', rotatedResult.link !== revivedLink);
check('rotate keeps the relay address', rotatedResult.url === 'https://relay.example.com');

// 7. Disabling keeps the secret so re-enabling does not invalidate phones by accident.
const secretBefore = JSON.parse(await fs.readFile(file, 'utf8')).pairSecret;
const disabled = await rotated.disable();
const afterDisable = JSON.parse(await fs.readFile(file, 'utf8'));
check('disable switches the link off', disabled.enabled === false);
check('disable keeps the pairing secret', afterDisable.pairSecret === secretBefore);
check('pairing link is refused while disabled', (await throws(async () => rotated.pairLink())).includes('未启用'));

// 8. A damaged file is refused rather than half-applied.
await fs.writeFile(file, '{not json');
const broken = createRemoteSettings({ dataDir, getOrigin: () => 'http://127.0.0.1:9', getHarness: () => harness, log: () => {} });
const brokenStatus = await broken.start();
check('a damaged config does not throw on start', brokenStatus.enabled === false);
check('a damaged config is reported', brokenStatus.error.includes('JSON'), brokenStatus.error);

// 9. Unrelated saves must not silently mint a new secret.
const kept = normalizeRelayConfig({ enabled: true, url: 'https://relay.example.com', relayToken: 't', pairSecret: saved.pairSecret, devices: [] });
check('normalising keeps the given secret', kept.pairSecret === saved.pairSecret);
check('normalising caps devices', normalizeRelayConfig({ ...kept, devices: Array.from({ length: 20 }, (_, i) => `0000000${i % 10}-0000-0000-0000-000000000000`) }).devices.length <= 8);

// 10. Direct mode: no VPS, a real listener, and a pairing link that points at it.
const freePort = await new Promise(resolve => {
  const probe = createServer();
  probe.listen(0, '127.0.0.1', () => {
    const port = probe.address().port;
    probe.close(() => resolve(port));
  });
});
check('a config without a relay url is a direct config', normalizeRelayConfig({ enabled: false, pairSecret: saved.pairSecret }).mode === 'direct');
check('a config with a relay url stays a relay config', normalizeRelayConfig({ enabled: false, url: 'https://relay.example.com', pairSecret: saved.pairSecret }).mode === 'relay');
check('an old call with a url means relay mode', (await settings.enable({ url: 'https://relay.example.com', relayToken: 'token-123' })).mode === 'relay');
const plainPort = await throws(async () => settings.enable({ mode: 'direct', port: 80 }));
check('a privileged port is refused', plainPort.length > 0, plainPort);

const direct = await settings.enable({ mode: 'direct', port: freePort });
check('direct mode turns the link on', direct.enabled === true && direct.mode === 'direct');
check('direct mode is configured by listening, not by a url', direct.configured === true && direct.direct.state === 'listening');
check('direct mode reports its port', direct.direct.port === freePort, String(direct.direct.port));
check('direct mode ignores the saved relay address', direct.url !== 'https://relay.example.com' && /^http:\/\//.test(direct.url), direct.url);
const directLink = settings.pairLink();
check('the direct pairing link points at this machine', /^http:\/\/[0-9.]+:\d+\/#c=[A-Za-z0-9_-]+$/.test(directLink.link), directLink.link.replace(/#c=.*/, '#c=<hidden>'));
check('the tunnel is off until asked for', direct.tunnelEnabled === false && direct.tunnel.state === 'stopped');
check('a tunnel cannot be switched on in relay mode', (await throws(async () => {
  await settings.enable({ mode: 'relay', url: 'https://relay.example.com', relayToken: 'token-123' });
  await settings.setTunnel(true);
})).includes('免服务器直连'));

await settings.enable({ mode: 'direct', port: freePort });
const plainOff = await settings.setPlainLan(false);
check('the LAN plaintext transport can be switched off', plainOff.allowPlainLan === false);
const plainOn = await settings.setPlainLan(true);
check('and switched back on', plainOn.allowPlainLan === true);

const switchedBack = await settings.enable({ mode: 'relay', url: 'https://relay.example.com', relayToken: 'token-123' });
check('switching modes keeps the direct port for later', switchedBack.directPort === freePort, String(switchedBack.directPort));
check('switching modes keeps one pairing secret', (await fs.readFile(file, 'utf8')).includes(saved.pairSecret) === false || switchedBack.hasSecret === true);

const afterDirectDisable = await settings.disable();
check('disabling stops the listener', afterDirectDisable.enabled === false && afterDirectDisable.direct.state === 'offline');


// 11. Isolated concurrency regressions: use real disk writes and real HTTP pairing.
// The delay widens the old race deterministically; only this temp config is intercepted.
const raceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-remote-race-'));
const raceFile = path.join(raceDir, 'relay-config.json');
let downloads = 0;
let releaseDownload;
const downloadResponse = new Promise(resolve => { releaseDownload = resolve; });
const race = createRemoteSettings({
  dataDir: raceDir, getOrigin: () => 'http://127.0.0.1:9', getHarness: () => harness,
  platform: 'win32',
  fetchImpl: async () => { downloads += 1; return downloadResponse; },
});
const originalWriteFile = fs.writeFile;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const deadline = async (promise, label) => {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out: ${label}`)), 5000);
    })]);
  } finally { clearTimeout(timer); }
};
const readRace = async () => JSON.parse(await fs.readFile(raceFile, 'utf8'));
const isRaceWrite = target => String(target).startsWith(`${raceFile}.`);
let activeWrites = 0;
let maxWrites = 0;
try {
  await fs.writeFile(raceFile, JSON.stringify({
    mode: 'direct', enabled: false, pairSecret: saved.pairSecret, devices: [],
    directPort: freePort, allowPlainLan: true,
  }));
  fs.writeFile = async (target, ...args) => {
    if (!isRaceWrite(target)) return originalWriteFile(target, ...args);
    activeWrites += 1;
    maxWrites = Math.max(maxWrites, activeWrites);
    try { await delay(60); return await originalWriteFile(target, ...args); }
    finally { activeWrites -= 1; }
  };
  // start must finish reading before either mutation computes its next config.
  const initialized = await deadline(Promise.all([
    race.start(), race.setPlainLan(false), race.rotateSecret(),
  ]), 'initialization and concurrent mutations');
  let disk = await readRace();
  check('concurrent start, plaintext switch and rotation preserve both changes',
    disk.allowPlainLan === false && race.status().allowPlainLan === false
      && disk.pairSecret !== saved.pairSecret && initialized[2].link === '');
  check('config transactions never overlap temporary-file writes', maxWrites === 1, maxWrites);

  // Also exercise the live stop/start side effects, not only disabled-config updates.
  await race.enable({ mode: 'direct', port: freePort });
  await race.setPlainLan(true);
  const liveSecret = (await readRace()).pairSecret;
  await deadline(Promise.all([race.setPlainLan(false), race.rotateSecret()]), 'live switch and rotation');
  disk = await readRace();
  check('live concurrent switch and rotation leave one listener and matching disk state',
    disk.allowPlainLan === false && !race.status().allowPlainLan
      && disk.pairSecret !== liveSecret && race.status().direct.state === 'listening');

  const pair = async () => {
    const response = await fetch(`http://127.0.0.1:${freePort}/pair`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ codeHash: hashSecret(disk.pairSecret), transport: 'sealed' }),
      signal: AbortSignal.timeout(5000),
    });
    return { status: response.status, ...(await response.json()) };
  };
  const paired = await deadline(Promise.all([pair(), pair()]), 'two concurrent onPaired callbacks');
  disk = await readRace();
  check('two concurrent HTTP pairings both persist their device and token',
    paired.every(device => device.status === 201 && disk.devices.some(entry =>
      entry.deviceId === device.deviceId && entry.token === device.token))
      && disk.devices.length === 2 && race.status().devices.length === 2);
  check('pair callbacks use the same serial persistence queue', maxWrites === 1, maxWrites);

  // A real write error must reject only that caller; a queued successor must still run.
  let failNext = true;
  fs.writeFile = async (target, ...args) => {
    if (isRaceWrite(target) && failNext) {
      failNext = false;
      const error = new Error('injected config write failure');
      error.code = 'EIO';
      throw error;
    }
    return originalWriteFile(target, ...args);
  };
  const failed = await deadline(Promise.allSettled([
    race.setPlainLan(true), race.setDispatch(true),
  ]), 'queue recovery after failed save');
  disk = await readRace();
  check('failed save rejects without changing memory or disk',
    failed[0].status === 'rejected' && failed[0].reason.message.includes('injected')
      && !disk.allowPlainLan && !race.status().allowPlainLan);
  check('queue recovers after a write rejection and retains devices',
    failed[1].status === 'fulfilled' && disk.dispatchEnabled && race.status().dispatchEnabled
      && disk.devices.length === 2);

  // Pause rotation before commit; an old host can still finish authenticating a phone.
  // Its queued callback must not re-add a device after the new secret has been applied.
  let releaseWrite;
  let enteredWrite;
  const entered = new Promise(resolve => { enteredWrite = resolve; });
  const release = new Promise(resolve => { releaseWrite = resolve; });
  let holdNext = true;
  fs.writeFile = async (target, ...args) => {
    if (isRaceWrite(target) && holdNext) {
      holdNext = false;
      enteredWrite();
      await release;
    }
    return originalWriteFile(target, ...args);
  };
  const rotation = race.rotateSecret();
  await deadline(entered, 'rotation write gate');
  const latePair = pair().catch(() => null); // stop is allowed to close the old request.
  try {
    await deadline((async () => {
      while (race.status().direct.devices < 3) await delay(5);
    })(), 'old host pairing enters callback');
  } finally { releaseWrite(); }
  await deadline(Promise.all([rotation, latePair, race.stop()]), 'rotation, stale pairing and stop');
  disk = await readRace();
  check('late pairing from replaced host cannot resurrect a device after rotation', disk.devices.length === 0);
  check('queued stop completes without nested-queue deadlock', race.status().direct.state === 'offline');

  // stop queued immediately after enable must close the listener enabled by its predecessor.
  fs.writeFile = originalWriteFile;
  await deadline(Promise.all([race.enable({ mode: 'direct', port: freePort }), race.stop()]), 'enable then stop');
  check('concurrent enable and stop leave no live listener', race.status().direct.state === 'offline');

  const installs = [race.installTunnel(), race.installTunnel()];
  await deadline(Promise.all([race.setPlainLan(true), race.stop()]), 'stop during connector download');
  check('pending connector download does not block settings or stop', race.status().allowPlainLan === true);
  releaseDownload({ ok: true, arrayBuffer: async () => Buffer.from('isolated-test-binary-not-executed') });
  const installed = await deadline(Promise.all(installs), 'shared connector download');
  disk = await readRace();
  check('concurrent installs share download and preserve latest config when committing',
    downloads === 1 && disk.allowPlainLan && disk.tunnelPath === installed[0].installed.path
      && installed[0].installed.path === installed[1].installed.path);

} finally {
  fs.writeFile = originalWriteFile;
  await race.stop();
  await fs.rm(raceDir, { recursive: true, force: true });
}

settings.stop();
restarted.stop();
rotated.stop();
broken.stop();
await fs.rm(dataDir, { recursive: true, force: true });

const failed = results.filter(result => !result.ok);
for (const result of results) console.log(`${result.ok ? 'ok  ' : 'FAIL'} ${result.name}${result.note ? ` — ${result.note}` : ''}`);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) process.exit(1);
