import { app } from './app';
import { config } from './config';
const server = Bun.serve({ port: config.port, hostname: config.host, fetch: app.fetch, idleTimeout: 120, maxRequestBodySize: config.maxChunkBytes });
console.log(`Doubletake listening at ${server.url}`);
if (!config.hostPassword) console.warn('HOST_PASSWORD is unset. Run bun scripts/setup.ts to configure local development.');
