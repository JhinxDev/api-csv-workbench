// What a connector is allowed to do: which hosts it can reach, which secrets it can read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createTcpServer } from 'node:net';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { buildUrl, getPath, loadConnectors, validateConnector } from '../src/connector.mjs';
import { parseJson } from '../src/client.mjs';
import { httpGet, isPublicAddress } from '../src/net.mjs';
import { apiServer, definition, json, root, temp } from './helpers.mjs';

const base = () => definition('https://api.example.test');

test('the bundled connectors are all valid', () => {
  const loaded = loadConnectors(join(root, 'connectors'));
  assert.deepEqual(loaded.map(c => c.name), ['demo-places', 'demo-shop-orders', 'openlibrary']);
  assert.deepEqual(loaded.filter(c => c.error), []);
});

test('a connector can only read environment variables made for this app', () => {
  for (const env of ['AWS_SECRET_ACCESS_KEY', 'PATH', 'APICSV_', 'apicsv_key', 'XAPICSV_KEY']) {
    assert.throws(() => validateConnector({ ...base(), auth: { type: 'bearer', env } }), /must name an environment variable that starts with APICSV_/, env);
  }
  assert.equal(validateConnector({ ...base(), auth: { type: 'bearer', env: 'APICSV_KEY' } }).auth.env, 'APICSV_KEY');
});

test('a connector cannot set host, cookie or authorization headers', () => {
  for (const name of ['Host', 'Authorization', 'Cookie', 'Content-Length', 'Proxy-Authorization']) {
    assert.throws(() => validateConnector({ ...base(), request: { path: '/a', headers: { [name]: 'x' } } }), /cannot be set/, name);
  }
});

test('connector mistakes are reported instead of ignored', () => {
  assert.throws(() => validateConnector({ ...base(), pagnation: {} }), /Unknown field "pagnation"/);
  assert.throws(() => validateConnector({ ...base(), key: undefined }), /"key" is required/);
  assert.throws(() => validateConnector({ ...base(), baseUrl: 'ftp://example.test' }), /https/);
  assert.throws(() => validateConnector({ ...base(), baseUrl: 'https://user:pw@example.test' }), /credentials/);
  assert.throws(() => validateConnector({ ...base(), request: { path: '//other.example.test/x' } }), /plain path/);
  assert.throws(() => validateConnector({ ...base(), request: { path: '/a/../b' } }), /plain path/);
  assert.throws(() => validateConnector({ ...base(), fields: { source_url: 'x' } }), /reserved/);
  assert.throws(() => validateConnector({ ...base(), rateLimit: { requestsPerSecond: 0 } }), /requestsPerSecond/);
  const dir = temp();
  writeFileSync(join(dir, 'wrong.json'), JSON.stringify(base()));
  writeFileSync(join(dir, 'broken.json'), '{');
  writeFileSync(join(dir, 'latin.json'), Buffer.from(JSON.stringify({ ...base(), name: 'latin', title: 'Montr\u00e9al' }), 'latin1'));
  assert.deepEqual(loadConnectors(dir).map(c => Boolean(c.error)), [true, true, true]);
});

test('an input value cannot change the host or the endpoint', () => {
  const connector = validateConnector({ ...base(), request: { path: '/v1/{term}/items', query: { q: '{term}' } } });
  const url = buildUrl(connector, { term: '../../admin?x=1#y&z=//evil.example' }, null);
  assert.equal(url.origin, 'https://api.example.test');
  assert.equal(url.pathname, '/v1/..%2F..%2Fadmin%3Fx%3D1%23y%26z%3D%2F%2Fevil.example/items');
  assert.deepEqual([...url.searchParams.keys()], ['q']);
  for (const term of ['..', '.', '']) assert.throws(() => buildUrl(connector, { term }, null), { code: 'UNSAFE_VALUE' });
});

test('field paths cannot reach into JavaScript internals', () => {
  for (const path of ['__proto__', 'constructor.name', 'a.__proto__']) assert.equal(getPath({ a: {} }, path), undefined);
  assert.equal(getPath({ a: [{ b: 1 }] }, 'a.0.b'), 1);
});

test('large ids keep every digit', () => {
  const parsed = parseJson(Buffer.from('{"id":12345678901234567890,"n":7,"f":1.5}'));
  assert.deepEqual(parsed, { id: '12345678901234567890', n: 7, f: 1.5 });
});

test('private, local and special addresses are recognised in every spelling', () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
    '224.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1', 'fc00::1', 'fd12::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:8.8.8.8',
    '64:ff9b::a00:1', '2002:a00:1::', '2001:db8::1', 'ff02::1', 'fe80::1%eth0', 'not-an-ip']) {
    assert.equal(isPublicAddress(address), false, address);
  }
  for (const address of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '93.184.216.34', '2606:4700:4700::1111']) assert.equal(isPublicAddress(address), true, address);
});

test('a URL naming a private IP is refused before anything is sent', async () => {
  for (const url of ['https://127.0.0.1/', 'https://[::1]/', 'https://2130706433/', 'https://0x7f.1/', 'https://169.254.169.254/latest']) {
    await assert.rejects(httpGet(new URL(url)), { code: 'PRIVATE_ADDRESS' }, url);
  }
});

test('plain http stays on private networks, even when those are allowed', async () => {
  const address = '93.184.216.34';
  const answers = (name, options, callback) => callback(null, [{ address, family: 4 }]);
  await assert.rejects(httpGet(new URL('http://api.example.test/')), { code: 'INSECURE_URL' });
  await assert.rejects(httpGet(new URL(`http://${address}/`), { allowPrivate: true, timeoutMs: 1000 }), { code: 'INSECURE_URL' });
  await assert.rejects(httpGet(new URL('http://api.example.test/'), { allowPrivate: true, lookup: answers, timeoutMs: 1000 }), { code: 'INSECURE_URL' });
});

test('a public name that resolves to a private address never gets a connection', async () => {
  let connections = 0;
  const server = createTcpServer(socket => { connections++; socket.destroy(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = new URL(`https://api.example.test:${server.address().port}/`);
  const answers = addresses => (name, options, callback) => callback(null, addresses);
  try {
    await assert.rejects(httpGet(url, { lookup: answers([{ address: '127.0.0.1', family: 4 }]) }), { code: 'PRIVATE_ADDRESS' });
    // One private answer among public ones is enough to refuse, so an attacker cannot gamble on the order.
    await assert.rejects(httpGet(url, { lookup: answers([{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.1', family: 4 }]) }), { code: 'PRIVATE_ADDRESS' });
    await assert.rejects(httpGet(new URL(`https://localhost:${server.address().port}/`)), { code: 'PRIVATE_ADDRESS' });
    assert.equal(connections, 0);
  } finally { server.close(); }
});

test('responses are limited in size, also after decompression, and in time', async () => {
  const api = await apiServer((response, url) => {
    if (url.pathname === '/slow') return;
    if (url.pathname === '/bomb') {
      response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
      return response.end(gzipSync(Buffer.alloc(2_000_000, 32)));
    }
    json(response, ' '.repeat(5000));
  });
  const options = { allowPrivate: true, maxBytes: 1000 };
  await assert.rejects(httpGet(new URL(`${api.origin}/big`), options), { code: 'RESPONSE_TOO_LARGE' });
  await assert.rejects(httpGet(new URL(`${api.origin}/bomb`), { ...options, maxBytes: 100_000 }), { code: 'RESPONSE_TOO_LARGE' });
  await assert.rejects(httpGet(new URL(`${api.origin}/slow`), { ...options, timeoutMs: 40 }), { code: 'TIMEOUT' });
});
