// Everything the CLI, the web dashboard and the MCP server can do, in one place.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createClient } from './client.mjs';
import { readTable, readText } from './csv.mjs';
import { buildUrl, checkInputs, DEMO_SCHEME, describe, loadConnectors, mapRecord, recordKey, sha256, validateConnector } from './connector.mjs';
import { queueRetry, readRecords, readTotal, runEngine } from './engine.mjs';
import { pageUrl, startState } from './paginate.mjs';
import { csvBytes, exportDirectory, report, table, xlsxBytes } from './export.mjs';
import { createRun, isLocked, lockRun, openStore, runIds } from './store.mjs';
import { startFakeApi } from './demo/fake-api.mjs';
import { fail, WorkbenchError } from './errors.mjs';

export const LIMITS = { maxPages: 1000, maxRequests: 100000, maxRows: 100000 };

function bounded(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > LIMITS[name]) fail('INVALID_LIMIT', `${name} must be a whole number from 1 to ${LIMITS[name]}.`);
  return value;
}

export function createApp({ dataDir, connectorsDir, examplesDir, env = process.env, allowPrivate = false, demoOnly = false, onEvent, engine = {} }) {
  const active = new Map();
  let fake = null;
  const targetFor = async connector => (connector.baseUrl.startsWith(DEMO_SCHEME) ? (fake ??= startFakeApi()) : null);

  function withStore(id, work) {
    const store = openStore(dataDir, id);
    try { return work(store); }
    finally { store.close(); }
  }

  // Demo mode promises that nothing leaves this computer, so real connectors are not offered in it.
  const available = () => loadConnectors(connectorsDir).filter(c => !demoOnly || c.connector?.baseUrl.startsWith(DEMO_SCHEME));
  const assertOffered = store => {
    if (demoOnly && !store.get('connector').baseUrl.startsWith(DEMO_SCHEME)) fail('DEMO_ONLY', 'This run calls a real API. Start the app without --demo to continue it.');
  };

  function entry(name) {
    const found = available().find(c => c.name === name);
    if (!found) fail('UNKNOWN_CONNECTOR', 'There is no connector with that name.');
    if (found.error) fail('INVALID_CONNECTOR', found.error);
    return found;
  }

  function sampleInputs(name) {
    entry(name);
    const file = join(examplesDir, `${name}.csv`);
    return existsSync(file) ? readText(readFileSync(file)) : null;
  }

  function prepare(name, csv) {
    const found = entry(name);
    const text = csv ?? sampleInputs(name) ?? fail('INPUT_EMPTY', 'Add a CSV with your inputs.');
    const inputs = readTable(text);
    checkInputs(found.connector, inputs);
    return { found, text, inputs };
  }

  const app = {
    connectors() {
      return available().map(c => (c.error
        ? { name: c.name, error: c.error }
        : { ...describe(c.connector, env), hash: c.hash, sample: existsSync(join(examplesDir, `${c.name}.csv`)), definition: c.raw }));
    },
    sampleInputs,

    /** Check the inputs and fetch the first page for the first one. Creates nothing. */
    async preview({ connector: name, csv, limit = 8 }) {
      const { found, inputs } = prepare(name, csv);
      const { connector } = found;
      const target = await targetFor(connector);
      const client = createClient({ connector, env, demo: target, allowPrivate, maxRetries: 1, maxWaitMs: 5000, runId: 'preview', ...engine });
      const url = pageUrl(connector.pagination, buildUrl(connector, inputs.rows[0], target?.origin), startState(connector.pagination));
      const response = await client.get(url);
      const records = readRecords(response.body, connector);
      const rows = records.slice(0, Math.max(1, Math.min(limit, 50))).map(record => {
        recordKey(connector, record);
        return mapRecord(connector, record);
      });
      if (client.containsSecret(JSON.stringify(rows))) fail('SECRET_REFLECTION', 'The API echoed your key back inside its data.');
      return {
        connector: connector.name,
        inputRows: inputs.rows.length,
        inputColumns: inputs.headers,
        firstInput: inputs.rows[0],
        request: response.source,
        columns: connector.fields.map(([column]) => column),
        rows,
        onFirstPage: records.length,
        reportedTotal: readTotal(response.body, connector.total)
      };
    },

    createRun({ connector: name, csv, maxPages, maxRequests }) {
      const { found, text, inputs } = prepare(name, csv);
      const limits = {
        maxPages: bounded(maxPages, 50, 'maxPages'),
        maxRequests: bounded(maxRequests, Math.min(LIMITS.maxRequests, Math.max(500, inputs.rows.length * 20)), 'maxRequests'),
        maxRows: LIMITS.maxRows
      };
      const id = createRun(dataDir, {
        connector: found.raw, connectorHash: found.hash, inputHash: sha256(text), inputColumns: inputs.headers, limits
      }, inputs.rows);
      return app.summary(id);
    },

    /** Start or continue a run in the background. */
    start(id) {
      if (active.has(id)) return app.summary(id);
      const release = lockRun(dataDir, id);
      let store;
      try {
        store = openStore(dataDir, id);
        assertOffered(store);
        if (store.get('state') === 'complete') {
          store.close();
          release();
          return app.summary(id);
        }
        store.set('control', null);
        store.set('state', 'running');
      } catch (error) {
        store?.close();
        release();
        throw error;
      }
      const task = (async () => {
        try {
          const target = await targetFor(validateConnector(store.get('connector')));
          await runEngine(store, { env, allowPrivate, demo: target, onEvent, ...engine });
        } catch (error) {
          store.set('state', 'stopped');
          store.set('reason', error instanceof WorkbenchError ? error.code : 'INTERNAL_ERROR');
          store.set('message', error instanceof WorkbenchError ? error.message : 'Something failed inside the app.');
        } finally {
          store.close();
          release();
          active.delete(id);
        }
      })();
      active.set(id, task);
      return app.summary(id);
    },

    resume(id, { maxRequests } = {}) {
      if (maxRequests !== undefined && !active.has(id)) {
        withStore(id, store => {
          const limits = store.get('limits');
          const raised = bounded(maxRequests, limits.maxRequests, 'maxRequests');
          if (raised < limits.maxRequests) fail('INVALID_LIMIT', 'The request limit can only be raised.');
          store.set('limits', { ...limits, maxRequests: raised });
          store.event('run', `Request limit raised to ${raised}`);
        });
      }
      return app.start(id);
    },

    retry(id) {
      if (active.has(id)) fail('RUN_LOCKED', 'This run is still going. Pause it or wait for it to finish first.');
      const release = lockRun(dataDir, id);
      try { withStore(id, store => { assertOffered(store); queueRetry(store); }); }
      finally { release(); }
      return app.start(id);
    },

    pause(id) {
      withStore(id, store => {
        if (store.get('state') !== 'running') fail('NOT_RUNNING', 'This run is not running.');
        store.set('control', 'pause');
        if (!active.has(id) && !isLocked(dataDir, id)) store.set('state', 'paused');
      });
      return app.summary(id);
    },

    wait: id => active.get(id) ?? Promise.resolve(),
    isActive: id => active.has(id),

    summary(id) {
      const summary = withStore(id, store => store.summary());
      // "running" with nobody holding the lock means the process died: it can be resumed.
      if (summary.state === 'running' && !active.has(id) && !isLocked(dataDir, id)) summary.state = 'interrupted';
      return summary;
    },
    // A damaged or half-created file must not hide every other run.
    runs: (limit = 30) => runIds(dataDir).slice(0, limit).flatMap(id => {
      try { return [app.summary(id)]; }
      catch { return []; }
    }),
    inputs: id => withStore(id, store => store.inputs().map(({ cursor, pass, ...input }) => input)),
    rows: (id, options) => withStore(id, store => ({
      columns: Object.keys(store.get('connector').fields), inputColumns: store.get('inputColumns'), rows: store.rows(options)
    })),
    events: (id, options) => withStore(id, store => store.events(options)),

    csv: id => withStore(id, store => csvBytes(table(store))),
    xlsx: id => withStore(id, store => xlsxBytes(table(store))),
    report: id => withStore(id, store => report(table(store))),
    exportTo: (id, directory) => withStore(id, store => exportDirectory(store, directory)),

    async close() {
      for (const id of active.keys()) withStore(id, store => store.set('control', 'pause'));
      await Promise.all([...active.values()]);
      if (fake) await (await fake).close();
      fake = null;
    }
  };
  return app;
}
