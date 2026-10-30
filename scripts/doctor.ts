import { config, validateConfig } from '../src/server/config';
import { db } from '../src/server/db';
import { googleConfigured } from '../src/server/auth';
import { callConfigured } from '../src/server/calls';
import { storage } from '../src/server/storage';
let failed = false;
async function check(label: string, action: () => unknown | Promise<unknown>) {
  try { if (!await action()) throw new Error('not ready'); console.log(`OK   ${label}`); }
  catch { failed = true; console.log(`FAIL ${label}`); }
}
await check('Environment configuration', () => { validateConfig(); return true; });
await check('Host authentication configured', () => !!config.hostPassword || googleConfigured());
await check('SQLite integrity', () => (db.query('PRAGMA quick_check').get() as any)?.quick_check === 'ok');
await check(`Call credentials configured (${config.callProvider})`, () => callConfigured());
await check('Bucket credentials and endpoint resolve', async () => !!await storage());
console.log('This checks local configuration, not a live Google/RealtimeKit login or browser CORS. Use storage:check for a real bucket round-trip.');
process.exitCode = failed ? 1 : 0;
