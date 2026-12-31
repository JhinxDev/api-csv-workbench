// The dashboard's REST API: the full demo story over HTTP, and what other websites are not allowed to do.
import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { createApp } from '../src/app.mjs';
import { createDashboard } from '../src/server.mjs';
import { root, temp, unzip } from './helpers.mjs';

async function withDashboard(body) {
  const app = createApp({ dataDir: temp(), connectorsDir: join(root, 'connectors'), examplesDir: join(root, 'examples'), env: {}, engine: { delay: async () => {} } });
  const dashboard = createDashboard(app, { webDirectory: join(root, 'web'), demo: true, version: '0.0.0-test' });
  const url = await dashboard.listen(0);
  const call = async (path, options = {}) => {
    const response = await fetch(url + path, options);
    const type = response.headers.get('content-type') ?? '';
    return { response, body: type.startsWith('application/json') ? await response.json() : Buffer.from(await response.arrayBuffer()) };
  };
  const post = (path, payload, headers = {}) => call(path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(payload) });
  try { await body({ app, url, call, post }); }
  finally {
    await dashboard.close();
    await app.close();
  }
}

/** fetch() will not let a test forge the Host header, so this goes through node:http. */
const withHost = (url, host) => new Promise((resolve, reject) => {
  httpRequest(url, { headers: { Host: host } }, response => { response.resume(); resolve(response.statusCode); }).on('error', reject).end();
});

test('only the local address is served: a rebinding domain is refused', () => withDashboard(async ({ url }) => {
  const { port } = new URL(url);
  assert.equal(await withHost(`${url}/api/connectors`, `127.0.0.1:${port}`), 200);
  assert.equal(await withHost(`${url}/api/connectors`, `localhost:${port}`), 200);
  assert.equal(await withHost(`${url}/api/connectors`, `attacker.example:${port}`), 403);
  assert.equal(await withHost(`${url}/`, `attacker.example:${port}`), 403);
}));

test('another website cannot start, pause or preview anything', () => withDashboard(async ({ call, post, app }) => {
  const forged = await post('/api/runs', { connector: 'demo-places' }, { Origin: 'https://attacker.example' });
  assert.equal(forged.response.status, 403);
  const siteHeader = await post('/api/preview', { connector: 'demo-places' }, { 'Sec-Fetch-Site': 'cross-site' });
  assert.equal(siteHeader.response.status, 403);
  // A plain HTML form can post cross-origin without a preflight, but not as JSON.
  const form = await call('/api/runs', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{"connector":"demo-places"}' });
  assert.equal(form.response.status, 415);
  assert.deepEqual(app.runs(), []);
}));

test('pages carry a strict content security policy and only known files are served', () => withDashboard(async ({ call, url }) => {
  const page = await call('/');
  const csp = page.response.headers.get('content-security-policy');
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /script-src 'self'/);
  assert.doesNotMatch(csp, /unsafe|\*|https:/);
  assert.equal(page.response.headers.get('x-content-type-options'), 'nosniff');
  assert.doesNotMatch(page.body.toString(), /https?:\/\/(?!www\.w3\.org)/, 'no external requests in the page');
  for (const path of ['/app.js', '/app.css', '/logo.svg']) assert.equal((await call(path)).response.status, 200, path);
  for (const path of ['/../package.json', '/%2e%2e/package.json', '/web/../../package.json', '/api/runs/..%2F..%2Fx', '/connectors/demo-places.json']) {
    const { response } = await new Promise((resolve, reject) => httpRequest(url, { path }, res => { res.resume(); resolve({ response: { status: res.statusCode } }); }).on('error', reject).end());
    assert.equal(response.status, 404, path);
  }
}));

test('bad requests get a clear JSON error', () => withDashboard(async ({ call, post }) => {
  assert.equal((await post('/api/runs', { connector: 'nope' })).body.error.code, 'UNKNOWN_CONNECTOR');
  assert.equal((await post('/api/runs', { connector: 'demo-places', csv: 'town\nx\n' })).body.error.code, 'MISSING_COLUMN');
  assert.equal((await post('/api/runs', { connector: 'demo-places', url: 'https://x.test' })).body.error.code, 'INVALID_ARGUMENT');
  assert.equal((await post('/api/runs', { connector: 'demo-places', maxRequests: -1 })).body.error.code, 'INVALID_LIMIT');
  assert.equal((await call('/api/runs/r-20260101-000000-abcdef')).response.status, 404);
  assert.equal((await call('/api/runs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '[1]' })).body.error.code, 'INVALID_JSON');
  assert.equal((await post('/api/preview', { connector: 'demo-places', csv: 'x'.repeat(3 * 1024 * 1024) })).response.status, 413);
}));

test('a request body that is not UTF-8 is refused, not guessed at', () => withDashboard(async ({ app, call }) => {
  const body = Buffer.from('{"connector":"demo-places","csv":"city,category\\nMontr\u00e9al,bakery\\n"}', 'latin1');
  const refused = await call('/api/runs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
  assert.equal(refused.body.error.code, 'INVALID_UTF8');
  assert.deepEqual(app.runs(), []);
}));

test('the demo story over REST: preview, run, retry only what failed, download', () => withDashboard(async ({ app, call, post }) => {
  const connectors = (await call('/api/connectors')).body.result;
  assert.deepEqual(connectors.map(c => c.name), ['demo-places', 'demo-shop-orders', 'openlibrary']);
  const preview = (await post('/api/preview', { connector: 'demo-places', limit: 3 })).body.result;
  assert.equal(preview.rows.length, 3);
  assert.match(preview.request, /^demo:\/\/fake-api\/v1\/places\?city=Montreal/);

  const created = await post('/api/runs', { connector: 'demo-places' });
  assert.equal(created.response.status, 201);
  const { id } = created.body.result;
  await app.wait(id);
  let { run, inputs } = (await call(`/api/runs/${id}`)).body.result;
  assert.equal(run.state, 'attention');
  assert.equal(run.rows, 198);
  assert.deepEqual(inputs.filter(i => i.state !== 'done').map(i => [i.values.city, i.state]),
    [['Toronto', 'failed'], ['Vancouver', 'check'], ['Atlantis', 'failed']]);

  await post(`/api/runs/${id}/retry`, {});
  await app.wait(id);
  ({ run, inputs } = (await call(`/api/runs/${id}`)).body.result);
  assert.deepEqual(inputs.filter(i => i.state !== 'done').map(i => i.values.city), ['Atlantis'], 'the city that does not exist stays failed');
  assert.ok(inputs.every(i => i.values.city === 'Atlantis' || i.rows === i.total));
  assert.equal(run.rows, 208, 'the numbers the README and the screenshots show');

  const rows = (await call(`/api/runs/${id}/rows?limit=500`)).body.result.rows;
  assert.equal(rows.length, run.rows);
  assert.equal(new Set(rows.map(r => `${r.input}:${r.data[0]}:${r.data[3]}`)).size, rows.length, 'no row twice');

  const csv = await call(`/api/runs/${id}/rows.csv`);
  assert.match(csv.response.headers.get('content-disposition'), /attachment; filename="demo-places-r-[\w-]+\.csv"/);
  assert.match(csv.body.toString(), /"'=HYPERLINK\(""https:\/\/claim\.example""/);
  const sheets = unzip((await call(`/api/runs/${id}/rows.xlsx`)).body);
  assert.match(sheets['xl/workbook.xml'], /name="Rows".*name="Inputs".*name="Run"/);
  assert.match(sheets['xl/worksheets/sheet2.xml'], /NOT_FOUND/);
  assert.match(sheets['xl/worksheets/sheet3.xml'], /NO, see the Inputs sheet/);
}));

test('the second demo connector pages by cursor behind a token', () => withDashboard(async ({ app, post }) => {
  const { id } = (await post('/api/runs', { connector: 'demo-shop-orders' })).body.result;
  await app.wait(id);
  const run = app.summary(id);
  assert.equal(run.state, 'complete', run.message);
  assert.equal(run.rows, 82);
  assert.equal(run.retries, 1, 'one rate limit on the way');
}));

test('progress is pushed to the page as server-sent events', () => withDashboard(async ({ app, url }) => {
  const { id } = app.createRun({ connector: 'demo-shop-orders' });
  const abort = new AbortController();
  const response = await fetch(`${url}/api/runs/${id}/stream`, { signal: abort.signal });
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  app.start(id);
  const reader = response.body.getReader();
  let text = '';
  while (!text.includes('"state":"complete"')) {
    const { done, value } = await reader.read();
    assert.ok(!done);
    text += Buffer.from(value).toString();
  }
  abort.abort();
  assert.match(text, /^data: \{"run":/);
}));
