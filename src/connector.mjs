// A connector is a JSON file that describes one API. This module validates it and applies it.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { fail, WorkbenchError } from './errors.mjs';

/** Connectors may only read environment variables with this prefix, so one cannot pick up unrelated secrets. */
export const ENV_PREFIX = 'APICSV_';
export const DEMO_SCHEME = 'demo:';
export const PROVENANCE = ['input_row', 'page', 'source_url', 'fetched_at', 'run_id'];

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const COLUMN = /^[\p{L}\p{N}_][\p{L}\p{N}_ .-]{0,39}$/u;
const PARAM = /^[\w.\-[\]]{1,64}$/;
const HEADER = /^[A-Za-z0-9-]{1,64}$/;
const BLOCKED_HEADERS = new Set(['host', 'authorization', 'cookie', 'proxy-authorization', 'content-length',
  'connection', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'expect', 'accept-encoding']);
const VARIABLE = /\{([^{}]+)\}/g;

export const sha256 = text => createHash('sha256').update(text).digest('hex');

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function validateConnector(raw) {
  const bad = message => fail('INVALID_CONNECTOR', message);
  const object = (value, where, allowed) => {
    if (!isObject(value)) bad(`"${where}" must be an object.`);
    for (const key of Object.keys(value)) if (!allowed.includes(key)) bad(`Unknown field "${key}" in ${where}.`);
    return value;
  };
  const text = (value, where, max = 200) => {
    if (typeof value !== 'string' || !value || value.length > max || /[\u0000-\u001f]/.test(value)) bad(`"${where}" must be a short line of text.`);
    return value;
  };
  const path = (value, where) => {
    if (typeof value !== 'string' || value.length > 200 || (value && value.split('.').some(p => !p))) bad(`"${where}" must be a dot path such as "data.items".`);
    return value;
  };
  const whole = (value, where, min, max) => {
    if (!Number.isSafeInteger(value) || value < min || value > max) bad(`"${where}" must be a whole number from ${min} to ${max}.`);
    return value;
  };
  const param = (value, where) => (typeof value === 'string' && PARAM.test(value) ? value : bad(`"${where}" must be a query parameter name.`));

  object(raw, 'the connector', ['name', 'title', 'description', 'baseUrl', 'request', 'auth', 'pagination', 'rateLimit', 'records', 'total', 'key', 'fields']);
  if (!NAME.test(raw.name ?? '')) bad('"name" must use lowercase letters, digits and dashes.');
  const connector = {
    name: raw.name,
    title: text(raw.title, 'title', 80),
    description: raw.description === undefined ? '' : text(raw.description, 'description', 300)
  };

  let base;
  try { base = new URL(text(raw.baseUrl, 'baseUrl', 500)); } catch { bad('"baseUrl" must be a full URL.'); }
  if (![DEMO_SCHEME, 'https:', 'http:'].includes(base.protocol)) bad('"baseUrl" must start with https://.');
  if (base.username || base.password || base.search || base.hash) bad('"baseUrl" cannot carry credentials, a query or a fragment.');
  connector.baseUrl = raw.baseUrl.replace(/\/+$/, '');

  const request = object(raw.request, 'request', ['path', 'query', 'headers']);
  const requestPath = text(request.path, 'request.path', 500);
  if (!requestPath.startsWith('/') || requestPath.startsWith('//') || /[?#\\]/.test(requestPath)
    || requestPath.split('/').some(s => s === '.' || s === '..' || s.toLowerCase().includes('%2e'))) {
    bad('"request.path" must be a plain path that starts with one "/".');
  }
  const query = {};
  for (const [name, value] of Object.entries(object(request.query ?? {}, 'request.query', Object.keys(request.query ?? {})))) {
    param(name, `request.query.${name}`);
    if (typeof value !== 'string' || value.length > 500) bad(`"request.query.${name}" must be text.`);
    query[name] = value;
  }
  const headers = {};
  for (const [name, value] of Object.entries(object(request.headers ?? {}, 'request.headers', Object.keys(request.headers ?? {})))) {
    if (!HEADER.test(name) || BLOCKED_HEADERS.has(name.toLowerCase())) bad(`Header "${name}" cannot be set by a connector.`);
    headers[name] = text(value, `request.headers.${name}`, 500);
  }
  connector.request = { path: requestPath, query, headers };

  const auth = object(raw.auth ?? { type: 'none' }, 'auth', ['type', 'env', 'header', 'param']);
  if (!['none', 'bearer', 'header', 'query', 'basic'].includes(auth.type)) bad('"auth.type" must be none, bearer, header, query or basic.');
  connector.auth = { type: auth.type };
  if (auth.type !== 'none') {
    if (typeof auth.env !== 'string' || !new RegExp(`^${ENV_PREFIX}[A-Z0-9_]{1,57}$`).test(auth.env)) {
      bad(`"auth.env" must name an environment variable that starts with ${ENV_PREFIX}.`);
    }
    connector.auth.env = auth.env;
  }
  if (auth.type === 'header') {
    if (!HEADER.test(auth.header ?? '') || ['host', 'content-length', 'cookie'].includes(auth.header.toLowerCase())) bad('"auth.header" must be a header name such as "X-API-Key".');
    connector.auth.header = auth.header;
  }
  if (auth.type === 'query') connector.auth.param = param(auth.param, 'auth.param');

  const paging = object(raw.pagination ?? { type: 'none' }, 'pagination', ['type', 'param', 'start', 'sizeParam', 'limitParam', 'size', 'next']);
  const shapes = {
    none: ['type'],
    page: ['type', 'param', 'start', 'sizeParam', 'size'],
    offset: ['type', 'param', 'limitParam', 'size'],
    cursor: ['type', 'param', 'next', 'sizeParam', 'size'],
    link: ['type', 'next']
  };
  if (!Object.hasOwn(shapes, paging.type)) bad('"pagination.type" must be none, page, offset, cursor or link.');
  object(paging, `pagination (${paging.type})`, shapes[paging.type]);
  connector.pagination = { type: paging.type };
  if (['page', 'offset', 'cursor'].includes(paging.type)) connector.pagination.param = param(paging.param, 'pagination.param');
  if (paging.type === 'page') connector.pagination.start = paging.start === undefined ? 1 : whole(paging.start, 'pagination.start', 0, 1000000);
  if (paging.type === 'offset') {
    connector.pagination.limitParam = param(paging.limitParam, 'pagination.limitParam');
    connector.pagination.size = whole(paging.size, 'pagination.size', 1, 1000);
  }
  if (paging.type === 'cursor') {
    connector.pagination.next = path(paging.next, 'pagination.next');
    if (!connector.pagination.next) bad('"pagination.next" must point at the next cursor in the response.');
  }
  if (paging.type === 'link' && paging.next !== undefined) connector.pagination.next = path(paging.next, 'pagination.next');
  if (['page', 'cursor'].includes(paging.type)) {
    if ((paging.sizeParam === undefined) !== (paging.size === undefined)) bad('"pagination.sizeParam" and "pagination.size" go together.');
    if (paging.sizeParam !== undefined) {
      connector.pagination.sizeParam = param(paging.sizeParam, 'pagination.sizeParam');
      connector.pagination.size = whole(paging.size, 'pagination.size', 1, 1000);
    }
  }

  const rate = object(raw.rateLimit ?? { requestsPerSecond: 2 }, 'rateLimit', ['requestsPerSecond']);
  if (typeof rate.requestsPerSecond !== 'number' || !(rate.requestsPerSecond >= 0.05 && rate.requestsPerSecond <= 100)) {
    bad('"rateLimit.requestsPerSecond" must be between 0.05 and 100.');
  }
  connector.rateLimit = { requestsPerSecond: rate.requestsPerSecond };

  connector.records = path(raw.records ?? '', 'records');
  if (raw.total !== undefined) connector.total = path(raw.total, 'total');
  const keys = Array.isArray(raw.key) ? raw.key : [raw.key];
  if (raw.key === undefined || !keys.length || keys.length > 5) bad('"key" is required: the path (or up to five paths) that identifies one record, such as "id".');
  connector.key = keys.map((k, i) => path(k, `key[${i}]`) || bad('"key" paths cannot be empty.'));

  const fields = object(raw.fields, 'fields', Object.keys(raw.fields ?? {}));
  const columns = Object.entries(fields);
  if (!columns.length || columns.length > 60) bad('"fields" needs 1 to 60 columns.');
  connector.fields = columns.map(([column, source]) => {
    if (!COLUMN.test(column)) bad(`Column name "${column}" is not allowed.`);
    if (PROVENANCE.includes(column) || column.startsWith('input_')) bad(`Column name "${column}" is reserved for provenance.`);
    return [column, path(source, `fields.${column}`) || bad(`"fields.${column}" needs a path.`)];
  });

  // Braces anywhere else would silently be sent as text, which is never what was meant.
  for (const value of [requestPath, ...Object.values(query)]) {
    if (/[{}]/.test(value.replace(VARIABLE, ''))) bad('Unbalanced braces in a request template.');
  }
  return connector;
}

/** The input columns a connector needs. */
export function variables(connector) {
  const found = new Set();
  for (const value of [connector.request.path, ...Object.values(connector.request.query)]) {
    for (const match of value.matchAll(VARIABLE)) found.add(match[1]);
  }
  return [...found];
}

export function checkInputs(connector, table) {
  const needed = variables(connector);
  const missing = needed.filter(name => !table.headers.includes(name));
  if (missing.length) fail('MISSING_COLUMN', `This connector needs the column${missing.length > 1 ? 's' : ''} ${missing.map(m => `"${m}"`).join(', ')} in your CSV.`);
  table.rows.forEach((row, i) => {
    const empty = needed.find(name => !row[name]);
    if (empty) fail('EMPTY_VALUE', `Row ${i + 1} has no value in "${empty}".`);
    buildUrl(connector, row, 'https://check.invalid');
  });
}

/** Fill the templates with one input row. Values are data: they can never change the host or the endpoint. */
export function buildUrl(connector, values, origin) {
  const base = new URL(connector.baseUrl);
  const prefix = base.protocol === DEMO_SCHEME ? '' : base.pathname.replace(/\/+$/, '');
  const root = base.protocol === DEMO_SCHEME ? origin : base.origin;
  const path = connector.request.path.split('/').map(segment => {
    let used = false;
    const filled = segment.replace(VARIABLE, (_, name) => { used = true; return encodeURIComponent(values[name]); });
    if (used && (filled === '.' || filled === '..' || filled === '')) fail('UNSAFE_VALUE', 'A value would change which endpoint is called.');
    return filled;
  }).join('/');
  const url = new URL(root + prefix + path);
  if (url.origin !== new URL(root).origin) fail('UNSAFE_VALUE', 'A value would change which host is called.');
  for (const [name, template] of Object.entries(connector.request.query)) {
    url.searchParams.set(name, template.replace(VARIABLE, (_, variable) => values[variable]));
  }
  return url;
}

export function getPath(value, path) {
  if (!path) return value;
  for (const part of path.split('.')) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, part)) return undefined;
    value = value[part];
  }
  return value;
}

function flat(value) {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) return value.every(v => v === null || typeof v !== 'object') ? value.join('; ') : JSON.stringify(value);
  return typeof value === 'object' ? JSON.stringify(value) : value;
}

export const mapRecord = (connector, record) => connector.fields.map(([, source]) => flat(getPath(record, source)));

export function recordKey(connector, record) {
  const parts = connector.key.map(source => getPath(record, source));
  if (parts.some(p => p === undefined || p === null || p === '')) {
    fail('MISSING_KEY', `A record has no "${connector.key.join('", "')}". Point "key" at a field every record has.`);
  }
  return JSON.stringify(parts);
}

/** What a person (or an agent) needs to know before running a connector. Holds no secret values. */
export function describe(connector, env = process.env) {
  const demo = connector.baseUrl.startsWith(DEMO_SCHEME);
  return {
    name: connector.name,
    title: connector.title,
    description: connector.description,
    host: demo ? 'built-in fake API (this computer)' : new URL(connector.baseUrl).host,
    demo,
    auth: connector.auth.type,
    env: connector.auth.env ?? null,
    envSet: connector.auth.env ? Boolean(env[connector.auth.env]) : null,
    pagination: connector.pagination.type,
    requestsPerSecond: connector.rateLimit.requestsPerSecond,
    inputColumns: variables(connector),
    columns: connector.fields.map(([column]) => column)
  };
}

export function readConnector(file) {
  let raw;
  try {
    if (statSync(file).size > 64 * 1024) fail('INVALID_CONNECTOR', 'A connector file is limited to 64 KiB.');
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file)));
  } catch (error) {
    if (error instanceof WorkbenchError) throw error;
    fail('INVALID_CONNECTOR', 'The connector file is not readable UTF-8 JSON.');
  }
  return raw;
}

/** Every connector in a folder. A broken file is reported, not fatal. */
export function loadConnectors(directory) {
  let files;
  try { files = readdirSync(directory).filter(f => f.endsWith('.json')).sort(); }
  catch { return []; }
  return files.map(file => {
    try {
      const raw = readConnector(join(directory, file));
      const connector = validateConnector(raw);
      if (`${connector.name}.json` !== file) fail('INVALID_CONNECTOR', `"name" must match the file name (${file}).`);
      return { name: connector.name, connector, raw, hash: sha256(JSON.stringify(raw)) };
    } catch (error) {
      return { name: file.slice(0, -5), error: error instanceof WorkbenchError ? error.message : 'Unreadable connector.' };
    }
  });
}
