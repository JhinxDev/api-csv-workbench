// The local dashboard and its REST API. No login, so it listens on 127.0.0.1 only and refuses
// requests that another website could have made your browser send.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_INPUT_BYTES, readText } from './csv.mjs';
import { envelope, fail, WorkbenchError } from './errors.mjs';

const ASSETS = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.css': ['app.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/logo.svg': ['../docs/assets/logo.svg', 'image/svg+xml']
};
const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-store'
};
const BODY_LIMIT = MAX_INPUT_BYTES * 2;
const STATUS = {
  RUN_NOT_FOUND: 404, UNKNOWN_CONNECTOR: 404, NOT_FOUND_ROUTE: 404, RUN_LOCKED: 409, NOT_RUNNING: 409, NOTHING_TO_RETRY: 409,
  FORBIDDEN_HOST: 403, FORBIDDEN_ORIGIN: 403, BODY_TOO_LARGE: 413, UNSUPPORTED_MEDIA_TYPE: 415, METHOD_NOT_ALLOWED: 405
};

function readBody(request) {
  if (!/^application\/json\b/i.test(request.headers['content-type'] ?? '')) fail('UNSUPPORTED_MEDIA_TYPE', 'Send JSON with Content-Type: application/json.');
  return new Promise((resolve, reject) => {
    const chunks = [];
    let length = 0;
    request.on('data', chunk => {
      length += chunk.length;
      if (length <= BODY_LIMIT) chunks.push(chunk);
    });
    request.on('error', reject);
    request.on('end', () => {
      if (length > BODY_LIMIT) return reject(new WorkbenchError('BODY_TOO_LARGE', 'The request is too large.'));
      let source;
      try { source = readText(Buffer.concat(chunks)); } catch (error) { return reject(error); }
      try {
        const body = source ? JSON.parse(source) : {};
        if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error('shape');
        resolve(body);
      } catch { reject(new WorkbenchError('INVALID_JSON', 'The request body must be a JSON object.')); }
    });
  });
}

const only = (body, keys) => {
  if (Object.keys(body).some(k => !keys.includes(k))) fail('INVALID_ARGUMENT', `Allowed fields: ${keys.join(', ') || 'none'}.`);
  return body;
};
const text = (value, name) => (typeof value === 'string' && value ? value : fail('INVALID_ARGUMENT', `"${name}" is required.`));
const csvField = value => (value === undefined || typeof value === 'string' ? value : fail('INVALID_ARGUMENT', '"csv" must be text.'));
const count = (value, fallback, max) => {
  if (value === null) return fallback;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? Math.min(n, max) : fail('INVALID_ARGUMENT', 'Paging values must be whole numbers.');
};

export function createDashboard(app, { webDirectory, demo = false, version }) {
  const streams = new Set();
  const assets = new Map(Object.entries(ASSETS).map(([route, [file, type]]) => [route, { body: readFileSync(join(webDirectory, file)), type }]));

  function send(response, status, body, type = 'application/json; charset=utf-8', extra = {}) {
    response.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type, ...extra });
    response.end(body);
  }
  const ok = (response, result, status = 200) => send(response, status, JSON.stringify({ ok: true, result }));

  function stream(request, response, id) {
    app.summary(id); // answers 404 before any stream starts
    response.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8' });
    let lastEvent = 0;
    let lastSent = '';
    let idle = 0;
    const tick = () => {
      let payload;
      try {
        const run = app.summary(id);
        const inputs = app.inputs(id);
        const events = app.events(id, { after: lastEvent, limit: 200 });
        const signature = JSON.stringify([run, inputs]);
        if (signature === lastSent && !events.length) {
          if (++idle >= 60) { response.write(': keep-alive\n\n'); idle = 0; }
          return;
        }
        lastSent = signature;
        lastEvent = events.at(-1)?.id ?? lastEvent;
        payload = { run, inputs, events };
      } catch { return; }
      response.write(`data: ${JSON.stringify(payload)}\n\n`);
    };
    const timer = setInterval(tick, 250);
    streams.add(response);
    response.on('close', () => { clearInterval(timer); streams.delete(response); });
    tick();
  }

  async function api(request, response, url) {
    const method = request.method;
    const parts = url.pathname.split('/').slice(2);
    const [area, id, action, extra] = parts;
    const route = `${method} ${area}${id !== undefined ? '/:id' : ''}${action !== undefined ? `/${action}` : ''}${extra !== undefined ? '/:n' : ''}`;
    switch (route) {
      case 'GET meta': return ok(response, { name: 'api-csv-workbench', version, demo });
      case 'GET connectors': return ok(response, app.connectors());
      case 'GET connectors/:id/sample': return ok(response, { csv: app.sampleInputs(id) });
      case 'POST preview': {
        const body = only(await readBody(request), ['connector', 'csv', 'limit']);
        return ok(response, await app.preview({ connector: text(body.connector, 'connector'), csv: csvField(body.csv), limit: body.limit }));
      }
      case 'GET runs': return ok(response, app.runs());
      case 'POST runs': {
        const body = only(await readBody(request), ['connector', 'csv', 'maxPages', 'maxRequests', 'start']);
        const run = app.createRun({ connector: text(body.connector, 'connector'), csv: csvField(body.csv), maxPages: body.maxPages, maxRequests: body.maxRequests });
        return ok(response, body.start === false ? run : app.start(run.id), 201);
      }
      case 'GET runs/:id': return ok(response, { run: app.summary(id), inputs: app.inputs(id) });
      case 'POST runs/:id/pause': only(await readBody(request), []); return ok(response, app.pause(id));
      case 'POST runs/:id/resume': {
        const body = only(await readBody(request), ['maxRequests']);
        return ok(response, app.resume(id, body));
      }
      case 'POST runs/:id/retry': only(await readBody(request), []); return ok(response, app.retry(id));
      case 'GET runs/:id/rows': {
        const input = url.searchParams.get('input');
        return ok(response, app.rows(id, {
          after: count(url.searchParams.get('after'), 0, Number.MAX_SAFE_INTEGER),
          limit: count(url.searchParams.get('limit'), 100, 500),
          input: input === null ? null : count(input, 0, 1000000)
        }));
      }
      case 'GET runs/:id/events': {
        const input = url.searchParams.get('input');
        return ok(response, app.events(id, {
          after: count(url.searchParams.get('after'), 0, Number.MAX_SAFE_INTEGER),
          limit: count(url.searchParams.get('limit'), 100, 500),
          input: input === null ? null : count(input, 0, 1000000)
        }));
      }
      case 'GET runs/:id/stream': return stream(request, response, id);
      case 'GET runs/:id/report': return ok(response, app.report(id));
      case 'GET runs/:id/rows.csv':
      case 'GET runs/:id/rows.xlsx': {
        const xlsx = action === 'rows.xlsx';
        const body = xlsx ? app.xlsx(id) : app.csv(id);
        const name = `${app.summary(id).connector.name}-${id}.${xlsx ? 'xlsx' : 'csv'}`;
        return send(response, 200, body,
          xlsx ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'text/csv; charset=utf-8',
          { 'Content-Disposition': `attachment; filename="${name}"` });
      }
      default: return fail('NOT_FOUND_ROUTE', 'No such endpoint.');
    }
  }

  const server = createServer(async (request, response) => {
    try {
      const { port } = server.address();
      const host = request.headers.host ?? '';
      // A hostile page can point its own domain at 127.0.0.1 (DNS rebinding); the Host header gives it away.
      if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(host)) fail('FORBIDDEN_HOST', 'Open the dashboard at 127.0.0.1 or localhost.');
      const url = new URL(request.url, `http://${host}`);
      if (request.method !== 'GET') {
        const { origin } = request.headers;
        const site = request.headers['sec-fetch-site'];
        if ((origin && origin !== `http://${host}`) || (site && !['same-origin', 'none'].includes(site))) {
          fail('FORBIDDEN_ORIGIN', 'Requests from other websites are refused.');
        }
        if (request.method !== 'POST') fail('METHOD_NOT_ALLOWED', 'Only GET and POST are used.');
      }
      if (url.pathname.startsWith('/api/')) return await api(request, response, url);
      const asset = request.method === 'GET' && assets.get(url.pathname);
      if (!asset) fail('NOT_FOUND_ROUTE', 'No such page.');
      send(response, 200, asset.body, asset.type);
    } catch (error) {
      if (response.headersSent) return response.end();
      const status = error instanceof WorkbenchError ? STATUS[error.code] ?? 400 : 500;
      if (status === 500) process.stderr.write(`${error.stack ?? error}\n`);
      send(response, status, JSON.stringify(envelope(error)));
    }
  });

  return {
    server,
    async listen(port) {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
      });
      return `http://127.0.0.1:${server.address().port}`;
    },
    async close() {
      for (const response of streams) response.end();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  };
}
