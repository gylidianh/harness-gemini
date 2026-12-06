// Two things the phone page got wrong before: it guessed which conversation a dispatched task
// belonged to, and it had nowhere to show a notification state. Both are checked here — the
// behaviour against the control plane, and the wiring against the source the relay serves.

import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ACTIONS, createControlPlane } from '../app/server/control-plane.mjs';

const results = [];
const check = (name, ok, note = '') => results.push({ name, ok: Boolean(ok), note });
const throws = async fn => { try { await fn(); return ''; } catch (error) { return error?.message ?? String(error); } };

const ROOT = path.resolve(import.meta.dirname, '..');
const phoneHtml = await fs.readFile(path.join(ROOT, 'relay-server', 'phone.html'), 'utf8');
const sw = await fs.readFile(path.join(ROOT, 'relay-server', 'sw.js'), 'utf8');
const store = await fs.readFile(path.join(ROOT, 'relay-server', 'device-store.mjs'), 'utf8');
const relay = await fs.readFile(path.join(ROOT, 'relay-server', 'server.mjs'), 'utf8');

// ---- the list the picker shows -----------------------------------------------------------
const busyId = randomUUID();
const longTitle = `很长的标题${'用来测试截断'.repeat(8)}`;
const summaries = [
  { id: busyId, title: '整理报关单', updatedAt: '2026-05-01T10:00:00.000Z', messageCount: 4 },
  { id: randomUUID(), title: longTitle, updatedAt: '2026-05-01T09:00:00.000Z', messageCount: 1 },
  ...Array.from({ length: 18 }, (_, index) => ({
    id: randomUUID(),
    title: `会话 ${index + 1}`,
    updatedAt: `2026-04-${String(20 - (index % 19)).padStart(2, '0')}T08:00:00.000Z`,
  })),
  { id: 'not-a-uuid', title: '坏条目' },
];

const harness = {
  runs: new Map([[busyId, { id: busyId, finished: false, assistant: { status: 'running', tools: [] } }]]),
  approvals: { pending: new Map() },
  questions: { pending: new Map() },
  store: { settings: { approvalMode: 'ask' }, listSessions: async () => summaries },
};
const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-picker-'));
const plane = createControlPlane({ harness, origin: 'http://127.0.0.1:9', dataDir });

const listed = await plane.execute({ action: 'sessions.list', params: {}, deviceId: 'test' });
check('sessions.list is an allowed action', ACTIONS.has('sessions.list'));
check('the list is capped to what one envelope can carry', listed.sessions.length === 12, `${listed.sessions.length}`);
check('the total count is the real one', listed.total === summaries.length, `${listed.total}`);
check('the newest conversation is first', listed.sessions[0].sessionId === busyId);
check('a busy conversation is marked', listed.sessions[0].busy === true);
check('an idle conversation is not marked', listed.sessions[1].busy === false);
check('a long title is clipped', listed.sessions[1].title.length <= 41, `${listed.sessions[1].title.length}`);
check('malformed entries are dropped', !listed.sessions.some(item => item.sessionId === 'not-a-uuid'));
check('every entry carries a session id', listed.sessions.every(item => /^[0-9a-f-]{36}$/.test(item.sessionId)));
check('every entry carries an update time', listed.sessions.every(item => typeof item.updatedAt === 'string' && item.updatedAt.endsWith('Z')));
check('no message body is carried', listed.sessions.every(item => Object.keys(item).sort().join(',') === 'busy,sessionId,title,updatedAt'));
check('an unknown action is still refused', (await throws(() => plane.execute({ action: 'sessions.delete', params: {} }))).length > 0);

harness.store.listSessions = async () => { throw new Error('磁盘出错'); };
check('a broken store reports instead of throwing at the phone', (await throws(() => plane.execute({ action: 'sessions.list', params: {} }))).includes('磁盘出错'));

// ---- the page that shows it --------------------------------------------------------------
check('the phone asks for the session list', phoneHtml.includes("invoke('sessions.list'"));
check('the dispatch card has a picker', phoneHtml.includes('id="dispatchSession"'));
check('dispatch sends the picked session', phoneHtml.includes("const sessionId = $('dispatchSession').value;"));
check('dispatch refuses to guess', phoneHtml.includes("if (!sessionId) throw new Error('请选择一个会话。');"));
check('the old guess is gone', !phoneHtml.includes('currentSession') && !phoneHtml.includes('lastSessions'));
check('the page explains an empty list', phoneHtml.includes('还没有会话，请先在电脑上新建一个。'));
check('the picker refreshes when opened', phoneHtml.includes("if (name === 'sessions') void refreshSessions();"));

// ---- notifications -----------------------------------------------------------------------
check('the page registers the worker', phoneHtml.includes("navigator.serviceWorker.register('/sw.js'"));
check('the worker is a module worker', phoneHtml.includes("{ scope: '/', type: 'module' }"));
check('the page asks for the public key', phoneHtml.includes("fetch('/push/key')"));
check('the page subscribes with that key', phoneHtml.includes('applicationServerKey: fromBase64Url(key.key)'));
check('the subscription is handed to the relay', phoneHtml.includes("fetch('/phone/subscribe'"));
check('turning it off unsubscribes', phoneHtml.includes("fetch('/phone/unsubscribe'"));
check('the page can say why it is unavailable', phoneHtml.includes("denied: '被系统拒绝'") && phoneHtml.includes("unsupported: '此浏览器不支持'"));
check('iOS needs a home-screen install', phoneHtml.includes('添加到主屏幕'));

// ---- one secret store, not two -----------------------------------------------------------
check('the page reads the device from IndexedDB', phoneHtml.includes('await load()') && phoneHtml.includes('readDevice'));
check('an old localStorage pairing is migrated', phoneHtml.includes('localStorage.removeItem(STORE_KEY)'));
check('nothing new is written to localStorage', !phoneHtml.includes('localStorage.setItem'));
check('the worker reads the same record', sw.includes("from './phone/device-store.mjs'"));
check('the worker uses the same protocol module', sw.includes("from './phone/relay-protocol.mjs'"));
check('only the store opens the database', !phoneHtml.includes('indexedDB.open') && !sw.includes('indexedDB.open') && store.includes('indexedDB.open'));
check('a broken record is refused, not half-used', store.includes('export function validDevice'));

// ---- the worker's behaviour --------------------------------------------------------------
check('a push becomes a notification', sw.includes("addEventListener('push'"));
check('the payload is decrypted before it is shown', sw.includes('await open(key, envelope)'));
check('an unreadable push still notifies', sw.includes('const fallback = {') && sw.includes('return fallback;'));
check('a forgettable phone is told to pair again', sw.includes('需要重新配对'));
check('an approval does not auto-dismiss', sw.includes('requireInteraction: notice.kind'));
check('the tray keeps one entry per app', sw.includes('tag: TAG'));
check('tapping focuses the open page', sw.includes('client.focus()'));
check('tapping with no page open opens one', sw.includes('self.clients.openWindow(targetUrl)') && sw.includes("scopeUrl('./')"));
check('a rotated subscription renews without clearing pairing', sw.includes("addEventListener('pushsubscriptionchange'") && !sw.includes('clearDevice'));

// ---- the relay serves all of it ----------------------------------------------------------
check('the relay serves the worker', relay.includes("route === '/sw.js'"));
check('the relay serves the shared store', relay.includes("route === '/phone/device-store.mjs'"));
check('the relay never stores a subscription on disk', !relay.includes('writeFile'));

await fs.rm(dataDir, { recursive: true, force: true });

const failures = results.filter(item => !item.ok);
for (const item of results) console.log(`${item.ok ? 'ok  ' : 'FAIL'} ${item.name}${item.note ? ` — ${item.note}` : ''}`);
console.log(`\n${results.length - failures.length}/${results.length} checks passed`);
if (failures.length) process.exitCode = 1;
