// Dies at a chosen point, the way a killed process or a closed laptop would.
import { runEngine } from '../src/engine.mjs';
import { exportDirectory } from '../src/export.mjs';
import { lockRun, openStore } from '../src/store.mjs';

const [dataDir, id, phase, out] = process.argv.slice(2);
const store = openStore(dataDir, id);
let pages = 0;
if (phase.includes('export')) exportDirectory(store, out, point => { if (point === phase) process.exit(73); });
else {
  lockRun(dataDir, id);
  await runEngine(store, {
    allowPrivate: true,
    // Die on the second page, so the first one is already committed.
    checkpoint: point => { if (point === phase && ++pages === 2) process.exit(73); }
  });
}
store.close();
