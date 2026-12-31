// The dashboard script itself, run against a stand-in page: what happens to a file you load.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readText } from '../src/csv.mjs';

const element = () => ({
  value: '', textContent: '', dataset: {}, handlers: {}, files: [],
  addEventListener(type, handler) { this.handlers[type] = handler; },
  append() {}, replaceChildren() {}, setAttribute() {}
});

test('loading a CSV that is not UTF-8 shows the command line message instead of garbled names', async () => {
  const page = new Map();
  const $ = id => page.get(id) ?? page.set(id, element()).get(id);
  globalThis.document = { getElementById: $, createElement: element, querySelectorAll: () => [] };
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
  globalThis.fetch = async path => ({ json: async () => ({ ok: true, result: path === '/api/meta' ? { demo: false } : [] }) });
  await import('../web/app.js');
  await new Promise(resolve => setImmediate(resolve));

  const load = async bytes => {
    // Like a browser File: text() replaces bytes it cannot read, arrayBuffer() hands them over.
    $('file').files = [{ size: bytes.length, text: async () => new TextDecoder().decode(bytes), arrayBuffer: async () => Uint8Array.from(bytes).buffer }];
    await $('file').handlers.change();
  };

  const windows1252 = Buffer.from('city\nMontr\u00e9al\n', 'latin1');
  await load(windows1252);
  assert.equal($('inputs').value, '');
  assert.throws(() => readText(windows1252), { code: 'INVALID_UTF8', message: $('setup-error').textContent });

  await load(Buffer.from('\uFEFFcity\nMontr\u00e9al\n', 'utf8'));
  assert.equal($('inputs').value, 'city\nMontr\u00e9al\n');
  assert.equal($('setup-error').textContent, '');
});
