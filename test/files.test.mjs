// What goes in and comes out: CSV reading, formula guarding and the XLSX writer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { csvCell, csvText, parseCSV, readTable } from '../src/csv.mjs';
import { xlsx } from '../src/xlsx.mjs';
import { unzip } from './helpers.mjs';

test('CSV reading handles BOM, CRLF, doubled quotes and line breaks inside a field', () => {
  assert.deepEqual(parseCSV('\uFEFFa,b\r\n"one,two","a""b\nc"\r\nx,\r\n'), [['a', 'b'], ['one,two', 'a"b\nc'], ['x', '']]);
  for (const broken of ['a,"unclosed', 'a,b"x', 'a,"b"x']) assert.throws(() => parseCSV(broken), { code: 'INVALID_CSV' });
});

test('input sheets from a French-locale Excel (semicolons, blank and padded lines) are understood', () => {
  const table = readTable('city;category\r\nMontréal;bakery\r\n;\r\nLaval;florist;\r\n\r\n');
  assert.deepEqual(table.headers, ['city', 'category']);
  assert.deepEqual(table.rows, [{ city: 'Montréal', category: 'bakery' }, { city: 'Laval', category: 'florist' }]);
});

test('input sheets are refused when a row or header would be silently misread', () => {
  assert.throws(() => readTable('a,a\n1,2\n'), { code: 'INVALID_HEADERS' });
  assert.throws(() => readTable('a{b}\n1\n'), { code: 'INVALID_HEADERS' });
  assert.throws(() => readTable('a\n'), { code: 'INPUT_EMPTY' });
  assert.throws(() => readTable('a\n1,2\n'), { code: 'INVALID_ROW' });
  assert.throws(() => readTable('a\n' + 'x\n'.repeat(3000)), { code: 'INPUT_ROW_LIMIT' });
  assert.throws(() => readTable('a\n' + 'x'.repeat(2 * 1024 * 1024)), { code: 'INPUT_TOO_LARGE' });
  assert.throws(() => readTable('a\n\u0000\n'), { code: 'INVALID_CSV' });
});

test('CSV export keeps formulas from running, including disguised ones', () => {
  const hostile = ['=1+1', '+SUM(A1)', '-2+3', '@cmd', '  =A1', '\t=A1', '\r=A1', '\uFF1DA1', '-HYPERLINK("x")'];
  for (const value of hostile) assert.ok(csvCell(value).replace(/^"/, '').startsWith("'"), JSON.stringify(value));
});

test('CSV export leaves numbers alone, so negative values stay numbers', () => {
  assert.equal(csvCell(-73.5673), '-73.5673');
  assert.equal(csvCell('-73.5673'), '-73.5673');
  assert.equal(csvCell(0), '0');
  assert.equal(csvCell(false), 'false');
  assert.equal(csvCell(null), '');
});

test('CSV export guards every point where a semicolon-locale Excel starts a new cell', () => {
  assert.equal(csvCell('x;=1+1;y'), '"x;\'=1+1;y"');
  assert.equal(csvCell('x\n=2+2'), '"x\n\'=2+2"');
  assert.equal(csvCell('x\t@cmd'), '"x\t\'@cmd"');
  assert.equal(csvCell(';=1'), '";\'=1"');
  assert.equal(csvCell('=a;=b'), '"\'=a;\'=b"');
  // Excel drops the quotes that start the new cell, then finds the formula behind them.
  assert.equal(csvCell('a;"=1+1;"'), '"a;\'""=1+1;"""');
  assert.equal(csvCell('a\n ""@cmd'), '"a\n\' """"@cmd"');
  assert.equal(csvCell('"=1+1'), '"\'""=1+1"');
  // After a line break, Excel's text import splits the rest of the row at commas as well.
  assert.equal(csvCell('x\n,=1+1,y'), '"x\n,\'=1+1,y"');
  assert.equal(csvText(['a', 'b'], [['x\n', 'y,=1+1,z']]).split('\r\n')[1], '"x\n","y,\'=1+1,z"');
  assert.equal(csvText(['a'], [['y,=1+1']]).split('\r\n')[1], '"y,=1+1"', 'a whole quoted value needs nothing');
  // Ordinary text and numbers after a separator are left alone.
  assert.equal(csvCell('delivery; wholesale;-5'), '"delivery; wholesale;-5"');
});

test('CSV export round-trips commas, quotes and line breaks', () => {
  const values = ['a,b', 'a"b', 'a\nb', 'plain', 'Montréal'];
  const back = parseCSV(csvText(['value'], values.map(v => [v])));
  assert.deepEqual(back.slice(1).map(r => r[0]), values);
});

test('XLSX is a valid package with typed cells and no formulas', () => {
  const files = unzip(xlsx([{ name: 'Rows', columns: ['text', 'number', 'flag', 'empty'], rows: [['=1+1', -4.5, true, null], ['a & <b> "c"', 0, false, '']] }]));
  for (const part of ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/worksheets/sheet1.xml']) assert.ok(files[part], part);
  const sheet = files['xl/worksheets/sheet1.xml'];
  assert.doesNotMatch(sheet, /<f>/);
  assert.match(sheet, /<c r="A2" s="2" t="inlineStr"><is><t xml:space="preserve">=1\+1<\/t>/, 'formula text is a string flagged to stay text');
  assert.match(sheet, /<c r="B2"><v>-4.5<\/v><\/c>/);
  assert.match(sheet, /<c r="C2" t="b"><v>1<\/v><\/c>/);
  assert.doesNotMatch(sheet, /r="D2"/);
  assert.match(sheet, /a &amp; &lt;b&gt; &quot;c&quot;/);
  assert.match(files['xl/styles.xml'], /quotePrefix="1"/);
});

test('XLSX writes ids longer than 15 digits as text, so no digit is lost', () => {
  const sheet = unzip(xlsx([{ name: 'Rows', columns: ['id'], rows: [[999999999999999], [1234567890123456], [-9007199254740991]] }]))['xl/worksheets/sheet1.xml'];
  assert.match(sheet, /<c r="A2"><v>999999999999999<\/v>/);
  assert.match(sheet, /<c r="A3" t="inlineStr"><is><t xml:space="preserve">1234567890123456<\/t>/);
  assert.match(sheet, /<c r="A4" t="inlineStr"><is><t xml:space="preserve">-9007199254740991<\/t>/);
});

test('XLSX escapes characters XML cannot carry and trims cells to the spreadsheet limit', () => {
  const sheet = unzip(xlsx([{ name: 'Rows', columns: ['v'], rows: [['a\u0001b'], ['_x0041_'], ['\uD800'], ['ok \u{1F6B2}'], ['x'.repeat(40000)]] }]))['xl/worksheets/sheet1.xml'];
  assert.match(sheet, /a_x0001_b/);
  assert.match(sheet, /_x005F_x0041_/);
  assert.match(sheet, /_xD800_/);
  assert.match(sheet, /ok \u{1F6B2}/u);
  assert.ok(!sheet.includes('x'.repeat(32767)));
});

test('the same data always produces the same XLSX bytes', () => {
  const sheets = [{ name: 'Rows', columns: ['a'], rows: [[1]] }];
  assert.ok(xlsx(sheets).equals(xlsx(sheets)));
});
