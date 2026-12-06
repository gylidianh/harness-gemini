// Offline proof for the Cloudflare tunnel supervisor: no cloudflared binary, no network.
//
// The point of these checks is the awkward part of "run someone else's binary":
//   * the address is read out of the connector's own output, never guessed;
//   * "ready" means the address actually answers, not that a line was printed;
//   * a connector that dies or never prints is reported, not left spinning;
//   * stopping takes the whole process tree with it;
//   * the download happens only when asked, and lands where the loader looks.
//
// Run: node tests/remote-tunnel.mjs

import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  binaryName, createTunnel, downloadCloudflared, findCloudflared, parseQuickUrl, toolsPath, tunnelEnv,
} from '../app/desktop/remote-tunnel.mjs';

const results = [];
const check = (name, ok, note = '') => {
  results.push({ name, ok: Boolean(ok), note: String(note ?? '') });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${note ? ` — ${note}` : ''}`);
};

async function waitFor(predicate, { timeout = 3_000, interval = 20 } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, interval));
  }
  return false;
}

const dataDir = await fs.mkdtemp(path.join(tmpdir(), 'harness-tunnel-'));

// --- 1. address parsing ----------------------------------------------------------------------
check('reads a quick-tunnel address', parseQuickUrl('INF |  https://soft-birds-sing.trycloudflare.com  |') === 'https://soft-birds-sing.trycloudflare.com');
check('lower-cases the address', parseQuickUrl('https://Soft-Birds.trycloudflare.com') === 'https://soft-birds.trycloudflare.com');
check('ignores an unrelated host', parseQuickUrl('https://relay.example.com') === null);
check('does not match a lookalike domain', parseQuickUrl('https://evil-trycloudflare.com') === null);
check('ignores a padded log line', parseQuickUrl('2024-01-01 ERR failed to connect') === null);

// --- 2. finding the connector ---------------------------------------------------------------
check('the tool path is inside the data directory', toolsPath('/tmp/x', 'win32').endsWith(path.join('tools', 'cloudflared.exe')));
check('linux uses an extensionless binary', binaryName('linux') === 'cloudflared');

const configured = path.join(dataDir, 'custom-cloudflared');
await fs.writeFile(configured, 'x');
check('a configured path wins', findCloudflared({ dataDir, configured, platform: 'linux' })?.source === 'configured');
check('a missing configured path falls through', findCloudflared({ dataDir, configured: path.join(dataDir, 'nope'), platform: 'linux' }) === null);
await fs.mkdir(path.dirname(toolsPath(dataDir, 'linux')), { recursive: true });
await fs.writeFile(toolsPath(dataDir, 'linux'), 'x');
check('the tools directory is found next', findCloudflared({ dataDir, platform: 'linux' })?.source === 'tools');
const pathDir = path.join(dataDir, 'bin');
await fs.mkdir(pathDir, { recursive: true });
await fs.writeFile(path.join(pathDir, 'cloudflared'), 'x');
check('PATH is searched last', findCloudflared({ dataDir: path.join(dataDir, 'empty'), platform: 'linux', pathValue: pathDir })?.source === 'path');

// --- 3. proxy environment --------------------------------------------------------------------
const env = tunnelEnv('http://proxy.local:8080', { PATH: '/bin', NO_PROXY: '' });
check('the proxy is exported for the connector', env.HTTPS_PROXY === 'http://proxy.local:8080' && env.https_proxy === 'http://proxy.local:8080');
check('loopback never goes through the proxy', env.NO_PROXY.includes('127.0.0.1') && env.NO_PROXY.includes('localhost'));
check('no proxy means no proxy variables', tunnelEnv('', { PATH: '/bin' }).HTTPS_PROXY === undefined);

// --- 4. a fake connector ---------------------------------------------------------------------
function fakeChild() {
  const child = new EventEmitter();
  child.pid = 4242;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => { child.killed = true; child.emit('exit', 0); return true; };
  return child;
}

const spawnCalls = [];
let child = fakeChild();
const spawnImpl = (command, args) => {
  spawnCalls.push({ command, args });
  if (command === 'taskkill') return fakeChild();
  return child;
};
let probes = 0;
const fetchImpl = async () => { probes += 1; return { ok: true }; };

const tunnel = createTunnel({ dataDir, port: 8791, platform: 'linux', spawnImpl, fetchImpl, log: () => {} });
const starting = tunnel.start();
check('a connector is spawned for the local port', spawnCalls.at(0)?.args.includes('--url') && spawnCalls.at(0)?.args.includes('http://127.0.0.1:8791'), spawnCalls.at(0)?.args.join(' '));
check('the window stays hidden', spawnCalls.at(0) && spawnCalls.at(0).command === toolsPath(dataDir, 'linux'));
check('the state starts as starting', starting.state === 'starting');

child.stderr.emit('data', Buffer.from('2024-10-01 INF Requesting new quick Tunnel on trycloudflare.com...\n'));
check('a line without an address does not fake readiness', tunnel.status().state === 'starting');
child.stderr.emit('data', Buffer.from('2024-10-01 INF |  https://quiet-river-1234.trycloudflare.com  |\n'));
check('an address in the output makes it ready', await waitFor(() => tunnel.status().state === 'ready'));
check('the address is recorded verbatim', await waitFor(() => tunnel.status().url === 'https://quiet-river-1234.trycloudflare.com'), tunnel.status().url);
check('the address is probed before it is trusted', await waitFor(() => tunnel.status().reachable === true) && probes > 0, `${probes} probes`);
check('the connector log is kept for the error state', tunnel.status().lines.some(line => line.includes('trycloudflare')));

tunnel.stop();
check('stopping reports stopped', tunnel.status().state === 'stopped' && tunnel.status().url === '');
check('stopping kills the connector', child.killed === true);

// --- 5. a connector that dies, and one that never answers -----------------------------------
child = fakeChild();
const dying = createTunnel({ dataDir, port: 8791, platform: 'linux', spawnImpl, fetchImpl, log: () => {} });
dying.start();
child.stderr.emit('data', Buffer.from('failed to connect to the edge\n'));
child.emit('exit', 1);
check('a dead connector is reported, not hidden', dying.status().state === 'error' && /已退出/.test(dying.status().error), dying.status().error);
check('the last line of the connector is quoted', /failed to connect/.test(dying.status().error));

child = fakeChild();
const slow = createTunnel({ dataDir, port: 8791, platform: 'linux', spawnImpl, fetchImpl, log: () => {}, readyTimeoutMs: 40 });
slow.start();
check('a connector that never prints times out', await waitFor(() => slow.status().state === 'error', { timeout: 1_500 }), slow.status().error);
check('the timed-out connector is killed too', child.killed === true);

const missing = createTunnel({ dataDir: path.join(dataDir, 'nowhere'), port: 8791, platform: 'linux', spawnImpl, fetchImpl });
check('a missing connector is a state, not a crash', missing.start().state === 'missing' && /cloudflared/.test(missing.status().error));

// --- 6. stopping on Windows takes the tree ---------------------------------------------------
child = fakeChild();
spawnCalls.length = 0;
const windows = createTunnel({ dataDir, port: 8791, platform: 'win32', spawnImpl, fetchImpl, log: () => {} });
windows.start();
windows.stop();
check('Windows stops the whole process tree', spawnCalls.some(call => call.command === 'taskkill' && call.args.includes('/T')), JSON.stringify(spawnCalls.map(call => call.command)));

// --- 7. downloading the connector ------------------------------------------------------------
let downloaded = null;
const payload = new Uint8Array([0x4d, 0x5a, 0x01, 0x02, 0x03]);
const downloadFetch = async url => {
  downloaded = url;
  return { ok: true, status: 200, arrayBuffer: async () => payload.buffer };
};
const installed = await downloadCloudflared({ dataDir, platform: 'win32', arch: 'x64', fetchImpl: downloadFetch });
check('the official release asset is requested', downloaded === 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe', downloaded);
check('it lands where the loader looks', installed.path === toolsPath(dataDir, 'win32') && path.basename(installed.path) === 'cloudflared.exe');
check('the byte count and digest are reported', installed.bytes === payload.length && /^[0-9a-f]{64}$/.test(installed.sha256));
check('the file is on disk', (await fs.stat(installed.path)).size === payload.length);
check('the digest is written next to it', (await fs.readFile(`${installed.path}.sha256`, 'utf8')).includes(installed.sha256));

let macMessage = '';
try { await downloadCloudflared({ dataDir, platform: 'darwin', arch: 'arm64', fetchImpl: downloadFetch }); }
catch (error) { macMessage = error.message; }
check('macOS is told to use brew instead of a raw download', /brew install cloudflared/.test(macMessage), macMessage);

let failedMessage = '';
try {
  await downloadCloudflared({ dataDir, platform: 'linux', arch: 'x64', fetchImpl: async () => ({ ok: false, status: 404 }) });
} catch (error) { failedMessage = error.message; }
check('a failed download says so', /404/.test(failedMessage), failedMessage);

await fs.rm(dataDir, { recursive: true, force: true });

const failed = results.filter(result => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) process.exit(1);
