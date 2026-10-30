import { app } from './app';
import { config, validateConfig } from './config';
validateConfig();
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
if (!config.hostPassword && !config.googleClientId) console.warn('HOST_PASSWORD is unset. Run bun scripts/setup.ts to configure local development.');

for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { server.stop(); tlsServer?.stop(); setTimeout(() => process.exit(0), 5000).unref(); });
