import { mkdir, open } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { getJSON, listJSON } from '../src/server/storage';

// Run with the app stopped: object storage has no cross-object snapshot transaction.
process.umask(0o077);
const output = resolve(process.argv[2] || `work/backups/state-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
await mkdir(dirname(output), { recursive: true });
const file = await open(output, 'wx', 0o600);
try {
  await file.writeFile(JSON.stringify({ format: 'doubletake-state', version: 1 }) + '\n');
  for (const path of await listJSON('')) {
    const record = await getJSON(path);
    if (!record) throw new Error('State changed during backup; stop the app and retry with a new output file');
    await file.writeFile(JSON.stringify({ path, value: record.value }) + '\n');
  }
} finally { await file.close(); }
console.log(`Bucket metadata backup: ${output}. Back up sessions/ media separately. Restore only while the app is stopped.`);
