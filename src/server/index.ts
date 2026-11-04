import './static';
import { mkdirSync } from 'node:fs';
import { app } from './app';
import { config, dataDir, validateConfig } from './config';
import { state } from './state';
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
validateConfig();
if (await Bun.file(`${dataDir}/studio.sqlite`).exists() && !await state.get('legacy-migration')) throw new Error('Legacy SQLite found. Stop the app and run bun scripts/migrate-state.ts before starting this version.');
const server = Bun.serve({ port: config.port, hostname: config.host, fetch: app.fetch, idleTimeout: 120, maxRequestBodySize: config.maxChunkBytes });
console.log(`Doubletake listening at ${server.url}`);
const tlsCert = process.env.TLS_CERT_FILE, tlsKey = process.env.TLS_KEY_FILE;
if (Boolean(tlsCert) !== Boolean(tlsKey)) throw new Error('Set TLS_CERT_FILE and TLS_KEY_FILE together.');
const tlsServer = tlsCert && tlsKey ? Bun.serve({
  port: Number(process.env.TLS_PORT || 3443), hostname: config.host,
  fetch: app.fetch, idleTimeout: 120, maxRequestBodySize: config.maxChunkBytes,
  tls: { cert: Bun.file(tlsCert), key: Bun.file(tlsKey) },
}) : undefined;
if (tlsServer) console.log(`Doubletake HTTPS listening at ${tlsServer.url}`);
if (config.authProvider === 'legacy' && !config.hostPassword && !config.googleClientId) console.warn('HOST_PASSWORD is unset. Run bun scripts/setup.ts to configure local development.');

for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { server.stop(); tlsServer?.stop(); setTimeout(() => process.exit(0), 5000).unref(); });
