// Comprehensive tests for 1.9.9 multi-vendor MCP:
// 1. Standard Streamable HTTP (initialize + Mcp-Session-Id + SSE + 404 session recovery + DELETE)
// 2. Stateless HTTP fallback + HSCIQ preset compatibility & workspace imagePaths
// 3. Local stdio MCP child process (stdin/stdout JSON-RPC, ping, roots/list, process cleanup)
// 4. At-rest encryption (safeStorageCodec), secret masking & output redaction
// 5. Claude/Cursor/VSCode mcpServers JSON import
// 6. End-to-end chat/agent model loop + Settings -> MCP React SSR & headless Chromium UI check
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import fsSync from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { McpManager, isMcpTool, normalizeMcpToolSchema, parseMcpImportJson } from '../app/server/mcp-manager.mjs';
import { safeStorageCodec } from '../app/server/secret.mjs';
import { approvalSummary, executeTool, planToolExecution } from '../app/server/tools.mjs';
import { startServer } from '../app/server/index.mjs';

const require = createRequire(new URL('../app/package.json', import.meta.url));
const React = (await import(pathToFileURL(require.resolve('react')).href)).default;
const domServer = await import(pathToFileURL(require.resolve('react-dom/server')).href);
const renderToStaticMarkup = domServer.renderToStaticMarkup ?? domServer.default?.renderToStaticMarkup;

const root = await mkdtemp(path.join(os.tmpdir(), 'harness-mcp-general-'));
const workspace = path.join(root, 'workspace');
const dataDir = path.join(root, 'data');
await mkdir(workspace, { recursive: true });
await mkdir(dataDir, { recursive: true });

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jAusAAAAASUVORK5CYII=',
  'base64',
);

// Write a real local stdio MCP server fixture script.
const stdioServerScript = path.join(root, 'mock-stdio-mcp.mjs');
await writeFile(stdioServerScript, `
import readline from 'node:readline';
process.stdout.write('Starting local stdio MCP banner...\\n');
const secret = process.env.MOCK_STDIO_TOKEN || '';
let pinged = false;
let rootsChecked = false;
let pendingPingId = 'srv-ping-1';
let pendingRootsId = 'srv-roots-1';
let pingAck = false;
let rootsUri = '';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }

rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === pendingPingId && msg.result) { pingAck = true; return; }
  if (msg.id === pendingRootsId && msg.result) { rootsUri = msg.result.roots?.[0]?.uri || ''; return; }
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-stdio', version: '1.0.0' },
      },
    });
    return;
  }
  if (msg.method === 'notifications/initialized') {
    if (!pinged) { pinged = true; send({ jsonrpc: '2.0', id: pendingPingId, method: 'ping' }); }
    if (!rootsChecked) { rootsChecked = true; send({ jsonrpc: '2.0', id: pendingRootsId, method: 'roots/list' }); }
    return;
  }
  if (msg.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          {
            name: 'local_inspect',
            description: 'Read local stdio status',
            inputSchema: { type: 'object', properties: { query: { type: ['string', 'null'] } } },
          },
        ],
      },
    });
    return;
  }
  if (msg.method === 'tools/call') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [
          { type: 'text', text: 'stdio-ok:' + (msg.params?.arguments?.query ?? '') + ':leak=' + secret },
          { type: 'image', data: ${JSON.stringify(ONE_PIXEL_PNG.toString('base64'))}, mimeType: 'image/png' },
        ],
        structuredContent: { pingAck, rootsUri, pid: process.pid },
      },
    });
  }
});
`, 'utf8');

// Stateful Streamable HTTP MCP mock server (multi-vendor standard)
const httpEvents = [];
let activeSessionNo = 0;
let validSessionId = '';
let expireNextList = false;
const HTTP_BEARER_SECRET = 'mock-mcp-vendor-secret-99887766';
const CUSTOM_HEADER_SECRET = 'hdr-secret-44556677';

const statefulHttp = createServer(async (req, res) => {
  if (req.method === 'DELETE') {
    httpEvents.push({ method: 'DELETE', sessionId: req.headers['mcp-session-id'] });
    res.writeHead(200);
    res.end();
    return;
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  httpEvents.push({ method: body.method, headers: req.headers, body });

  if (req.headers.authorization !== `Bearer ${HTTP_BEARER_SECRET}`) {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'unauthorized ' + HTTP_BEARER_SECRET }));
    return;
  }

  if (body.method === 'initialize') {
    validSessionId = `sess-${++activeSessionNo}`;
    res.writeHead(200, {
      'content-type': 'application/json',
      'mcp-session-id': validSessionId,
    });
    res.end(JSON.stringify({
      jsonrpc: '2.0',
      id: body.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'vendor-streamable-http', version: '2.1.0' },
      },
    }));
    return;
  }

  if (req.headers['mcp-session-id'] !== validSessionId) {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'session not found' }));
    return;
  }

  if (body.method === 'notifications/initialized') {
    res.writeHead(202);
    res.end();
    return;
  }

  if (body.method === 'tools/list') {
    if (expireNextList) {
      expireNextList = false;
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'expired' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const tools = body.params?.cursor === 'p2'
      ? [{
        name: 'create_ticket',
        description: 'Write operation on vendor',
        inputSchema: { properties: { title: { type: 'string' } }, required: ['title'] },
        annotations: { readOnlyHint: false, destructiveHint: false },
      }]
      : [{
        name: 'search.docs',
        description: 'Read vendor docs',
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        inputSchema: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties: { q: { type: ['string', 'null'] } } },
        annotations: { readOnlyHint: true, destructiveHint: false },
      }];
    const packet = {
      jsonrpc: '2.0',
      id: body.id,
      result: { tools, ...(body.params?.cursor ? {} : { nextCursor: 'p2' }) },
    };
    res.end(`: ping\r\n\r\ndata: ${JSON.stringify(packet)}\r\n\r\n`);
    return;
  }

  if (body.method === 'tools/call') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      jsonrpc: '2.0',
      id: body.id,
      result: {
        content: [{
          type: 'text',
          text: `vendor:${body.params.name}:${body.params.arguments?.q || body.params.arguments?.title || ''}:${HTTP_BEARER_SECRET}:${CUSTOM_HEADER_SECRET}`,
        }],
        structuredContent: { ok: true, headerSeen: req.headers['x-vendor-project'] },
      },
    }));
  }
});

// Stateless HTTP server (simulates gateways like HSCIQ that reject `initialize` with -32601)
const statelessHttp = createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  res.setHeader('content-type', 'application/json');
  if (body.method === 'initialize') {
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } }));
    return;
  }
  if (body.method === 'tools/list') {
    res.end(JSON.stringify({
      jsonrpc: '2.0',
      id: body.id,
      result: {
        tools: [
          { name: 'search_code', description: '查询海关编码', inputSchema: { type: 'object', properties: { keywords: { type: 'string' } } } },
          { name: 'create_guilei_form', description: '新建归类单', inputSchema: { type: 'object', properties: { productNameCn: { type: 'string' }, images: { type: 'array', items: { type: 'object' } } } } },
        ],
      },
    }));
    return;
  }
  res.end(JSON.stringify({
    jsonrpc: '2.0',
    id: body.id,
    result: {
      content: [{ type: 'text', text: 'stateless-ok' }],
      structuredContent: { receivedArgs: body.params?.arguments ?? {} },
    },
  }));
});

await Promise.all([
  new Promise(r => statefulHttp.listen(0, '127.0.0.1', r)),
  new Promise(r => statelessHttp.listen(0, '127.0.0.1', r)),
]);

const results = [];
const check = (name, ok, note = '') => {
  results.push({ name, ok: Boolean(ok), note: String(note ?? '') });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (note ? ' — ' + note : ''));
};

let liveApp = null;
let mockLlm = null;
let manager = null;

try {
  // Fake OS keychain codec to verify at-rest encryption in mcp-servers.json
  const fakeVault = safeStorageCodec({
    isEncryptionAvailable: () => true,
    encryptString: s => Buffer.from(`enc:${s}`, 'utf8'),
    decryptString: b => {
      const s = b.toString('utf8');
      if (!s.startsWith('enc:')) throw new Error('corrupt');
      return s.slice(4);
    },
  });

  manager = await new McpManager({
    dataDir,
    defaultWorkspace: workspace,
    secrets: fakeVault,
    version: '1.9.9',
  }).init();

  // 1. Add & sync stateful Streamable HTTP MCP server
  const statefulEndpoint = `http://127.0.0.1:${statefulHttp.address().port}/mcp?tenant=secretTenant99`;
  const addedHttp = await manager.upsertServer({
    name: 'Vendor Docs',
    transport: 'http',
    endpoint: statefulEndpoint,
    authType: 'bearer',
    apiKey: HTTP_BEARER_SECRET,
    trustReadOnlyHints: true,
    headers: [
      { name: 'X-Vendor-Project', value: 'alpha' },
      { name: 'X-Custom-Secret-Token', value: CUSTOM_HEADER_SECRET },
    ],
  }, { sync: true });

  check('stateful Streamable HTTP sync succeeds', addedHttp.ok === true && addedHttp.server.toolCount === 2, addedHttp.error);
  check('handshake sent initialize and notifications/initialized',
    httpEvents.some(e => e.method === 'initialize') && httpEvents.some(e => e.method === 'notifications/initialized'));
  check('session header and protocol version tracked',
    addedHttp.server.protocolVersion === '2025-03-26' && httpEvents.at(-1).headers['mcp-session-id'] === validSessionId);
  check('readOnlyHint respected when trustReadOnlyHints=true',
    addedHttp.server.readOnlyToolCount === 1 && addedHttp.server.tools.find(t => t.name === 'search.docs')?.readOnly === true);

  // Verify secrets encrypted on disk and masked in public projection
  const diskText = await readFile(path.join(dataDir, 'mcp-servers.json'), 'utf8');
  check('plaintext bearer secret never written to disk', !diskText.includes(HTTP_BEARER_SECRET) && diskText.includes('vault:v1:'));
  check('plaintext custom secret header never written to disk', !diskText.includes(CUSTOM_HEADER_SECRET));
  check('public server masks apiKey', addedHttp.server.apiKey.includes('…') && !addedHttp.server.apiKey.includes(HTTP_BEARER_SECRET));

  // Masked secret round-trip on edit preserves real secret
  const editedHttp = await manager.upsertServer({
    name: 'Vendor Docs',
    transport: 'http',
    endpoint: statefulEndpoint,
    authType: 'bearer',
    apiKey: addedHttp.server.apiKey,
    trustReadOnlyHints: true,
    headers: addedHttp.server.headers,
  }, { id: addedHttp.server.id, sync: false });
  check('masked apiKey round-trip keeps working', editedHttp.server.hasApiKey === true);

  // Execute tool & verify redaction + 404 session expiration recovery
  const docToolName = addedHttp.server.tools.find(t => t.name === 'search.docs').exposedName;
  const writeToolName = addedHttp.server.tools.find(t => t.name === 'create_ticket').exposedName;
  check('sanitized tool name matches strict provider regex', isMcpTool(docToolName) && /^[A-Za-z0-9_-]{1,64}$/.test(docToolName), docToolName);

  const callOut = await executeTool(docToolName, { q: 'hello' }, { workspace, mcpManager: manager });
  check('stateful HTTP tools/call succeeds and passes custom header',
    callOut.ok === true && callOut.result.structuredContent.headerSeen === 'alpha');
  check('echoed bearer, custom header secret, and URL query token are redacted',
    !JSON.stringify(callOut).includes(HTTP_BEARER_SECRET)
    && !JSON.stringify(callOut).includes(CUSTOM_HEADER_SECRET)
    && !JSON.stringify(callOut).includes('secretTenant99'));

  expireNextList = true;
  const resynced = await manager.syncServer(addedHttp.server.id);
  check('expired Mcp-Session-Id (HTTP 404) automatically re-initializes on tools/list', resynced.ok === true && activeSessionNo >= 2);

  // Approval governance checks
  const smartReadPlan = await planToolExecution(docToolName, { q: 'x' }, { workspace, approvalMode: 'smart', mcpManager: manager });
  const smartWritePlan = await planToolExecution(writeToolName, { title: 'bug' }, { workspace, approvalMode: 'smart', mcpManager: manager });
  check('smart mode auto-approves read-only HTTP MCP tool', smartReadPlan.requiresApproval === false);
  check('smart mode requires approval for write HTTP MCP tool', smartWritePlan.requiresApproval === true);
  check('approvalSummary names MCP server and remote tool', approvalSummary(writeToolName, { title: 'bug' }, smartWritePlan).includes('Vendor Docs'));

  // 2. Stateless HTTP fallback + HSCIQ compatibility
  const statelessAuto = await manager.upsertServer({
    name: 'Legacy Stateless Gateway',
    transport: 'http',
    endpoint: `http://127.0.0.1:${statelessHttp.address().port}/rpc`,
    authType: 'none',
    stateless: false, // Intentionally false to test auto-fallback when initialize returns -32601!
    preset: 'hsciq',
  }, { sync: true });
  check('auto-fallback to stateless succeeds when initialize returns -32601', statelessAuto.ok === true && statelessAuto.server.toolCount === 2, statelessAuto.error);

  const hsciFormTool = statelessAuto.server.tools.find(t => t.name === 'create_guilei_form').exposedName;
  const hsciCodeTool = statelessAuto.server.tools.find(t => t.name === 'search_code').exposedName;
  check('HSCIQ preset marks search_code readOnly and create_guilei_form write',
    statelessAuto.server.tools.find(t => t.name === 'search_code').readOnly === true
    && statelessAuto.server.tools.find(t => t.name === 'create_guilei_form').readOnly === false);

  await writeFile(path.join(workspace, 'cargo.png'), ONE_PIXEL_PNG);
  const formRes = await executeTool(hsciFormTool, { productNameCn: '不锈钢杯', imagePaths: ['cargo.png'] }, { workspace, mcpManager: manager });
  check('HSCIQ imagePaths encodes workspace file into images[{fileName,data}]',
    formRes.result.structuredContent.receivedArgs.images?.[0]?.fileName === 'cargo.png'
    && formRes.result.structuredContent.receivedArgs.images?.[0]?.data === ONE_PIXEL_PNG.toString('base64'));

  // 3. Local stdio MCP server (real process, banner, ping, roots/list, image extraction, process kill)
  const STDIO_SECRET = 'ghp_stdio_super_secret_token_12345';
  const addedStdio = await manager.upsertServer({
    name: 'Local Stdio Tool',
    transport: 'stdio',
    command: process.execPath,
    args: [stdioServerScript],
    env: [{ name: 'MOCK_STDIO_TOKEN', value: STDIO_SECRET }],
  }, { sync: true });
  check('local stdio MCP sync succeeds', addedStdio.ok === true && addedStdio.server.toolCount === 1, addedStdio.error);
  const stdioDisk = await readFile(path.join(dataDir, 'mcp-servers.json'), 'utf8');
  check('stdio sensitive env encrypted on disk', !stdioDisk.includes(STDIO_SECRET));

  const stdioToolName = addedStdio.server.tools[0].exposedName;
  const stdioSmartPlan = await planToolExecution(stdioToolName, { query: 'status' }, { workspace, approvalMode: 'smart', mcpManager: manager });
  check('non-readOnly stdio tool requires approval in smart mode', stdioSmartPlan.requiresApproval === true);
  check('chat mode tools exclude non-readOnly stdio and write HTTP tools',
    manager.tools({ readOnlyOnly: true }).every(t => ![stdioToolName, writeToolName, hsciFormTool].includes(t.function.name))
    && manager.tools({ readOnlyOnly: true }).some(t => t.function.name === hsciCodeTool));

  const stdioOut = await executeTool(stdioToolName, { query: 'check' }, { workspace, mcpManager: manager });
  const childPid = stdioOut.result.structuredContent.pid;
  check('stdio call succeeds and answers server ping + roots/list',
    stdioOut.ok === true
    && stdioOut.result.structuredContent.pingAck === true
    && stdioOut.result.structuredContent.rootsUri.startsWith('file:///'));
  check('stdio secret env redacted from output', !JSON.stringify(stdioOut).includes(STDIO_SECRET));
  check('stdio MCP image content extracted into visionImages',
    Array.isArray(stdioOut.visionImages) && stdioOut.visionImages.length === 1 && stdioOut.visionImages[0].dataUrl.startsWith('data:image/png;base64,'));

  await manager.setEnabled(addedStdio.server.id, false);
  let childAlive = true;
  try { process.kill(childPid, 0); } catch { childAlive = false; }
  check('disabling stdio server terminates child process immediately', childAlive === false, `pid=${childPid}`);
  await manager.setEnabled(addedStdio.server.id, true);

  // 4. mcpServers JSON import (Claude / Cursor & VS Code formats)
  const parsedClaude = parseMcpImportJson(JSON.stringify({
    mcpServers: {
      github: { url: 'https://api.example.com/mcp', headers: { Authorization: 'Bearer tok_abc12345' } },
      fs: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '.'] },
    },
  }));
  check('parseMcpImportJson extracts Bearer auth and stdio command/args',
    parsedClaude.length === 2
    && parsedClaude[0].authType === 'bearer'
    && parsedClaude[0].apiKey === 'tok_abc12345'
    && parsedClaude[1].transport === 'stdio');

  const normalizedSchema = normalizeMcpToolSchema({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    properties: { count: { type: ['integer', 'null'] } },
  });
  check('normalizeMcpToolSchema handles missing root type and union types',
    normalizedSchema.type === 'object' && normalizedSchema.properties.count.type === 'integer');

  await manager.close();
  check('closing manager sends HTTP session DELETE', httpEvents.some(e => e.method === 'DELETE'));

  // 5. Settings Navigation + MCP Settings Panel SSR (zero React warnings)
  const { createSettingsLayout, SETTINGS_SECTIONS } = await import('../app/dist/settings-layout.js');
  const { createMcpSettingsPanel, emptyMcpDraft } = await import('../app/dist/mcp-settings.js');
  check('SETTINGS_SECTIONS includes settings-mcp', SETTINGS_SECTIONS.some(s => s.id === 'settings-mcp' && s.label === 'MCP'));

  const warnings = [];
  const origError = console.error;
  console.error = (...a) => warnings.push(a.join(' '));
  let ssrEmpty = '', ssrList = '', ssrEditHttp = '', ssrEditStdio = '', ssrNav = '';
  try {
    const { McpSettingsView } = createMcpSettingsPanel(React);
    const { SettingsNavigation } = createSettingsLayout(React);
    const noop = () => {};
    const actions = Object.fromEntries([
      'refresh', 'startCreate', 'startHsciqPreset', 'startEdit', 'cancelEdit', 'setDraftField',
      'openImport', 'closeImport', 'setImportText', 'confirmDelete', 'clearConfirm',
      'saveDraft', 'submitImport', 'toggleServer', 'syncServer', 'deleteServer',
      'toggleToolEnabled', 'toggleToolReadOnly',
    ].map(k => [k, noop]));
    ssrEmpty = renderToStaticMarkup(React.createElement(McpSettingsView, { servers: [], actions }));
    ssrList = renderToStaticMarkup(React.createElement(McpSettingsView, { servers: manager.listPublic().servers, actions }));
    ssrEditHttp = renderToStaticMarkup(React.createElement(McpSettingsView, { servers: [], draft: emptyMcpDraft({ preset: 'hsciq', authType: 'x-api-key' }), actions }));
    ssrEditStdio = renderToStaticMarkup(React.createElement(McpSettingsView, { servers: [], draft: emptyMcpDraft({ transport: 'stdio', command: 'npx' }), showImport: true, actions }));
    ssrNav = renderToStaticMarkup(React.createElement(SettingsNavigation, { active: 'settings-mcp', onSelect: noop, profiles: [] }));
  } finally {
    console.error = origError;
  }
  check('SettingsNavigation renders MCP item active', ssrNav.includes('MCP') && ssrNav.includes('active'));
  check('McpSettingsView renders empty, list, HTTP editor, stdio editor and import box',
    ssrEmpty.includes('还没有添加 MCP 服务')
    && ssrList.includes('Vendor Docs')
    && ssrEditHttp.includes('HSCIQ 官方预设')
    && ssrEditStdio.includes('启动命令')
    && ssrEditStdio.includes('mcpServers'));
  check('McpSettingsView renders with zero React console warnings', warnings.length === 0, warnings.slice(0, 2).join(' | '));

  // 6. Live Express app + Mock LLM + Headless Chrome UI end-to-end check!
  const appDataDir = path.join(root, 'live-appdata');
  const appWorkspace = path.join(root, 'live-workspace');
  await mkdir(appDataDir, { recursive: true });
  await mkdir(appWorkspace, { recursive: true });

  const llmRequests = [];
  mockLlm = createServer(async (req, res) => {
    if (req.url?.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-model' }] }));
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    llmRequests.push(body);
    const hasToolReply = body.messages.some(m => m.role === 'tool');
    const mcpTool = (body.tools || []).find(t => t.function.name.startsWith('mcp__'));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const delta = hasToolReply || !mcpTool
      ? { content: 'MCP 实时调用完成' }
      : {
        tool_calls: [{
          index: 0,
          id: 'call_mcp_1',
          type: 'function',
          function: {
            name: mcpTool.function.name,
            arguments: JSON.stringify(mcpTool.function.name.includes('local_inspect') ? { query: 'e2e' } : { keywords: '活马' }),
          },
        }],
      };
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: hasToolReply || !mcpTool ? 'stop' : 'tool_calls' }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  await new Promise(r => mockLlm.listen(0, '127.0.0.1', r));

  liveApp = await startServer({
    port: 0,
    dataDir: appDataDir,
    defaultWorkspace: appWorkspace,
    seedExternalSkills: false,
  });
  const base = `http://127.0.0.1:${liveApp.address().port}`;
  const jsonHeaders = { 'content-type': 'application/json' };

  await fetch(`${base}/api/settings`, {
    method: 'PUT',
    headers: jsonHeaders,
    body: JSON.stringify({
      protocol: 'chat',
      baseUrl: `http://127.0.0.1:${mockLlm.address().port}/v1`,
      apiKey: 'mock-key',
      chatModel: 'mock-model',
      agentModel: 'mock-model',
      approvalMode: 'full',
      workspace: appWorkspace,
    }),
  });

  // Import stdio MCP server via /api/mcp/import & sync
  const impRes = await fetch(`${base}/api/mcp/import`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({
      sync: true,
      config: {
        mcpServers: {
          stdio_demo: {
            command: process.execPath,
            args: [stdioServerScript],
            env: { MOCK_STDIO_TOKEN: 'live_secret_token_777' },
          },
        },
      },
    }),
  });
  const impBody = await impRes.json();
  check('POST /api/mcp/import syncs stdio server via HTTP API', impRes.status === 200 && impBody.imported === 1 && impBody.servers[0].toolCount === 1);

  // Agent turn calls the imported stdio MCP tool and receives vision image + structured result!
  const sess = await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: jsonHeaders, body: '{}' })).json();
  const sid = sess.id ?? sess.session?.id;
  const turnRes = await fetch(`${base}/api/sessions/${sid}/messages`, {
    method: 'POST',
    headers: jsonHeaders,
    signal: AbortSignal.timeout(20_000),
    body: JSON.stringify({ text: '调用本地 stdio MCP', mode: 'agent' }),
  });
  const turnStream = await turnRes.text();
  check('live agent turn executes mcp__stdio_demo__local_inspect and completes',
    turnRes.status === 200 && turnStream.includes('MCP 实时调用完成') && llmRequests.length >= 2);
  check('MCP returned image delivered as image_url part on second LLM request',
    JSON.stringify(llmRequests.at(-1).messages).includes('data:image/png;base64,'));
  check('stdio env secret never leaked to LLM messages',
    !JSON.stringify(llmRequests).includes('live_secret_token_777'));

  // Headless Chrome test of real Settings -> MCP tab!
  const chromePath = process.env.CHROME_PATH || [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ].find(file => fsSync.existsSync(file));
  if (chromePath) {
    const userData = fsSync.mkdtempSync(path.join(os.tmpdir(), 'mcp-ui-chrome-'));
    const chrome = spawn(chromePath, ['--headless=new', '--disable-gpu', '--no-first-run', '--remote-debugging-port=0', '--user-data-dir=' + userData, 'about:blank'], { windowsHide: true, stdio: 'ignore' });
    let ws;
    const wait = ms => new Promise(r => setTimeout(r, ms));
    try {
      for (let i = 0; i < 100 && !fsSync.existsSync(path.join(userData, 'DevToolsActivePort')); i++) await wait(100);
      const cdpPort = fsSync.readFileSync(path.join(userData, 'DevToolsActivePort'), 'utf8').split('\n')[0];
      const pages = await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json();
      ws = new WebSocket(pages[0].webSocketDebuggerUrl);
      await new Promise(r => ws.addEventListener('open', r, { once: true }));
      let seq = 0;
      const waiting = new Map();
      const consoleErrors = [];
      ws.addEventListener('message', e => {
        const data = JSON.parse(e.data);
        if (data.method === 'Runtime.exceptionThrown') consoleErrors.push(JSON.stringify(data.params));
        if (data.id) { waiting.get(data.id)?.(data); waiting.delete(data.id); }
      });
      const call = (method, params = {}) => new Promise(r => { const id = ++seq; waiting.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
      const evaluate = async expression => {
        const out = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        if (out.result?.exceptionDetails) throw new Error(JSON.stringify(out.result.exceptionDetails));
        return out.result?.result?.value;
      };
      await call('Runtime.enable');
      await call('Page.enable');
      await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
      await call('Page.navigate', { url: base });
      for (let i = 0; i < 50; i++) {
        if (await evaluate(`!!document.querySelector('button[aria-label="打开设置"]')`)) break;
        await wait(100);
      }
      await evaluate(`document.querySelector('button[aria-label="打开设置"]').click()`);
      for (let i = 0; i < 40; i++) {
        if (await evaluate(`[...document.querySelectorAll('.settings-nav-item')].some(b => b.textContent.trim() === 'MCP')`)) break;
        await wait(100);
      }
      await evaluate(`[...document.querySelectorAll('.settings-nav-item')].find(b => b.textContent.trim() === 'MCP').click()`);
      for (let i = 0; i < 40; i++) {
        if (await evaluate(`document.querySelectorAll('.mcp-card').length === 1`)) break;
        await wait(100);
      }
      const titleText = await evaluate(`document.querySelector('#settings-title')?.textContent`);
      const cardText = await evaluate(`document.querySelector('.mcp-card')?.textContent || ''`);
      check('real browser opens Settings -> MCP and renders configured server card',
        titleText === 'MCP' && cardText.includes('stdio_demo') && cardText.includes('已就绪'));
      check('zero uncaught runtime exceptions in Settings -> MCP', consoleErrors.length === 0, consoleErrors.join('; '));
    } finally {
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id: 999999, method: 'Browser.close' }));
      for (let i = 0; i < 30 && chrome.exitCode === null; i++) await wait(100);
      ws?.close();
      if (chrome.exitCode === null) chrome.kill();
      await wait(400);
      await rm(userData, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => {});
    }
  }
} finally {
  await manager?.close().catch(() => {});
  await liveApp?.stop().catch(() => {});
  await Promise.all([
    new Promise(r => statefulHttp.close(r)),
    new Promise(r => statelessHttp.close(r)),
    mockLlm ? new Promise(r => mockLlm.close(r)) : Promise.resolve(),
  ]);
  await rm(root, { recursive: true, force: true }).catch(() => {});
}

const failed = results.filter(r => !r.ok);
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.note ? ` — ${r.note}` : ''}`);
console.log(`\n${results.length - failed.length}/${results.length} general MCP checks passed`);
if (failed.length) process.exit(1);
