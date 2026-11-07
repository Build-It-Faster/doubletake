export type IssuerEnv = { APP_ORIGIN: string; ISSUER_TOKEN: string; TURN_KEY_ID: string; TURN_KEY_TOKEN: string };
// No studio state, bucket credentials, or application login is involved in this service.
export async function issueTurn(request: Request, env: IssuerEnv, upstream: typeof fetch = fetch) {
  const origin = request.headers.get('Origin');
  const headers = new Headers({ 'Cache-Control': 'no-store', 'Vary': 'Origin', 'X-Content-Type-Options': 'nosniff' });
  if (origin !== env.APP_ORIGIN) return new Response('Origin not allowed', { status: 403, headers });
  headers.set('Access-Control-Allow-Origin', origin);
  if (new URL(request.url).pathname !== '/ice') return new Response('Not found', { status: 404, headers });
  if (request.method === 'OPTIONS') {
    headers.set('Access-Control-Allow-Methods', 'POST'); headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type'); headers.set('Access-Control-Max-Age', '600');
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers });
  if (!env.ISSUER_TOKEN || env.ISSUER_TOKEN.length < 32 || !env.TURN_KEY_ID || !env.TURN_KEY_TOKEN) return new Response('Issuer not configured', { status: 503, headers });
  const supplied = request.headers.get('Authorization') || '';
  const digest = (text: string) => crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  const [a, b] = await Promise.all([digest(supplied), digest(`Bearer ${env.ISSUER_TOKEN}`)]);
  let difference = 0; const av = new Uint8Array(a), bv = new Uint8Array(b);
  for (let i = 0; i < av.length; i++) difference |= av[i] ^ bv[i];
  if (difference) return new Response('Unauthorized', { status: 401, headers });
  if (Number(request.headers.get('Content-Length') || 0) > 1024) return new Response('Body too large', { status: 413, headers });
  // Ignore caller input: callers cannot change TTL, upstream URL, or TURN key.
  const ttl = 21600;
  try {
    const result = await upstream(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.TURN_KEY_ID)}/credentials/generate-ice-servers`, { method: 'POST', headers: { Authorization: `Bearer ${env.TURN_KEY_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ ttl }), signal: AbortSignal.timeout(15000), redirect: 'error' });
    if (!result.ok) return new Response('TURN provider unavailable', { status: 502, headers });
    const data = await result.json() as { iceServers?: unknown };
    if (!Array.isArray(data.iceServers) || !data.iceServers.length) return new Response('Invalid TURN response', { status: 502, headers });
    headers.set('Content-Type', 'application/json');
    return new Response(JSON.stringify({ iceServers: data.iceServers, expires: Date.now() + ttl * 1000 }), { headers });
  } catch { return new Response('TURN provider unavailable', { status: 502, headers }); }
}
export default { fetch(request: Request, env: IssuerEnv) { return issueTurn(request, env); } };
