// The guarantee in the tagline: every row arrives, or the run says which ones may be missing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createClient } from '../src/client.mjs';
import { validateConnector } from '../src/connector.mjs';
import { parseCSV } from '../src/csv.mjs';
import { lockRun } from '../src/store.mjs';
import { apiServer, CSV, definition, json, makeApp, pageOf, records, root, runToEnd, temp, unzip } from './helpers.mjs';

const ids = app => id => app.rows(id, { limit: 500 }).rows.map(r => r.data[0]);
const everything = n => records(n).map(r => r.id);

test('page numbers: every row arrives once, with its input, page and source URL', async () => {
  const all = records(8);
  const api = await apiServer((res, url) => json(res, pageOf(all, url)));
  const { app } = makeApp(definition(api.origin));
  const run = await runToEnd(app, 'term,client_ref\nalpha,A-1\n');
  assert.equal(run.state, 'complete');
  assert.deepEqual(ids(app)(run.id), everything(8));
  const [header, ...rows] = parseCSV(app.csv(run.id).toString('utf8'));
  assert.deepEqual(header, ['id', 'name', 'input_term', 'input_client_ref', 'input_row', 'page', 'source_url', 'fetched_at', 'run_id']);
  assert.equal(rows.length, 8);
  const last = Object.fromEntries(header.map((h, i) => [h, rows[7][i]]));
  assert.equal(last.input_client_ref, 'A-1');
  assert.equal(last.input_row, '1');
  assert.equal(last.page, '3');
  assert.equal(last.source_url, `${api.origin}/items?q=alpha&page=3`);
  assert.equal(last.run_id, run.id);
  assert.match(last.fetched_at, /^\d{4}-\d\d-\d\dT/);
});

test('an API that silently caps the page size does not cost rows', async () => {
  const all = records(9);
  const api = await apiServer((res, url) => {
    const page = Number(url.searchParams.get('page'));
    json(res, { items: all.slice((page - 1) * 2, page * 2) }); // asked for 50, gives 2, reports no total
  });
  const { app } = makeApp(definition(api.origin, { total: undefined, pagination: { type: 'page', param: 'page', sizeParam: 'per_page', size: 50 } }));
  const run = await runToEnd(app);
  assert.deepEqual(ids(app)(run.id), everything(9));
  assert.equal(run.state, 'complete');
});

for (const [what, unusable, extra] of [['null', null], ['an empty string', ''], ['false', false], ['a word', 'many'], ['"1,009" as text', '1,009'], ['missing at the configured path', 7, { total: 'meta.count' }]]) {
  test(`a total that is ${what} never reads as complete, and costs no rows`, async () => {
    const all = records(7);
    const api = await apiServer((res, url) => json(res, { ...pageOf(all, url), total: unusable }));
    const { app } = makeApp(definition(api.origin, extra));
    const run = await runToEnd(app);
    assert.deepEqual(ids(app)(run.id), everything(7));
    assert.equal(run.state, 'attention');
    const [input] = app.inputs(run.id);
    assert.equal(input.state, 'check');
    assert.equal(input.reason, 'TOTAL_UNREADABLE');
    assert.match(input.message, /completeness was not checked/);
    assert.equal(app.report(run.id).complete, false);
  });
}

test('a "total" that only counts the current page costs no rows and is flagged', async () => {
  const all = records(8);
  const api = await apiServer((res, url) => {
    const { items } = pageOf(all, url);
    json(res, { items, total: items.length });
  });
  const { app } = makeApp(definition(api.origin));
  const run = await runToEnd(app);
  assert.deepEqual(ids(app)(run.id), everything(8));
  assert.equal(run.state, 'attention');
  assert.equal(app.inputs(run.id)[0].state, 'check');
});

test('an API that answers 404 past the last page still ends complete', async () => {
  const all = records(3);
  const api = await apiServer((res, url) => (url.searchParams.get('page') === '1' ? json(res, pageOf(all, url)) : json(res, {}, 404)));
  const { app } = makeApp(definition(api.origin));
  const run = await runToEnd(app);
  assert.equal(run.state, 'complete', run.message);
  assert.equal(run.rows, 3);
  assert.equal(api.requests.length, 2, 'the full first page is confirmed once');
});

test('an API that repeats the last page past the end still ends complete', async () => {
  const all = records(3);
  const api = await apiServer(res => json(res, { items: all, total: 3 }));
  const { app } = makeApp(definition(api.origin));
  const run = await runToEnd(app);
  assert.equal(run.state, 'complete', run.message);
  assert.equal(run.rows, 3);
});

test('a key echoed in the next page link is not saved with the checkpoint', async () => {
  const secret = `canary-${randomUUID()}`;
  const all = records(9);
  let app;
  let id;
  const api = await apiServer((res, url) => {
    const at = Number(url.searchParams.get('at') ?? 0);
    if (at === 3) app.pause(id);
    json(res, { items: all.slice(at, at + 3), next: at + 3 < all.length ? `/items?at=${at + 3}&api_key=${secret}` : null });
  });
  let dataDir;
  ({ app, dataDir } = makeApp(definition(api.origin, { total: undefined, pagination: { type: 'link', next: 'next' }, auth: { type: 'query', param: 'api_key', env: 'APICSV_KEY' } }), { env: { APICSV_KEY: secret } }));
  ({ id } = app.createRun({ connector: 'test-api', csv: CSV }));
  app.start(id);
  await app.wait(id);
  assert.equal(app.summary(id).state, 'paused');
  const stored = readdirSync(join(dataDir, 'runs')).map(f => readFileSync(join(dataDir, 'runs', f)).toString('latin1')).join('');
  assert.ok(stored.includes('at=6'), 'the checkpoint holds the next page');
  assert.ok(!stored.includes(secret));
  app.resume(id);
  await app.wait(id);
  assert.equal(app.summary(id).state, 'complete');
  assert.ok(api.requests.every(r => r.url.searchParams.get('api_key') === secret));
});

const styles = {
  offset: {
    pagination: { type: 'offset', param: 'offset', limitParam: 'limit', size: 3 },
    answer: (all, url) => {
      const at = Number(url.searchParams.get('offset'));
      return [{ items: all.slice(at, at + Number(url.searchParams.get('limit'))), total: all.length }];
    }
  },
  cursor: {
    pagination: { type: 'cursor', param: 'after', next: 'meta.next' },
    answer: (all, url) => {
      const at = Number(url.searchParams.get('after') ?? 0);
      return [{ items: all.slice(at, at + 3), total: all.length, meta: { next: at + 3 < all.length ? String(at + 3) : null } }];
    }
  },
  'Link header': {
    pagination: { type: 'link' },
    answer: (all, url) => {
      const at = Number(url.searchParams.get('at') ?? 0);
      const link = at + 3 < all.length ? `</items?at=${at + 3}>; rel="next", </items?at=0>; rel="first"` : '</items?at=0>; rel="first"';
      return [{ items: all.slice(at, at + 3), total: all.length }, { Link: link }];
    }
  },
  'next URL in the body': {
    pagination: { type: 'link', next: 'links.next' },
    answer: (all, url) => {
      const at = Number(url.searchParams.get('at') ?? 0);
      return [{ items: all.slice(at, at + 3), total: all.length, links: { next: at + 3 < all.length ? `/items?at=${at + 3}` : null } }];
    }
  }
};
for (const [style, { pagination, answer }] of Object.entries(styles)) {
  test(`${style} pagination collects every row`, async () => {
    const all = records(10);
    const api = await apiServer((res, url) => {
      const [body, headers] = answer(all, url);
      json(res, body, 200, headers);
    });
    const { app } = makeApp(definition(api.origin, { pagination }));
    const run = await runToEnd(app);
    assert.equal(run.state, 'complete', run.message);
    assert.deepEqual(ids(app)(run.id), everything(10));
    assert.equal(api.requests.length, 4);
  });
}

test('a next link to another host stops the run, and that host hears nothing', async () => {
  const other = await apiServer(res => json(res, { items: [] }));
  const api = await apiServer(res => json(res, { items: records(3), total: 9 }, 200, { Link: `<${other.origin}/steal>; rel="next"` }));
  const { app } = makeApp(definition(api.origin, { pagination: { type: 'link' }, auth: { type: 'bearer', env: 'APICSV_KEY' } }), { env: { APICSV_KEY: 'secret-key-value' } });
  const run = await runToEnd(app);
  assert.equal(run.state, 'stopped');
  assert.equal(run.reason, 'CROSS_ORIGIN_PAGE');
  assert.equal(other.requests.length, 0);
});

test('a redirect is never followed, so the key cannot be carried elsewhere', async () => {
  const other = await apiServer(res => json(res, { items: [] }));
  const api = await apiServer(res => { res.writeHead(302, { Location: `${other.origin}/items` }); res.end(); });
  const { app } = makeApp(definition(api.origin, { auth: { type: 'header', header: 'X-API-Key', env: 'APICSV_KEY' } }), { env: { APICSV_KEY: 'secret-key-value' } });
  const run = await runToEnd(app);
  assert.equal(run.reason, 'REDIRECT_REFUSED');
  assert.equal(api.requests.length, 1);
  assert.equal(other.requests.length, 0);
});

test('private addresses are refused unless the person running the app allows them', async () => {
  const api = await apiServer(res => json(res, { items: [], total: 0 }));
  const { app } = makeApp(definition(api.origin), { allowPrivate: false });
  const run = await runToEnd(app);
  assert.equal(run.state, 'stopped');
  assert.ok(['INSECURE_URL', 'PRIVATE_ADDRESS'].includes(run.reason), run.reason);
  assert.equal(api.requests.length, 0);
});

for (const auth of [
  { type: 'bearer', env: 'APICSV_KEY' }, { type: 'basic', env: 'APICSV_KEY' },
  { type: 'header', header: 'X-API-Key', env: 'APICSV_KEY' }, { type: 'query', param: 'api_key', env: 'APICSV_KEY' }
]) {
  test(`${auth.type} key reaches the API and is never written to the run or the exports`, async () => {
    const secret = `canary-${randomUUID()}`;
    const all = records(5);
    const api = await apiServer((res, url) => json(res, { ...pageOf(all, url), links: null }));
    const { app, dataDir } = makeApp(definition(api.origin, { auth }), { env: { APICSV_KEY: secret } });
    const run = await runToEnd(app);
    assert.equal(run.state, 'complete', run.message);
    const [first] = api.requests;
    const sent = auth.type === 'bearer' ? first.headers.authorization === `Bearer ${secret}`
      : auth.type === 'basic' ? first.headers.authorization === `Basic ${Buffer.from(secret).toString('base64')}`
        : auth.type === 'header' ? first.headers['x-api-key'] === secret
          : first.url.searchParams.get('api_key') === secret;
    assert.ok(sent, 'the API received the key');
    const stored = readdirSync(join(dataDir, 'runs')).map(f => readFileSync(join(dataDir, 'runs', f)).toString('latin1')).join('');
    const exported = app.csv(run.id).toString('utf8') + Object.values(unzip(app.xlsx(run.id))).join('') + JSON.stringify(app.report(run.id));
    for (const text of [stored, exported, JSON.stringify(app.events(run.id, { limit: 500 }))]) {
      assert.ok(!text.includes(secret));
      assert.ok(!text.includes(Buffer.from(secret).toString('base64')));
    }
  });
}

test('an API that echoes the key in its data is stopped before anything is saved', async () => {
  const api = await apiServer((res, url, n, req) => json(res, { items: [{ id: 'x', name: `seen ${req.headers.authorization}` }], total: 1 }));
  const { app } = makeApp(definition(api.origin, { auth: { type: 'bearer', env: 'APICSV_KEY' } }), { env: { APICSV_KEY: 'sk-echoed-value' } });
  const run = await runToEnd(app);
  assert.equal(run.reason, 'SECRET_REFLECTION');
  assert.equal(run.rows, 0);
});

for (const nested of [false, true]) {
  test(`a key with quotes and backslashes is noticed when echoed ${nested ? 'inside an object' : 'as text'}`, async () => {
    const secret = `canary-"\\-${randomUUID()}`;
    const api = await apiServer((res, url, n, req) => {
      const seen = req.headers['x-api-key'];
      json(res, { items: [{ id: 'x', name: nested ? { seen } : seen }], total: 1 });
    });
    const { app } = makeApp(definition(api.origin, { auth: { type: 'header', header: 'X-API-Key', env: 'APICSV_KEY' } }), { env: { APICSV_KEY: secret } });
    const run = await runToEnd(app);
    assert.equal(run.reason, 'SECRET_REFLECTION');
    assert.equal(run.rows, 0);
  });
}

test('a missing key is reported without sending any request', async () => {
  const api = await apiServer(res => json(res, { items: [] }));
  const { app } = makeApp(definition(api.origin, { auth: { type: 'bearer', env: 'APICSV_KEY' } }));
  const run = await runToEnd(app);
  assert.equal(run.reason, 'AUTH_MISSING');
  assert.match(run.message, /APICSV_KEY/);
  assert.equal(api.requests.length, 0);
});

test('a refused key stops the run at once instead of failing every row', async () => {
  const api = await apiServer(res => json(res, { error: 'no' }, 401));
  const { app } = makeApp(definition(api.origin));
  const run = await runToEnd(app, 'term\na\nb\nc\n');
  assert.equal(run.state, 'stopped');
  assert.equal(run.reason, 'AUTH_REJECTED');
  assert.equal(api.requests.length, 1);
  assert.equal(run.inputs.pending, 3, 'every input can still be resumed');
});

test('requests are spaced to the rate the connector allows', async () => {
  const api = await apiServer(res => json(res, { items: [] }));
  const connector = validateConnector(definition(api.origin, { rateLimit: { requestsPerSecond: 4 } }));
  let clock = 1_000_000;
  const waits = [];
  const client = createClient({ connector, allowPrivate: true, now: () => clock, wait: async ms => { waits.push(ms); clock += ms; } });
  for (let i = 0; i < 3; i++) await client.get(`${api.origin}/items`);
  assert.deepEqual(waits, [250, 250]);
});

test('429 waits exactly as long as the API asks, then carries on', async () => {
  const waits = [];
  const all = records(3);
  const api = await apiServer((res, url, n) => (n === 1 ? json(res, {}, 429, { 'Retry-After': '2' }) : json(res, pageOf(all, url))));
  const { app } = makeApp(definition(api.origin), { engine: { delay: async ms => { waits.push(ms); } } });
  const run = await runToEnd(app);
  assert.equal(run.state, 'complete');
  assert.equal(run.retries, 1);
  assert.equal(run.waitedMs, 2000);
  assert.ok(waits.reduce((a, b) => a + b, 0) >= 2000);
});

test('a very long rate limit stops the run for a later resume instead of hanging', async () => {
  let limited = true;
  const all = records(5);
  const api = await apiServer((res, url) => (limited && url.searchParams.get('page') === '2'
    ? json(res, {}, 429, { 'Retry-After': '3600' }) : json(res, pageOf(all, url))));
  const { app } = makeApp(definition(api.origin));
  const first = await runToEnd(app);
  assert.equal(first.reason, 'RATE_LIMITED');
  assert.equal(first.rows, 3);
  limited = false;
  app.resume(first.id);
  await app.wait(first.id);
  assert.equal(app.summary(first.id).state, 'complete');
  assert.deepEqual(ids(app)(first.id), everything(5));
  assert.equal(api.requests.filter(r => r.url.searchParams.get('page') === '1').length, 1, 'page 1 was not fetched again');
});

test('a failing input does not stop the others, and retry touches only that input', async () => {
  let broken = true;
  const api = await apiServer((res, url) => {
    const term = url.searchParams.get('q');
    if (term === 'bad' && broken && url.searchParams.get('page') === '2') return json(res, {}, 500);
    json(res, pageOf(records(5, term), url));
  });
  const { app } = makeApp(definition(api.origin));
  const first = await runToEnd(app, 'term\ngood\nbad\nfine\n');
  assert.equal(first.state, 'attention');
  assert.deepEqual(app.inputs(first.id).map(i => i.state), ['done', 'failed', 'done']);
  assert.equal(first.rows, 13, 'page 1 of the failed input is kept');
  assert.equal(api.requests.filter(r => r.url.searchParams.get('q') === 'bad').length, 5, '1 good page and 4 bounded attempts');
  broken = false;
  const before = api.requests.length;
  app.retry(first.id);
  await app.wait(first.id);
  const second = app.summary(first.id);
  assert.equal(second.state, 'complete');
  assert.equal(second.rows, 15);
  assert.deepEqual(api.requests.slice(before).map(r => `${r.url.searchParams.get('q')}:${r.url.searchParams.get('page')}`), ['bad:2']);
});

test('a row that slips past while paging is detected and recovered on retry', async () => {
  const all = records(6);
  let inserted = false;
  const api = await apiServer((res, url) => {
    if (url.searchParams.get('page') === '2' && !inserted) { inserted = true; all.unshift({ id: 'new', name: 'Late arrival' }); }
    json(res, pageOf(all, url));
  });
  const { app } = makeApp(definition(api.origin));
  const first = await runToEnd(app);
  assert.equal(first.state, 'attention');
  const [input] = app.inputs(first.id);
  assert.equal(input.state, 'check');
  assert.equal(input.reason, 'MISSING_ROWS');
  assert.equal(input.rows, 6);
  assert.equal(input.total, 7);
  assert.equal(input.repeats, 1, 'the row pushed onto page 2 is stored once');
  app.retry(first.id);
  await app.wait(first.id);
  assert.equal(app.summary(first.id).state, 'complete');
  assert.deepEqual(ids(app)(first.id).sort(), [...everything(6), 'new'].sort());
});

test('a total that changes while paging is flagged even when the counts happen to match', async () => {
  const all = records(7);
  let removed = false;
  const api = await apiServer((res, url) => {
    if (url.searchParams.get('page') === '2' && !removed) { removed = true; all.splice(0, 1); }
    json(res, pageOf(all, url));
  });
  const { app } = makeApp(definition(api.origin));
  const run = await runToEnd(app);
  assert.equal(app.inputs(run.id)[0].reason, 'DATA_CHANGED');
});

test('a retry never removes a row that was already saved', async () => {
  let shrunk = false;
  const api = await apiServer((res, url) => json(res, shrunk ? pageOf(records(2), url) : { ...pageOf(records(4), url), total: 99 }));
  const { app } = makeApp(definition(api.origin));
  const first = await runToEnd(app);
  assert.equal(first.rows, 4);
  shrunk = true;
  app.retry(first.id);
  await app.wait(first.id);
  assert.equal(app.summary(first.id).rows, 4);
});

test('an API that ignores the page number cannot loop forever', async () => {
  const api = await apiServer(res => json(res, { items: records(3), total: 100 }));
  const { app } = makeApp(definition(api.origin));
  const run = await runToEnd(app);
  assert.equal(app.inputs(run.id)[0].reason, 'PAGINATION_STUCK');
  assert.equal(api.requests.length, 2);
});

test('the page limit and the request limit are hard, and neither claims completeness', async () => {
  const api = await apiServer((res, url) => json(res, pageOf(records(30), url)));
  const { app } = makeApp(definition(api.origin));
  const paged = await runToEnd(app, CSV, { maxPages: 2 });
  assert.equal(paged.state, 'attention');
  assert.equal(app.inputs(paged.id)[0].state, 'partial');
  assert.equal(paged.requests, 2);
  const budget = await runToEnd(app, CSV, { maxRequests: 4 });
  assert.equal(budget.state, 'stopped');
  assert.equal(budget.reason, 'REQUEST_BUDGET');
  assert.equal(api.requests.length, 2 + 4);
  app.resume(budget.id);
  await app.wait(budget.id);
  assert.equal(api.requests.length, 6, 'resuming does not hand out more requests');
  app.resume(budget.id, { maxRequests: 100 });
  await app.wait(budget.id);
  assert.equal(app.summary(budget.id).state, 'complete');
  assert.throws(() => app.resume(budget.id, { maxRequests: 1 }), { code: 'INVALID_LIMIT' });
});

test('retries count against the request limit', async () => {
  const api = await apiServer(res => json(res, {}, 503));
  const { app } = makeApp(definition(api.origin));
  const run = await runToEnd(app, CSV, { maxRequests: 2 });
  assert.equal(run.reason, 'REQUEST_BUDGET');
  assert.equal(api.requests.length, 2);
});

test('several outages in a row stop the run, leaving the rest for later', async () => {
  const api = await apiServer(res => json(res, {}, 500));
  const { app } = makeApp(definition(api.origin), { engine: { maxRetries: 0 } });
  const run = await runToEnd(app, 'term\na\nb\nc\nd\ne\nf\ng\n');
  assert.equal(run.reason, 'REPEATED_FAILURES');
  assert.equal(run.inputs.failed, 5);
  assert.equal(run.inputs.pending, 2);
  assert.equal(api.requests.length, 5);
});

test('records without the key field are refused rather than guessed at', async () => {
  const api = await apiServer(res => json(res, { items: [{ name: 'no id' }], total: 1 }));
  const { app } = makeApp(definition(api.origin));
  const run = await runToEnd(app);
  assert.equal(run.reason, 'MISSING_KEY');
  assert.equal(run.rows, 0);
});

test('pause takes effect between requests and resume finishes the same sheet', async () => {
  const all = records(12);
  let app;
  let id;
  const api = await apiServer((res, url) => {
    if (url.searchParams.get('page') === '2') app.pause(id);
    json(res, pageOf(all, url));
  });
  ({ app } = makeApp(definition(api.origin)));
  ({ id } = app.createRun({ connector: 'test-api', csv: CSV }));
  app.start(id);
  await app.wait(id);
  const paused = app.summary(id);
  assert.equal(paused.state, 'paused');
  assert.equal(paused.rows, 6, 'the page that was in flight is saved');
  assert.equal(api.requests.length, 2);
  app.resume(id);
  await app.wait(id);
  assert.equal(app.summary(id).state, 'complete');
  assert.deepEqual(ids(app)(id), everything(12));
});

test('a run keeps its own copy of the connector and inputs', async () => {
  const api = await apiServer((res, url) => json(res, pageOf(records(4), url)));
  const { app, connectorsDir } = makeApp(definition(api.origin));
  const { id, inputHash, connectorHash } = app.createRun({ connector: 'test-api', csv: CSV });
  writeFileSync(join(connectorsDir, 'test-api.json'), JSON.stringify(definition('https://changed.example.test')));
  app.start(id);
  await app.wait(id);
  const run = app.summary(id);
  assert.equal(run.state, 'complete');
  assert.equal(run.inputHash, inputHash);
  assert.equal(run.connectorHash, connectorHash);
});

test('only one owner can work on a run', async () => {
  const api = await apiServer((res, url) => json(res, pageOf(records(4), url)));
  const { app, dataDir } = makeApp(definition(api.origin));
  const { id } = app.createRun({ connector: 'test-api', csv: CSV });
  const release = lockRun(dataDir, id);
  assert.throws(() => app.start(id), { code: 'RUN_LOCKED' });
  release();
  app.start(id);
  await app.wait(id);
  assert.equal(app.summary(id).state, 'complete');
});

for (const phase of ['before-page-commit', 'after-page-commit']) {
  test(`killing the process ${phase} and resuming gives the same rows, none twice`, async () => {
    const all = records(10);
    const api = await apiServer((res, url) => json(res, pageOf(all, url)));
    const { app, dataDir } = makeApp(definition(api.origin));
    const { id } = app.createRun({ connector: 'test-api', csv: CSV });
    // The worker must not block this process, which is also serving the API.
    const { spawn } = await import('node:child_process');
    const status = await new Promise(resolve => spawn(process.execPath, [join(root, 'test/crash-worker.mjs'), dataDir, id, phase], { stdio: 'inherit' }).on('exit', resolve));
    assert.equal(status, 73);
    const crashed = app.summary(id);
    assert.equal(crashed.state, 'interrupted');
    assert.equal(crashed.rows, phase === 'before-page-commit' ? 3 : 6, 'whole pages only');
    app.resume(id);
    await app.wait(id);
    assert.equal(app.summary(id).state, 'complete');
    assert.deepEqual(ids(app)(id), everything(10));
  });
}

for (const phase of ['before-export-rename', 'after-export-rename']) {
  test(`killing the process ${phase} never leaves a half-written export folder`, async () => {
    const api = await apiServer((res, url) => json(res, pageOf(records(4), url)));
    const { app, dataDir } = makeApp(definition(api.origin));
    const run = await runToEnd(app);
    const out = join(temp(), 'export');
    const child = spawnSync(process.execPath, [join(root, 'test/crash-worker.mjs'), dataDir, run.id, phase, out], { encoding: 'utf8' });
    assert.equal(child.status, 73, child.stderr);
    assert.equal(existsSync(out), phase === 'after-export-rename');
    if (existsSync(out)) assert.deepEqual(readdirSync(out).sort(), ['manifest.json', 'report.json', 'rows.csv', 'rows.xlsx']);
  });
}

test('exports never overwrite a folder', async () => {
  const api = await apiServer((res, url) => json(res, pageOf(records(2), url)));
  const { app } = makeApp(definition(api.origin));
  const run = await runToEnd(app);
  const out = join(temp(), 'export');
  assert.equal(app.exportTo(run.id, out).complete, true);
  assert.throws(() => app.exportTo(run.id, out), { code: 'EXPORT_EXISTS' });
});

test('preview fetches one page and saves nothing', async () => {
  const api = await apiServer((res, url) => json(res, pageOf(records(9), url)));
  const { app } = makeApp(definition(api.origin));
  const result = await app.preview({ connector: 'test-api', csv: 'term\nalpha\nbeta\n', limit: 2 });
  assert.equal(api.requests.length, 1);
  assert.equal(result.reportedTotal, 9);
  assert.equal(result.inputRows, 2);
  assert.deepEqual(result.rows, [['r1', 'Item 1'], ['r2', 'Item 2']]);
  assert.deepEqual(app.runs(), []);
});
