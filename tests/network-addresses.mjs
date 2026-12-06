import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fetchUrlBytes } from '../app/server/network.mjs';

// Offline regression tests: every lookup and request is mocked. No listener, proxy,
// external network connection, or private configuration is used by this suite.
const PUBLIC_V4 = '93.184.216.34';
const PUBLIC_V6 = '2606:4700:4700::1111';
const BENCHMARK_ADDRESSES = [
  '198.18.0.0', '198.18.0.1', '198.18.255.255',
  '198.19.0.0', '198.19.123.45', '198.19.255.255',
];

function mockNetwork(t, {
  answers = [PUBLIC_V4], lookupImpl, responses = [{ body: 'ok' }], requestError,
} = {}) {
  const requests = [];
  let requestIndex = 0;
  const lookup = t.mock.fn(async (hostname, options) => {
    const values = lookupImpl ? await lookupImpl(hostname, options) : answers;
    return values.map(value => typeof value === 'string' ? { address: value } : { ...value });
  });
  const requestImpl = t.mock.fn((_url, _options, onResponse) => {
    const descriptor = responses[requestIndex++];
    const request = new EventEmitter();
    let closed = false;
    request.destroy = t.mock.fn(error => {
      if (closed) return request;
      closed = true;
      queueMicrotask(() => {
        if (error) request.emit('error', error);
        request.emit('close');
      });
      return request;
    });
    request.end = t.mock.fn(() => {
      queueMicrotask(() => {
        if (closed) return;
        if (requestError) { request.destroy(requestError); return; }
        if (!descriptor) { request.destroy(new Error('Unexpected additional mock request')); return; }
        const body = Buffer.from(descriptor.body ?? 'ok');
        const response = Readable.from(body.length ? [body] : []);
        response.statusCode = descriptor.status ?? 200;
        response.headers = { ...descriptor.headers };
        onResponse(response);
      });
      return request;
    });
    requests.push(request);
    return request;
  });
  return {
    lookup, requestImpl, requests,
    fetch: url => fetchUrlBytes(url, { lookup, requestImpl }),
  };
}

function requestArguments(network, index = 0) {
  return network.requestImpl.mock.calls[index].arguments;
}

function readPinned(options, lookupOptions = {}) {
  return new Promise((resolve, reject) => {
    options.lookup('must-not-be-resolved-again.example', lookupOptions, (error, address, family) => {
      if (error) reject(error);
      else resolve(lookupOptions.all ? address : { address, family });
    });
  });
}

async function assertPinned(options, address, family) {
  assert.equal(options.family, family);
  assert.deepEqual(await readPinned(options), { address, family });
  assert.deepEqual(await readPinned(options, { all: true }), [{ address, family }]);
}

function forbidden(error) { return error.status === 403; }

async function assertDenied(network, url) {
  await assert.rejects(network.fetch(url), forbidden);
  assert.equal(network.requestImpl.mock.callCount(), 0, 'blocked address must never reach request');
}

test('the entire authorized 198.18.0.0/15 boundary is allowed as literal IPv4', async t => {
  for (const address of BENCHMARK_ADDRESSES) {
    await t.test(address, async t => {
      const network = mockNetwork(t);
      const result = await network.fetch(`https://${address}/resource`);
      assert.equal(result.status, 200);
      assert.equal(result.body.toString(), 'ok');
      assert.equal(network.lookup.mock.callCount(), 0, 'IP literals do not trigger DNS');
      assert.equal(network.requestImpl.mock.callCount(), 1);
      const [, options] = requestArguments(network);
      assert.equal(Object.hasOwn(options, 'servername'), false);
      assert.equal(options.rejectUnauthorized, true);
      await assertPinned(options, address, 4);
    });
  }
});

test('the authorized range is also allowed in DNS answers', async t => {
  for (const address of BENCHMARK_ADDRESSES) {
    await t.test(address, async t => {
      const network = mockNetwork(t, { answers: [address] });
      const result = await network.fetch('https://benchmark.example/resource');
      assert.equal(result.body.toString(), 'ok');
      assert.equal(network.lookup.mock.callCount(), 1);
      assert.deepEqual(network.lookup.mock.calls[0].arguments, [
        'benchmark.example', { all: true, verbatim: true },
      ]);
      const [url, options] = requestArguments(network);
      assert.equal(url.hostname, 'benchmark.example');
      assert.equal(options.servername, 'benchmark.example');
      await assertPinned(options, address, 4);
    });
  }
});

test('198.17 and 198.20 retain their existing ordinary public-address behavior', async t => {
  // These neighboring networks were already unicast, not newly authorized reserved space.
  for (const address of ['198.17.0.0', '198.17.255.255', '198.20.0.0', '198.20.255.255']) {
    await t.test(address, async t => {
      const network = mockNetwork(t, { answers: [address] });
      assert.equal((await network.fetch('http://neighbor.example/')).status, 200);
      await assertPinned(requestArguments(network)[1], address, 4);
    });
  }
});

test('IPv4-mapped IPv6 is normalized for authorization in DNS and literal URLs', async t => {
  for (const address of [
    '::ffff:198.18.0.0', '::ffff:198.18.255.255',
    '::ffff:198.19.0.0', '::ffff:198.19.255.255',
    '::ffff:c612:1', '::ffff:c613:ffff',
  ]) {
    await t.test(address, async t => {
      const dns = mockNetwork(t, { answers: [address] });
      assert.equal((await dns.fetch('https://mapped.example/')).status, 200);
      await assertPinned(requestArguments(dns)[1], address, 6);
      assert.equal(dns.lookup.mock.callCount(), 1);

      const literal = mockNetwork(t);
      const url = `https://[${address}]/`;
      const canonicalAddress = new URL(url).hostname.slice(1, -1);
      assert.equal((await literal.fetch(url)).status, 200);
      assert.equal(literal.lookup.mock.callCount(), 0);
      await assertPinned(requestArguments(literal)[1], canonicalAddress, 6);
      assert.equal(Object.hasOwn(requestArguments(literal)[1], 'servername'), false);
    });
  }
});

test('other real private, loopback, metadata, multicast and reserved addresses stay blocked', async t => {
  for (const address of [
    '0.0.0.0', '10.0.0.1', '10.255.255.255', '127.0.0.1',
    '172.16.0.1', '172.31.255.255', '192.168.0.1', '192.168.255.255',
    '169.254.169.254', '100.64.0.1', '100.127.255.255',
    '192.0.2.1', '198.51.100.1', '203.0.113.1',
    '224.0.0.1', '240.0.0.1', '255.255.255.255',
    '::', '::1', 'fc00::1', 'fdff::1', 'fe80::1', 'ff02::1', '2001:db8::1',
    '::ffff:10.0.0.1', '::ffff:127.0.0.1', '::ffff:169.254.169.254',
    '::ffff:192.168.1.1', '::ffff:c633:6401',
  ]) {
    await t.test(address, async t => {
      const dns = mockNetwork(t, { answers: [address] });
      await assertDenied(dns, 'https://private-answer.example/');
      assert.equal(dns.lookup.mock.callCount(), 1);

      const literal = mockNetwork(t);
      await assertDenied(literal, `https://${address.includes(':') ? `[${address}]` : address}/`);
      assert.equal(literal.lookup.mock.callCount(), 0);
    });
  }
});

test('blocked hostnames are still rejected before lookup even if a fake public answer exists', async t => {
  for (const hostname of [
    'localhost', 'LOCALHOST.', 'sub.localhost', 'host.local', 'host.internal', 'metadata',
  ]) {
    const network = mockNetwork(t, { answers: ['198.18.0.1'] });
    await assertDenied(network, `https://${hostname}/`);
    assert.equal(network.lookup.mock.callCount(), 0, hostname);
  }
});

test('mixed DNS answers are allowed only when every address is public or explicitly authorized', async t => {
  for (const [answers, selectedAddress, family] of [
    [[PUBLIC_V4, '198.18.0.0'], PUBLIC_V4, 4],
    [['198.19.255.255', PUBLIC_V4], '198.19.255.255', 4],
    [[PUBLIC_V6, '198.18.1.1'], '198.18.1.1', 4],
    [['198.18.0.0', '198.19.255.255'], '198.18.0.0', 4],
    [['::ffff:198.19.1.1', PUBLIC_V6], '::ffff:198.19.1.1', 6],
  ]) {
    const network = mockNetwork(t, { answers });
    assert.equal((await network.fetch('https://mixed-allowed.example/')).status, 200);
    await assertPinned(requestArguments(network)[1], selectedAddress, family);
    assert.equal(network.lookup.mock.callCount(), 1);
  }
});

test('one forbidden DNS answer rejects the whole answer set, independent of order or family', async t => {
  for (const answers of [
    [PUBLIC_V4, '10.0.0.1'], ['10.0.0.1', PUBLIC_V4],
    ['198.18.0.1', '192.168.1.1'], ['192.168.1.1', '198.19.255.255'],
    ['198.19.0.1', '198.51.100.1'],
    [PUBLIC_V6, '::ffff:127.0.0.1'],
    ['::ffff:198.18.0.1', 'fc00::1'],
    ['198.18.0.1', '::ffff:169.254.169.254'],
  ]) {
    const network = mockNetwork(t, { answers });
    await assertDenied(network, 'https://mixed-blocked.example/');
    assert.equal(network.lookup.mock.callCount(), 1);
  }
});

test('DNS is pinned without a second resolution and TLS still verifies the original hostname', async t => {
  let resolutions = 0;
  const network = mockNetwork(t, {
    lookupImpl: () => ++resolutions === 1
      ? [PUBLIC_V6, '198.19.255.255', PUBLIC_V4]
      : ['127.0.0.1'],
  });
  const input = 'https://pin.example:8443/path?one=1';
  const result = await network.fetch(input);
  const [url, options] = requestArguments(network);
  assert.equal(result.url, input);
  assert.equal(url.href, input, 'connect by pin without replacing the certificate hostname with an IP');
  assert.equal(options.servername, 'pin.example');
  assert.equal(options.rejectUnauthorized, true);
  assert.equal(options.agent, false, 'do not use a global agent or proxy');
  assert.equal(options.autoSelectFamily, false);
  assert.equal(options.method, 'GET');
  await assertPinned(options, '198.19.255.255', 4);
  assert.deepEqual(await readPinned(options, { family: 6 }), { address: '198.19.255.255', family: 4 });
  const callbackOnly = await new Promise((resolve, reject) => {
    options.lookup('different.example', (error, address, family) => {
      if (error) reject(error);
      else resolve({ address, family });
    });
  });
  assert.deepEqual(callbackOnly, { address: '198.19.255.255', family: 4 });
  assert.equal(resolutions, 1);
  assert.equal(network.lookup.mock.callCount(), 1);
  assert.equal(network.requestImpl.mock.callCount(), 1);
});

test('ordinary global IPv6 remains allowed with an IPv6 pin and mandatory TLS verification', async t => {
  const network = mockNetwork(t, { answers: [PUBLIC_V6] });
  assert.equal((await network.fetch('https://ipv6.example/')).status, 200);
  const [, options] = requestArguments(network);
  await assertPinned(options, PUBLIC_V6, 6);
  assert.equal(options.servername, 'ipv6.example');
  assert.equal(options.rejectUnauthorized, true);
});

test('each redirect, including the same hostname, gets fresh DNS validation and a fresh pin', async t => {
  const addresses = [PUBLIC_V4, '198.18.0.0', '198.19.255.255'];
  let resolutions = 0;
  const network = mockNetwork(t, {
    lookupImpl: () => [addresses[resolutions++]],
    responses: [
      { status: 302, headers: { location: '/next' }, body: '' },
      { status: 307, headers: { location: 'https://final.example/result' }, body: '' },
      { body: 'redirected safely' },
    ],
  });
  const result = await network.fetch('https://start.example/first');
  assert.equal(result.url, 'https://final.example/result');
  assert.equal(result.body.toString(), 'redirected safely');
  assert.deepEqual(network.lookup.mock.calls.map(call => call.arguments[0]), [
    'start.example', 'start.example', 'final.example',
  ]);
  assert.equal(network.requestImpl.mock.callCount(), 3);
  for (let index = 0; index < addresses.length; index++) {
    const [url, options] = requestArguments(network, index);
    await assertPinned(options, addresses[index], 4);
    assert.equal(options.servername, url.hostname);
    assert.equal(options.rejectUnauthorized, true);
    assert.equal(options.agent, false);
    assert.equal(options.autoSelectFamily, false);
  }
  assert.equal(network.lookup.mock.callCount(), 3, 'calling pinned lookup does not re-resolve');
  assert.ok(network.requests.every(request => request.destroy.mock.callCount() >= 1));
});

test('redirect from an allowed network into private DNS is rejected before the next request', async t => {
  const network = mockNetwork(t, {
    lookupImpl: hostname => hostname === 'start.example' ? ['198.18.0.1'] : ['10.0.0.1'],
    responses: [{ status: 302, headers: { location: 'https://private.example/' }, body: '' }],
  });
  await assert.rejects(network.fetch('https://start.example/'), forbidden);
  assert.deepEqual(network.lookup.mock.calls.map(call => call.arguments[0]), ['start.example', 'private.example']);
  assert.equal(network.requestImpl.mock.callCount(), 1);
  assert.ok(network.requests[0].destroy.mock.callCount() >= 1);
});

test('redirect to a private literal or IPv4-mapped private literal is rejected', async t => {
  for (const location of ['http://169.254.169.254/', 'https://[::ffff:127.0.0.1]/']) {
    const network = mockNetwork(t, {
      answers: ['198.19.0.1'],
      responses: [{ status: 303, headers: { location }, body: '' }],
    });
    await assert.rejects(network.fetch('https://start.example/'), forbidden);
    assert.equal(network.lookup.mock.callCount(), 1);
    assert.equal(network.requestImpl.mock.callCount(), 1);
  }
});

test('same-host DNS rebinding to private space is rejected on redirect', async t => {
  let resolutions = 0;
  const network = mockNetwork(t, {
    lookupImpl: () => ++resolutions === 1 ? ['198.18.0.1'] : ['192.168.0.1'],
    responses: [{ status: 308, headers: { location: '/next' }, body: '' }],
  });
  await assert.rejects(network.fetch('https://rebinding.example/'), forbidden);
  assert.equal(network.lookup.mock.callCount(), 2);
  assert.equal(network.requestImpl.mock.callCount(), 1);
});

test('mixed allowed/private DNS remains forbidden on later redirect hops', async t => {
  let resolutions = 0;
  const network = mockNetwork(t, {
    lookupImpl: () => ++resolutions === 1 ? [PUBLIC_V4] : ['198.19.0.1', '::ffff:10.0.0.1'],
    responses: [{ status: 301, headers: { location: 'https://mixed-next.example/' }, body: '' }],
  });
  await assert.rejects(network.fetch('https://start.example/'), forbidden);
  assert.equal(network.lookup.mock.callCount(), 2);
  assert.equal(network.requestImpl.mock.callCount(), 1);
});

test('all supported redirect status codes continue through verified requests', async t => {
  for (const status of [301, 302, 303, 307, 308]) {
    const network = mockNetwork(t, {
      answers: ['198.18.0.1'],
      responses: [{ status, headers: { location: '/final' }, body: '' }, { body: 'final' }],
    });
    const result = await network.fetch('https://redirect.example/start');
    assert.equal(result.url, 'https://redirect.example/final', `status ${status}`);
    assert.equal(result.body.toString(), 'final');
    assert.equal(network.lookup.mock.callCount(), 2);
    assert.equal(network.requestImpl.mock.callCount(), 2);
  }
});

test('redirect protocol restrictions and the five-redirect cap are unchanged', async t => {
  const invalid = mockNetwork(t, {
    answers: ['198.18.0.1'],
    responses: [{ status: 302, headers: { location: 'file:///private-path' }, body: '' }],
  });
  await assert.rejects(invalid.fetch('https://start.example/'), error => error.status === 400);
  assert.equal(invalid.lookup.mock.callCount(), 1);
  assert.equal(invalid.requestImpl.mock.callCount(), 1);

  const loop = mockNetwork(t, {
    answers: ['198.19.0.1'],
    responses: Array.from({ length: 6 }, () => ({ status: 302, headers: { location: '/again' }, body: '' })),
  });
  await assert.rejects(loop.fetch('https://loop.example/'), error => error.status === 502 && /5/.test(error.message));
  assert.equal(loop.lookup.mock.callCount(), 6);
  assert.equal(loop.requestImpl.mock.callCount(), 6);
});

test('TLS certificate errors propagate with no verification bypass, retry, or fallback', async t => {
  // The injected request simulates TLS failures; this checks policy and error handling,
  // not a real certificate handshake or external server.
  for (const code of ['DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED']) {
    const error = Object.assign(new Error(`Mock TLS failure: ${code}`), { code });
    const network = mockNetwork(t, { answers: ['198.18.0.1', PUBLIC_V4], requestError: error });
    await assert.rejects(network.fetch('https://certificate.example/'), received => received === error);
    const [url, options] = requestArguments(network);
    assert.equal(url.hostname, 'certificate.example');
    assert.equal(options.servername, 'certificate.example');
    assert.equal(options.rejectUnauthorized, true);
    assert.equal(options.agent, false);
    await assertPinned(options, '198.18.0.1', 4);
    assert.equal(network.lookup.mock.callCount(), 1);
    assert.equal(network.requestImpl.mock.callCount(), 1);
  }
});
