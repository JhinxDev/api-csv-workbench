import { fail } from './errors.mjs';

export const MAX_INPUT_BYTES = 1024 * 1024;
export const MAX_INPUT_ROWS = 2000;

export function parseCSV(text, delimiter = ',') {
  text = text.replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let closed = false;
  let start = true;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') { quoted = false; closed = true; }
      else field += c;
    } else if (c === '"') {
      if (!start || closed) fail('INVALID_CSV', `Unexpected quote on CSV line ${rows.length + 1}.`);
      quoted = true;
      start = false;
    } else if (c === delimiter || c === '\n' || c === '\r') {
      row.push(field);
      field = '';
      start = true;
      closed = false;
      if (c !== delimiter) {
        rows.push(row);
        row = [];
        if (c === '\r' && text[i + 1] === '\n') i++;
      }
    } else {
      if (closed) fail('INVALID_CSV', `Text after a closing quote on CSV line ${rows.length + 1}.`);
      field += c;
      start = false;
    }
  }
  if (quoted) fail('INVALID_CSV', 'A quoted CSV field is never closed.');
  if (field !== '' || row.length || closed) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

// Spreadsheets set to French or German locales save CSV with semicolons.
function sniffDelimiter(text) {
  const header = text.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0];
  if (header.includes(',')) return ',';
  if (header.includes(';')) return ';';
  return header.includes('\t') ? '\t' : ',';
}

/** Parse an input sheet: a header line, then one request per row. */
export function readTable(text, { maxRows = MAX_INPUT_ROWS } = {}) {
  if (typeof text !== 'string') fail('INVALID_CSV', 'Inputs must be CSV text.');
  if (Buffer.byteLength(text) > MAX_INPUT_BYTES) fail('INPUT_TOO_LARGE', 'Input CSV is limited to 1 MiB.');
  if (text.includes('\u0000')) fail('INVALID_CSV', 'Input CSV contains a NUL byte.');
  const all = parseCSV(text, sniffDelimiter(text)).filter(row => row.some(cell => cell.trim() !== ''));
  if (all.length < 2) fail('INPUT_EMPTY', 'Inputs need a header line and at least one row.');
  const headers = all[0].map(h => h.trim());
  if (headers.length > 30) fail('INVALID_HEADERS', 'Inputs are limited to 30 columns.');
  if (headers.some(h => !h || h.length > 64 || /[{}\u0000-\u001f]/.test(h)) || new Set(headers).size !== headers.length) {
    fail('INVALID_HEADERS', 'Every column needs a unique name of at most 64 characters, without braces.');
  }
  const body = all.slice(1);
  if (body.length > maxRows) fail('INPUT_ROW_LIMIT', `Inputs are limited to ${maxRows} rows.`);
  const rows = body.map((cells, index) => {
    // Trailing empty cells are how spreadsheets pad short rows; real extra values are an error.
    if (cells.length > headers.length && cells.slice(headers.length).some(v => v.trim() !== '')) {
      fail('INVALID_ROW', `Row ${index + 1} has more values than there are columns.`);
    }
    return Object.fromEntries(headers.map((h, i) => {
      const value = (cells[i] ?? '').trim();
      if (value.length > 2048) fail('INVALID_ROW', `Row ${index + 1} has a value longer than 2048 characters.`);
      return [h, value];
    }));
  });
  return { headers, rows };
}

export function readText(bytes) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return fail('INVALID_UTF8', 'Input must be UTF-8 text. In Excel, save it as "CSV UTF-8".'); }
}

const FORMULA_START = /^[\s\u0000-\u001f"]*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]/u;
const PLAIN_NUMBER = /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/;

/** True when a spreadsheet could execute this text as a formula. */
export function looksLikeFormula(text) {
  return (FORMULA_START.test(text) || /^[\t\r\n]/.test(text)) && !PLAIN_NUMBER.test(text);
}

// Excel set to semicolon lists splits a comma CSV at ";", tabs and line breaks, even inside quotes, so each
// of those can start a new cell. Excel's text import also cuts a quoted value at a line break, and from there
// to the end of that row a comma starts a cell too.
const CELL_BREAK = /([;\t\r\n])/;
const BROKEN_ROW_BREAK = /([;,\t\r\n])/;
const hasLineBreak = value => typeof value === 'string' && /[\r\n]/.test(value);

export function csvCell(value, brokenRow = false) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return String(value);
  let text = String(value);
  // Quoting alone does not stop a formula. The apostrophe keeps it as text.
  const [first, ...rest] = text.split(brokenRow || hasLineBreak(text) ? BROKEN_ROW_BREAK : CELL_BREAK);
  text = (looksLikeFormula(text) ? "'" : '') + first
    + rest.map((part, i) => (i % 2 === 1 && looksLikeFormula(part) ? `'${part}` : part)).join('');
  return /[",;\t\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

export function csvText(headers, rows) {
  const line = row => {
    const broken = row.some(hasLineBreak);
    return row.map(value => csvCell(value, broken)).join(',');
  };
  return '\uFEFF' + [headers, ...rows].map(line).join('\r\n') + '\r\n';
}
