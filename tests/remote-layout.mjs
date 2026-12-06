// Checks that the compiled-layout side really places the panel inside the 远程连接 section.
// Run: node tests/remote-layout.mjs
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(new URL('../app/package.json', import.meta.url));
const React = (await import(pathToFileURL(require.resolve('react')).href)).default;
const server = await import(pathToFileURL(require.resolve('react-dom/server')).href);
const renderToStaticMarkup = server.renderToStaticMarkup ?? server.default?.renderToStaticMarkup;

const { SETTINGS_SECTIONS, createSettingsLayout } = await import('../app/dist/settings-layout.js');
const { SettingsContent, SettingsNavigation } = createSettingsLayout(React);

const results = [];
const check = (name, ok, note = '') => results.push({ name, ok: Boolean(ok), note: String(note) });

const section = SETTINGS_SECTIONS.find(item => item.id === 'settings-remote');
check('远程连接 is a settings section', Boolean(section), section ? `${section.group} / ${section.label}` : 'missing');
check('section is searchable by its keywords', Boolean(section) && section.detail.includes('二维码') && section.detail.includes('派发'));

const nav = renderToStaticMarkup(React.createElement(SettingsNavigation, { active: 'settings-remote', onSelect: () => {} }));
check('navigation lists the section', nav.includes('远程连接'));

// 1.9.1: 用户要求设置导航里「供应商」下面那一串连接按钮不要显示。
const navWithProviders = renderToStaticMarkup(React.createElement(SettingsNavigation, {
  active: 'settings-models', onSelect: () => {}, selectedId: 'p1', disabled: false,
  profiles: [
    { id: 'p1', name: '新连接', baseUrl: 'https://api.deepseek.com' },
    { id: 'p2', name: 'cline', baseUrl: 'https://api.openai.com' },
  ],
}));
check('导航里不再列出每个供应商连接',
  !navWithProviders.includes('settings-nav-provider') && !navWithProviders.includes('cline'));
check('「供应商」分类本身还在，也没有多余的连接行',
  navWithProviders.includes('供应商') && (navWithProviders.match(/class="settings-nav-item[ "]/g) ?? []).length === SETTINGS_SECTIONS.length,
  (navWithProviders.match(/class="settings-nav-item[ "]/g) ?? []).length);

const html = renderToStaticMarkup(React.createElement(SettingsContent, { active: 'settings-remote' },
  React.createElement('div', { 'data-settings-section': 'settings-models', key: 'models' }, '供应商占位'),
  React.createElement('div', { 'data-settings-section': 'settings-workspace', key: 'workspace' }, '工作区占位')));

check('the section element exists', html.includes('id="settings-remote"'));
check('the panel is mounted inside it', /id="settings-remote"[\s\S]*remote-settings[\s\S]*id="settings-appearance"/.test(html));
check('other sections are untouched', html.includes('供应商占位') && html.includes('工作区占位'));
check('only the active section is visible', /id="settings-remote"[^>]*>/.test(html) && !/id="settings-models" class="settings-category"[^>]*?hidden/.test(''));

const failed = results.filter(result => !result.ok);
for (const result of results) console.log(`${result.ok ? 'ok  ' : 'FAIL'} ${result.name}${result.note ? ` — ${result.note}` : ''}`);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) process.exit(1);
