// One connector's requests: authentication, pacing, bounded retries and JSON parsing.
import { setTimeout as sleep } from 'node:timers/promises';
import { httpGet } from './net.mjs';
import { fail, WorkbenchError } from './errors.mjs';

export const USER_AGENT = 'api-csv-workbench/1.0';

/** Errors that would hit every input the same way: they stop the run instead of failing row by row. */
export const RUN_LEVEL = new Set(['AUTH_MISSING', 'AUTH_REJECTED', 'REDIRECT_REFUSED', 'PRIVATE_ADDRESS', 'INSECURE_URL',
  'INVALID_REQUEST', 'RATE_LIMITED', 'REQUEST_BUDGET', 'ROW_LIMIT', 'SECRET_REFLECTION', 'CROSS_ORIGIN_PAGE', 'MISSING_KEY']);

const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);

function retryAfter(header, now) {
  if (header === undefined || header === '') return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1000 : null;
  const date = Date.parse(header);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

export function parseJson(bytes) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    // Ids above 2^53 keep every digit instead of being rounded. A reviver receives the property name
    // first; it is not needed here, but the value and its source text come after it.
    return JSON.parse(text, (_key, value, context) => (typeof value === 'number' && !Number.isSafeInteger(value)
      && /^-?\d+$/.test(context?.source ?? '') ? context.source : value));
  } catch {
    return fail('INVALID_RESPONSE', 'The API answered with broken JSON.');
  }
}

export function createClient({
  connector, env = process.env, demo = null, allowPrivate = false, lookup, reserve = () => {}, onRetry = () => {},
  wait = sleep, now = Date.now, runId, timeoutMs, maxBytes, maxRetries = 3, backoffMs = 500, maxWaitMs = 60000
}) {
  const { auth } = connector;
  let secret = null;
  if (auth.type !== 'none') {
    // The built-in fake API has a public demo token, so a real key is never sent to it.
    secret = demo ? demo.token : env[auth.env];
    if (!secret) fail('AUTH_MISSING', `Set the ${auth.env} environment variable, then start the app again.`);
    if (!/^[\x20-\x7e]{1,4096}$/.test(secret)) fail('AUTH_MISSING', `${auth.env} holds characters that cannot be sent in a request.`);
  }
  const basic = auth.type === 'basic' ? Buffer.from(secret).toString('base64') : null;
  const forms = secret && secret.length >= 6
    ? [secret, encodeURIComponent(secret), new URLSearchParams({ k: secret }).toString().slice(2), basic].filter(Boolean)
    : [];
  // Pages are searched as JSON text, where quotes and backslashes are escaped, twice inside nested objects.
  const escaped = text => JSON.stringify(text).slice(1, -1);
  const hidden = [...new Set(forms.flatMap(form => [form, escaped(form), escaped(escaped(form))]))];
  const containsSecret = text => hidden.some(value => text.includes(value));
  const interval = 1000 / connector.rateLimit.requestsPerSecond;
  let next = 0;

  /** A URL that may be saved: never with the key in it. */
  function scrub(url) {
    const copy = new URL(url);
    if (auth.type === 'query') copy.searchParams.delete(auth.param);
    let text = copy.href;
    for (const value of hidden) text = text.replaceAll(value, '[redacted]');
    return text;
  }

  /** The URL as shown and exported. The fake API listens on a random port, which means nothing to a reader. */
  const publicUrl = url => (demo ? scrub(url).replace(demo.origin, 'demo://fake-api') : scrub(url));

  function prepare(url) {
    const target = new URL(url);
    const headers = { Accept: 'application/json', 'User-Agent': USER_AGENT, ...connector.request.headers };
    if (auth.type === 'bearer') headers.Authorization = `Bearer ${secret}`;
    else if (auth.type === 'basic') headers.Authorization = `Basic ${basic}`;
    else if (auth.type === 'header') headers[auth.header] = secret;
    else if (auth.type === 'query') target.searchParams.set(auth.param, secret);
    if (demo && runId) headers['X-Demo-Run'] = runId;
    return { target, headers };
  }

  async function get(url) {
    const { target, headers } = prepare(url);
    for (let attempt = 0; ; attempt++) {
      const pause = next - now();
      if (pause > 0) await wait(pause);
      reserve();
      next = now() + interval;
      const retry = async (code, status, waitMs) => {
        onRetry({ attempt: attempt + 1, of: maxRetries, code, status, waitMs });
        await wait(waitMs);
      };
      const backoff = Math.min(backoffMs * 2 ** attempt, maxWaitMs);
      let response;
      try {
        response = await httpGet(target, { headers, timeoutMs, maxBytes, allowPrivate: allowPrivate || Boolean(demo), lookup });
      } catch (error) {
        if ((error.code === 'TIMEOUT' || error.code === 'NETWORK_FAILURE') && attempt < maxRetries) {
          await retry(error.code, null, backoff);
          continue;
        }
        if (error.code === 'TIMEOUT' || error.code === 'NETWORK_FAILURE') {
          throw new WorkbenchError(error.code, `${error.message} Gave up after ${attempt + 1} attempts.`);
        }
        throw error;
      }
      const { status } = response;
      if (status >= 300 && status < 400) {
        fail('REDIRECT_REFUSED', `The API answered with a redirect (HTTP ${status}). Redirects are never followed, so your key cannot travel to another host. Fix "baseUrl" or "path".`);
      }
      if (status === 401 || status === 403) fail('AUTH_REJECTED', `The API refused the credentials (HTTP ${status}). Check the key and its permissions.`);
      if (RETRYABLE.has(status)) {
        const asked = retryAfter(response.headers['retry-after'], now());
        if (attempt < maxRetries && (asked ?? 0) <= maxWaitMs) {
          await retry(status === 429 ? 'RATE_LIMIT' : 'SERVER_ERROR', status, asked ?? backoff);
          continue;
        }
        if (status === 429) {
          fail('RATE_LIMITED', asked ? `The API asked to wait ${Math.ceil(asked / 1000)} s. Resume the run later.` : 'The API kept refusing requests (HTTP 429). Resume the run later.');
        }
        fail('SERVER_ERROR', `The API answered HTTP ${status}, ${attempt + 1} times in a row.`);
      }
      if (status === 404) fail('NOT_FOUND', 'The API has nothing for this input (HTTP 404).');
      if (status === 400 || status === 422) fail('REJECTED_BY_API', `The API rejected this input (HTTP ${status}).`);
      if (status < 200 || status >= 300) fail(status >= 500 ? 'SERVER_ERROR' : 'HTTP_ERROR', `Unexpected HTTP ${status} from the API.`);
      if (!/^(application\/([\w.-]+\+)?json|text\/json)\b/i.test(response.headers['content-type'] ?? '')) {
        fail('INVALID_RESPONSE', 'The API did not answer with JSON.');
      }
      return { body: parseJson(response.body), headers: response.headers, source: publicUrl(target) };
    }
  }

  return { get, scrub, containsSecret };
}
