import { createClerkClient } from '@clerk/backend';
import type { Context } from 'hono';
import { config } from './config';

export type HostIdentity = { id: string };
export function clerkConfigured() {
  return config.authProvider === 'clerk' && !!config.clerkPublishableKey && !!config.clerkSecretKey;
}
export function clerkOrigin(key = config.clerkPublishableKey) {
  if (!/^pk_(test|live)_/.test(key)) throw new Error('Invalid Clerk publishable key');
  const host = Buffer.from(key.replace(/^pk_(test|live)_/, ''), 'base64').toString().replace(/\$$/, '');
  if (!/^[a-z0-9.-]+$/.test(host)) throw new Error('Invalid Clerk frontend host');
  return `https://${host}`;
}
export function hostIdentity(c: Context): Promise<HostIdentity | null> {
  const previous = c.get('hostIdentity') as Promise<HostIdentity | null> | undefined;
  if (previous) return previous;
  const result = authenticate(c);
  c.set('hostIdentity', result);
  return result;
}
async function authenticate(c: Context): Promise<HostIdentity | null> {
  if (!clerkConfigured()) return null;
  // Capture bearer tokens authorize a source, not a Clerk session.
  const headers = new Headers(c.req.raw.headers);
  if (headers.has('X-Participant-Id') && !headers.has('X-Participant-Token')) headers.delete('Authorization');
  try {
    const client = createClerkClient({ publishableKey: config.clerkPublishableKey, secretKey: config.clerkSecretKey || undefined, telemetry: { disabled: true } });
    const verified = await client.authenticateRequest(new Request(c.req.url, { headers }), {
      authorizedParties: [config.origin, ...config.allowedOrigins],
      acceptsToken: 'session_token',
      jwtKey: config.clerkJwtKey || undefined,
    });
    const auth = verified.toAuth();
    if (!verified.isAuthenticated || !auth?.userId || auth.sessionClaims?.iss !== clerkOrigin()) return null;
    if (typeof auth.sessionClaims.azp !== 'string' || ![config.origin, ...config.allowedOrigins].includes(auth.sessionClaims.azp)) return null;
    return { id: auth.userId };
  } catch { return null; }
}
