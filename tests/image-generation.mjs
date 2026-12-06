import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { mkdtemp, rm } from 'node:fs/promises';
import { createApp } from '../app/server/app.mjs';
import { classifyImageModel, imagesEndpointFor } from '../app/server/provider.mjs';
import { validateImageBytes, decodeImageBase64, decodeImageDataUri } from '../app/server/media.mjs';

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makeTinyPng(width = 2, height = 2) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height, 0x7f);
  for (let row = 0; row < height; row++) raw[row * stride] = 0; // filter None
  const idat = deflateSync(raw);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function makeTinyGif() {
  // Valid 1x1 GIF89a
  return Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
}

const TINY_PNG = makeTinyPng();
const TINY_PNG_B64 = TINY_PNG.toString('base64');
const TINY_GIF = makeTinyGif();
const TINY_GIF_B64 = TINY_GIF.toString('base64');

async function startMockServer(handler) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBuffer = Buffer.concat(chunks);
    const rawText = rawBuffer.toString('utf8');
    let body = null;
    if ((req.headers['content-type'] || '').includes('application/json')) {
      try { body = rawText ? JSON.parse(rawText) : null; } catch { body = rawText; }
    } else {
      body = rawText;
    }
    await handler(req, res, body, rawBuffer);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

async function startHarness(profilePatch) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hg-image-test-'));
  const dataDir = path.join(dir, 'data');
  const workspace = path.join(dir, 'workspace');
  const app = await createApp({ dataDir, defaultWorkspace: workspace });
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const current = app.locals.harness.store.settings;
  const profile = current.profiles[0];
  await app.locals.harness.store.updateSettings({
    profiles: [{ ...profile, name: 'test', apiKey: 'sk-test-image-key', proxyMode: 'direct', ...profilePatch }],
    activeProfileId: profile.id,
    approvalMode: 'full',
  });
  return {
    base,
    app,
    async createSession() {
      const res = await fetch(`${base}/api/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      assert.equal(res.status, 201);
      return res.json();
    },
    async sendMessage(sessionId, payload) {
      const res = await fetch(`${base}/api/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const text = await res.text();
      const events = [];
      for (const block of text.split(/\n\n+/)) {
        const eventMatch = /^event:\s*(.+)$/m.exec(block);
        const dataMatch = /^data:\s*(.+)$/m.exec(block);
        if (eventMatch && dataMatch) {
          events.push({ event: eventMatch[1].trim(), data: JSON.parse(dataMatch[1]) });
        }
      }
      return { status: res.status, events, raw: text };
    },
    async getSession(sessionId) {
      const res = await fetch(`${base}/api/sessions/${sessionId}`);
      return res.json();
    },
    async close() {
      await app.locals.harness.close();
      await new Promise(resolve => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test('classifyImageModel and imagesEndpointFor cover GPT, OpenAI Images, and Gemini models', () => {
  assert.equal(classifyImageModel('gpt-image-1'), 'images');
  assert.equal(classifyImageModel('gpt-image-1.5'), 'images');
  assert.equal(classifyImageModel('gpt-image-2'), 'images');
  assert.equal(classifyImageModel('gpt-image-2.5-flare'), 'images');
  assert.equal(classifyImageModel('openai/gpt-image-1'), 'images');
  assert.equal(classifyImageModel('chatgpt-image-latest'), 'images');
  assert.equal(classifyImageModel('dall-e-3'), 'images');
  assert.equal(classifyImageModel('dall-e-2'), 'images');
  assert.equal(classifyImageModel('imagen-4.0-generate-001'), 'images');
  assert.equal(classifyImageModel('black-forest-labs/flux.1-pro'), 'images');

  assert.equal(classifyImageModel('gpt-6.2-sol'), 'responses-tool');
  assert.equal(classifyImageModel('gpt-6.2-astra'), 'responses-tool');
  assert.equal(classifyImageModel('gpt-6.1-sol'), 'responses-tool');
  assert.equal(classifyImageModel('gpt-5.2'), 'responses-tool');
  assert.equal(classifyImageModel('gpt-4.1'), 'responses-tool');
  assert.equal(classifyImageModel('gpt-4o'), 'responses-tool');
  assert.equal(classifyImageModel('o3'), 'responses-tool');

  assert.equal(classifyImageModel('gemini-2.5-flash-image'), 'chat');
  assert.equal(classifyImageModel('gemini-3-pro-image-preview'), 'chat');
  assert.equal(classifyImageModel('gpt-4o-image'), 'chat');
  assert.equal(classifyImageModel('gpt-4o-image-vip'), 'chat');
  assert.equal(classifyImageModel('openai/gpt-5-image'), 'chat');
  assert.equal(classifyImageModel('sora_image'), 'chat');
  assert.equal(classifyImageModel('preview-image'), 'chat');

  assert.equal(imagesEndpointFor('https://api.openai.com/v1'), 'https://api.openai.com/v1/images/generations');
  assert.equal(imagesEndpointFor('https://api.example.com'), 'https://api.example.com/v1/images/generations');
  assert.equal(imagesEndpointFor('https://api.cline.bot/api/v1', 'edits'), 'https://api.cline.bot/api/v1/images/edits');
  assert.equal(imagesEndpointFor('https://generativelanguage.googleapis.com/v1beta/openai'), 'https://generativelanguage.googleapis.com/v1beta/openai/images/generations');
});

test('media decodeImageBase64 and decodeImageDataUri validate real raster bytes even when declared MIME differs', () => {
  const pngMeta = validateImageBytes(TINY_PNG);
  assert.equal(pngMeta.mime, 'image/png');
  assert.equal(pngMeta.width, 2);

  const fromRaw = decodeImageBase64(TINY_GIF_B64);
  assert.equal(fromRaw.mime, 'image/gif');
  assert.equal(fromRaw.extension, 'gif');

  // Relay wraps GIF bytes under a data:image/png header: validated bytes decide the true MIME/extension.
  const mislabelled = decodeImageDataUri(`data:image/png;base64,${TINY_GIF_B64}`);
  assert.equal(mislabelled.mime, 'image/gif');
  assert.equal(mislabelled.extension, 'gif');
});

test('GPT mainline model (gpt-6.2-sol) on chat protocol routes to /v1/responses image_generation tool via SSE and deduplicates artifacts', async () => {
  const requests = [];
  const mock = await startMockServer(async (req, res, body) => {
    requests.push({ url: req.url, method: req.method, body });
    if (req.url === '/v1/responses') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      const writeEvent = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      writeEvent('response.created', { type: 'response.created', response: { id: 'resp_1' } });
      writeEvent('response.image_generation_call.in_progress', { type: 'response.image_generation_call.in_progress', item_id: 'ig_1' });
      writeEvent('response.image_generation_call.partial_image', { type: 'response.image_generation_call.partial_image', item_id: 'ig_1', partial_image_b64: TINY_PNG_B64 });
      writeEvent('response.image_generation_call.completed', { type: 'response.image_generation_call.completed', item_id: 'ig_1', result: TINY_PNG_B64, output_format: 'png' });
      writeEvent('response.output_item.done', { type: 'response.output_item.done', item: { id: 'ig_1', type: 'image_generation_call', status: 'completed', result: TINY_PNG_B64, output_format: 'png' } });
      writeEvent('response.completed', {
        type: 'response.completed',
        response: {
          id: 'resp_1',
          status: 'completed',
          output: [{ id: 'ig_1', type: 'image_generation_call', status: 'completed', result: TINY_PNG_B64, output_format: 'png' }],
          usage: { input_tokens: 12, output_tokens: 100, total_tokens: 112 },
        },
      });
      res.end();
      return;
    }
    res.writeHead(404).end();
  });

  const harness = await startHarness({
    protocol: 'chat',
    baseUrl: mock.baseUrl,
    chatModel: 'gpt-6.2-sol',
    agentModel: 'gpt-6.2-sol',
    imageModel: 'gpt-6.2-sol',
    reasoningEffort: 'low',
  });
  try {
    const session = await harness.createSession();
    const turn = await harness.sendMessage(session.id, { mode: 'image', text: '生成一张工程师' });
    assert.equal(turn.status, 200);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/v1/responses');
    assert.equal(requests[0].body.model, 'gpt-6.2-sol');
    assert.deepEqual(requests[0].body.tools, [{ type: 'image_generation' }]);
    assert.deepEqual(requests[0].body.tool_choice, { type: 'image_generation' });
    assert.equal(requests[0].body.reasoning, undefined);

    const saved = await harness.getSession(session.id);
    const assistant = saved.messages.at(-1);
    assert.equal(assistant.status, 'done');
    assert.equal(assistant.artifacts.length, 1);
    assert.equal(assistant.artifacts[0].mime, 'image/png');
    assert.match(assistant.text, /\/api\/artifacts\/[a-f0-9]{36}\.png/);

    const imgRes = await fetch(`${harness.base}${assistant.artifacts[0].url}`);
    assert.equal(imgRes.status, 200);
    assert.deepEqual(Buffer.from(await imgRes.arrayBuffer()), TINY_PNG);
  } finally {
    await harness.close();
    await mock.close();
  }
});

test('GPT mainline Responses API retries without tool_choice when gateway rejects tool_choice and handles JSON output', async () => {
  const bodies = [];
  const mock = await startMockServer(async (req, res, body) => {
    bodies.push(body);
    if (req.url === '/v1/responses' && body?.tool_choice?.type === 'image_generation') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Unsupported tool_choice value for image_generation' } }));
      return;
    }
    if (req.url === '/v1/responses') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'resp_2',
        status: 'completed',
        output: [
          { id: 'ig_2', type: 'image_generation_call', status: 'completed', result: TINY_PNG_B64, output_format: 'png' },
        ],
      }));
      return;
    }
    res.writeHead(404).end();
  });

  const harness = await startHarness({
    protocol: 'responses',
    baseUrl: mock.baseUrl,
    imageModel: 'gpt-6.2-sol',
  });
  try {
    const session = await harness.createSession();
    const turn = await harness.sendMessage(session.id, { mode: 'image', text: '画一只猫' });
    assert.equal(turn.status, 200);
    assert.equal(bodies.length, 2);
    assert.deepEqual(bodies[0].tool_choice, { type: 'image_generation' });
    assert.equal(bodies[1].tool_choice, undefined);
    assert.deepEqual(bodies[1].tools, [{ type: 'image_generation' }]);

    const saved = await harness.getSession(session.id);
    const assistant = saved.messages.at(-1);
    assert.equal(assistant.status, 'done');
    assert.equal(assistant.artifacts.length, 1);
  } finally {
    await harness.close();
    await mock.close();
  }
});

test('GPT mainline model gives actionable diagnostic error when relay rejects /responses and /chat/completions returns text refusal', async () => {
  const urls = [];
  const mock = await startMockServer(async (req, res) => {
    urls.push(req.url);
    if (req.url === '/v1/responses') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'responses endpoint not supported' } }));
      return;
    }
    if (req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '当前对话无法直接生成图片。你可以在绘图工具中使用这段提示词。' }, finish_reason: 'stop' }],
      }));
      return;
    }
    res.writeHead(404).end();
  });

  const harness = await startHarness({
    protocol: 'chat',
    baseUrl: mock.baseUrl,
    imageModel: 'gpt-6.2-sol',
  });
  try {
    const session = await harness.createSession();
    await harness.sendMessage(session.id, { mode: 'image', text: '生成一张工程师' });
    assert.deepEqual(urls, ['/v1/responses', '/v1/chat/completions']);
    const saved = await harness.getSession(session.id);
    const assistant = saved.messages.at(-1);
    assert.equal(assistant.status, 'error');
    assert.equal(assistant.artifacts.length, 0);
    assert.match(assistant.text, /当前对话无法直接生成图片/);
    assert.match(assistant.error, /gpt-6\.2-sol/);
    assert.match(assistant.error, /image_generation/);
    assert.match(assistant.error, /gpt-image-1/);
  } finally {
    await harness.close();
    await mock.close();
  }
});

test('gpt-image-1.5 uses /v1/images/generations without response_format and strips rejected extraBody fields (e.g. prompt_cache_key)', async () => {
  const calls = [];
  const mock = await startMockServer(async (req, res, body) => {
    calls.push({ url: req.url, body });
    if (req.url === '/v1/images/generations') {
      if ('response_format' in body) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: "Unknown parameter: 'response_format'." } }));
        return;
      }
      if ('prompt_cache_key' in body) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: "Unknown parameter: 'prompt_cache_key'." } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        created: 1700000000,
        data: [{ b64_json: TINY_PNG_B64, revised_prompt: 'An engineer in a lab' }],
        usage: { input_tokens: 10, output_tokens: 200, total_tokens: 210 },
      }));
      return;
    }
    res.writeHead(404).end();
  });

  const harness = await startHarness({
    protocol: 'responses',
    baseUrl: mock.baseUrl,
    imageModel: 'gpt-image-1.5',
    extraBody: '{"prompt_cache_key": "${sessionId}"}',
  });
  try {
    const session = await harness.createSession();
    await harness.sendMessage(session.id, { mode: 'image', text: '生成一张工程师' });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, '/v1/images/generations');
    assert.equal('response_format' in calls[0].body, false);
    assert.equal(typeof calls[0].body.prompt_cache_key, 'string');
    assert.equal('prompt_cache_key' in calls[1].body, false);

    const saved = await harness.getSession(session.id);
    const assistant = saved.messages.at(-1);
    assert.equal(assistant.status, 'done');
    assert.equal(assistant.artifacts.length, 1);
    assert.equal(assistant.artifacts[0].mime, 'image/png');
  } finally {
    await harness.close();
    await mock.close();
  }
});

test('dall-e-3 retries without response_format on 400 and downloads same-origin remote image URL', async () => {
  const calls = [];
  let mockOrigin = '';
  const mock = await startMockServer(async (req, res, body) => {
    calls.push({ url: req.url, method: req.method, body });
    if (req.url === '/v1/images/generations') {
      if (body?.response_format) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: "Unsupported parameter: 'response_format'." } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ url: `${mockOrigin}/generated/cat.png` }] }));
      return;
    }
    if (req.url === '/generated/cat.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(TINY_PNG);
      return;
    }
    res.writeHead(404).end();
  });
  mockOrigin = mock.origin;

  const harness = await startHarness({
    protocol: 'chat',
    baseUrl: mock.baseUrl,
    imageModel: 'dall-e-3',
  });
  try {
    const session = await harness.createSession();
    await harness.sendMessage(session.id, { mode: 'image', text: 'a cat' });
    assert.equal(calls[0].body.response_format, 'b64_json');
    assert.equal(calls[1].body.response_format, undefined);
    assert.equal(calls[2].url, '/generated/cat.png');

    const saved = await harness.getSession(session.id);
    const assistant = saved.messages.at(-1);
    assert.equal(assistant.status, 'done');
    assert.equal(assistant.artifacts.length, 1);
    assert.equal(assistant.artifacts[0].mime, 'image/png');
  } finally {
    await harness.close();
    await mock.close();
  }
});

test('gpt-image-1 sends reference attachment to multipart /v1/images/edits', async () => {
  let editRequest = null;
  const mock = await startMockServer(async (req, res, body, rawBuffer) => {
    if (req.url === '/v1/images/edits') {
      editRequest = { contentType: req.headers['content-type'], body, rawBuffer };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: TINY_PNG_B64 }] }));
      return;
    }
    res.writeHead(404).end();
  });

  const harness = await startHarness({
    protocol: 'chat',
    baseUrl: mock.baseUrl,
    imageModel: 'gpt-image-1',
  });
  try {
    const session = await harness.createSession();
    const uploadRes = await fetch(`${harness.base}/api/sessions/${session.id}/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ref.png', mime: 'image/png', data: `data:image/png;base64,${TINY_PNG_B64}` }),
    });
    assert.equal(uploadRes.status, 201);
    const uploaded = await uploadRes.json();

    await harness.sendMessage(session.id, { mode: 'image', text: '改成水彩风', attachments: [uploaded.ref] });
    assert.ok(editRequest);
    assert.match(editRequest.contentType, /multipart\/form-data;\s*boundary=/i);
    assert.match(editRequest.body, /name="model"[\s\S]*gpt-image-1/);
    assert.match(editRequest.body, /name="image"/);
    assert.ok(editRequest.rawBuffer.includes(TINY_PNG), 'multipart body must contain exact binary PNG bytes');

    const saved = await harness.getSession(session.id);
    const assistant = saved.messages.at(-1);
    assert.equal(assistant.status, 'done');
    assert.equal(assistant.artifacts.length, 1);
  } finally {
    await harness.close();
    await mock.close();
  }
});

test('Chat Completions image model supports modalities strip-retry, OpenRouter message.images, and remote URL validation + SSRF guard', async () => {
  let mockOrigin = '';
  const chatBodies = [];
  const otherServerHits = [];
  const otherServer = await startMockServer(async (req, res) => {
    otherServerHits.push(req.url);
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end(TINY_PNG);
  });

  const mock = await startMockServer(async (req, res, body) => {
    if (req.url === '/v1/chat/completions') {
      chatBodies.push(body);
      const userText = body?.messages?.[0]?.content ?? '';
      if (body?.modalities && userText === 'openrouter-images') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unknown parameter: modalities' } }));
        return;
      }
      if (userText === 'openrouter-images') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: '生成完成：',
              images: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${TINY_GIF_B64}` } }],
            },
            finish_reason: 'stop',
          }],
        }));
        return;
      }
      if (userText === 'placeholder-html') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: `![fake](${mockOrigin}/fake.png)` }, finish_reason: 'stop' }],
        }));
        return;
      }
      if (userText === 'ssrf-other-localhost') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: `![ssrf](${otherServer.origin}/secret.png)` }, finish_reason: 'stop' }],
        }));
        return;
      }
    }
    if (req.url === '/fake.png') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html>not an image</html>');
      return;
    }
    res.writeHead(404).end();
  });
  mockOrigin = mock.origin;

  const harness = await startHarness({
    protocol: 'chat',
    baseUrl: mock.baseUrl,
    imageModel: 'gemini-2.5-flash-image',
  });
  try {
    // 1. modalities strip-retry + message.images + mislabelled MIME sniffed as GIF
    const s1 = await harness.createSession();
    await harness.sendMessage(s1.id, { mode: 'image', text: 'openrouter-images' });
    assert.deepEqual(chatBodies[0].modalities, ['image', 'text']);
    assert.equal(chatBodies[1].modalities, undefined);
    const saved1 = await harness.getSession(s1.id);
    assert.equal(saved1.messages.at(-1).status, 'done');
    assert.equal(saved1.messages.at(-1).artifacts.length, 1);
    assert.equal(saved1.messages.at(-1).artifacts[0].mime, 'image/gif');

    // 2. Placeholder HTML link must NOT pass validation
    const s2 = await harness.createSession();
    await harness.sendMessage(s2.id, { mode: 'image', text: 'placeholder-html' });
    const saved2 = await harness.getSession(s2.id);
    assert.equal(saved2.messages.at(-1).status, 'error');
    assert.equal(saved2.messages.at(-1).artifacts.length, 0);

    // 3. Third-party localhost origin must be blocked by SSRF guard without ever connecting
    const s3 = await harness.createSession();
    await harness.sendMessage(s3.id, { mode: 'image', text: 'ssrf-other-localhost' });
    const saved3 = await harness.getSession(s3.id);
    assert.equal(saved3.messages.at(-1).status, 'error');
    assert.equal(saved3.messages.at(-1).artifacts.length, 0);
    assert.equal(otherServerHits.length, 0);
  } finally {
    await harness.close();
    await mock.close();
    await otherServer.close();
  }
});

test('Agent mode generate_image tool invokes /v1/images/generations for gpt-image-1 and returns artifact URL', async () => {
  let chatRound = 0;
  let imagesCalled = false;
  const mock = await startMockServer(async (req, res) => {
    if (req.url === '/v1/images/generations') {
      imagesCalled = true;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: TINY_PNG_B64 }] }));
      return;
    }
    if (req.url === '/v1/chat/completions') {
      chatRound += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (chatRound === 1) {
        res.end(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{ id: 'call_img_1', type: 'function', function: { name: 'generate_image', arguments: JSON.stringify({ prompt: 'a robot engineer' }) } }],
            },
            finish_reason: 'tool_calls',
          }],
        }));
      } else {
        res.end(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: '图片已经为你生成好了。' }, finish_reason: 'stop' }],
        }));
      }
      return;
    }
    res.writeHead(404).end();
  });

  const harness = await startHarness({
    protocol: 'chat',
    baseUrl: mock.baseUrl,
    chatModel: 'gpt-6.2-sol',
    agentModel: 'gpt-6.2-sol',
    imageModel: 'gpt-image-1',
  });
  try {
    const session = await harness.createSession();
    await harness.sendMessage(session.id, { mode: 'agent', text: '帮我画一个工程师' });
    assert.equal(imagesCalled, true);
    const saved = await harness.getSession(session.id);
    const assistant = saved.messages.at(-1);
    assert.equal(assistant.status, 'done');
    assert.equal(assistant.artifacts.length, 1);
    assert.equal(assistant.tools[0].name, 'generate_image');
    assert.equal(assistant.tools[0].status, 'done');
  } finally {
    await harness.close();
    await mock.close();
  }
});
