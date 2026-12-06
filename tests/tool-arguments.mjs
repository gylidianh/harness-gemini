// 2.0.8 tool-argument regression: loopback providers and isolated app/worker workspaces only.
// No user settings/sessions, vendor traffic, command execution or real write tools.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { completion } from '../app/server/provider.mjs';
import { createApp } from '../app/server/app.mjs';
import { incompleteReply, runSubagent } from '../app/server/subagent.mjs';
import { filterToolCalls, parseToolArguments, sanitizeToolHistory } from '../app/server/tool-arguments.mjs';

const DATA_URI = 'data:' + 'text/plain;base64,YWJjZGVm';
const call = (id, args, name = 'read_file', extra = {}) => ({ id, type: 'function', function: { name, arguments: args }, ...extra });
const tools = [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }];
async function mockServer(handler) {
  const requests = []; const errors = [];
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push(body); await handler(req, res, body, requests.length);
    } catch (error) { errors.push(error); if (!res.headersSent) res.writeHead(500); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, requests, errors,
    close: async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); assert.deepEqual(errors, []); } };
}
function jsonReply(res, protocol, calls = [], text = '') {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  if (protocol === 'anthropic') res.end(JSON.stringify({ content: [
    ...(text ? [{ type: 'text', text }] : []),
    ...calls.map(c => ({ type: 'tool_use', id: c.id, name: c.function.name, ...(Object.hasOwn(c.function, 'arguments') ? { input: c.function.arguments } : {}) })),
  ], stop_reason: calls.length ? 'tool_use' : 'end_turn' }));
  else if (protocol === 'responses') res.end(JSON.stringify({ output: [
    ...(text ? [{ type: 'message', content: [{ type: 'output_text', text }] }] : []),
    ...calls.map(c => ({ type: 'function_call', id: `item_${c.id}`, call_id: c.id, name: c.function.name, ...(Object.hasOwn(c.function, 'arguments') ? { arguments: c.function.arguments } : {}) })),
  ], status: 'completed' }));
  else res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: text, tool_calls: calls }, finish_reason: calls.length ? 'tool_calls' : 'stop' }] }));
}
function sse(res, packets) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.end(packets.map(packet => `data: ${JSON.stringify(packet)}\n\n`).join('') + 'data: [DONE]\n\n');
}
const chatDelta = calls => ({ choices: [{ delta: { tool_calls: calls } }] });
const chatFinish = reason => ({ choices: [{ delta: {}, finish_reason: reason }] });
function options(mock, protocol = 'chat') {
  return { settings: { baseUrl: mock.baseUrl, protocol, proxyMode: 'direct', approvalMode: 'full', maxToolRounds: 5 },
    model: 'fixture-model', messages: [{ role: 'user', content: 'fixture' }], tools, retries: 1, stream: true, signal: new AbortController().signal };
}
function assertPairs(messages) {
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === 'tool') assert.fail('orphan tool result');
    if (!message.tool_calls?.length) continue;
    const ids = message.tool_calls.map(c => c.id); const results = [];
    while (messages[i + 1]?.role === 'tool') results.push(messages[++i].tool_call_id);
    assert.deepEqual(results.toSorted(), ids.toSorted());
    for (const c of message.tool_calls) assert.equal(parseToolArguments(c.function.arguments).ok, true);
  }
}

test('outer-object validator keeps valid bytes/extra fields, blanks use ordinary required validation', () => {
  for (const value of [undefined, '', ' \r\n\t ']) assert.deepEqual(parseToolArguments(value), { ok: true, text: '{}', args: {} });
  for (const value of ['{', '[]', 'null', '0', 'false', '"hi"', null, [], 0, false]) assert.equal(parseToolArguments(value).ok, false);
  const text = ` { "content": ${JSON.stringify(DATA_URI)}, "quote": ${JSON.stringify("\"")}, "extra": 1 } `;
  const signed = call('signed', text, 'read_file', { extra_content: { google: { thought_signature: 'sig-data:image/png;base64,AAAA' } }, custom: 'keep' });
  signed.function.custom = { untouched: true };
  const filtered = filterToolCalls([signed]);
  assert.deepEqual(filtered.toolCalls, [signed]);
  assert.equal(filtered.toolCalls[0].function.arguments, text);
  assert.equal(incompleteReply({ toolCalls: [call('bad', '{')], finishReason: 'length' }), 'tool_cut');
  assert.equal(incompleteReply({ toolCalls: [call('bad', 'null')], finishReason: 'tool_calls' }), 'tool_invalid');
  assert.equal(incompleteReply({ toolCalls: [call('good', '{}'), call('bad', '{')], finishReason: 'length' }), null);
  assert.equal(incompleteReply({ toolCalls: [], finishReason: 'length' }, 'prefix'), 'length');
  assert.equal(incompleteReply({ toolCalls: [], finishReason: 'stop' }), 'empty');
});

for (const protocol of ['chat', 'responses', 'anthropic']) {
  test(`${protocol}: real provider inbound blank/missing/object/malformed/array/null/scalar filtering`, async () => {
    const missing = { id: 'missing', type: 'function', function: { name: 'read_file' } };
    const validObject = { path: 'fixture', nested: { uri: DATA_URI }, extra: 23 };
    const raw = ` { "path": "fixture", "content": ${JSON.stringify(DATA_URI)} } `;
    const calls = [missing, call('empty', protocol === 'anthropic' ? {} : ''), call('space', protocol === 'anthropic' ? {} : ' \t '), call('object', validObject), call('json', protocol === 'anthropic' ? validObject : raw),
      ...['{', [], null, 42, false, '[]', 'null', 'false', '"text"', ...(protocol === 'anthropic' ? ['{}', '{"path":"fixture"}', ''] : [])].map((v, i) => call(`bad${i}`, v))];
    const mock = await mockServer((req, res) => jsonReply(res, protocol, calls));
    try {
      const result = await completion(options(mock, protocol));
      assert.deepEqual(result.toolCalls.map(c => c.id), ['missing', 'empty', 'space', 'object', 'json']);
      assert.equal(result.invalidToolCalls.length, protocol === 'anthropic' ? 12 : 9);
      for (const c of result.toolCalls.slice(0, 3)) assert.equal(c.function.arguments, '{}');
      assert.deepEqual(JSON.parse(result.toolCalls[3].function.arguments), validObject);
      if (protocol !== 'anthropic') assert.equal(result.toolCalls[4].function.arguments, raw);
      assert.equal(mock.requests.length, 1);
    } finally { await mock.close(); }
  });
  test(`${protocol}: outbound history repair keeps valid pairs, signed metadata and historical side-effect evidence`, async () => {
    const signed = call('good', ` {"path":"fixture","uri":${JSON.stringify(DATA_URI)}} `, 'read_file', {
      extra_content: { google: { thought_signature: 'exact-signature' }, other: 'keep' }, vendor: { keep: true },
    });
    const history = [
      { role: 'user', content: 'fixture' },
      { role: 'assistant', content: 'mixed', tool_calls: [signed, call('bad', '{', 'write_file'), call('array', '[]'), call('null', null), call('scalar', 'false')] },
      ...['good', 'bad', 'array', 'null', 'scalar'].map(id => ({ role: 'tool', tool_call_id: id, content: id === 'bad' ? 'already wrote file; do not redo' : `${id}-result` })),
      { role: 'assistant', content: 'unfinished', tool_calls: [call('missing_result', '{}', 'run_command')] },
      { role: 'tool', tool_call_id: 'orphan', content: 'already ran command' },
      { role: 'user', content: 'continue without redoing work' },
    ];
    const before = JSON.stringify(history);
    const repaired = sanitizeToolHistory(history);
    assertPairs(repaired);
    assert.equal(repaired[1].tool_calls.length, 1);
    assert.deepEqual(repaired[1].tool_calls[0], signed);
    assert.match(JSON.stringify(repaired), /already wrote file/);
    assert.match(JSON.stringify(repaired), /already ran command/);
    const mock = await mockServer((req, res) => jsonReply(res, protocol, [], 'done'));
    try {
      await completion({ ...options(mock, protocol), messages: history });
      const body = mock.requests[0];
      if (protocol === 'chat') {
        assertPairs(body.messages);
        assert.deepEqual(body.messages[1].tool_calls[0], signed);
      } else if (protocol === 'responses') {
        const invocations = body.input.filter(x => x.type === 'function_call');
        assert.deepEqual(invocations.map(c => c.call_id), ['good']);
        assert.equal(invocations[0].arguments, signed.function.arguments);
        assert.deepEqual(body.input.filter(x => x.type === 'function_call_output').map(c => c.call_id), ['good']);
      } else {
        const uses = body.messages.flatMap(m => m.content.filter(p => p.type === 'tool_use'));
        assert.deepEqual(uses.map(c => c.id), ['good']);
        assert.deepEqual(uses[0].input, JSON.parse(signed.function.arguments));
        assert.deepEqual(body.messages.flatMap(m => m.content.filter(p => p.type === 'tool_result')).map(c => c.tool_use_id), ['good']);
      }
      assert.match(JSON.stringify(body), /already wrote file/);
      assert.equal(JSON.stringify(history), before);
    } finally { await mock.close(); }
  });
}

test('history duplicate IDs/results are demoted, not replayed as two side effects', () => {
  for (const results of [[{ role: 'tool', tool_call_id: 'dup', content: 'ran' }], [1, 2].map(n => ({ role: 'tool', tool_call_id: 'dup', content: `ran ${n}` }))]) {
    const history = [{ role: 'assistant', tool_calls: [call('dup', '{}'), call('dup', '{}')] }, ...results];
    const next = sanitizeToolHistory(history);
    assert.ok(next.every(m => m.role !== 'tool' && !m.tool_calls));
    assert.match(JSON.stringify(next), /ran/);
  }
});

test('indexed Chat deltas retain split names/IDs/metadata and parallel calls; no snapshot guessing', async () => {
  const signature = { google: { thought_signature: 'opaque-data:image/png;base64,AAAA' } };
  const mock = await mockServer((req, res, body, n) => {
    if (n === 1) sse(res, [
      chatDelta([{ index: 0, id: 'call_', function: { name: 'read_', arguments: '{"path":' }, extra_content: signature, vendor: 'keep' },
        { index: 1, id: 'second', function: { name: 'read_file', arguments: '' } }]),
      chatDelta([{ index: 0, id: 'first', function: { name: 'file', arguments: '"fixture"}' } },
        { index: 1, function: { arguments: ' {"path":"second"} ' } }]), chatFinish('tool_calls'),
    ]);
    else sse(res, [chatDelta([call('snapshot', '{"path":"a"}')]), chatDelta([call('snapshot', '{"path":"a","extra":1}')]), chatFinish('tool_calls')]);
  });
  try {
    const good = await completion(options(mock));
    assert.deepEqual(good.toolCalls.map(c => c.id), ['call_first', 'second']);
    assert.equal(good.toolCalls[0].function.name, 'read_file');
    assert.equal(good.toolCalls[0].vendor, 'keep');
    assert.deepEqual(good.toolCalls[0].extra_content, signature);
    assert.equal(good.toolCalls[1].function.arguments, ' {"path":"second"} ');
    const bad = await completion(options(mock));
    assert.equal(bad.toolCalls.length, 0); assert.equal(bad.invalidToolCalls.length, 1);
  } finally { await mock.close(); }
});

test('unindexed repeated complete snapshots without IDs are rejected, never invented as new calls', async () => {
  const c = { function: { name: 'read_file', arguments: '{"path":"fixture"}' } };
  const mock = await mockServer((req, res) => sse(res, [chatDelta([c]), chatDelta([c]), chatFinish('tool_calls')]));
  try {
    const result = await completion(options(mock));
    assert.equal(result.toolCalls.length, 0); assert.equal(result.invalidToolCalls.length, 1);
  } finally { await mock.close(); }
});

for (const protocol of ['anthropic', 'responses']) {
  test(`${protocol}: streaming good+cut+scalar blocks are filtered independently`, async () => {
    const mock = await mockServer((req, res) => {
      if (protocol === 'anthropic') sse(res, [
        ...['{"path":"fixture"}', '{', 'null'].flatMap((text, index) => [
          { type: 'content_block_start', index, content_block: { type: 'tool_use', id: `c${index}`, name: 'read_file', input: {} } },
          { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: text } },
          { type: 'content_block_stop', index },
        ]), { type: 'message_delta', delta: { stop_reason: 'max_tokens' } },
      ]);
      else sse(res, [
        ...['{"path":"fixture"}', '{', 'null'].flatMap((text, i) => [
          { type: 'response.output_item.added', item: { type: 'function_call', id: `i${i}`, call_id: `c${i}`, name: 'read_file', arguments: '' } },
          { type: 'response.function_call_arguments.delta', item_id: `i${i}`, delta: text },
        ]), { type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } },
      ]);
    });
    try {
      const result = await completion(options(mock, protocol));
      assert.deepEqual(result.toolCalls.map(c => c.id), ['c0']);
      assert.equal(result.invalidToolCalls.length, 2); assert.equal(result.finishReason, 'length');
    } finally { await mock.close(); }
  });
}

async function isolatedHarness(mock) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hg-args-208-'));
  const app = await createApp({ dataDir: path.join(dir, 'data'), defaultWorkspace: path.join(dir, 'workspace'), seedExternalSkills: false });
  const server = http.createServer(app); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const profile = app.locals.harness.store.settings.profiles[0];
  await app.locals.harness.store.updateSettings({ profiles: [{ ...profile, baseUrl: mock.baseUrl, proxyMode: 'direct', protocol: 'chat', chatModel: 'fixture', agentModel: 'fixture' }], activeProfileId: profile.id, approvalMode: 'full', maxToolRounds: 5, autoCompact: false });
  return { app, base, async close() { await app.locals.harness.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await rm(dir, { recursive: true, force: true }); } };
}
for (const mixed of [false, true]) {
  test(`full main app: ${mixed ? 'mixed valid+invalid' : 'invalid-only'} must resend without malformed tool history or side effects`, async () => {
    const signed = call('good', '', 'read_file', { extra_content: { google: { thought_signature: 'main-signature' } } });
    const mock = await mockServer((req, res, body, n) => {
      if (n === 1) jsonReply(res, 'chat', [...(mixed ? [signed] : []), call('bad', '{', 'run_command'), call('null', null, 'write_file'), call('array', '[]', 'write_file')]);
      else jsonReply(res, 'chat', [], 'fixture complete; no repeated operation');
    });
    const harness = await isolatedHarness(mock);
    try {
      const session = await (await fetch(`${harness.base}/api/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
      const response = await fetch(`${harness.base}/api/sessions/${session.id}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'agent', text: 'fixture-only task' }) });
      const events = await response.text(); assert.equal(response.status, 200);
      const saved = await harness.app.locals.harness.store.getSession(session.id);
      const answer = saved.messages.at(-1); assert.equal(answer.status, 'done', answer.error);
      assert.match(answer.text, /工具调用未执行/); assert.match(events, /fixture complete/);
      assert.equal(answer.tools.length, mixed ? 1 : 0);
      if (mixed) { assert.equal(answer.tools[0].name, 'read_file'); assert.equal(answer.tools[0].status, 'error'); assert.match(answer.tools[0].output, /path|路径|文件/); }
      assert.equal(mock.requests.length, 2); const followup = mock.requests[1].messages; assertPairs(followup);
      assert.match(JSON.stringify(followup), /已经得到结果的有效调用不要重做/);
      assert.equal(followup.flatMap(m => m.tool_calls || []).length, mixed ? 1 : 0);
      if (mixed) assert.deepEqual(followup.flatMap(m => m.tool_calls || [])[0], { ...signed, function: { ...signed.function, arguments: '{}' } });
      const workspace = await harness.app.locals.harness.store.ensureSessionWorkspace(saved);
      const files = await readdir(workspace); assert.ok(files.every(f => f.startsWith('.')), files.join(','));
    } finally { await harness.close(); await mock.close(); }
  });
}

for (const mixed of [false, true]) {
  test(`real subagent: ${mixed ? 'mixed' : 'invalid-only'} resend keeps pairs and never invokes rejected tools`, async () => {
    const invocations = [];
    const validArgs = { text: 'fixture note', uri: DATA_URI, quote: '"' };
    const signed = call('good', JSON.stringify(validArgs), 'team_note', { extra_content: { google: { thought_signature: 'worker-signature' } } });
    const mock = await mockServer((req, res, body, n) => {
      if (n === 1) jsonReply(res, 'chat', [...(mixed ? [signed] : []), call('bad', 'null', 'team_note'), call('array', [], 'team_note'), call('cut', '{', 'team_note')]);
      else jsonReply(res, 'chat', [], 'worker conclusion');
    });
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'hg-worker-args-208-'));
    try {
      const notices = []; const result = await runSubagent({ prompt: 'fixture', label: 'args regression', workspace,
        settings: options(mock).settings, model: 'fixture', tools: [{ type: 'function', function: { name: 'team_note', parameters: { type: 'object' } } }],
        signal: new AbortController().signal, onNotice: message => notices.push(message),
        teamTools: { run: async (name, args) => { invocations.push({ name, args }); return { fixture: true }; } },
      });
      assert.equal(result.status, 'done', result.error); assert.equal(result.text, 'worker conclusion');
      assert.equal(result.steps.length, mixed ? 1 : 0); assert.equal(invocations.length, mixed ? 1 : 0);
      if (mixed) assert.deepEqual(invocations[0].args, validArgs);
      assert.ok(notices.some(n => n.includes('工具调用未执行')));
      assert.equal(mock.requests.length, 2); assertPairs(mock.requests[1].messages);
      const replay = mock.requests[1].messages.flatMap(m => m.tool_calls || []);
      assert.equal(replay.length, mixed ? 1 : 0); if (mixed) assert.deepEqual(replay[0], signed);
      assert.match(JSON.stringify(mock.requests[1]), /重新发送|重新发出/);
    } finally { await mock.close(); await rm(workspace, { recursive: true, force: true }); }
  });
}


test('inbound duplicate call IDs cannot reach execution even when both arguments are valid', async () => {
  const mock = await mockServer((req, res) => jsonReply(res, 'chat', [call('dup', '{}'), call('dup', '{}')]));
  try {
    const result = await completion(options(mock));
    assert.equal(result.toolCalls.length, 0); assert.equal(result.invalidToolCalls.length, 2);
    assert.ok(result.invalidToolCalls.every(c => c.reason.includes('id 重复')));
  } finally { await mock.close(); }
});

test('main app preserves embedded data URI JSON and signature exactly in followup history', async () => {
  const raw = ' {"uri":' + JSON.stringify(DATA_URI) + ',"quote":"\\\""} ';
  const signed = call('good', raw, 'read_file', { vendor: 'untouched', extra_content: { google: { thought_signature: DATA_URI } } });
  const mock = await mockServer((req, res, body, n) => jsonReply(res, 'chat', n === 1 ? [signed] : [], n === 1 ? '' : 'done'));
  const harness = await isolatedHarness(mock);
  try {
    const session = await (await fetch(harness.base + '/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
    const response = await fetch(harness.base + '/api/sessions/' + session.id + '/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'agent', text: 'fixture' }) });
    await response.text(); assert.equal(mock.requests.length, 2);
    const saved = await harness.app.locals.harness.store.getSession(session.id);
    assert.equal(saved.messages.at(-1).status, 'done', saved.messages.at(-1).error);
    assertPairs(mock.requests[1].messages);
    assert.deepEqual(mock.requests[1].messages.flatMap(m => m.tool_calls || []), [signed]);
  } finally { await harness.close(); await mock.close(); }
});

for (const protocol of ['anthropic', 'responses']) {
  test(protocol + ': non-string stream fragments are rejected, never normalized to a runnable empty object', async () => {
    const mock = await mockServer((req, res) => {
      if (protocol === 'anthropic') sse(res, [
        { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'bad', name: 'read_file', input: {} } },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: null } },
        { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
      ]);
      else sse(res, [
        { type: 'response.output_item.added', item: { type: 'function_call', id: 'item', call_id: 'bad', name: 'read_file', arguments: '' } },
        { type: 'response.function_call_arguments.delta', item_id: 'item', delta: false },
        { type: 'response.completed', response: {} },
      ]);
    });
    try { const result = await completion(options(mock, protocol)); assert.equal(result.toolCalls.length, 0); assert.equal(result.invalidToolCalls.length, 1); }
    finally { await mock.close(); }
  });
}

test('subagent retains bounded truncated-tool self-rescue without ever executing malformed parameters', async () => {
  const mock = await mockServer((req, res) => sse(res, [chatDelta([{ index: 0, ...call('bad', '{', 'team_note') }]), chatFinish('length')]));
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'hg-worker-cut-208-'));
  try {
    let calls = 0;
    const result = await runSubagent({ prompt: 'fixture', label: 'cut', workspace, settings: options(mock).settings, model: 'fixture',
      tools: [{ type: 'function', function: { name: 'team_note', parameters: { type: 'object' } } }], signal: new AbortController().signal,
      teamTools: { run: async () => { calls++; return {}; } },
    });
    assert.equal(result.status, 'error'); assert.match(result.error, /截断/); assert.equal(calls, 0); assert.equal(result.steps.length, 0);
    assert.equal(mock.requests.length, 5);
    for (const body of mock.requests) { assertPairs(body.messages); assert.ok(body.messages.every(m => !m.tool_calls)); }
    assert.match(JSON.stringify(mock.requests[1]), /请重新发出完整的工具调用/);
  } finally { await mock.close(); await rm(workspace, { recursive: true, force: true }); }
});


test('main app mixed valid directory read + cut args executes valid read once before asking for resend', async () => {
  const valid = call('valid_read', ' {"path":"."} ', 'list_directory', { extra_content: { google: { thought_signature: 'read-signature' } } });
  const mock = await mockServer((req, res, body, n) => n === 1
    ? sse(res, [chatDelta([{ index: 0, ...valid }, { index: 1, ...call('bad_write', '{', 'write_file') }]), chatFinish('length')])
    : jsonReply(res, 'chat', [], 'read finished; do not repeat'));
  const harness = await isolatedHarness(mock);
  try {
    const session = await (await fetch(harness.base + '/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
    await (await fetch(harness.base + '/api/sessions/' + session.id + '/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'agent', text: 'fixture' }) })).text();
    const saved = await harness.app.locals.harness.store.getSession(session.id); const answer = saved.messages.at(-1);
    assert.equal(answer.status, 'done', answer.error); assert.equal(answer.tools.length, 1); assert.equal(answer.tools[0].status, 'done');
    assert.equal(mock.requests.length, 2); assertPairs(mock.requests[1].messages);
    assert.deepEqual(mock.requests[1].messages.flatMap(m => m.tool_calls || []), [valid]);
    assert.match(JSON.stringify(mock.requests[1]), /已经得到结果的有效调用不要重做/);
  } finally { await harness.close(); await mock.close(); }
});

test('Chat streaming repeated object snapshots are rejected instead of silently keeping the last object', async () => {
  const c = { index: 0, id: 'repeat_object', function: { name: 'read_file', arguments: { path: 'fixture' } } };
  const mock = await mockServer((req, res) => sse(res, [chatDelta([c]), chatDelta([c]), chatFinish('tool_calls')]));
  try {
    const result = await completion(options(mock)); assert.equal(result.toolCalls.length, 0); assert.equal(result.invalidToolCalls.length, 1);
  } finally { await mock.close(); }
});


test('main app illegal-only recovery has finite budget even with unlimited tool rounds', async () => {
  const mock = await mockServer((req, res) => jsonReply(res, 'chat', [call('bad', '{', 'write_file')]));
  const harness = await isolatedHarness(mock);
  try {
    await harness.app.locals.harness.store.updateSettings({ maxToolRounds: 0 });
    const session = await (await fetch(harness.base + '/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
    await (await fetch(harness.base + '/api/sessions/' + session.id + '/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'agent', text: 'fixture' }) })).text();
    const saved = await harness.app.locals.harness.store.getSession(session.id); const answer = saved.messages.at(-1);
    assert.equal(answer.status, 'error'); assert.match(answer.error, /连续 5 次/);
    assert.equal(answer.tools.length, 0); assert.equal(mock.requests.length, 5);
    for (const request of mock.requests) { assertPairs(request.messages); assert.ok(request.messages.every(m => !m.tool_calls)); }
  } finally { await harness.close(); await mock.close(); }
});
