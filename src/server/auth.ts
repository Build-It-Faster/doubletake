import { Hono, type Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import { config, hash, secret } from './config';
import { state, exclusive } from './state';

const googleKeys = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
export async function verifyGoogleToken(token: string, keys: JWTVerifyGetKey = googleKeys) {
  return (await jwtVerify(token, keys, { issuer: ['https://accounts.google.com', 'accounts.google.com'], audience: config.googleClientId, algorithms: ['RS256'], requiredClaims: ['sub', 'exp', 'iat', 'email', 'nonce'] })).payload;
}
export async function issueSession(c: Context) {
  const token = secret();
  await state.put(`admins/${hash(token)}`, { expires: Date.now() + 86400000 });
  setCookie(c, 'studio_admin', token, { httpOnly: true, secure: config.origin.startsWith('https:'), sameSite: 'Lax', path: '/', maxAge: 86400 });
}
export function googleConfigured() { return !!(config.googleClientId && config.googleClientSecret && config.hostEmails.length); }
export function createGoogleAuth(deps: {
  exchange?: (code: string, verifier: string) => Promise<string>;
  verify?: (token: string) => Promise<JWTPayload>;
} = {}) {
  const auth = new Hono();
  auth.get('/start', async c => {
    if (!googleConfigured()) return c.json({ error: 'Google sign-in is not configured by the studio owner.' }, 503);
    const state = secret(), nonce = secret(), verifier = secret();
    await saveOAuth(state, { nonce: hash(nonce), verifier, expires: Date.now() + 600000 });
    setCookie(c, 'studio_oauth', state, { httpOnly: true, secure: config.origin.startsWith('https:'), sameSite: 'Lax', path: '/api/auth/google', maxAge: 600 });
    const query = new URLSearchParams({ client_id: config.googleClientId, redirect_uri: `${config.origin}/api/auth/google/callback`, response_type: 'code', scope: 'openid email profile', state, nonce, code_challenge: Buffer.from(hash(verifier), 'hex').toString('base64url'), code_challenge_method: 'S256', prompt: 'select_account' });
    return c.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${query}`);
  });
  auth.get('/callback', async c => {
    const state = c.req.query('state'), cookie = getCookie(c, 'studio_oauth');
    deleteCookie(c, 'studio_oauth', { path: '/api/auth/google' });
    if (!googleConfigured() || !state || !cookie || hash(state) !== hash(cookie)) return c.redirect('/?auth=invalid');
    // Consume once before any network operation, including denied authorization.
    const saved = await exclusive(`oauth:${hash(state)}`, async () => {
      const value = await readOAuth(state);
      if (value) await removeOAuth(state);
      return value && value.expires > Date.now() ? value : null;
    });
    const code = c.req.query('code');
    if (!saved || !code || c.req.query('error')) return c.redirect('/?auth=invalid');
    try {
      const token = deps.exchange ? await deps.exchange(code, saved.verifier) : await exchangeCode(code, saved.verifier);
      const payload = deps.verify ? await deps.verify(token) : await verifyGoogleToken(token);
      if (typeof payload.nonce !== 'string' || hash(payload.nonce) !== saved.nonce || payload.email_verified !== true || typeof payload.email !== 'string' || !config.hostEmails.includes(payload.email.toLowerCase())) return c.redirect('/?auth=denied');
      await issueSession(c);
      return c.redirect('/');
    } catch { return c.redirect('/?auth=failed'); }
  });
  return auth;
}
async function exchangeCode(code: string, verifier: string) {
  const response = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: config.googleClientId, client_secret: config.googleClientSecret, code, code_verifier: verifier, grant_type: 'authorization_code', redirect_uri: `${config.origin}/api/auth/google/callback` }), signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error('Google token exchange failed');
  const body = await response.json() as { id_token?: string };
  if (!body.id_token) throw new Error('Google did not return an identity token');
  return body.id_token;
}

type OAuth = { nonce: string; verifier: string; expires: number };
const saveOAuth = (token: string, value: OAuth) => state.put(`oauth/${hash(token)}`, value);
const readOAuth = (token: string) => state.get<OAuth>(`oauth/${hash(token)}`);
const removeOAuth = (token: string) => state.remove(`oauth/${hash(token)}`);
