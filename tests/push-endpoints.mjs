// The push path end to end, short of a real browser: pair a device, subscribe, let the desktop
// ask for a wake-up, then decrypt what actually reached the fake push service. If this passes,
// a phone with notifications enabled receives the same bytes a browser can read.

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createVapidKeyPair } from '../relay-server/push.mjs';
import { startRelay } from '../relay-server/server.mjs';
import { planNotifications } from '../app/desktop/relay-client.mjs';
import { decryptPush, subscriptionKeyPair } from './lib/push-decrypt.mjs';

const results = [];
const check = (name, ok, note = '') => results.push({ name, ok: Boolean(ok), note });
const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');

const secret = 'test-pairing-secret-0123456789abcdef';
const relay = await startRelay({
  port: 0,
  relayToken: 'test-relay-token',
  pairCodeHash: sha256(secret),
  vapid: createVapidKeyPair(),
  vapidSubject: 'mailto:test@example.com',
  // Nothing leaves this process: the push service is a recorder.
  fetchImpl: async (url, options) => { sent.push({ url: String(url), options }); return { status: nextStatus }; },
});
const sent = [];
let nextStatus = 201;

try {
  // ---- pairing and the public key -----------------------------------------------------
  const paired = await fetch(`${relay.url}/pair`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ codeHash: sha256(secret) }),
  });
  const device = await paired.json();
  check('a device pairs', paired.status === 201 && /^[0-9a-f-]{36}$/.test(device.deviceId ?? ''));

  const keyResponse = await fetch(`${relay.url}/push/key`);
  const keyBody = await keyResponse.json();
  check('the public VAPID key is served', keyBody.key === relay.pushKey() && keyBody.key.length > 80);

  // ---- subscribe -----------------------------------------------------------------------
  const keys = subscriptionKeyPair();
  const subscribed = await fetch(`${relay.url}/phone/subscribe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${device.token}` },
    body: JSON.stringify({ deviceId: device.deviceId, subscription: keys.subscription }),
  });
  check('a subscription is accepted', subscribed.status === 200);
  check('one device is subscribed', relay.stats().subscribed === 1);

  // ---- a wake-up the browser could read ------------------------------------------------
  const envelope = { v: 1, id: '11111111-2222-3333-4444-555555555555', ts: new Date().toISOString(), type: 'push.hint', iv: 'AAAA', ct: 'BBBB' };
  const notified = await fetch(`${relay.url}/harness/notify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer test-relay-token' },
    body: JSON.stringify({ deviceId: device.deviceId, envelope }),
  });
  const notifyBody = await notified.json();
  check('the wake-up is sent', notified.status === 200 && notifyBody.pushed === true);
  check('exactly one push left the relay', sent.length === 1, `${sent.length}`);

  const pushed = sent[0];
  check('it went to the subscription endpoint', pushed.url === keys.subscription.endpoint);
  check('it is encrypted as aes128gcm', pushed.options.headers['content-encoding'] === 'aes128gcm');
  check('it carries a vapid token', String(pushed.options.headers.authorization ?? '').startsWith('vapid t='));
  check('it is marked high urgency', pushed.options.headers.urgency === 'high');

  const recovered = decryptPush({
    body: Buffer.from(pushed.options.body),
    privateKey: keys.privateKey,
    auth: keys.subscription.keys.auth,
  });
  check('a browser can decrypt it back to the sealed envelope', recovered.toString('utf8') === JSON.stringify(envelope));

  // ---- refusal paths -------------------------------------------------------------------
  const unauthorised = await fetch(`${relay.url}/harness/notify`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' },
    body: JSON.stringify({ deviceId: device.deviceId, envelope }),
  });
  check('a wrong relay token is refused', unauthorised.status === 401);

  const unknown = await fetch(`${relay.url}/harness/notify`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer test-relay-token' },
    body: JSON.stringify({ deviceId: '00000000-0000-0000-0000-000000000000', envelope }),
  });
  check('an unknown device is refused', unknown.status === 404);

  const huge = await fetch(`${relay.url}/harness/notify`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer test-relay-token' },
    body: JSON.stringify({ deviceId: device.deviceId, envelope: { ...envelope, ct: 'x'.repeat(4096) } }),
  });
  check('an oversized notification is refused', huge.status === 400);

  // ---- a subscription the browser dropped ----------------------------------------------
  nextStatus = 410;
  const gone = await fetch(`${relay.url}/harness/notify`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer test-relay-token' },
    body: JSON.stringify({ deviceId: device.deviceId, envelope }),
  });
  const goneBody = await gone.json();
  check('410 forgets the dead subscription', goneBody.pushed === false && relay.stats().subscribed === 0);

  const afterwards = await fetch(`${relay.url}/harness/notify`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer test-relay-token' },
    body: JSON.stringify({ deviceId: device.deviceId, envelope }),
  });
  const afterwardsBody = await afterwards.json();
  check('the next wake-up reports no subscription', afterwardsBody.pushed === false && afterwardsBody.reason === '未订阅通知。');

  // ---- explicit unsubscribe ------------------------------------------------------------
  nextStatus = 201;
  await fetch(`${relay.url}/phone/subscribe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${device.token}` },
    body: JSON.stringify({ deviceId: device.deviceId, subscription: keys.subscription }),
  });
  check('re-subscribing works', relay.stats().subscribed === 1);
  await fetch(`${relay.url}/phone/unsubscribe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${device.token}` },
    body: JSON.stringify({ deviceId: device.deviceId }),
  });
  check('unsubscribing clears it', relay.stats().subscribed === 0);

  const badSubscription = await fetch(`${relay.url}/phone/subscribe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${device.token}` },
    body: JSON.stringify({ deviceId: device.deviceId, subscription: { ...keys.subscription, endpoint: 'http://insecure.example/x' } }),
  });
  check('a plain-http subscription is refused', badSubscription.status === 400);
} finally {
  await relay.close();
}

// ---- when a wake-up is due ---------------------------------------------------------------
const snap = (approvals = [], questions = []) => ({ approvals, questions });
const approval = id => ({ approvalId: id, title: '项目整理', preview: 'node --check' });
const question = id => ({ questionId: id, title: '项目整理', question: '用哪个?' });

const state = { notified: new Set(), armed: false };
check('the first snapshot only primes', planNotifications(state, snap([approval('a1')])) === null && state.armed === true);
check('nothing is pushed for the primed item', planNotifications(state, snap([approval('a1')])) === null);
check('a new approval is pushed', planNotifications(state, snap([approval('a1'), approval('a2')]))?.first.text === 'node --check');
check('the same approval is not pushed twice', planNotifications(state, snap([approval('a1'), approval('a2')])) === null);
check('a new question is pushed as a question', planNotifications(state, snap([approval('a1'), approval('a2')], [question('q1')]))?.first.kind === 'question');
check('the counts describe everything pending', (() => {
  const payload = planNotifications(state, snap([approval('a3')], [question('q1'), question('q2')]));
  return payload && payload.approvals === 1 && payload.questions === 2;
})());
check('a resolved item is forgotten', planNotifications(state, snap([])) === null && state.notified.size === 0);
check('a re-asked approval (new id) notifies again', planNotifications(state, snap([approval('a5')])) !== null);
check('long text is clipped to what a notification shows', (() => {
  const payload = planNotifications(state, snap([{ approvalId: 'a6', title: 'x'.repeat(120), preview: 'y'.repeat(400) }]));
  return payload && payload.first.title.length <= 41 && payload.first.text.length <= 141;
})());

const failures = results.filter(item => !item.ok);
for (const item of results) console.log(`${item.ok ? 'ok  ' : 'FAIL'} ${item.name}${item.note ? ` — ${item.note}` : ''}`);
console.log(`\n${results.length - failures.length}/${results.length} checks passed`);
if (failures.length) process.exitCode = 1;
