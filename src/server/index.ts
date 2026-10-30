import { app } from './app';
import { config, validateConfig } from './config';
validateConfig();
const server = Bun.serve({ port: config.port, hostname: config.host, fetch: app.fetch, idleTimeout: 120, maxRequestBodySize: config.maxChunkBytes });
console.log(`Doubletake listening at ${server.url}`);
if (!config.hostPassword && !config.googleClientId) console.warn('HOST_PASSWORD is unset. Run bun scripts/setup.ts to configure local development.');

for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { server.stop(); setTimeout(() => process.exit(0), 5000).unref(); });
