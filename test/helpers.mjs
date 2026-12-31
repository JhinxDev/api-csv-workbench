// Shared test tools: temporary folders, a scriptable API on 127.0.0.1, and an app wired to it.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync, crc32 } from 'node:zlib';
import { after } from 'node:test';
import { createApp } from '../src/app.mjs';

export const root = dirname(dirname(fileURLToPath(import.meta.url)));

const folders = [];
const closers = [];
export const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'api-csv-test-'));
  folders.push(dir);
  return dir;
};
after(async () => {
  for (const close of closers.splice(0)) await close();
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

export const json = (response, body, status = 200, headers = {}) => {
  response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  response.end(typeof body === 'string' ? body : JSON.stringify(body));
};

/** A tiny API under test control. Every request it receives is recorded. */
export async function apiServer(handler) {
  const requests = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    requests.push({ url, headers: request.headers });
    handler(response, url, requests.length, request);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return { origin: `http://127.0.0.1:${server.address().port}`, requests };
}

/** `count` records split the way a page-number API would split them. */
export const records = (count, prefix = 'r') => Array.from({ length: count }, (_, i) => ({ id: `${prefix}${i + 1}`, name: `Item ${i + 1}` }));
export const pageOf = (all, url, size = 3) => {
  const page = Number(url.searchParams.get('page') ?? 1);
  return { items: all.slice((page - 1) * size, page * size), total: all.length };
};

export const definition = (origin, extra = {}) => ({
  name: 'test-api',
  title: 'Test API',
  baseUrl: origin,
  request: { path: '/items', query: { q: '{term}' } },
  pagination: { type: 'page', param: 'page' },
  rateLimit: { requestsPerSecond: 100 },
  records: 'items',
  total: 'total',
  key: 'id',
  fields: { id: 'id', name: 'name' },
  ...extra
});

export const CSV = 'term\nalpha\n';

export function makeApp(connector, { env = {}, engine = {}, allowPrivate = true, dataDir = temp() } = {}) {
  const connectorsDir = temp();
  mkdirSync(connectorsDir, { recursive: true });
  if (connector) writeFileSync(join(connectorsDir, `${connector.name}.json`), JSON.stringify(connector));
  const app = createApp({
    dataDir, connectorsDir, examplesDir: join(root, 'examples'), env, allowPrivate,
    engine: { backoffMs: 2, ...engine }
  });
  closers.unshift(() => app.close());
  return { app, dataDir, connectorsDir };
}

export async function runToEnd(app, csv = CSV, options = {}) {
  const { id } = app.createRun({ connector: 'test-api', csv, ...options });
  app.start(id);
  await app.wait(id);
  return app.summary(id);
}

/** Read a ZIP the way a spreadsheet program would, checking every checksum. */
export function unzip(buffer) {
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buffer.readUInt16LE(end + 10);
  let at = buffer.readUInt32LE(end + 16);
  const files = {};
  for (let i = 0; i < count; i++) {
    const size = buffer.readUInt32LE(at + 20);
    const nameLength = buffer.readUInt16LE(at + 28);
    const local = buffer.readUInt32LE(at + 42);
    const name = buffer.toString('utf8', at + 46, at + 46 + nameLength);
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const data = inflateRawSync(buffer.subarray(start, start + size));
    if (crc32(data) !== buffer.readUInt32LE(at + 16)) throw new Error(`Bad checksum in ${name}`);
    files[name] = data.toString('utf8');
    at += 46 + nameLength + buffer.readUInt16LE(at + 30) + buffer.readUInt16LE(at + 32);
  }
  return files;
}
