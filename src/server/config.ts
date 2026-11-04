import { timingSafeEqual, createHash } from 'node:crypto';
import { runtime } from './runtime';
export const dataDir = process.env.DATA_DIR || './data';
const defaults = {
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || '127.0.0.1',
  origin: process.env.APP_ORIGIN || 'http://localhost:3000',
  allowedOrigins: (process.env.APP_ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean),
  hostPassword: process.env.HOST_PASSWORD || '',
  authProvider: process.env.AUTH_PROVIDER || 'clerk',
  clerkPublishableKey: process.env.CLERK_PUBLISHABLE_KEY || '',
  clerkSecretKey: process.env.CLERK_SECRET_KEY || '',
  clerkJwtKey: process.env.CLERK_JWT_KEY || '',
  credentialVaultKey: process.env.CREDENTIAL_VAULT_KEY || '',
  livekitUrl: process.env.LIVEKIT_URL || 'ws://localhost:7880',
  livekitKey: process.env.LIVEKIT_API_KEY || 'devkey',
  livekitSecret: process.env.LIVEKIT_API_SECRET || 'secret',
  callProvider: process.env.CALL_PROVIDER || 'livekit',
  turnKeyId: process.env.TURN_KEY_ID || '',
  turnKeyToken: process.env.TURN_KEY_TOKEN || '',
  serverless: false,
  cloudflareAccount: process.env.CLOUDFLARE_ACCOUNT_ID || '',
  cloudflareApp: process.env.REALTIMEKIT_APP_ID || '',
  cloudflareToken: process.env.CLOUDFLARE_API_TOKEN || '',
  cloudflarePreset: process.env.REALTIMEKIT_PRESET || 'group_call_participant',
  googleClientId: process.env.GOOGLE_CLIENT_ID || '',
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
  hostEmails: (process.env.HOST_EMAILS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
  maxParticipants: 4,
  maxChunkBytes: 64 * 1024 * 1024,
};
export const config = new Proxy(defaults, { get: (target, key: keyof typeof defaults) => runtime()?.config[key] ?? target[key] });
export function workerConfig(variables: Record<string, string | undefined>) {
  return { ...defaults, serverless: true, authProvider: variables.AUTH_PROVIDER || 'clerk', clerkPublishableKey: variables.CLERK_PUBLISHABLE_KEY || '', clerkSecretKey: variables.CLERK_SECRET_KEY || '', clerkJwtKey: variables.CLERK_JWT_KEY || '', credentialVaultKey: variables.CREDENTIAL_VAULT_KEY || '', hostPassword: variables.HOST_PASSWORD || '', origin: variables.APP_ORIGIN || '', allowedOrigins: (variables.APP_ALLOWED_ORIGINS || '').split(',').filter(Boolean), callProvider: variables.CALL_PROVIDER || 'p2p', turnKeyId: variables.TURN_KEY_ID || '', turnKeyToken: variables.TURN_KEY_TOKEN || '', cloudflareAccount: variables.CLOUDFLARE_ACCOUNT_ID || '', cloudflareApp: variables.REALTIMEKIT_APP_ID || '', cloudflareToken: variables.CLOUDFLARE_API_TOKEN || '', cloudflarePreset: variables.REALTIMEKIT_PRESET || 'group_call_participant', googleClientId: variables.GOOGLE_CLIENT_ID || '', googleClientSecret: variables.GOOGLE_CLIENT_SECRET || '', hostEmails: (variables.HOST_EMAILS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean), maxChunkBytes: 8 * 1024 * 1024 };
}
export function secret() { return crypto.randomUUID() + crypto.randomUUID(); }
export function hash(value: string) { return createHash('sha256').update(value).digest('hex'); }
export function equal(a: string, b: string) { return timingSafeEqual(Buffer.from(hash(a), 'hex'), Buffer.from(hash(b), 'hex')); }

export function validateConfig() {
  const origin = new URL(config.origin);
  if (origin.origin !== config.origin || !['http:', 'https:'].includes(origin.protocol)) throw new Error('APP_ORIGIN must be an HTTP(S) origin without a trailing slash or path.');
  for (const value of config.allowedOrigins) {
    const extra = new URL(value);
    if (extra.origin !== value || !['http:', 'https:'].includes(extra.protocol)) throw new Error('APP_ALLOWED_ORIGINS must contain exact HTTP(S) origins without paths or trailing slashes.');
  }
  if (!['livekit', 'realtimekit', 'p2p', 'none'].includes(config.callProvider)) throw new Error('CALL_PROVIDER must be p2p, livekit, realtimekit, or none.');
  if (!['clerk', 'legacy'].includes(config.authProvider)) throw new Error('AUTH_PROVIDER must be clerk or legacy.');
  const googleFields = [config.googleClientId, config.googleClientSecret, config.hostEmails.length];
  if (googleFields.some(Boolean) && !googleFields.every(Boolean)) throw new Error('Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and HOST_EMAILS together.');
  if (config.origin.startsWith('https:') && config.hostPassword === 'replace-with-a-long-random-password') throw new Error('Replace the example host password or disable password login.');
}
