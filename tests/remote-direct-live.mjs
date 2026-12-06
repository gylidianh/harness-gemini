// The one test that boots the real service: the direct link against the actual app.
//
// `remote-direct.mjs` uses a hand-built harness so it can assert exact payloads. This file does
// the opposite on purpose — a real `startServer`, a real control plane, a real session list —
// because "the phone talks to the app" is the whole feature and a fake harness would not catch
// a wiring mistake between the two modules.
//
// Run: node tests/remote-direct-live.mjs

import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startServer } from '../app/server/index.mjs';
import { createRemoteSettings } from '../app/desktop/remote-settings.mjs';
import { openPlain, sealPlain, utf8 } from '../app/shared/relay-protocol.mjs';

const results = [];
const check = (name, ok, note = '') => {
  results.push({ name, ok: Boolean(ok), note: String(note ?? '') });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${note ? ` — ${note}` : ''}`);
};

async function waitFor(predicate, { timeout = 8_000, interval = 30 } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, interval));
  }
  return false;
}

async function openStream(url, headers, onEvent) {
  const controller = new AbortController();
  const response = await fetch(url, { headers, signal: controller.signal });
  if (!response.ok || !response.body) throw new Error(`stream ${response.status}`);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  void (async () => {
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += value;
        let split;
        while ((split = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, split);
          buffer = buffer.slice(split + 2);
          let event = 'message';
          const data = [];
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) data.push(line.slice(5).trim());
          }
          if (data.length) await onEvent(event, JSON.parse(data.join('\n')));
        }
      }
    } catch { /* aborted */ }
  })();
  return { close: () => controller.abort() };
}

const dataDir = await fs.mkdtemp(path.join(tmpdir(), 'harness-live-'));
const workspace = await fs.mkdtemp(path.join(tmpdir(), 'harness-live-ws-'));
const freePort = await new Promise(resolve => {
  const probe = createServer();
  probe.listen(0, '127.0.0.1', () => { const port = probe.address().port; probe.close(() => resolve(port)); });
});

const server = await startServer({ port: 0, dataDir, defaultWorkspace: workspace });
const origin = `http://127.0.0.1:${server.address().port}`;
const settings = createRemoteSettings({
  dataDir,
  getOrigin: () => origin,
  getHarness: () => server.app.locals.harness,
  log: () => {},
});

await settings.start();
const enabled = await settings.enable({ mode: 'direct', port: freePort });
check('the real app starts the direct listener', enabled.mode === 'direct' && enabled.direct.state === 'listening');
check('the listener has a phone-facing address', enabled.url.startsWith('http://'), enabled.url);

const link = settings.pairLink().link;
const secret = /#c=([A-Za-z0-9_-]+)$/.exec(link)?.[1] ?? '';
check('the pairing link points at the listener and carries the secret', link === `${enabled.url}/#c=${secret}` && secret.length >= 32);

const base = `http://127.0.0.1:${freePort}`;
const digest = await crypto.subtle.digest('SHA-256', utf8(secret));
const codeHash = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
const paired = await (await fetch(`${base}/pair`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ codeHash, transport: 'plain' }),
})).json();
check('the real app pairs a phone', /^[0-9a-f-]{36}$/.test(paired.deviceId ?? ''), Object.keys(paired).join(','));

const status = settings.status();
check('the paired device shows up in the settings page', status.devices.some(device => device.deviceId === paired.deviceId));

let snapshot = null;
const replies = new Map();
const stream = await openStream(`${base}/phone/stream?deviceId=${paired.deviceId}`, {
  authorization: `Bearer ${paired.token}`,
  accept: 'text/event-stream',
}, (event, data) => {
  if (event !== 'message' || !data.envelope) return;
  const message = openPlain(data.envelope);
  if (message.type === 'pending.snapshot') snapshot = message.payload;
  if (message.type === 'result') replies.set(message.payload.replyTo, message.payload);
});
check('the real app pushes a snapshot to the phone', await waitFor(() => snapshot !== null));

const listEnvelope = sealPlain('invoke', { action: 'sessions.list', params: {} });
await fetch(`${base}/phone/invoke`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${paired.token}` },
  body: JSON.stringify({ deviceId: paired.deviceId, envelope: listEnvelope }),
});
check('the phone can list the real session store', await waitFor(() => replies.get(listEnvelope.id)?.ok === true));
check('an empty app reports an empty list, not an error', Array.isArray(replies.get(listEnvelope.id)?.data?.sessions), JSON.stringify(replies.get(listEnvelope.id)?.data ?? {}).slice(0, 120));

const pendingEnvelope = sealPlain('invoke', { action: 'pending.list', params: {} });
await fetch(`${base}/phone/invoke`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${paired.token}` },
  body: JSON.stringify({ deviceId: paired.deviceId, envelope: pendingEnvelope }),
});
check('the phone can read the real pending set', await waitFor(() => replies.get(pendingEnvelope.id)?.ok === true));

const store = server.app.locals.harness.store;
const before = Array.isArray(await store.listSessions()) ? (await store.listSessions()).length : -1;
check('the app store was not modified by reading it', before === 0, String(before));

stream.close();

// A revoke through the settings page must take effect on the live listener immediately.
await settings.revoke(paired.deviceId);
const revoked = await fetch(`${base}/phone/invoke`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${paired.token}` },
  body: JSON.stringify({ deviceId: paired.deviceId, envelope: sealPlain('invoke', { action: 'pending.list', params: {} }) }),
});
check('a revoked phone is refused by the real listener', revoked.status === 401);

const disabled = await settings.disable();
check('disabling closes the listener', disabled.direct.state === 'offline');
await settings.stop();
await server.stop();
await fs.rm(dataDir, { recursive: true, force: true });
await fs.rm(workspace, { recursive: true, force: true });

const failed = results.filter(result => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) process.exit(1);
