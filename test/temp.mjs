// Temporary folders for the tests. Each test file removes its own when it ends.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
const made = [];
export const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'api-csv-test-')); made.push(dir); return dir; };
after(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
