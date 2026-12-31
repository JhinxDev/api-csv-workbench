// Agent access: the command line with --json, and the MCP server over stdio.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { root, temp } from './helpers.mjs';

const cli = join(root, 'src/cli.mjs');
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: tmpdir(), encoding: 'utf8', timeout: 60000 });

test('CLI: help, version and doctor work from any folder', () => {
  assert.match(run('--help').stdout, /retry <run>/);
  assert.equal(run('--version').stdout.trim(), version);
  const doctor = run('doctor', '--json', '--data', temp());
  assert.equal(doctor.status, 0);
  const { result } = JSON.parse(doctor.stdout);
  assert.equal(result.supported, true);
  assert.equal(result.connectors.length, 3);
});

test('CLI: mistakes give a JSON error and never echo what was typed', () => {
  for (const args of [['doctor', '--api-key', 'sk-typed-by-mistake'], ['sk-typed-by-mistake'], ['status'], ['run']]) {
    const result = run(...args, '--json');
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(JSON.parse(result.stdout).ok, false);
    assert.ok(!result.stdout.includes('sk-typed') && !result.stderr.includes('sk-typed'));
  }
});

test('CLI: run, status and export a complete run, exit code 0', () => {
  const data = temp();
  const inputs = join(temp(), 'orders.csv');
  writeFileSync(inputs, 'status\nrefunded\n');
  const ran = run('run', '--connector', 'demo-shop-orders', '--inputs', inputs, '--json', '--data', data);
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  const { result } = JSON.parse(ran.stdout);
  assert.equal(result.run.state, 'complete');
  assert.equal(result.run.rows, 12);
  assert.equal(run('status', result.run.id, '--json', '--data', data).status, 0);
  const out = join(temp(), 'export');
  const exported = run('export', result.run.id, '--out', out, '--json', '--data', data);
  assert.equal(exported.status, 0);
  assert.ok(existsSync(join(out, 'rows.xlsx')));
  assert.equal(JSON.parse(run('export', result.run.id, '--out', out, '--json', '--data', data).stdout).error.code, 'EXPORT_EXISTS');
  assert.equal(JSON.parse(run('runs', '--json', '--data', data).stdout).result.runs.length, 1);
});

test('CLI: an incomplete run exits 2, and retry runs only what failed', () => {
  const data = temp();
  const inputs = join(temp(), 'places.csv');
  writeFileSync(inputs, 'city,category\nLaval,bike shop\nAtlantis,bakery\n');
  const ran = run('run', '--connector', 'demo-places', '--inputs', inputs, '--json', '--data', data);
  assert.equal(ran.status, 2);
  const first = JSON.parse(ran.stdout).result.run;
  assert.equal(first.state, 'attention');
  const retried = run('retry', first.id, '--json', '--data', data);
  assert.equal(retried.status, 2);
  assert.equal(JSON.parse(retried.stdout).result.run.requests, first.requests + 1);
});

test('CLI: the terminal demo tells the whole story and exits', () => {
  const result = run('demo', '--data', temp());
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Rate limited \(HTTP 429\)/);
  assert.match(result.stderr, /only 24 different ones arrived/);
  assert.match(result.stderr, /Retry only the inputs/);
  assert.match(result.stderr, /'=HYPERLINK/);
});

test('CLI: an export folder that already exists is refused before anything is fetched', () => {
  const data = temp();
  const existing = temp();
  const ran = run('run', '--connector', 'demo-shop-orders', '--out', existing, '--json', '--data', data);
  assert.equal(ran.status, 1);
  assert.equal(JSON.parse(ran.stdout).error.code, 'EXPORT_EXISTS');
  assert.deepEqual(JSON.parse(run('runs', '--json', '--data', data).stdout).result.runs, []);
});

test('serve --demo offers and runs only the demo connectors', async () => {
  const child = spawn(process.execPath, [cli, 'serve', '--demo', '--port', '0', '--json', '--data', temp()], { cwd: tmpdir(), stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const line = await new Promise(resolve => createInterface({ input: child.stdout }).once('line', resolve));
    const { url } = JSON.parse(line).result;
    const connectors = (await (await fetch(`${url}/api/connectors`)).json()).result;
    assert.deepEqual(connectors.map(c => c.name), ['demo-places', 'demo-shop-orders']);
    const real = await fetch(`${url}/api/runs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ connector: 'openlibrary', start: false }) });
    assert.equal((await real.json()).error.code, 'UNKNOWN_CONNECTOR');
  } finally { child.kill(); }
});

async function mcpSession(data) {
  const child = spawn(process.execPath, [cli, 'mcp', '--data', data], { cwd: tmpdir(), stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = new Map();
  const stray = [];
  createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line); // anything on stdout that is not JSON breaks the protocol
    if (waiting.has(message.id)) waiting.get(message.id)(message);
    else stray.push(message);
  });
  let next = 0;
  const send = message => child.stdin.write(`${JSON.stringify(message)}\n`);
  const request = (method, params) => new Promise(resolve => {
    const id = ++next;
    waiting.set(id, resolve);
    send({ jsonrpc: '2.0', id, method, params });
  });
  const tool = async (name, args = {}) => (await request('tools/call', { name, arguments: args })).result;
  const close = () => new Promise(resolve => { child.on('exit', resolve); child.stdin.end(); });
  return { send, request, tool, close, stray, child };
}

test('MCP: handshake, tools, a full run and export over stdio', async () => {
  const data = temp();
  const mcp = await mcpSession(data);
  const hello = await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(hello.result.protocolVersion, '2025-06-18');
  assert.equal(hello.result.serverInfo.name, 'api-csv-workbench');
  mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.deepEqual((await mcp.request('ping')).result, {});

  const { tools } = (await mcp.request('tools/list')).result;
  assert.deepEqual(tools.map(t => t.name), ['list_connectors', 'preview', 'start_run', 'list_runs', 'run_status', 'pause_run', 'resume_run', 'retry_failed', 'get_rows', 'export_run']);
  for (const t of tools) assert.equal(t.inputSchema.additionalProperties, false, t.name);

  const connectors = (await mcp.tool('list_connectors')).structuredContent.connectors;
  assert.equal(connectors.length, 3);
  const started = (await mcp.tool('start_run', { connector: 'demo-shop-orders', inputs_csv: 'status\npending\n' })).structuredContent;
  let status;
  do {
    await new Promise(resolve => setTimeout(resolve, 50));
    status = (await mcp.tool('run_status', { run_id: started.id })).structuredContent;
  } while (status.run.state === 'running');
  assert.equal(status.run.state, 'complete');
  const rows = (await mcp.tool('get_rows', { run_id: started.id, limit: 5 })).structuredContent;
  assert.equal(rows.rows.length, 5);
  const exported = (await mcp.tool('export_run', { run_id: started.id })).structuredContent;
  assert.ok(exported.directory.startsWith(data));
  assert.ok(existsSync(join(exported.directory, 'rows.csv')));

  for (const [name, args, code] of [['run_status', { run_id: '../../etc' }, 'RUN_NOT_FOUND'], ['start_run', {}, 'INVALID_ARGUMENT'],
    ['start_run', { connector: 'demo-places', inputs_file: '/etc/passwd' }, 'INVALID_ARGUMENT'], ['retry_failed', { run_id: started.id }, 'NOTHING_TO_RETRY']]) {
    const result = await mcp.tool(name, args);
    assert.equal(result.isError, true, name);
    assert.equal(JSON.parse(result.content[0].text).code, code);
  }
  assert.equal((await mcp.request('tools/call', { name: 'nope' })).error.code, -32602);
  // Newer clients probe with this first and fall back to initialize when it is unknown.
  assert.equal((await mcp.request('server/discover', {})).error.code, -32601);
  mcp.child.stdin.write('not json\n');
  mcp.send([1]);
  await mcp.request('ping');
  assert.deepEqual(mcp.stray.map(m => m.error.code), [-32700, -32600]);
  assert.equal(await mcp.close(), 0);
});
