import { Database } from 'bun:sqlite';
import { mkdir, chmod } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { dataDir } from '../src/server/config';
process.umask(0o077);
const output = resolve(process.argv[2] || `work/backups/studio-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`);
await mkdir(dirname(output), { recursive: true });
// VACUUM INTO takes a consistent SQLite snapshot, including committed WAL contents.
// SQLite refuses an existing non-empty destination instead of overwriting a backup.
const source = new Database(resolve(dataDir, 'studio.sqlite'), { readonly: true });
source.run('VACUUM INTO ?', [output]); source.close();
await chmod(output, 0o600);
const backup = new Database(output, { readonly: true });
const result = backup.query('PRAGMA integrity_check').get() as any;
backup.close();
if (result?.integrity_check !== 'ok') throw new Error('Backup integrity check failed');
console.log(`Verified SQLite backup: ${output}`);
