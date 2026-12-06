// Renders the remote-connection panel outside Electron and checks each state.
// This is what catches a field named `deviceLimit` on one side and `device_limit` on the other.
//
// Usage: node tests/remote-ui.mjs
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(new URL('../app/package.json', import.meta.url));
const React = (await import(pathToFileURL(require.resolve('react')).href)).default;
const server = await import(pathToFileURL(require.resolve('react-dom/server')).href);
const renderToStaticMarkup = server.renderToStaticMarkup ?? server.default?.renderToStaticMarkup;
if (typeof renderToStaticMarkup !== 'function') throw new Error('react-dom/server 不可用');

const { createRemoteSettingsPanel } = await import('../app/dist/remote-settings.js');
const { RemoteSettingsView } = createRemoteSettingsPanel(React);

const results = [];
const check = (name, ok, note = '') => results.push({ name, ok: Boolean(ok), note: String(note) });

const noop = () => {};
const actions = Object.fromEntries([
  'setField', 'enable', 'disable', 'refresh', 'toggleLink', 'copyLink', 'revoke', 'rotate', 'clearConfirm', 'setDispatch',
  'setMode', 'switchMode', 'setPlainLan', 'toggleTunnel', 'installTunnel',
].map(name => [name, noop]));

function render(props) {
  const warnings = [];
  const original = console.error;
  console.error = (...args) => warnings.push(args.map(String).join(' '));
  try {
    const html = renderToStaticMarkup(React.createElement(RemoteSettingsView, {
      value: null, busy: '', error: '', link: '', form: { url: '', token: '' }, confirming: '', actions, ...props,
    }));
    return { html, warnings };
  } finally { console.error = original; }
}

const disabled = {
  enabled: false, configured: false, hasSecret: false, url: '', state: 'offline', error: '',
  dispatchEnabled: false, deviceLimit: 8, devices: [],
};
const enabled = {
  enabled: true, configured: true, hasSecret: true, url: 'https://relay.example.com',
  state: 'connected', error: '', dispatchEnabled: true, deviceLimit: 8,
  devices: [
    { deviceId: '11111111-2222-3333-4444-555555555555', label: '手机 1111·5555', live: true },
    { deviceId: '22222222-3333-4444-5555-666666666666', label: '手机 2222·6666', live: false },
  ],
};

// 1. Loading state.
const loading = render({});
check('loading state renders without a value', loading.html.includes('正在读取远程连接状态'));
check('loading state reports an error when there is one', render({ error: '读取失败。' }).html.includes('读取失败。'));

// 2. Disabled state shows the form and no device controls.
const off = render({ value: disabled });
check('disabled state offers the form', off.html.includes('启用远程连接') && off.html.includes('中继地址') && off.html.includes('中继令牌'));
check('disabled state hides device controls', !off.html.includes('已配对设备') && !off.html.includes('配对二维码'));
check('disabled state labels the relay as unconfigured', off.html.includes('尚未配置'));

// 3. Enabled state: status, devices, dispatch switch, rotate.
const on = render({ value: enabled });
check('enabled state shows the relay address', on.html.includes('https://relay.example.com'));
check('enabled state shows the device count', on.html.includes('2 / 8'));
check('enabled state lists every device', enabled.devices.every(device => on.html.includes(device.label)));
check('online and offline badges both render', on.html.includes('在线') && on.html.includes('离线'));
check('dispatch switch reflects the status', /type="checkbox"[^>]*checked|checked=""[^>]*type="checkbox"/.test(on.html));
check('rotate control is present', on.html.includes('轮换配对密钥'));

// 4. Two-step confirmation replaces the button label.
check('revoke asks once before acting', render({ value: enabled, confirming: enabled.devices[0].deviceId }).html.includes('确认撤销？'));
check('rotate asks once before acting', render({ value: enabled, confirming: 'rotate' }).html.includes('确认轮换？'));

// 4b. Direct mode: the panel that needs no server at all.
const directOff = {
  mode: 'direct', enabled: false, configured: false, hasSecret: false, url: '', state: 'offline', error: '',
  dispatchEnabled: false, deviceLimit: 8, devices: [], directPort: 8791, allowPlainLan: true, tunnelEnabled: false,
  direct: { state: 'offline', port: 0, urls: [], devices: 0, plainText: true, error: '' },
  tunnel: { state: 'stopped', url: '', reachable: false, error: '', installed: true, lines: [] },
};
const directOn = {
  ...directOff,
  enabled: true, configured: true, state: 'connected', url: 'http://192.168.1.20:8791',
  direct: {
    state: 'listening', port: 8791, devices: 1, plainText: true, error: '',
    urls: ['http://192.168.1.20:8791', 'http://10.0.0.14:8791'],
  },
};
const directOffHtml = render({ value: directOff }).html;
check('direct mode offers its own switch, not the relay form',
  directOffHtml.includes('开启免服务器直连') && !directOffHtml.includes('中继地址') && directOffHtml.includes('端口'));
check('both modes are offered as tabs', directOffHtml.includes('免服务器直连') && directOffHtml.includes('自建中继'));
const directOnHtml = render({ value: directOn }).html;
check('direct mode lists every LAN address', directOnHtml.includes('192.168.1.20:8791') && directOnHtml.includes('10.0.0.14:8791'));
check('direct mode offers the Cloudflare door', directOnHtml.includes('开启出门连接') && directOnHtml.includes('Cloudflare'));
check('direct mode exposes the plaintext switch', directOnHtml.includes('允许局域网明文直连'));
check('direct mode shows the listening port', directOnHtml.includes('本机端口 8791'));
check('a ready tunnel shows its https address', render({
  value: { ...directOn, tunnelEnabled: true, tunnel: { ...directOn.tunnel, state: 'ready', reachable: true, url: 'https://quiet-river.trycloudflare.com' } },
}).html.includes('https://quiet-river.trycloudflare.com'));
const tunnelFailed = render({
  value: { ...directOn, tunnelEnabled: true, tunnel: { ...directOn.tunnel, state: 'error', error: 'cloudflared 已退出（1）：no route', lines: ['line one', 'no route'] } },
}).html;
check('a failed tunnel shows its reason and log', tunnelFailed.includes('cloudflared 已退出') && tunnelFailed.includes('no route'));
check('a missing connector offers the download', render({
  value: { ...directOn, tunnel: { ...directOn.tunnel, state: 'missing', installed: false, error: '没有找到 cloudflared。' } },
}).html.includes('下载 cloudflared'));
const checkedCount = html => (html.match(/checked=""/g) ?? []).length;
check('both switches are off when nothing is enabled',
  checkedCount(render({ value: { ...directOn, dispatchEnabled: false, allowPlainLan: false } }).html) === 0);
check('each switch reflects its own status',
  checkedCount(render({ value: { ...directOn, dispatchEnabled: true, allowPlainLan: false } }).html) === 1
  && checkedCount(render({ value: { ...directOn, dispatchEnabled: false, allowPlainLan: true } }).html) === 1);

// 4d. 1.9.1: the mode tab has to follow the click, not the mode the main process reported.
// 1.9.0 highlighted whatever `value.mode` said, so clicking the other card changed nothing —
// the panel looked broken ("点不了").
const tabOn = html => {
  const match = /class="remote-mode on"[^>]*><strong>([^<]+)</.exec(html);
  return match ? match[1] : '';
};
const pickedDirect = render({ value: enabled, form: { mode: 'direct', url: '', token: '', port: '8791' } }).html;
check('the highlighted tab follows the click, not the reported mode', tabOn(pickedDirect) === '免服务器直连', tabOn(pickedDirect));
check('a picked mode that is not running offers one explicit switch',
  pickedDirect.includes('停用并切换到免服务器直连') && pickedDirect.includes('当前：自建中继'));
check('the switch card lets the port be changed before switching', pickedDirect.includes('type="number"'));
check('nothing to switch while the remote link is off',
  !render({ value: disabled, form: { mode: 'direct', url: '', token: '', port: '8791' } }).html.includes('停用并切换到'));
const offDirect = render({ value: disabled, form: { mode: 'direct', url: '', token: '', port: '8791' } }).html;
check('a relay config can be looked at as direct without saving anything',
  offDirect.includes('开启免服务器直连') && !offDirect.includes('中继令牌') && tabOn(offDirect) === '免服务器直连');
const pickedRelay = render({ value: directOn, form: { mode: 'relay', url: '', token: '', port: '8791' } }).html;
check('switching to the relay asks for the address right there',
  pickedRelay.includes('停用并切换到自建中继') && pickedRelay.includes('中继地址') && tabOn(pickedRelay) === '自建中继（VPS）', tabOn(pickedRelay));
check('the relay switch waits for an address before it can be pressed',
  /<button[^>]*disabled=""[^>]*>停用并切换到自建中继<\/button>/.test(pickedRelay));

// 5. The pairing link renders as a real QR path, and only when asked.
check('no QR without a link', !on.html.includes('remote-qr'));
const withLink = render({ value: enabled, link: 'https://relay.example.com/#c=' + 'A'.repeat(43) });
check('QR renders as one svg path', /class="remote-qr"/.test(withLink.html) && /<path d="M\d+ \d+h1v1h-1z/.test(withLink.html));
check('QR shows the manual link too', withLink.html.includes('#c=AAAA'));
check('QR keeps a white background for scanning', withLink.html.includes('fill="#ffffff"'));

// 6. A relay error from the main process is shown without breaking the panel.
check('relay errors are surfaced', render({ value: { ...enabled, state: 'error', error: '中继拒绝连接（401）。' } }).html.includes('中继拒绝连接'));

// 7. No React warnings in any state (missing keys, unknown props, invalid nesting).
const warnings = [...loading.warnings, ...off.warnings, ...on.warnings, ...withLink.warnings];
check('renders without React warnings', warnings.length === 0, warnings.slice(0, 3).join(' | '));

const failed = results.filter(result => !result.ok);
for (const result of results) console.log(`${result.ok ? 'ok  ' : 'FAIL'} ${result.name}${result.note ? ` — ${result.note}` : ''}`);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) process.exit(1);
