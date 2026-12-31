#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createApp } from './app.mjs';
import { MAX_INPUT_BYTES, readText } from './csv.mjs';
import { describeInput, plural } from './engine.mjs';
import { serveMcp } from './mcp.mjs';
import { createDashboard } from './server.mjs';
import { envelope, fail, WorkbenchError } from './errors.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const VERSION = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const DEFAULT_PORT = 4780;

const HELP = `api-csv ${VERSION}: turn a JSON API into a clean spreadsheet, with short results flagged (Node 24)

Usage: api-csv <command> [options]
  serve                 Open the local dashboard on 127.0.0.1 (--demo, --port, --open)
  demo                  Tell the demo story in the terminal, then exit
  connectors            List the connectors and the columns each one needs
  preview               Fetch the first page for the first input row; saves nothing
  run                   Create a run and fetch everything
  resume <run>          Continue a paused, stopped or interrupted run
  retry <run>           Retry only the failed and incomplete inputs
  pause <run>           Ask a running run to pause (also from another terminal)
  status <run>          Show one run
  runs                  List recent runs
  export <run>          Write rows.csv, rows.xlsx and report.json to a new folder
  mcp                   Start the MCP server on stdin and stdout
  doctor                Check the runtime, connectors and environment variables

Options
  --connector NAME      Connector for preview and run
  --inputs FILE         Input CSV; without it the connector's sample is used
  --out DIRECTORY       Export folder; it must not exist yet
  --max-pages N         Pages per input row (default 50)
  --max-requests N      Requests per run, retries included
  --limit N             Rows shown by preview
  --connectors DIR      Connector folder (or APICSV_CONNECTORS)
  --data DIR            Where runs are stored (or APICSV_DATA; default ./work in the app folder)
  --allow-private       Allow private network hosts and http:// for your own internal API
  --json                One JSON object on stdout: { ok, result } or { ok, error }

Exit codes: 0 complete, 2 rows may be missing (failed, incomplete, paused or stopped), 1 error.
`;

const OPTIONS = {
  json: { type: 'boolean' }, help: { type: 'boolean' }, version: { type: 'boolean' }, demo: { type: 'boolean' }, open: { type: 'boolean' },
  'allow-private': { type: 'boolean' }, port: { type: 'string' }, data: { type: 'string' }, connectors: { type: 'string' },
  connector: { type: 'string' }, inputs: { type: 'string' }, out: { type: 'string' },
  'max-pages': { type: 'string' }, 'max-requests': { type: 'string' }, limit: { type: 'string' }
};
const COMMON = ['json', 'help', 'version', 'data', 'connectors', 'allow-private'];
const COMMANDS = {
  serve: ['port', 'demo', 'open'], demo: [], connectors: [], preview: ['connector', 'inputs', 'limit'],
  run: ['connector', 'inputs', 'max-pages', 'max-requests', 'out'], resume: ['max-requests', 'out'], retry: ['out'],
  pause: [], status: [], runs: [], export: ['out'], mcp: [], doctor: []
};
const WITH_RUN = new Set(['resume', 'retry', 'pause', 'status', 'export']);

function parse(argv) {
  let parsed;
  try { parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true }); }
  catch { fail('INVALID_ARGUMENT', 'Unknown option or missing option value. Run "api-csv --help".'); }
  const [command, ...rest] = parsed.positionals;
  const opts = parsed.values;
  if (!command || opts.help || opts.version) return { command, opts, rest };
  if (!Object.hasOwn(COMMANDS, command)) fail('INVALID_ARGUMENT', 'Unknown command. Run "api-csv --help".');
  const allowed = [...COMMON, ...COMMANDS[command]];
  if (Object.keys(opts).some(k => !allowed.includes(k))) fail('INVALID_ARGUMENT', `That option does not apply to "${command}".`);
  if (rest.length !== (WITH_RUN.has(command) ? 1 : 0)) {
    fail('INVALID_ARGUMENT', WITH_RUN.has(command) ? `"${command}" needs exactly one run id.` : 'Unexpected argument.');
  }
  return { command, opts, rest };
}

const number = value => (value === undefined ? undefined : /^\d+$/.test(value) ? Number(value) : fail('INVALID_ARGUMENT', 'Numbers must be whole and positive.'));
const required = (opts, name) => opts[name] ?? fail('INVALID_ARGUMENT', `Required option: --${name}.`);

function readInputs(file) {
  if (file === undefined) return undefined;
  let handle;
  try {
    if (statSync(file).size > MAX_INPUT_BYTES) fail('INPUT_TOO_LARGE', 'Input CSV is limited to 1 MiB.');
    const bytes = Buffer.alloc(statSync(file).size);
    handle = openSync(file, 'r');
    readSync(handle, bytes, 0, bytes.length, 0);
    return readText(bytes);
  } catch (error) {
    if (error instanceof WorkbenchError) throw error;
    return fail('INPUT_UNAVAILABLE', 'The input file cannot be read.');
  } finally { if (handle !== undefined) closeSync(handle); }
}

const out = text => process.stdout.write(`${text}\n`);
const say = text => process.stderr.write(`${text}\n`);

function grid(headers, rows) {
  const widths = headers.map((h, i) => Math.min(48, Math.max(h.length, ...rows.map(r => String(r[i] ?? '').length))));
  const line = row => row.map((v, i) => {
    const s = String(v ?? '').replace(/\s+/g, ' ');
    return (s.length > widths[i] ? `${s.slice(0, widths[i] - 1)}\u2026` : s).padEnd(widths[i]);
  }).join('  ').trimEnd();
  return [line(headers), line(widths.map(w => '-'.repeat(w))), ...rows.map(line)].join('\n');
}

const STATE_WORDS = {
  ready: 'not started', running: 'running', paused: 'paused', stopped: 'stopped', interrupted: 'interrupted',
  attention: 'finished, some inputs need attention', complete: 'complete'
};

function printRun(run, inputs) {
  out(`\nRun ${run.id}  ${run.connector.title}: ${STATE_WORDS[run.state]}`);
  if (run.message) out(run.message);
  out(`${plural(run.rows, 'row')}, ${plural(run.requests, 'request')}, ${run.retries === 1 ? '1 retry' : `${run.retries} retries`}, ${plural(run.repeatsSkipped, 'repeat')} skipped`);
  if (inputs) out(`\n${grid(['#', 'input', 'status', 'rows', 'note'], inputs.map(i => [i.n, describeInput(i.values), i.state, i.total === null ? i.rows : `${i.rows}/${i.total}`, i.message ?? '']))}`);
}

const exitFor = state => (['attention', 'stopped', 'paused', 'interrupted'].includes(state) ? 2 : 0);

function openBrowser(url) {
  const [command, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]];
  spawn(command, args, { detached: true, stdio: 'ignore' }).on('error', () => say('Open the address above in your browser.')).unref();
}

async function main() {
  const { command, opts, rest } = parse(process.argv.slice(2));
  if (opts.version) return out(VERSION);
  if (opts.help || !command) return process.stdout.write(HELP);

  if (opts.out && existsSync(resolve(opts.out))) fail('EXPORT_EXISTS', 'That export folder already exists. Choose a new one.');

  const connectorsDir = resolve(opts.connectors ?? process.env.APICSV_CONNECTORS ?? join(root, 'connectors'));
  let dataDir = resolve(opts.data ?? process.env.APICSV_DATA ?? join(root, 'work'));
  let temporary = false;
  if (command === 'serve' && opts.demo && !opts.data) {
    dataDir = mkdtempSync(join(tmpdir(), 'api-csv-demo-'));
    temporary = true;
  }
  if (command === 'demo' && !opts.data) dataDir = join(dataDir, 'demo');
  const human = !opts.json && ['run', 'resume', 'retry', 'demo'].includes(command);
  const app = createApp({
    dataDir, connectorsDir, examplesDir: join(root, 'examples'), allowPrivate: Boolean(opts['allow-private']), demoOnly: command === 'serve' && Boolean(opts.demo),
    onEvent: human ? event => say(`  ${event.text}`) : undefined
  });

  const print = (result, show) => {
    if (opts.json) out(JSON.stringify({ ok: true, result }));
    else show(result);
  };

  /** Wait for a run started by this process. Ctrl+C pauses it cleanly. */
  async function follow(id) {
    let asked = false;
    const onInterrupt = () => {
      if (asked) process.exit(130);
      asked = true;
      say('\nPausing after the current request. Press Ctrl+C again to quit at once.');
      try { app.pause(id); } catch { /* it just finished */ }
    };
    process.on('SIGINT', onInterrupt);
    await app.wait(id);
    process.off('SIGINT', onInterrupt);
    const run = app.summary(id);
    const exported = opts.out ? app.exportTo(id, opts.out) : null;
    print({ run, inputs: app.inputs(id), ...(exported && { export: exported }) }, result => {
      printRun(result.run, result.inputs);
      if (exported) out(`\nSaved to ${exported.directory}`);
      else out(`\nDownload: api-csv export ${id} --out <new folder>`);
      if (result.run.inputs.failed || result.run.inputs.check) out(`Retry:    api-csv retry ${id}`);
    });
    process.exitCode = exitFor(run.state);
  }

  switch (command) {
    case 'connectors': {
      const list = app.connectors().map(({ definition, hash, ...c }) => c);
      return print({ connectors: list }, () => out(grid(['name', 'host', 'auth', 'paging', 'input columns'],
        list.map(c => (c.error ? [c.name, `INVALID: ${c.error}`] : [c.name, c.host, c.env ? `${c.auth} ${c.env}${c.demo || c.envSet ? '' : ' (not set)'}` : 'none', c.pagination, c.inputColumns.join(', ')])))));
    }
    case 'preview': {
      const result = await app.preview({ connector: required(opts, 'connector'), csv: readInputs(opts.inputs), limit: number(opts.limit) });
      print(result, () => {
        out(`GET ${result.request}`);
        out(`${result.onFirstPage} rows on the first page${result.reportedTotal === null ? '' : ` of ${result.reportedTotal}`}; ${result.inputRows} input rows\n`);
        out(grid(result.columns.slice(0, 5), result.rows.map(r => r.slice(0, 5))));
      });
      return app.close();
    }
    case 'run': {
      const created = app.createRun({ connector: required(opts, 'connector'), csv: readInputs(opts.inputs), maxPages: number(opts['max-pages']), maxRequests: number(opts['max-requests']) });
      app.start(created.id);
      await follow(created.id);
      return app.close();
    }
    case 'resume':
      app.resume(rest[0], { maxRequests: number(opts['max-requests']) });
      await follow(rest[0]);
      return app.close();
    case 'retry':
      app.retry(rest[0]);
      await follow(rest[0]);
      return app.close();
    case 'pause': {
      const run = app.pause(rest[0]);
      return print({ run }, () => out('Pause requested.'));
    }
    case 'status': {
      const result = { run: app.summary(rest[0]), inputs: app.inputs(rest[0]) };
      process.exitCode = exitFor(result.run.state);
      return print(result, () => printRun(result.run, result.inputs));
    }
    case 'runs': {
      const runs = app.runs();
      return print({ runs }, () => out(runs.length ? grid(['run', 'connector', 'state', 'rows'], runs.map(r => [r.id, r.connector.name, r.state, r.rows])) : 'No runs yet.'));
    }
    case 'export': {
      const result = app.exportTo(rest[0], required(opts, 'out'));
      process.exitCode = result.complete ? 0 : 2;
      return print(result, () => out(`${result.rows} rows saved to ${result.directory}${result.complete ? '' : '\nThe run is NOT complete. See report.json and the Inputs sheet.'}`));
    }
    case 'doctor': {
      const [major, minor] = process.versions.node.split('.').map(Number);
      const connectors = app.connectors();
      const result = {
        version: VERSION, node: process.version, supported: major === 24 && minor >= 15, connectorsDirectory: connectorsDir, dataDirectory: dataDir,
        connectors: connectors.map(c => ({ name: c.name, ok: !c.error, ...(c.error ? { error: c.error } : { env: c.env, envSet: c.demo ? null : c.envSet }) }))
      };
      return print(result, () => {
        out(`api-csv ${VERSION} on Node ${process.version} (${result.supported ? 'supported' : 'NOT supported: use Node 24.15 or later 24.x'})`);
        out(`Connectors: ${connectorsDir}\nRuns:       ${dataDir}\n`);
        out(grid(['connector', 'status'], result.connectors.map(c => [c.name, !c.ok ? c.error : c.env && c.envSet === false ? `set ${c.env} before running` : 'ready'])));
      });
    }
    case 'mcp':
      return serveMcp(app, { dataDir, version: VERSION });
    case 'demo':
      return story(app, { dataDir, json: opts.json, print });
    default: {
      const port = number(opts.port) ?? DEFAULT_PORT;
      if (port > 65535) fail('INVALID_ARGUMENT', 'That port does not exist.');
      const dashboard = createDashboard(app, { webDirectory: join(root, 'web'), demo: Boolean(opts.demo), version: VERSION });
      let address;
      try { address = await dashboard.listen(port); }
      catch (error) {
        if (error.code !== 'EADDRINUSE' || opts.port !== undefined) fail('PORT_UNAVAILABLE', 'That port cannot be used. Pick another with --port.');
        address = await dashboard.listen(0);
      }
      if (opts.json) out(JSON.stringify({ ok: true, result: { url: address } }));
      else {
        out(`\nDashboard: ${address}`);
        out(opts.demo ? 'Demo mode: invented data from a built-in fake API. Nothing leaves this computer.' : `Runs are stored in ${dataDir}`);
        out('Press Ctrl+C to stop.\n');
      }
      if (opts.open) openBrowser(address);
      let stopping = false;
      const stop = async () => {
        if (stopping) process.exit(130);
        stopping = true;
        await dashboard.close();
        await app.close();
        if (temporary) rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
        process.exit(0);
      };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
    }
  }
}

/** The demo, told step by step: run, see what failed and why, retry only that, export. */
async function story(app, { dataDir, json, print }) {
  const tell = text => { if (!json) say(text); };
  tell('Demo: 12 searches against a built-in fake API that rate limits, breaks and shifts its data.');
  tell('All data is invented and nothing leaves this computer.\n');
  tell('1. Preview the first input (saves nothing)');
  const preview = await app.preview({ connector: 'demo-places', limit: 3 });
  tell(grid(preview.columns.slice(0, 3), preview.rows.map(r => r.slice(0, 3))));
  tell('\n2. Run all 12 inputs');
  const { id } = app.createRun({ connector: 'demo-places' });
  app.start(id);
  await app.wait(id);
  const first = app.summary(id);
  if (!json) printRun(first, app.inputs(id));
  tell('\n3. Retry only the inputs that failed or came back short');
  app.retry(id);
  await app.wait(id);
  const second = app.summary(id);
  if (!json) printRun(second, app.inputs(id));
  const exported = app.exportTo(id, join(dataDir, 'exports', id));
  const guarded = app.csv(id).toString('utf8').split('\r\n').find(line => line.includes("'=HYPERLINK"));
  tell('\n4. A hostile business name stays text in the spreadsheet');
  tell(`   ${guarded?.slice(0, 74) ?? '(none)'}...`);
  tell(`\n5. Saved rows.csv, rows.xlsx and report.json to\n   ${exported.directory}`);
  tell('\nAtlantis stays failed on purpose: the API has no such city, and the report says so.');
  tell('See it in the browser: npm run demo');
  print({ before: first, after: second, export: exported }, () => {});
  await app.close();
}

main().catch(error => {
  if (process.argv.includes('--json')) out(JSON.stringify(envelope(error)));
  else {
    const { code, message } = envelope(error).error;
    say(`Error: ${message} (${code})`);
  }
  if (!(error instanceof WorkbenchError)) say(error.stack ?? String(error));
  process.exitCode = 1;
});
