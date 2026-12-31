// The dashboard. API data is only ever placed with textContent, never parsed as HTML.
const $ = id => document.getElementById(id);
const ROWS_SHOWN = 200;

const state = {
  meta: null, connectors: [], connector: null, runs: [], runId: null, run: null, inputs: [], events: new Map(),
  selected: null, stream: null, rowsKey: '', typed: false, busy: false, downloaded: false
};

const WORDS = {
  ready: 'Not started', running: 'Running', paused: 'Paused', stopped: 'Stopped', interrupted: 'Interrupted',
  attention: 'Needs attention', complete: 'Complete', none: 'No run'
};
const INPUT_WORDS = { pending: 'Waiting', running: 'Fetching', done: 'Complete', failed: 'Failed', check: 'Check', partial: 'Page limit' };

const ICONS = {
  done: 'M3.5 8.5 6.5 11.5 12.5 4.5', failed: 'M4.5 4.5l7 7M11.5 4.5l-7 7', check: 'M8 3.5v5.5M8 12.2v.3',
  partial: 'M8 3.5v5.5M8 12.2v.3', pending: 'M4 8h8', running: 'M8 2.5a5.500 5.5 0 1 1-5.5 5.500',
  page: 'M4 2.5h5l3 3v8H4zM9 2.5v3h3', wait: 'M8 4.5V8l2.5 1.5M8 2a6 6 0 1 1 0 12 6 6 0 0 1 0-12z',
  error: 'M4.5 4.5l7 7M11.5 4.5l-7 7', warn: 'M8 3.5v5.5M8 12.2v.3', run: 'M5.5 3.5v9l7-4.500z'
};

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'text') el.textContent = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...children.flat().filter(c => c !== null && c !== undefined && c !== false));
  return el;
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('class', `icon icon-${name}`);
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', ICONS[name] ?? ICONS.pending);
  svg.append(path);
  return svg;
}

async function api(path, body) {
  const response = await fetch(`/api/${path}`, body === undefined
    ? undefined
    : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const payload = await response.json();
  if (!payload.ok) throw Object.assign(new Error(payload.error.message), { code: payload.error.code });
  return payload.result;
}

const plural = (n, word, many = `${word}s`) => `${n.toLocaleString('en')} ${n === 1 ? word : many}`;
const label = values => Object.values(values).filter(Boolean).slice(0, 2).join(' / ');
const failureText = error => { $('setup-error').textContent = error ? error.message : ''; };

/* Setup */

function renderConnectors() {
  $('connectors').replaceChildren(...state.connectors.map(c => h('label', { class: `choice${c.error ? ' broken' : ''}` },
    h('input', { type: 'radio', name: 'connector', value: c.name, disabled: Boolean(c.error), onchange: () => selectConnector(c.name) }),
    h('span', {}, h('strong', { text: c.title ?? c.name }), h('small', { text: c.error ?? c.description })))));
}

async function selectConnector(name) {
  const connector = state.connectors.find(c => c.name === name && !c.error);
  if (!connector) return;
  state.connector = connector;
  for (const radio of document.querySelectorAll('input[name=connector]')) radio.checked = radio.value === name;
  const auth = connector.auth === 'none' ? 'No key needed'
    : connector.demo ? `${connector.auth} token (demo supplies it)`
      : `${connector.auth} from ${connector.env}${connector.envSet ? '' : ' (not set)'}`;
  const facts = [['Calls only', connector.host], ['Key', auth], ['Paging', connector.pagination === 'none' ? 'single page' : `by ${connector.pagination}`],
    ['Speed', `${connector.requestsPerSecond} requests a second`]];
  $('facts').replaceChildren(...facts.flatMap(([term, value]) => [h('dt', { text: term }), h('dd', { text: value })]));
  $('definition').textContent = JSON.stringify(connector.definition, null, 2);
  $('inputs-hint').textContent = `One request per row. Columns used in the request: ${connector.inputColumns.join(', ') || 'none'}.`;
  if (!state.typed) await useSample();
  failureText();
}

async function useSample() {
  const { csv } = await api(`connectors/${state.connector.name}/sample`);
  $('inputs').value = csv ?? '';
  state.typed = false;
  countInputs();
}

function countInputs() {
  const lines = $('inputs').value.split(/\r?\n/).filter(line => line.replace(/[,;\t\s]/g, '') !== '');
  $('inputs-count').textContent = lines.length > 1 ? plural(lines.length - 1, 'row') : '';
}

async function preview() {
  if (!state.connector) return;
  $('preview').disabled = true;
  $('preview').textContent = 'Fetching...';
  failureText();
  try {
    const result = await api('preview', { connector: state.connector.name, csv: $('inputs').value || undefined, limit: 8 });
    $('preview-note').textContent = `First row of your inputs: ${label(result.firstInput)}. ${plural(result.onFirstPage, 'record')} on page 1`
      + `${result.reportedTotal === null ? '' : ` of ${result.reportedTotal.toLocaleString('en')} reported`}. Nothing was saved.`;
    $('preview-request').textContent = `GET ${result.request}`;
    fillTable($('preview-table'), result.columns, result.rows);
    $('preview-panel').hidden = false;
    $('preview-panel').scrollIntoView({ block: 'nearest' });
  } catch (error) {
    $('preview-panel').hidden = true;
    failureText(error);
  } finally {
    $('preview').disabled = false;
    $('preview').textContent = 'Preview first rows';
  }
}

async function startRun() {
  if (!state.connector || state.busy) return;
  state.busy = true;
  $('start').disabled = true;
  failureText();
  try {
    const maxPages = $('max-pages').value === '' ? undefined : Number($('max-pages').value);
    const run = await api('runs', { connector: state.connector.name, csv: $('inputs').value || undefined, maxPages });
    $('preview-panel').hidden = true;
    await loadRuns();
    openRun(run.id);
    if (matchMedia('(max-width: 900px)').matches) {
      $('setup').open = false;
      $('main').scrollIntoView();
    }
  } catch (error) { failureText(error); }
  finally {
    state.busy = false;
    $('start').disabled = false;
  }
}

/* Runs */

async function loadRuns() {
  state.runs = await api('runs');
  const select = $('run-select');
  select.disabled = !state.runs.length;
  select.replaceChildren(...(state.runs.length ? state.runs.map(run => h('option', {
    value: run.id,
    // Date first, so runs stay distinguishable when a narrow screen cuts the label.
    text: `${new Date(run.createdAt).toLocaleString('en-CA', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}, ${run.connector.title}`
  })) : [h('option', { text: 'No runs yet' })]));
  if (state.runId) select.value = state.runId;
}

function openRun(id) {
  state.stream?.close();
  Object.assign(state, { runId: id, run: null, inputs: [], events: new Map(), selected: null, rowsKey: '', downloaded: false });
  $('run-select').value = id;
  $('input-rows').replaceChildren();
  $('rows-table').replaceChildren();
  state.stream = new EventSource(`/api/runs/${id}/stream`);
  state.stream.onmessage = message => {
    if (id !== state.runId) return;
    const { run, inputs, events } = JSON.parse(message.data);
    state.run = run;
    state.inputs = inputs;
    for (const event of events) state.events.set(event.id, event);
    render();
  };
}

async function act(action, body = {}) {
  if (!state.runId) return;
  failureText();
  try { await api(`runs/${state.runId}/${action}`, body); }
  catch (error) { showBanner('stopped', error.message); }
}

/* The run view */

function render() {
  const { run } = state;
  if (!run) return;
  $('empty').hidden = true;
  $('run-view').hidden = false;
  renderActions();
  renderProgress();
  renderBanner();
  renderInputs();
  renderDetail();
  refreshRows();
  renderGuide();
}

function renderActions() {
  const { run } = state;
  const pill = $('run-state');
  if (pill.dataset.state !== run.state) {
    pill.dataset.state = run.state;
    pill.textContent = WORDS[run.state] ?? run.state;
  }
  const running = run.state === 'running';
  const problems = run.inputs.failed + run.inputs.check;
  $('pause').disabled = !running;
  $('resume').disabled = !['paused', 'stopped', 'interrupted', 'ready'].includes(run.state);
  $('retry').disabled = running || !problems;
  $('retry').textContent = problems && !running ? `Retry ${problems} failed` : 'Retry failed';
  for (const [id, extension] of [['download-csv', 'csv'], ['download-xlsx', 'xlsx']]) {
    const link = $(id);
    if (run.rows) {
      link.href = `/api/runs/${run.id}/rows.${extension}`;
      link.setAttribute('download', '');
      link.removeAttribute('aria-disabled');
    } else {
      link.removeAttribute('href');
      link.setAttribute('aria-disabled', 'true');
    }
  }
}

const SEGMENTS = ['done', 'check', 'partial', 'failed', 'running', 'pending'];

function renderProgress() {
  const { run, inputs } = state;
  const bar = $('bar');
  // One block per input while they are big enough to see; after that, one block per status.
  const blocks = inputs.length <= 80 ? inputs.map(i => [i.state, 1]) : SEGMENTS.filter(s => run.inputs[s]).map(s => [s, run.inputs[s]]);
  while (bar.children.length > blocks.length) bar.lastChild.remove();
  while (bar.children.length < blocks.length) bar.append(h('span'));
  blocks.forEach(([status, size], i) => {
    bar.children[i].dataset.state = status;
    bar.children[i].style.flexGrow = size;
  });

  const settled = run.inputs.total - run.inputs.pending - run.inputs.running;
  const stats = [
    ['Rows saved', run.rows.toLocaleString('en')],
    ['Inputs finished', `${settled} of ${run.inputs.total}`],
    ['Requests', `${run.requests.toLocaleString('en')} of ${run.limits.maxRequests.toLocaleString('en')}`],
    ['Retries', run.retries ? `${run.retries}, waited ${(run.waitedMs / 1000).toFixed(1)} s` : '0'],
    ['Repeats skipped', String(run.repeatsSkipped)],
    ['Pinned inputs', run.inputHash.slice(0, 10)]
  ];
  $('stats').replaceChildren(...stats.map(([term, value]) => h('div', {}, h('dt', { text: term }), h('dd', { text: value }))));
}

function showBanner(tone, text, ...controls) {
  const banner = $('banner');
  const key = `${tone}|${text}|${controls.length}`;
  if (banner.dataset.key === key && !banner.hidden) return;
  banner.dataset.key = key;
  banner.dataset.tone = tone;
  banner.hidden = false;
  banner.replaceChildren(icon(tone === 'complete' ? 'done' : 'warn'), h('p', { text }), ...controls);
}

// "Short" is one kind of doubt: fewer rows arrived than the API reported.
const shortCount = () => state.inputs.filter(i => i.reason === 'MISSING_ROWS').length;

function renderBanner() {
  const { run } = state;
  const { failed, check, partial } = run.inputs;
  const rows = plural(run.rows, 'row');
  if (run.state === 'complete') return showBanner('complete', `Every input is complete: ${rows}. Each row records its input, page and source URL.`);
  if (run.state === 'attention') {
    const short = shortCount();
    const parts = [failed && `${failed} failed`, short && `${short} came back short`, check - short && `${check - short} could not be verified`,
      partial && `${partial} hit the page limit`].filter(Boolean);
    return showBanner('attention', `${rows} saved, but the sheet is not complete yet: ${parts.join(', ')}. Select an input to see why.`);
  }
  if (run.state === 'paused') return showBanner('attention', `Paused with ${rows} saved. Resume continues from the next page.`);
  if (run.state === 'interrupted') return showBanner('attention', `The process stopped in the middle of this run. ${rows} are saved; resume continues from the last saved page.`);
  if (run.state === 'stopped') {
    const more = run.reason === 'REQUEST_BUDGET'
      ? [h('button', { type: 'button', text: 'Allow 500 more requests', onclick: () => act('resume', { maxRequests: run.limits.maxRequests + 500 }) })] : [];
    return showBanner('stopped', `${run.message} ${rows} are saved.`, ...more);
  }
  $('banner').hidden = true;
}

function renderInputs() {
  const body = $('input-rows');
  state.inputs.forEach((input, i) => {
    let row = body.children[i];
    if (!row) {
      const button = h('button', { type: 'button', class: 'pick', onclick: () => select(input.n) });
      row = h('tr', { onclick: event => { if (!event.target.closest('button')) select(input.n); } },
        h('th', { scope: 'row' }, button), h('td', { class: 'status' }), h('td', { class: 'num rows' }), h('td', { class: 'num requests' }));
      body.append(row);
    }
    const [name, status, rows, requests] = row.children;
    const extra = Object.values(input.values).slice(2).filter(Boolean).join(', ');
    const key = JSON.stringify([input.state, input.reason, input.rows, input.total, input.requests, input.retries]);
    if (!name.firstChild.firstChild) name.firstChild.append(h('span', { class: 'n', text: input.n }), h('span', { class: 'what', text: label(input.values) }), extra ? h('small', { text: extra }) : '');
    name.firstChild.setAttribute('aria-pressed', String(state.selected === input.n));
    row.classList.toggle('selected', state.selected === input.n);
    if (row.dataset.key !== key) {
      row.dataset.key = key;
      row.dataset.state = input.state;
      status.replaceChildren(h('span', { class: 'tag', 'data-state': input.state }, icon(input.state), input.reason === 'MISSING_ROWS' ? 'Short' : INPUT_WORDS[input.state]));
      rows.textContent = input.total === null || input.total === input.rows ? String(input.rows) : `${input.rows} of ${input.total}`;
      requests.replaceChildren(String(input.requests), input.retries ? h('small', { text: ` \u00b7 ${plural(input.retries, 'retry', 'retries')}` }) : '');
    }
  });
  const { run } = state;
  const short = shortCount();
  $('tally').textContent = [run.inputs.done && `${run.inputs.done} complete`, short && `${short} short`, run.inputs.check - short && `${run.inputs.check - short} to check`,
    run.inputs.failed && `${run.inputs.failed} failed`, run.inputs.partial && `${run.inputs.partial} at page limit`,
    run.inputs.running + run.inputs.pending && `${run.inputs.running + run.inputs.pending} to go`].filter(Boolean).join(', ');
}

async function select(n) {
  state.selected = state.selected === n ? null : n;
  state.rowsKey = '';
  if (state.selected !== null) {
    const events = await api(`runs/${state.runId}/events?input=${n}&limit=200`);
    for (const event of events) state.events.set(event.id, event);
  }
  render();
  if (state.selected !== null && matchMedia('(max-width: 900px)').matches) document.querySelector('.detail').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

const clock = at => new Date(at).toLocaleTimeString('en-CA', { hourCycle: 'h23' });

function renderDetail() {
  const input = state.inputs.find(i => i.n === state.selected);
  $('detail-close').hidden = !input;
  $('detail-title').textContent = input ? label(input.values) : 'Activity';
  const facts = $('detail-facts');
  if (input) {
    facts.replaceChildren(...[
      h('p', { class: 'verdict', 'data-state': input.state }, icon(input.state),
        input.message ?? (input.state === 'done' ? (input.total === null ? 'Every page was read.' : `All ${input.total} reported rows arrived.`) : input.state === 'running' ? 'Fetching now.' : 'Waiting for its turn.')),
      h('p', { class: 'hint', text: `Row ${input.n} of your CSV. ${plural(input.pages, 'page')} saved, ${plural(input.requests, 'request')}, ${plural(input.retries, 'retry', 'retries')}.` })
    ]);
  } else facts.replaceChildren();

  let events = [...state.events.values()].sort((a, b) => a.id - b.id);
  events = input ? events.filter(e => e.input === input.n) : events.slice(-60).reverse();
  const list = $('timeline');
  const key = `${state.selected}|${events.length}|${events.at(-1)?.id}|${events[0]?.id}`;
  if (list.dataset.key === key) return;
  list.dataset.key = key;
  list.replaceChildren(...events.map(event => h('li', { 'data-kind': event.kind }, icon(event.kind),
    h('span', { text: event.text }), h('time', { datetime: event.at, text: clock(event.at) }))));
}

function fillTable(table, columns, rows, numeric = []) {
  table.replaceChildren(
    h('thead', {}, h('tr', {}, columns.map(c => h('th', { scope: 'col', text: c.replaceAll('_', ' ') })))),
    h('tbody', {}, rows.map(row => h('tr', {}, row.map((value, i) => h('td', {
      class: typeof value === 'number' || numeric.includes(i) ? 'num' : null,
      title: value === null || String(value).length < 30 ? null : String(value),
      text: value === null ? '' : String(value)
    }))))));
}

const shortUrl = url => {
  try { const u = new URL(url); return u.pathname + u.search; }
  catch { return url; }
};

async function refreshRows() {
  const { runId, run, selected } = state;
  const input = state.inputs.find(i => i.n === selected);
  const key = `${runId}|${selected}|${input ? input.rows : run.rows}`;
  if (key === state.rowsKey) return;
  state.rowsKey = key;
  const data = await api(`runs/${runId}/rows?limit=${ROWS_SHOWN}${selected === null ? '' : `&input=${selected}`}`);
  if (key !== state.rowsKey) return;
  const columns = ['input', 'page', ...data.columns, 'source'];
  const rows = data.rows.map(row => [row.input, row.page, ...row.data, shortUrl(row.source)]);
  fillTable($('rows-table'), columns, rows, [0, 1]);
  const total = input ? input.rows : run.rows;
  $('rows-title').textContent = input ? `Rows from ${label(input.values)}` : 'Collected rows';
  $('rows-note').textContent = !total ? 'No rows yet.'
    : total > data.rows.length ? `Showing ${data.rows.length} of ${total.toLocaleString('en')}. The downloads hold all of them, with the fetch time.`
      : `${plural(total, 'row')}. The downloads also hold the fetch time and run id.`;
}

/* Demo guide */

function renderGuide() {
  if (!state.meta.demo) return;
  const { run, selected } = state;
  const problems = run.inputs.failed + run.inputs.check;
  const retried = [...state.events.values()].some(e => e.kind === 'run' && e.text.startsWith('Retrying'));
  const steps = [
    [`Watch ${plural(run.inputs.total, 'search', 'searches')} hit a fake API that misbehaves`, run.state !== 'running' || retried],
    ['Select a failed or short input to see why', selected !== null || retried],
    ['Retry only those inputs', retried],
    ['Download the spreadsheet', state.downloaded]
  ];
  // A clean run has nothing to inspect or retry, so the guide goes straight to the download.
  const current = !problems && !retried && run.state !== 'running' ? 3 : steps.findIndex(([, done]) => !done);
  const guide = $('guide');
  guide.hidden = false;
  const key = `${run.id}|${steps.map(([, done]) => Number(done)).join('')}${current}`;
  if (guide.dataset.key === key) return;
  guide.dataset.key = key;
  guide.replaceChildren(...steps.map(([text, done], i) => h('li', { class: done ? 'done' : i === current ? 'current' : null, 'aria-current': i === current ? 'step' : null },
    h('span', { class: 'step' }, done ? icon('done') : String(i + 1)), text)));
}

/* Start */

async function init() {
  $('setup-form').addEventListener('submit', event => { event.preventDefault(); startRun(); });
  $('preview').addEventListener('click', preview);
  $('preview-close').addEventListener('click', () => { $('preview-panel').hidden = true; });
  $('sample').addEventListener('click', () => { state.typed = false; useSample().catch(failureText); });
  $('inputs').addEventListener('input', () => { state.typed = true; countInputs(); });
  $('file').addEventListener('change', async () => {
    const [file] = $('file').files;
    if (!file) return;
    if (file.size > 1024 * 1024) return failureText(new Error('Input CSV is limited to 1 MiB.'));
    // Strict, like the command line: a wrong encoding would ask the API for "Montr\uFFFDal".
    let text = null;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()); } catch { /* not UTF-8 */ }
    $('file').value = '';
    if (text === null) return failureText(new Error('Input must be UTF-8 text. In Excel, save it as "CSV UTF-8".'));
    $('inputs').value = text;
    state.typed = true;
    countInputs();
    failureText();
  });
  $('run-select').addEventListener('change', () => openRun($('run-select').value));
  $('pause').addEventListener('click', () => act('pause'));
  $('resume').addEventListener('click', () => act('resume'));
  $('retry').addEventListener('click', () => act('retry'));
  $('detail-close').addEventListener('click', () => select(state.selected));
  for (const id of ['download-csv', 'download-xlsx']) {
    $(id).addEventListener('click', () => {
      if (!$(id).hasAttribute('href')) return;
      state.downloaded = true;
      if (state.run) renderGuide();
    });
  }
  // The setup form is a drawer on narrow screens and always visible on wide ones.
  const narrow = matchMedia('(max-width: 900px)');
  narrow.addEventListener('change', () => { $('setup').open = !narrow.matches; });
  if (narrow.matches) $('setup').open = false;

  [state.meta, state.connectors] = await Promise.all([api('meta'), api('connectors')]);
  renderConnectors();
  const first = state.connectors.find(c => c.name === 'demo-places' && !c.error) ?? state.connectors.find(c => !c.error);
  if (first) await selectConnector(first.name);
  await loadRuns();
  if (state.runs.length) openRun(state.runs[0].id);
  else if (state.meta.demo) await startRun();
}

init().catch(error => failureText(error));
