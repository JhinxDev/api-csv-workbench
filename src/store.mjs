// One SQLite file per run. It holds its own copy of the connector and the input rows, so a resume
// never depends on files that may have changed, and every page is saved together with the position
// to continue from.
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { fail, WorkbenchError } from './errors.mjs';

const RUN_ID = /^r-\d{8}-\d{6}-[a-f0-9]{6}$/;
const EVENTS_KEPT = 2000;

export const runsDirectory = dataDir => join(dataDir, 'runs');

function runFile(dataDir, id) {
  if (typeof id !== 'string' || !RUN_ID.test(id)) fail('RUN_NOT_FOUND', 'No run with that id.');
  return join(runsDirectory(dataDir), `${id}.sqlite`);
}

function open(file) {
  const db = new DatabaseSync(file, { timeout: 2000 });
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
  return db;
}

function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

export function createRun(dataDir, meta, rows, now = new Date()) {
  mkdirSync(runsDirectory(dataDir), { recursive: true });
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const id = `r-${stamp}-${randomBytes(3).toString('hex')}`;
  const db = open(runFile(dataDir, id));
  try {
    db.exec(`
      CREATE TABLE meta(name TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE inputs(n INTEGER PRIMARY KEY, vals TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
        reason TEXT, message TEXT, cursor TEXT, pass INTEGER NOT NULL DEFAULT 1, pages INTEGER NOT NULL DEFAULT 0,
        collected INTEGER NOT NULL DEFAULT 0, repeats INTEGER NOT NULL DEFAULT 0, total INTEGER,
        requests INTEGER NOT NULL DEFAULT 0, retries INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE records(id INTEGER PRIMARY KEY, input INTEGER NOT NULL REFERENCES inputs, rkey TEXT NOT NULL,
        pass INTEGER NOT NULL, page INTEGER NOT NULL, position INTEGER NOT NULL, data TEXT NOT NULL,
        source TEXT NOT NULL, fetched_at TEXT NOT NULL, UNIQUE(input, rkey));
      CREATE TABLE events(id INTEGER PRIMARY KEY, at TEXT NOT NULL, input INTEGER, kind TEXT NOT NULL, text TEXT NOT NULL);`);
    transaction(db, () => {
      const set = db.prepare('INSERT INTO meta VALUES(?,?)');
      const values = { ...meta, id, createdAt: now.toISOString(), state: 'ready', reason: null, message: null, control: null, requests: 0, retries: 0, waitedMs: 0 };
      for (const [name, value] of Object.entries(values)) set.run(name, JSON.stringify(value));
      const insert = db.prepare('INSERT INTO inputs(n, vals) VALUES(?,?)');
      rows.forEach((row, i) => insert.run(i + 1, JSON.stringify(row)));
    });
  } finally { db.close(); }
  return id;
}

/**
 * Only one process works on a run at a time. The lock is an SQLite write lock on a side file, so the
 * operating system releases it if the process dies: there is no stale lock to clean up.
 */
export function lockRun(dataDir, id) {
  const file = runFile(dataDir, id).replace(/\.sqlite$/, '.lock');
  if (!existsSync(runFile(dataDir, id))) fail('RUN_NOT_FOUND', 'No run with that id.');
  const db = new DatabaseSync(file, { timeout: 0 });
  try { db.exec('BEGIN EXCLUSIVE'); }
  catch {
    db.close();
    fail('RUN_LOCKED', 'This run is already being worked on.');
  }
  return () => { try { db.exec('ROLLBACK'); } finally { db.close(); } };
}

export function isLocked(dataDir, id) {
  try { lockRun(dataDir, id)(); return false; }
  catch (error) {
    if (error instanceof WorkbenchError && error.code === 'RUN_LOCKED') return true;
    throw error;
  }
}

export function runIds(dataDir) {
  try {
    return readdirSync(runsDirectory(dataDir)).map(f => f.replace(/\.sqlite$/, '')).filter(id => RUN_ID.test(id)).sort().reverse();
  } catch { return []; }
}

export function openStore(dataDir, id) {
  const file = runFile(dataDir, id);
  if (!existsSync(file)) fail('RUN_NOT_FOUND', 'No run with that id.');
  const db = open(file);
  const statements = new Map();
  const sql = text => {
    let statement = statements.get(text);
    if (!statement) statements.set(text, statement = db.prepare(text));
    return statement;
  };
  const get = name => {
    const row = sql('SELECT value FROM meta WHERE name=?').get(name);
    return row ? JSON.parse(row.value) : undefined;
  };
  const set = (name, value) => sql('INSERT INTO meta VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value').run(name, JSON.stringify(value));
  const input = row => ({
    n: row.n, values: JSON.parse(row.vals), state: row.state, reason: row.reason, message: row.message,
    cursor: row.cursor ? JSON.parse(row.cursor) : null, pass: row.pass, pages: row.pages, rows: row.collected,
    repeats: row.repeats, total: row.total, requests: row.requests, retries: row.retries
  });

  const store = {
    db,
    get,
    set,
    close: () => db.close(),
    transaction: work => transaction(db, work),
    /** Run several reads against one committed state, even while another process is writing. */
    snapshot(work) {
      db.exec('BEGIN');
      try { return work(); }
      finally { if (db.isTransaction) db.exec('COMMIT'); }
    },
    inputs: () => sql('SELECT * FROM inputs ORDER BY n').all().map(input),
    input: n => {
      const row = sql('SELECT * FROM inputs WHERE n=?').get(n);
      return row ? input(row) : null;
    },
    nextPending: () => {
      const row = sql("SELECT * FROM inputs WHERE state IN ('pending','running') ORDER BY n LIMIT 1").get();
      return row ? input(row) : null;
    },
    setState: (n, state, reason = null, message = null) => sql('UPDATE inputs SET state=?, reason=?, message=? WHERE n=?').run(state, reason, message, n),
    countRequest: n => {
      sql("UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE name='requests'").run();
      sql('UPDATE inputs SET requests=requests+1 WHERE n=?').run(n);
    },
    countRetry: (n, waitMs) => {
      sql("UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE name='retries'").run();
      sql("UPDATE meta SET value=CAST(value AS INTEGER)+? WHERE name='waitedMs'").run(Math.round(waitMs));
      sql('UPDATE inputs SET retries=retries+1 WHERE n=?').run(n);
    },
    event(kind, text, n = null) {
      const { lastInsertRowid } = sql('INSERT INTO events(at,input,kind,text) VALUES(?,?,?,?)').run(new Date().toISOString(), n, kind, text);
      if (Number(lastInsertRowid) % 100 === 0) sql('DELETE FROM events WHERE id<=?').run(Number(lastInsertRowid) - EVENTS_KEPT);
    },
    events({ after = 0, input: n = null, limit = 100 } = {}) {
      const rows = n === null
        ? sql('SELECT * FROM events WHERE id>? ORDER BY id DESC LIMIT ?').all(after, limit)
        : sql('SELECT * FROM events WHERE id>? AND input=? ORDER BY id DESC LIMIT ?').all(after, n, limit);
      return rows.reverse().map(r => ({ id: r.id, at: r.at, input: r.input, kind: r.kind, text: r.text }));
    },
    rowCount: () => sql('SELECT COUNT(*) AS n FROM records').get().n,
    /** Save one page: its records and where to continue from. Returns how many rows were new and repeated. */
    addRecords(n, pass, records, { page, source, fetchedAt }) {
      let added = 0;
      let repeats = 0;
      for (const record of records) {
        const old = sql('SELECT id, pass FROM records WHERE input=? AND rkey=?').get(n, record.key);
        if (!old) {
          sql('INSERT INTO records(input,rkey,pass,page,position,data,source,fetched_at) VALUES(?,?,?,?,?,?,?,?)')
            .run(n, record.key, pass, page, record.position, JSON.stringify(record.data), source, fetchedAt);
          added++;
        } else if (old.pass === pass) repeats++; // the API listed it twice while paging
        else sql('UPDATE records SET pass=? WHERE id=?').run(pass, old.id); // already kept by an earlier pass
      }
      return { added, repeats };
    },
    updateProgress: (n, { cursor, pages, total, repeats }) => sql(
      'UPDATE inputs SET cursor=?, pages=?, total=?, repeats=repeats+?, collected=(SELECT COUNT(*) FROM records WHERE input=inputs.n) WHERE n=?'
    ).run(JSON.stringify(cursor), pages, total, repeats, n),
    seenInPass: (n, pass) => sql('SELECT COUNT(*) AS n FROM records WHERE input=? AND pass=?').get(n, pass).n,
    restartInput: n => sql("UPDATE inputs SET state='pending', reason=NULL, message=NULL, cursor=NULL, pages=0, total=NULL, pass=pass+1 WHERE n=?").run(n),
    rows({ after = 0, limit = 100, input: n = null } = {}) {
      const rows = n === null
        ? sql('SELECT * FROM records WHERE id>? ORDER BY id LIMIT ?').all(after, limit)
        : sql('SELECT * FROM records WHERE id>? AND input=? ORDER BY id LIMIT ?').all(after, n, limit);
      return rows.map(store.record);
    },
    allRows: () => sql('SELECT * FROM records ORDER BY input, id').all().map(store.record),
    record: r => ({ id: r.id, input: r.input, page: r.page, data: JSON.parse(r.data), source: r.source, fetchedAt: r.fetched_at }),
    counts() {
      const counts = { total: 0, pending: 0, running: 0, done: 0, failed: 0, check: 0, partial: 0 };
      for (const row of sql('SELECT state, COUNT(*) AS n FROM inputs GROUP BY state').all()) {
        counts[row.state] = row.n;
        counts.total += row.n;
      }
      return counts;
    },
    summary() {
      const sum = sql('SELECT COALESCE(SUM(repeats),0) AS repeats FROM inputs').get();
      const connector = get('connector');
      return {
        id: get('id'), createdAt: get('createdAt'), state: get('state'), reason: get('reason'), message: get('message'),
        connector: { name: connector.name, title: connector.title },
        columns: Object.keys(connector.fields), inputColumns: get('inputColumns'),
        connectorHash: get('connectorHash'), inputHash: get('inputHash'), limits: get('limits'),
        requests: get('requests'), retries: get('retries'), waitedMs: get('waitedMs'),
        rows: store.rowCount(), repeatsSkipped: sum.repeats, inputs: store.counts()
      };
    }
  };
  return store;
}
