// Agent Teams over the real server: the routes exist, they are read-only, and the panel this
// feature ships is actually served by the app that will draw it. Nothing here calls a model.
//
// Run: node tests/teams-api.mjs

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../app/server/index.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(here, '..', 'src', 'dist');

const checks = [];
function check(name, ok, note = '') {
  checks.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${note ? ` — ${note}` : ''}`);
}

const dataDir = await mkdtemp(path.join(tmpdir(), 'hg-teams-'));
const server = await startServer({ port: 0, dataDir, defaultWorkspace: dataDir, distDir, seedExternalSkills: false });
const base = `http://127.0.0.1:${server.address().port}`;

try {
  const list = await fetch(`${base}/api/teams`);
  const listBody = await list.json();
  check('GET /api/teams answers', list.status === 200);
  check('an idle server has no teams', Array.isArray(listBody.teams) && listBody.teams.length === 0);

  const badLimit = await fetch(`${base}/api/teams?limit=not-a-number&sessionId=x`);
  check('a broken limit falls back instead of failing', badLimit.status === 200 && Array.isArray((await badLimit.json()).teams));

  const missing = await fetch(`${base}/api/teams/does-not-exist`);
  const missingBody = await missing.json().catch(() => ({}));
  check('an unknown team is 404', missing.status === 404);
  check('the 404 explains itself', /团队/.test(String(missingBody.error ?? '')));

  const index = await fetch(`${base}/`);
  const html = await index.text();
  check('the app page is served', index.status === 200 && html.includes('Harness Gemini'));
  check('the page loads the team panel module', html.includes('/team-panel.js'));
  check('the page loads the team panel styles', html.includes('/team-panel.css'));
  check('the panel module is loaded after the app root', html.indexOf('id="root"') < html.indexOf('/team-panel.js'));

  const panel = await fetch(`${base}/team-panel.js`);
  const panelText = await panel.text();
  check('the panel module is served', panel.status === 200);
  check('the panel module is JavaScript', /javascript/.test(String(panel.headers.get('content-type') ?? '')));
  check('the panel imports its view model', panelText.includes("./team-view.js"));
  check('the panel polls the team endpoints', panelText.includes('/api/teams'));
  check('the panel mounts outside the React root', panelText.includes("id: ROOT_ID") || panelText.includes("document.body.append"));
  // The dependency lines only ever worked once the root <svg> was created in the SVG namespace:
  // document.createElement('svg') is an HTML unknown element and renders nothing at all.
  check('the edge layer is real SVG', panelText.includes("createElementNS(SVG_NS, 'svg')"));
  check('the marker is built in the SVG namespace', panelText.includes("createElementNS(SVG_NS, 'marker')") && !panelText.includes('defs.innerHTML'));

  const view = await fetch(`${base}/team-view.js`);
  const viewText = await view.text();
  check('the view model is served', view.status === 200 && viewText.includes('buildLanes'));
  check('the view model has no server imports', !/from ['"]node:/.test(viewText));

  const css = await fetch(`${base}/team-panel.css`);
  const cssText = await css.text();
  check('the stylesheet is served', css.status === 200 && /text\/css/.test(String(css.headers.get('content-type') ?? '')));
  check('the stylesheet is scoped to the panel', cssText.includes('#hg-team-panel') && !/^\s*\.hg-lane\s*\{/m.test(cssText));

  const removed = await fetch(`${base}/api/teams`, { method: 'DELETE' });
  check('the team view cannot be mutated over HTTP', removed.status === 404 || removed.status === 405, String(removed.status));
} finally {
  await server.stop();
  await rm(dataDir, { recursive: true, force: true });
}

const failed = checks.filter(item => !item.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
if (failed.length) process.exit(1);
