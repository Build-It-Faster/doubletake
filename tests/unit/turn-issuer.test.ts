import { expect, test, mock } from 'bun:test';
import worker, { issueTurn, type IssuerEnv } from '../../src/turn-issuer';
const env: IssuerEnv = { APP_ORIGIN: 'https://example.github.io', ISSUER_TOKEN: 'a'.repeat(64), TURN_KEY_ID: 'key-id', TURN_KEY_TOKEN: 'server-only-turn-key' };
const request = (origin = env.APP_ORIGIN, auth = 'Bearer ' + env.ISSUER_TOKEN, method = 'POST') => new Request('https://issuer.workers.dev/ice', { method, headers: { Origin: origin, Authorization: auth } });
test('TURN issuer requires exact origin and bearer; preflight never mints credentials', async () => {
  const upstream = Object.assign(mock(async () => Response.json({ iceServers: [] })), { preconnect: fetch.preconnect });
  expect((await issueTurn(request('https://other.example'), env, upstream)).status).toBe(403);
  expect((await issueTurn(request(env.APP_ORIGIN, 'Bearer wrong'), env, upstream)).status).toBe(401);
  expect((await issueTurn(request(env.APP_ORIGIN, '', 'OPTIONS'), env, upstream)).status).toBe(204);
  expect((await issueTurn(request(env.APP_ORIGIN, '', 'GET'), env, upstream)).status).toBe(405);
  expect(upstream).not.toHaveBeenCalled();
});
test('TURN issuer uses only server key, fixed TTL and no-store; caller cannot choose provider options', async () => {
  const upstream = Object.assign(mock(async (url: string | URL | Request, options?: RequestInit) => {
    expect(String(url)).toBe('https://rtc.live.cloudflare.com/v1/turn/keys/key-id/credentials/generate-ice-servers');
    expect(new Headers(options?.headers).get('Authorization')).toBe('Bearer server-only-turn-key');
    expect(JSON.parse(String(options?.body))).toEqual({ ttl: 21600 });
    return Response.json({ iceServers: [{ urls: ['turns:turn.cloudflare.com:443'], username: 'short', credential: 'expiring' }] });
  }), { preconnect: fetch.preconnect });
  const response = await issueTurn(request(), env, upstream);
  expect(response.status).toBe(200); expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(response.headers.get('Access-Control-Allow-Origin')).toBe(env.APP_ORIGIN);
  const data = await response.json() as any;
  expect(data.expires).toBeGreaterThan(Date.now());
  expect(JSON.stringify(data)).not.toContain(env.TURN_KEY_TOKEN); expect(JSON.stringify(data)).not.toContain(env.ISSUER_TOKEN);
});
test('Worker entrypoint accepts ExecutionContext without treating it as the upstream fetcher', async () => {
  expect((await worker.fetch(request('https://bad.example'), env)).status).toBe(403);
});
