import { chmod } from 'node:fs/promises';
const file = Bun.file('.env');
if (!await file.exists()) {
  const password = crypto.randomUUID();
  await Bun.write('.env', `# Local development. Do not commit.\nHOST_PASSWORD=${password}\nAPP_ORIGIN=http://localhost:3000\nHOST=127.0.0.1\nPORT=3000\nLIVEKIT_URL=ws://localhost:7880\nLIVEKIT_API_KEY=devkey\nLIVEKIT_API_SECRET=secret\n`);
  await chmod('.env', 0o600);
  console.log('Created ignored .env with a random host password. Read HOST_PASSWORD from .env to log in.');
} else console.log('.env already exists; left unchanged.');
if (await Bun.file('bucket.json').exists()) await chmod('bucket.json', 0o600);
