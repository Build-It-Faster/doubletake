import { mkdirSync } from 'node:fs';
export const dataDir = process.env.DATA_DIR || './data';
mkdirSync(dataDir, { recursive: true });
export const config = {
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || '127.0.0.1',
  origin: process.env.APP_ORIGIN || 'http://localhost:3000',
  hostPassword: process.env.HOST_PASSWORD || '',
  livekitUrl: process.env.LIVEKIT_URL || 'ws://localhost:7880',
  livekitKey: process.env.LIVEKIT_API_KEY || 'devkey',
  livekitSecret: process.env.LIVEKIT_API_SECRET || 'secret',
  maxChunkBytes: 64 * 1024 * 1024,
};
export function secret() { return crypto.randomUUID() + crypto.randomUUID(); }
export function hash(value: string) { return new Bun.CryptoHasher('sha256').update(value).digest('hex'); }
export function equal(a: string, b: string) { return hash(a) === hash(b); }
