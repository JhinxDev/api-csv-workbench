// The run loop: one input row at a time, one page at a time, each page committed with its checkpoint.
import { setTimeout as sleep } from 'node:timers/promises';
import { createClient, RUN_LEVEL } from './client.mjs';
import { buildUrl, getPath, mapRecord, recordKey, validateConnector } from './connector.mjs';
import { advance, pageUrl, startState } from './paginate.mjs';
import { fail, WorkbenchError } from './errors.mjs';

const OUTAGE = new Set(['SERVER_ERROR', 'NETWORK_FAILURE', 'TIMEOUT']);
const OUTAGE_LIMIT = 5;

export const describeInput = values => Object.values(values).filter(Boolean).slice(0, 2).join(' / ');
export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Only a real number counts. null, "" or false would otherwise read as 0 and end paging after one page. */
export function readTotal(body, path) {
  if (!path) return null;
  const value = getPath(body, path);
  const total = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(total) && total >= 0 ? total : null;
}

export function readRecords(body, connector) {
  const records = getPath(body, connector.records);
  if (!Array.isArray(records) || records.some(r => r === null || typeof r !== 'object' || Array.isArray(r))) {
    fail('UNEXPECTED_SHAPE', `There is no list of records at "${connector.records || '(the whole response)'}". Check "records" in the connector.`);
  }
  return records;
}

/**
 * Process every pending input of a run. The caller holds the run lock.
 * `demo` is { origin, token } for the built-in fake API, or null.
 */
export async function runEngine(store, {
  env = process.env, allowPrivate = false, lookup, demo = null, onEvent = () => {},
  delay = sleep, checkpoint = () => {}, timeoutMs, maxBytes, maxRetries, backoffMs, maxWaitMs
} = {}) {
  const connector = validateConnector(store.get('connector'));
  const limits = store.get('limits');
  const note = (kind, text, n = null) => {
    store.event(kind, text, n);
    onEvent({ kind, text, input: n });
  };
  const setRun = (state, reason = null, message = null) => {
    store.set('state', state);
    store.set('reason', reason);
    store.set('message', message);
  };
  const paused = () => store.get('control') === 'pause';
  const stopIfPaused = () => { if (paused()) fail('PAUSED', 'Paused.'); };
  // Long waits are cut into short ones so that pause takes effect at once.
  const wait = async ms => {
    for (let left = ms; left > 0; left -= 100) {
      stopIfPaused();
      await delay(Math.min(100, left));
    }
  };

  setRun('running');
  note('run', store.rowCount() ? 'Run resumed' : 'Run started');
  let current = null;
  let client;
  let outages = 0;
  try {
    client = createClient({
      connector, env, demo, allowPrivate, lookup, wait, timeoutMs, maxBytes, maxRetries, backoffMs, maxWaitMs,
      runId: store.get('id'),
      reserve: () => {
        if (store.get('requests') >= limits.maxRequests) fail('REQUEST_BUDGET', `The run used all ${limits.maxRequests} requests it was allowed.`);
        store.countRequest(current);
      },
      onRetry: ({ attempt, of, code, status, waitMs }) => {
        store.countRetry(current, waitMs);
        const why = code === 'RATE_LIMIT' ? 'Rate limited (HTTP 429)' : status ? `Server error (HTTP ${status})` : code === 'TIMEOUT' ? 'No answer in time' : 'Connection failed';
        note('wait', `${why}: waiting ${(waitMs / 1000).toFixed(1)} s, retry ${attempt} of ${of}`, current);
      }
    });

    for (let input = store.nextPending(); input; input = store.nextPending()) {
      stopIfPaused();
      current = input.n;
      store.setState(input.n, 'running');
      try {
        await collect(input);
        outages = 0;
      } catch (error) {
        if (!(error instanceof WorkbenchError) || error.code === 'PAUSED' || RUN_LEVEL.has(error.code)) throw error;
        store.setState(input.n, 'failed', error.code, error.message);
        note('error', `${describeInput(input.values)} failed: ${error.message}`, input.n);
        outages = OUTAGE.has(error.code) ? outages + 1 : 0;
        if (outages >= OUTAGE_LIMIT) fail('REPEATED_FAILURES', `${OUTAGE_LIMIT} inputs in a row failed, so the API looks down. Resume later.`);
      }
      current = null;
    }

    const counts = store.counts();
    const problems = counts.failed + counts.check + counts.partial;
    setRun(problems ? 'attention' : 'complete');
    note('run', problems ? `Finished with ${plural(problems, 'input')} to look at` : `Finished: every input is complete, ${plural(store.rowCount(), 'row')}`);
  } catch (error) {
    if (current !== null && store.input(current).state === 'running') store.setState(current, 'pending');
    if (error.code === 'PAUSED') {
      setRun('paused');
      note('run', 'Paused. Everything fetched so far is saved.');
    } else {
      const known = error instanceof WorkbenchError;
      const message = known ? error.message : 'Something failed inside the app.';
      setRun('stopped', known ? error.code : 'INTERNAL_ERROR', message);
      note('error', `Stopped: ${message}`, current);
      if (!known) process.stderr.write(`${error.stack ?? error}\n`);
    }
  }
  return store.summary();

  async function collect(input) {
    const base = buildUrl(connector, input.values, demo ? demo.origin : null);
    let state = input.cursor ?? startState(connector.pagination);
    let pages = input.pages;
    for (;;) {
      stopIfPaused();
      const target = pageUrl(connector.pagination, base, state);
      let response;
      try { response = await client.get(target); }
      catch (error) {
        // Some APIs answer "not found" instead of an empty list past the last page.
        if (!state.confirming || !['NOT_FOUND', 'REJECTED_BY_API'].includes(error.code)) throw error;
        store.transaction(() => finish(input, state));
        return;
      }
      const records = readRecords(response.body, connector);
      const total = readTotal(response.body, connector.total);
      const step = advance(connector.pagination, state, { body: response.body, headers: response.headers, records, current: target, total });
      state = step.state;
      if (state.url) state.url = client.scrub(state.url);
      const rows = records.map((record, i) => ({ key: recordKey(connector, record), data: mapRecord(connector, record), position: i + 1 }));
      if (client.containsSecret(JSON.stringify([rows, state]))) {
        fail('SECRET_REFLECTION', 'The API echoed your key back inside its data, so nothing from that page was saved.');
      }
      if (store.rowCount() + rows.length > limits.maxRows) fail('ROW_LIMIT', `The run reached its limit of ${limits.maxRows} rows.`);
      pages++;

      let added;
      store.transaction(() => {
        const saved = store.addRecords(input.n, input.pass, rows, { page: pages, source: response.source, fetchedAt: new Date().toISOString() });
        added = saved.added;
        store.updateProgress(input.n, { cursor: state, pages, total: state.total, repeats: saved.repeats });
        if (step.done) finish(input, state);
        else if (pages >= limits.maxPages) {
          store.setState(input.n, 'partial', 'PAGE_LIMIT', `Stopped at the limit of ${plural(limits.maxPages, 'page')}. There are more rows on the API: start a new run with a higher page limit.`);
        }
        checkpoint('before-page-commit', input.n, pages);
      });
      checkpoint('after-page-commit', input.n, pages);
      note('page', `${describeInput(input.values)}, page ${pages}: ${added ? plural(added, 'new row') : 'nothing new, already saved'}`, input.n);
      const after = store.input(input.n);
      if (after.state !== 'running') {
        if (after.state !== 'done') note('warn', `${describeInput(input.values)}: ${after.message}`, input.n);
        return;
      }
    }
  }

  /** The completeness check: did every row the API reported actually arrive, with nothing moving underneath? */
  function finish(input, state) {
    const seen = store.seenInPass(input.n, input.pass);
    if (connector.total && state.total === null) {
      store.setState(input.n, 'check', 'TOTAL_UNREADABLE', `No whole number arrived at "${connector.total}", so completeness was not checked. Fix "total" in the connector, or remove it, and start a new run.`);
    } else if (state.total !== null && seen < state.total) {
      store.setState(input.n, 'check', 'MISSING_ROWS', `The API reports ${plural(state.total, 'row')} but only ${seen} different ones arrived. Retry reads this input again from page 1.`);
    } else if (state.changed) {
      store.setState(input.n, 'check', 'DATA_CHANGED', 'The number of results changed while paging, so a row may have slipped past. Retry reads this input again.');
    } else if (state.total !== null && seen > state.total) {
      store.setState(input.n, 'check', 'TOTAL_MISMATCH', `${plural(seen, 'row')} arrived but the API reports ${state.total}. Check what "total" points at in the connector.`);
    } else store.setState(input.n, 'done');
  }
}

/** Put failed and doubtful inputs back in the queue. Rows already saved are kept. */
export function queueRetry(store) {
  const retry = store.inputs().filter(i => i.state === 'failed' || i.state === 'check');
  if (!retry.length) fail('NOTHING_TO_RETRY', 'No failed or incomplete inputs to retry.');
  store.transaction(() => {
    for (const input of retry) {
      // A failed input continues from the page that failed; a doubtful one is read again from the start.
      if (input.state === 'failed') store.setState(input.n, 'pending');
      else store.restartInput(input.n);
    }
  });
  store.event('run', `Retrying ${plural(retry.length, 'input')}`);
  for (const input of retry) {
    const from = input.state === 'failed' ? `continuing from page ${input.pages + 1}` : 'reading again from page 1';
    store.event('run', `${describeInput(input.values)}: retry, ${from}`, input.n);
  }
  return retry.length;
}
