// CSV, XLSX and a JSON report built from one snapshot of a run.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { csvText } from './csv.mjs';
import { xlsx } from './xlsx.mjs';
import { fail } from './errors.mjs';

/** Every row carries where it came from. */
export function table(store) {
  const connector = store.get('connector');
  const inputColumns = store.get('inputColumns');
  const runId = store.get('id');
  return store.snapshot(() => {
    const inputs = store.inputs();
    const columns = [...Object.keys(connector.fields), ...inputColumns.map(c => `input_${c}`), 'input_row', 'page', 'source_url', 'fetched_at', 'run_id'];
    const rows = store.allRows().map(row => {
      const values = inputs[row.input - 1].values;
      return [...row.data, ...inputColumns.map(c => values[c]), row.input, row.page, row.source, row.fetchedAt, runId];
    });
    return { columns, rows, inputs, summary: store.summary() };
  });
}

function inputSheet(inputs, inputColumns) {
  return {
    name: 'Inputs',
    columns: ['input_row', ...inputColumns, 'status', 'rows', 'reported_by_api', 'pages', 'requests', 'retries', 'repeats_skipped', 'reason', 'note'],
    rows: inputs.map(i => [i.n, ...inputColumns.map(c => i.values[c]), i.state, i.rows, i.total, i.pages, i.requests, i.retries, i.repeats, i.reason, i.message])
  };
}

export const isComplete = summary => summary.state === 'complete';

export function csvBytes(data) {
  return Buffer.from(csvText(data.columns, data.rows), 'utf8');
}

export function xlsxBytes(data) {
  const { summary } = data;
  const run = [['run_id', summary.id], ['connector', summary.connector.title], ['created', summary.createdAt],
    ['state', summary.state], ['complete', isComplete(summary) ? 'yes' : 'NO, see the Inputs sheet'],
    ['rows', summary.rows], ['requests', summary.requests], ['retries', summary.retries],
    ['connector_sha256', summary.connectorHash], ['inputs_sha256', summary.inputHash]];
  return xlsx([
    { name: 'Rows', columns: data.columns, rows: data.rows },
    inputSheet(data.inputs, summary.inputColumns),
    { name: 'Run', columns: ['setting', 'value'], rows: run }
  ]);
}

export function report(data) {
  return { ...data.summary, complete: isComplete(data.summary), columns: data.columns, inputDetails: data.inputs.map(({ cursor, pass, ...input }) => input) };
}

/**
 * Write rows.csv, rows.xlsx and report.json into a new folder. The folder appears complete or not at
 * all, and an existing folder is never overwritten.
 */
export function exportDirectory(store, out, checkpoint = () => {}) {
  const target = resolve(out);
  if (existsSync(target)) fail('EXPORT_EXISTS', 'That export folder already exists. Choose a new one.');
  const temp = `${target}.partial-${process.pid}`;
  rmSync(temp, { recursive: true, force: true });
  mkdirSync(temp, { recursive: true });
  const data = table(store);
  const files = {
    'rows.csv': csvBytes(data),
    'rows.xlsx': xlsxBytes(data),
    'report.json': Buffer.from(JSON.stringify(report(data), null, 2) + '\n')
  };
  const manifest = {};
  for (const [name, bytes] of Object.entries(files)) {
    writeFileSync(join(temp, name), bytes);
    manifest[name] = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  }
  writeFileSync(join(temp, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  checkpoint('before-export-rename');
  renameSync(temp, target);
  checkpoint('after-export-rename');
  return { directory: target, files: manifest, rows: data.rows.length, state: data.summary.state, complete: isComplete(data.summary) };
}
