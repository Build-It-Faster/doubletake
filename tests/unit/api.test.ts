import { describe, test, expect, beforeAll, mock } from 'bun:test';
import { mkdirSync } from 'node:fs';
process.env.DATA_DIR = `./work/test-${crypto.randomUUID()}`;
process.env.AUTH_PROVIDER = 'legacy';
process.env.HOST_PASSWORD = 'unit-test-password';
process.env.APP_ORIGIN = 'http://localhost:3000';
process.env.APP_ALLOWED_ORIGINS = 'http://localhost:49152';
mkdirSync(process.env.DATA_DIR, { recursive: true });
const objects = new Map<string, { size: number; checksum: string }>();
const records = new Map<string, { value: unknown; etag: string }>();
let revision = 0, rejectWrite = false, jsonReads = 0;
let beforePublish: (() => Promise<void>) | undefined;
const signedKeys: string[] = [];
mock.module('../../src/server/storage', () => ({
  storage: async () => ({ prefix: 'test/' }),
  objectKey: async (room: string, participant: string, _take: number, recording: string, seq: number, checksum: string, staging = false) => `test/${staging ? 'uploads' : 'sessions'}/${room}/${participant}/${recording}/${seq}-${checksum}`,
  signPut: async (key: string) => { signedKeys.push(key); return `https://storage.invalid/${key}`; },
  getJSON: async (path: string) => { jsonReads++; return structuredClone(records.get(path) ?? null); },
  putJSON: async (path: string, value: unknown, etag: string | null) => {
    if (rejectWrite) { rejectWrite = false; throw new Error('Bucket unavailable'); }
    if ((records.get(path)?.etag ?? null) !== etag) throw new Error('PreconditionFailed');
    const next = String(++revision); records.set(path, { value: structuredClone(value), etag: next }); return next;
  },
  removeJSON: async (path: string) => { records.delete(path); },
  listJSON: async (prefix: string) => [...records.keys()].filter(key => key.startsWith(prefix)),
  publishObject: async (source: string, target: string, size: number, checksum: string) => {
    await beforePublish?.();
    const object = objects.get(source);
    if (object?.size !== size || object.checksum !== checksum) return false;
    objects.set(target, { ...object }); return true;
  },
  verifyObject: async (key: string, size: number, checksum: string) => { const o = objects.get(key); return o?.size === size && o.checksum === checksum; },
  putObject: async (key: string, body: Uint8Array, checksum: string) => { objects.set(key, { size: body.length, checksum }); },
  readObject: async (_key: string, range?: { start: number; end: number }) => new ReadableStream({ start(c) { const bytes = new Uint8Array([1, 2, 3, 4]); c.enqueue(range ? bytes.slice(range.start, range.end + 1) : bytes); c.close(); } }),
}));
const { app } = await import('../../src/server/app');
const { state, BucketState, refreshStatus, roomPath, participantPath, recordingPath, chunkPath, participantPresence } = await import('../../src/server/state');
let cookie = '';
async function request(path: string, body?: any, headers: Record<string, string> = {}, method?: string) {
  return app.request(`http://localhost:3000/api${path}`, { method: method || (body === undefined ? 'GET' : 'POST'), headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
}
async function room() {
  const response = await request('/rooms', { name: 'Test studio' }, { Cookie: cookie });
  expect(response.status).toBe(201); return response.json() as Promise<any>;
}
async function join(r: any, host = false) {
  const response = await request(`/rooms/${r.id}/join`, { name: host ? 'Host' : 'Guest', capability: host ? r.hostToken : r.guestToken });
  expect(response.status).toBe(200);
  const identity = await response.json() as any;
  const headers = { Authorization: `Bearer ${identity.token}`, 'X-Participant-Id': identity.participantId };
  await request(`/rooms/${r.id}/heartbeat`, { ready: true }, headers);
  return { identity, headers };
}
beforeAll(async () => {
  const response = await request('/login', { password: 'unit-test-password' });
  expect(response.status).toBe(200); cookie = response.headers.get('set-cookie')!.split(';')[0];
});
describe('studio authorization', () => {
  test('requires host login and rejects cross-origin mutation', async () => {
    expect((await request('/rooms')).status).toBe(401);
    expect((await request('/rooms', { name: 'Nope' }, { Cookie: cookie, Origin: 'https://other.invalid' })).status).toBe(403);
    expect((await request('/login', { password: 'wrong' })).status).toBe(401);
  });
  test('accepts exact configured preview origins and rejects other ports', async () => {
    expect((await request('/rooms', { name: 'Preview origin test' }, { Cookie: cookie, Origin: 'http://localhost:49152' })).status).toBe(201);
    expect((await request('/rooms', { name: 'Wrong port' }, { Cookie: cookie, Origin: 'http://localhost:49153' })).status).toBe(403);
    expect((await request('/rooms', { name: 'Wrong host' }, { Cookie: cookie, Origin: 'https://localhost:49152.evil.invalid' })).status).toBe(403);
  });
  test('does not serve secrets or source code', async () => {
    for (const path of ['/bucket.json', '/.env', '/src/server/storage.ts', '/app.js.map']) expect((await app.request(`http://localhost:3000${path}`)).status).toBe(404);
  });
  test('capabilities isolate rooms and guests cannot control recording', async () => {
    const a = await room(), b = await room(); const guest = await join(a);
    expect((await request(`/rooms/${b.id}`, undefined, guest.headers)).status).toBe(401);
    expect((await request(`/rooms/${a.id}/control`, { action: 'start' }, guest.headers)).status).toBe(403);
    expect((await request(`/rooms/${a.id}/join`, { name: 'Intruder', capability: 'bad' })).status).toBe(403);
    const state = await (await request(`/rooms/${a.id}`, undefined, guest.headers)).json() as any;
    expect(state.host_hash).toBeUndefined(); expect(state.guest_hash).toBeUndefined();
  });
  test('rotating an invite invalidates unused invitations and retains participant access', async () => {
    const r = await room(); const host = await join(r, true); const guest = await join(r);
    const rotated = await (await request(`/rooms/${r.id}/invite`, {}, host.headers)).json() as any;
    expect((await request(`/rooms/${r.id}/join`, { name: 'Old invite', capability: r.guestToken })).status).toBe(403);
    expect((await request(`/rooms/${r.id}/join`, { name: 'New invite', capability: rotated.token })).status).toBe(200);
    expect((await request(`/rooms/${r.id}`, undefined, guest.headers)).status).toBe(200);
  });
});
describe('recording integrity', () => {
  test('only confirms existing matching uploads and waits for the entire contiguous manifest', async () => {
    const r = await room(), host = await join(r, true), guest = await join(r);
    await request(`/rooms/${r.id}/control`, { action: 'start' }, host.headers);
    const rid = crypto.randomUUID(), base = `/rooms/${r.id}/recordings/${rid}`;
    const started = Date.now();
    const metadata = { id: rid, take: 1, kind: 'av', mime: 'video/webm', started };
    expect((await request(`/rooms/${r.id}/recordings`, metadata, host.headers)).status).toBe(201);
    const checksum = 'a'.repeat(64);
    expect((await request(`${base}/chunks`, { seq: 0, size: 4, checksum }, guest.headers)).status).toBe(403);
    expect((await request(`${base}/chunks`, { seq: 0, size: 4, checksum }, host.headers)).status).toBe(200);
    expect((await request(`${base}/chunks/0/confirm`, {}, host.headers)).status).toBe(409);
    expect((await request(`${base}/chunks`, { seq: 0, size: 5, checksum }, host.headers)).status).toBe(409);
    objects.set((await state.get<any>(chunkPath(r.id, rid, 0)))!.upload_key, { size: 4, checksum });
    expect((await request(`${base}/chunks/0/confirm`, {}, host.headers)).status).toBe(200);
    expect((await request(`${base}/finish`, { expected: 2, stopped: Date.now(), interrupted: false }, host.headers)).status).toBe(200);
    expect((await request(`${base}/download`, {}, host.headers)).status).toBe(409);
    expect((await refreshStatus((await state.get<any>(recordingPath(r.id, rid)))!)).status).toBe('uploading');
    await request(`${base}/chunks`, { seq: 1, size: 4, checksum }, host.headers);
    objects.set((await state.get<any>(chunkPath(r.id, rid, 1)))!.upload_key, { size: 4, checksum });
    await request(`${base}/chunks/1/confirm`, {}, host.headers);
    expect((await refreshStatus((await state.get<any>(recordingPath(r.id, rid)))!)).status).toBe('complete');
    expect((await request(`${base}/finish`, { expected: 3, stopped: Date.now(), interrupted: false }, host.headers)).status).toBe(409);
    const link = await (await request(`${base}/download`, {}, host.headers)).json() as any;
    expect(link.url).toMatch(/^\/api\/downloads\//);
    const download = await app.request(`http://localhost:3000${link.url}`);
    expect(download.status).toBe(200); expect((await download.arrayBuffer()).byteLength).toBe(8);
    expect((await app.request('http://localhost:3000/api/downloads/unknown')).status).toBe(401);
    expect((await request(`${base}/download`, { preview: true }, guest.headers)).status).toBe(403);
    const preview = await (await request(`${base}/download`, { preview: true }, host.headers)).json() as any;
    const partial = await app.request(`http://localhost:3000${preview.url}`, { headers: { Range: 'bytes=2-5' } });
    expect(partial.status).toBe(206); expect(partial.headers.get('content-disposition')).toStartWith('inline;');
    expect(partial.headers.get('content-range')).toBe('bytes 2-5/8'); expect(partial.headers.get('content-length')).toBe('4');
    expect([...new Uint8Array(await partial.arrayBuffer())]).toEqual([3, 4, 1, 2]);
    const suffix = await app.request(`http://localhost:3000${preview.url}`, { headers: { Range: 'bytes=-2' } });
    expect([...new Uint8Array(await suffix.arrayBuffer())]).toEqual([3, 4]);
    const invalid = await app.request(`http://localhost:3000${preview.url}`, { headers: { Range: 'bytes=999-' } });
    expect(invalid.status).toBe(416); expect(invalid.headers.get('content-range')).toBe('bytes */8');
  });
  test('relay validates actual uploaded bytes, not only client metadata', async () => {
    const r = await room(), host = await join(r, true);
    await request(`/rooms/${r.id}/control`, { action: 'start' }, host.headers);
    const rid = crypto.randomUUID(), base = `/rooms/${r.id}/recordings/${rid}`;
    await request(`/rooms/${r.id}/recordings`, { id: rid, take: 1, kind: 'pcm', mime: 'audio/pcm', sampleRate: 48000, started: Date.now() }, host.headers);
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const checksum = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
    await request(`${base}/chunks`, { seq: 0, size: bytes.length, checksum }, host.headers);
    const post = (body: Uint8Array) => app.request(`http://localhost:3000/api${base}/chunks/0/proxy`, { method: 'POST', headers: host.headers, body: Buffer.from(body) });
    expect((await post(new Uint8Array([4, 3, 2, 1]))).status).toBe(409);
    expect((await post(bytes)).status).toBe(200);
    expect((await request(`${base}/chunks/0/confirm`, {}, host.headers)).status).toBe(200);
    const source = (await state.get<any>(recordingPath(r.id, rid)))!;
    await request(`${base}/finish`, { expected: 1, stopped: source.started + 100, interrupted: false }, host.headers);
    const preview = await (await request(`${base}/download`, { preview: true }, host.headers)).json() as any;
    const header = await app.request(`http://localhost:3000${preview.url}`, { headers: { Range: 'bytes=0-43' } });
    const wav = Buffer.from(await header.arrayBuffer()); expect(wav.length).toBe(44); expect(wav.toString('ascii', 0, 4)).toBe('RIFF'); expect(wav.readUInt32LE(40)).toBe(4);
    const crossing = await app.request(`http://localhost:3000${preview.url}`, { headers: { Range: 'bytes=42-46' } });
    expect([...new Uint8Array(await crossing.arrayBuffer())]).toEqual([0, 0, 1, 2, 3]);
  });
  test('rejects invalid manifests and oversized request bodies', async () => {
    const r = await room(), host = await join(r, true);
    expect((await request(`/rooms/${r.id}/recordings`, { id: crypto.randomUUID(), take: 999, kind: 'av', mime: 'video/webm', started: Date.now() }, host.headers)).status).toBe(400);
    expect((await request('/rooms', { name: 'x'.repeat(40000) }, { Cookie: cookie })).status).toBe(413);
  });
});

describe('capture lifecycle', () => {
  test('waits for ready devices and serializes concurrent start commands', async () => {
    const r = await room(), host = await join(r, true), guest = await join(r);
    await request(`/rooms/${r.id}/heartbeat`, { ready: false, detail: { error: 'Microphone unavailable' } }, guest.headers);
    expect((await request(`/rooms/${r.id}/control`, { action: 'start' }, host.headers)).status).toBe(409);
    await request(`/rooms/${r.id}/heartbeat`, { ready: true }, guest.headers);
    const results = await Promise.all([1, 2].map(() => request(`/rooms/${r.id}/control`, { action: 'start' }, host.headers)));
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    expect((await state.get<any>(roomPath(r.id)))!.takes.length).toBe(1);
    expect((await request(`/rooms/${r.id}/closed`, { closed: true }, host.headers)).status).toBe(409);
    await request(`/rooms/${r.id}/control`, { action: 'stop' }, host.headers);
    const stopped = (await state.get<any>(roomPath(r.id)))!.takes[0].stopped;
    await request(`/rooms/${r.id}/control`, { action: 'stop' }, host.headers);
    expect((await state.get<any>(roomPath(r.id)))!.takes[0].stopped).toBe(stopped);
  });
  test('expires invitations and closes admission while allowing recovered uploads', async () => {
    const r = await room(), host = await join(r, true), guest = await join(r);
    await state.put(roomPath(r.id), { ...await state.get<any>(roomPath(r.id)), invite_expires: 0 });
    expect((await request(`/rooms/${r.id}/join`, { name: 'Late', capability: r.guestToken })).status).toBe(403);
    await request(`/rooms/${r.id}/control`, { action: 'start' }, host.headers);
    await request(`/rooms/${r.id}/control`, { action: 'stop' }, host.headers);
    expect((await request(`/rooms/${r.id}/closed`, { closed: true }, host.headers)).status).toBe(200);
    expect((await request(`/rooms/${r.id}/call`, {}, guest.headers)).status).toBe(409);
    const rid = crypto.randomUUID(), base = `/rooms/${r.id}/recordings/${rid}`;
    const metadata = { id: rid, take: 1, kind: 'pcm', mime: 'audio/pcm', sampleRate: 48000, started: Date.now() };
    expect((await request(`/rooms/${r.id}/recordings`, metadata, guest.headers)).status).toBe(201);
    expect((await request(`/rooms/${r.id}/recordings`, { ...metadata, started: metadata.started + 1 }, guest.headers)).status).toBe(409);
    // An empty failed startup can be finalized and removed from browser recovery.
    expect((await request(`${base}/finish`, { expected: 0, stopped: metadata.started, interrupted: true }, guest.headers)).status).toBe(200);
    expect((await refreshStatus((await state.get<any>(recordingPath(r.id, rid)))!)).status).toBe('empty');
    expect((await request(`/rooms/${r.id}/closed`, { closed: false }, guest.headers)).status).toBe(403);
  });
  test('provides editor manifest v2 and limits guests to their own source manifests', async () => {
    const r = await room(), host = await join(r, true), guest = await join(r);
    await request(`/rooms/${r.id}/control`, { action: 'start' }, host.headers);
    for (const person of [host, guest]) await request(`/rooms/${r.id}/recordings`, { id: crypto.randomUUID(), take: 1, kind: 'pcm', mime: 'audio/pcm', sampleRate: 48000, started: Date.now() }, person.headers);
    const manifest = await (await request(`/rooms/${r.id}/manifest`, undefined, host.headers)).json() as any;
    expect(manifest.version).toBe(2); expect(manifest.participants).toHaveLength(2); expect(manifest.takes).toHaveLength(1); expect(manifest.recordings).toHaveLength(2);
    const own = await (await request(`/rooms/${r.id}/manifest`, undefined, guest.headers)).json() as any;
    expect(own.recordings).toHaveLength(1); expect(own.recordings[0].participant).toBe(guest.identity.participantId);
    const hostRec = manifest.recordings.find((r: any) => r.participant === host.identity.participantId);
    expect((await request(`/rooms/${r.id}/recordings/${hostRec.id}/download`, {}, guest.headers)).status).toBe(403);
  });
});

describe('external service boundaries', () => {
  test('RealtimeKit keeps management credentials server-side, reuses meetings and refreshes tokens', async () => {
    const { config } = await import('../../src/server/config');
    const { callCredentials } = await import('../../src/server/calls');
    const previous = { ...config };
    Object.assign(config, { callProvider: 'realtimekit', cloudflareAccount: 'test-account', cloudflareApp: 'test-app', cloudflareToken: 'management-secret', cloudflarePreset: 'speakers' });
    try {
      const r = await room(), a = await join(r, true), b = await join(r);
      const rr = (await state.get<any>(roomPath(r.id)))!;
      const pa = (await state.get<any>(participantPath(r.id, a.identity.participantId)))!;
      const pb = (await state.get<any>(participantPath(r.id, b.identity.participantId)))!;
      const requests: Array<{ path: string; body: any }> = [];
      const fakeFetch = (async (url: string, options: any) => {
        expect(options.headers.Authorization).toBe('Bearer management-secret');
        const path = new URL(url).pathname; const body = JSON.parse(options.body); requests.push({ path, body });
        return Response.json({ success: true, data: path.endsWith('/meetings') ? { id: 'meeting-123' } : path.endsWith('/token') ? { token: 'refreshed-participant-token' } : { id: `peer-${body.custom_participant_id}`, token: `participant-${body.custom_participant_id}` } });
      }) as unknown as typeof fetch;
      const [first, second] = await Promise.all([callCredentials(rr, pa, fakeFetch), callCredentials(rr, pb, fakeFetch)]);
      expect(first.provider).toBe('realtimekit'); expect(second.provider).toBe('realtimekit');
      expect(JSON.stringify(first)).not.toContain('management-secret');
      expect(requests.filter(r => r.path.endsWith('/meetings'))).toHaveLength(1);
      expect(requests[0].body.record_on_start).toBe(false);
      expect(requests[1].body.preset_name).toBe('speakers');
      await callCredentials(rr, pa, fakeFetch); expect(requests).toHaveLength(3);
      await state.put(`call-participants/${pa.id}`, { ...await state.get<any>(`call-participants/${pa.id}`), expires: 0 });
      expect((await callCredentials(rr, pa, fakeFetch)).token).toBe('refreshed-participant-token');
      expect(requests[3].path).toContain('/token');
      expect((await request(`/rooms/${r.id}/call`, {})).status).toBe(401);
    } finally { Object.assign(config, previous); }
  });
  test('Google uses signed identity tokens, PKCE, browser-bound single-use state and an email allowlist', async () => {
    const { Hono } = await import('hono');
    const { createGoogleAuth, verifyGoogleToken } = await import('../../src/server/auth');
    const { config, hash } = await import('../../src/server/config');
    const { SignJWT, generateKeyPair, exportJWK, createLocalJWKSet } = await import('jose');
    const previous = { ...config };
    Object.assign(config, { googleClientId: 'test-client', googleClientSecret: 'test-secret', hostEmails: ['host@example.com'] });
    try {
      const { privateKey, publicKey } = await generateKeyPair('RS256');
      const keys = createLocalJWKSet({ keys: [{ ...await exportJWK(publicKey), kid: 'test', alg: 'RS256' }] });
      let claims: Record<string, unknown> = {}, exchanged = 0;
      const auth = new Hono().route('/api/auth/google', createGoogleAuth({
        exchange: async (_code, verifier) => {
          exchanged++; expect(verifier.length).toBeGreaterThan(43);
          return new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'test' }).setIssuer('https://accounts.google.com').setAudience('test-client').setSubject('google-subject').setIssuedAt().setExpirationTime('5m').sign(privateKey);
        },
        verify: token => verifyGoogleToken(token, keys),
      }));
      async function start() {
        const response = await auth.request('http://localhost:3000/api/auth/google/start');
        const url = new URL(response.headers.get('location')!);
        const cookie = response.headers.get('set-cookie')!.split(';')[0];
        const state = url.searchParams.get('state')!;
        const saved = (await (await import('../../src/server/state')).state.get<{ verifier: string }>(`oauth/${hash(state)}`))!;
        expect(url.searchParams.get('code_challenge')).toBe(Buffer.from(hash(saved.verifier), 'hex').toString('base64url'));
        return { url, cookie, callback: `http://localhost:3000/api/auth/google/callback?code=test-code&state=${state}` };
      }
      const flow = await start();
      claims = { nonce: flow.url.searchParams.get('nonce'), email: 'host@example.com', email_verified: true };
      const badBrowser = await auth.request(flow.callback);
      expect(badBrowser.headers.get('location')).toBe('/?auth=invalid'); expect(exchanged).toBe(0);
      const success = await auth.request(flow.callback, { headers: { Cookie: flow.cookie } });
      expect(success.headers.get('location')).toBe('/');
      const sessionCookie = success.headers.get('set-cookie')!;
      expect(sessionCookie).toContain('HttpOnly'); expect(sessionCookie).toContain('studio_admin=');
      const session = sessionCookie.match(/studio_admin=([^;]+)/)![1];
      expect(await state.get(`admins/${hash(session)}`)).not.toBeNull();
      expect((await auth.request(flow.callback, { headers: { Cookie: flow.cookie } })).headers.get('location')).toBe('/?auth=invalid'); expect(exchanged).toBe(1);
      for (const change of [{ email: 'stranger@example.com', email_verified: true }, { email: 'host@example.com', email_verified: false }, { email: 'host@example.com', email_verified: true, nonce: 'wrong' }]) {
        const denied = await start(); claims = { nonce: denied.url.searchParams.get('nonce'), ...change };
        expect((await auth.request(denied.callback, { headers: { Cookie: denied.cookie } })).headers.get('location')).toBe('/?auth=denied');
      }
      const wrongAudience = await new SignJWT({ email: 'host@example.com', nonce: 'x' }).setProtectedHeader({ alg: 'RS256', kid: 'test' }).setIssuer('https://accounts.google.com').setAudience('someone-else').setSubject('sub').setIssuedAt().setExpirationTime('5m').sign(privateKey);
      await expect(verifyGoogleToken(wrongAudience, keys)).rejects.toThrow();
    } finally { Object.assign(config, previous); }
  });
});


test('concurrent chunk registrations cannot disagree or extend a finalized source', async () => {
  const r = await room(), host = await join(r, true);
  await request(`/rooms/${r.id}/control`, { action: 'start' }, host.headers);
  const rid = crypto.randomUUID(), started = Date.now(), base = `/rooms/${r.id}/recordings/${rid}`;
  await request(`/rooms/${r.id}/recordings`, { id: rid, take: 1, kind: 'av', mime: 'video/webm', started }, host.headers);
  const results = await Promise.all(['a', 'b'].map(value => request(`${base}/chunks`, { seq: 0, size: 4, checksum: value.repeat(64) }, host.headers)));
  expect(results.map(r => r.status).sort()).toEqual([200, 409]);
  const finishes = await Promise.all([started + 10, started + 20].map(stopped => request(`${base}/finish`, { expected: 1, stopped, interrupted: false }, host.headers)));
  expect(finishes.map(r => r.status).sort()).toEqual([200, 409]);
  expect((await request(`${base}/chunks`, { seq: 1, size: 4, checksum: 'a'.repeat(64) }, host.headers)).status).toBe(409);
});


describe('bucket authority', () => {
  test('rebuilds rooms, source manifests and chunk receipts without local database state', async () => {
    const r = await room(), host = await join(r, true);
    await request(`/rooms/${r.id}/control`, { action: 'start' }, host.headers);
    const rid = crypto.randomUUID(), base = `/rooms/${r.id}/recordings/${rid}`, started = Date.now();
    await request(`/rooms/${r.id}/recordings`, { id: rid, take: 1, kind: 'av', mime: 'video/webm', started }, host.headers);
    await request(`${base}/chunks`, { seq: 0, size: 4, checksum: 'a'.repeat(64) }, host.headers);
    const chunk = (await state.get<any>(chunkPath(r.id, rid, 0)))!;
    objects.set(chunk.upload_key, { size: 4, checksum: 'a'.repeat(64) });
    await request(`${base}/chunks/0/confirm`, {}, host.headers);
    await request(`${base}/finish`, { expected: 1, stopped: started + 10, interrupted: false }, host.headers);
    const cold = new BucketState();
    expect((await cold.get<any>(roomPath(r.id))).takes).toHaveLength(1);
    expect(await cold.get(participantPath(r.id, host.identity.participantId))).toMatchObject({ is_host: 1 });
    expect(await cold.list(`chunks/${r.id}/${rid}/`)).toMatchObject([{ seq: 0, uploaded: 1 }]);
    const source = await cold.get<any>(recordingPath(r.id, rid));
    expect(source.expected).toBe(1); expect(source.stopped).toBe(started + 10);
    expect(participantPresence('unknown').ready).toBe(0);
  });
  test('failed writes do not acknowledge or cache a take that was never persisted', async () => {
    const r = await room(), host = await join(r, true);
    rejectWrite = true;
    expect((await request(`/rooms/${r.id}/control`, { action: 'start' }, host.headers)).status).toBe(503);
    const durable = await new BucketState().get<any>(roomPath(r.id));
    expect(durable.take).toBe(0); expect(durable.recording).toBe(0); expect(durable.takes).toEqual([]);
    expect((await request(`/rooms/${r.id}/control`, { action: 'start' }, host.headers)).status).toBe(200);
    expect((await state.get<any>(roomPath(r.id))).take).toBe(1);
  });
  test('stale metadata writers cannot silently overwrite bucket state', async () => {
    const r = await room(), other = new BucketState();
    const old = await other.get<any>(roomPath(r.id));
    await state.put(roomPath(r.id), { ...old, name: 'Committed' });
    await expect(other.put(roomPath(r.id), { ...old, name: 'Stale' })).rejects.toThrow('PreconditionFailed');
    expect((await other.get<any>(roomPath(r.id))).name).toBe('Committed');
  });
  test('grants target only participant staging; replay cannot replace accepted originals', async () => {
    const r = await room(), host = await join(r, true), guest = await join(r);
    await request(`/rooms/${r.id}/control`, { action: 'start' }, host.headers);
    const rid = crypto.randomUUID(), base = `/rooms/${r.id}/recordings/${rid}`;
    await request(`/rooms/${r.id}/recordings`, { id: rid, take: 1, kind: 'av', mime: 'video/webm', started: Date.now() }, host.headers);
    const count = signedKeys.length;
    expect((await request(`${base}/chunks`, { seq: 0, size: 4, checksum: 'a'.repeat(64), key: 'another-participant' }, guest.headers)).status).toBe(403);
    expect(signedKeys).toHaveLength(count);
    await request(`${base}/chunks`, { seq: 0, size: 4, checksum: 'a'.repeat(64), key: '_state/v1/rooms' }, host.headers);
    const chunk = (await state.get<any>(chunkPath(r.id, rid, 0)))!;
    expect(signedKeys.at(-1)).toBe(chunk.upload_key);
    expect(chunk.upload_key).toStartWith(`test/uploads/${r.id}/${host.identity.participantId}/${rid}/`);
    expect(chunk.object_key).toStartWith('test/sessions/');
    objects.set(chunk.upload_key, { size: 4, checksum: chunk.checksum });
    await request(`${base}/chunks/0/confirm`, {}, host.headers);
    objects.set(chunk.upload_key, { size: 99, checksum: 'bad' });
    await request(`${base}/chunks/0/confirm`, {}, host.headers);
    expect(objects.get(chunk.object_key)).toEqual({ size: 4, checksum: chunk.checksum });
    expect((await (await request(`${base}/chunks`, { seq: 0, size: 4, checksum: chunk.checksum }, host.headers)).json() as any).uploaded).toBe(true);
    expect(signedKeys).toHaveLength(count + 1);
  });
});


test('a final manifest and concurrent chunk declaration cannot pass each other', async () => {
  const r = await room(), host = await join(r, true);
  await request(`/rooms/${r.id}/control`, { action: 'start' }, host.headers);
  const rid = crypto.randomUUID(), started = Date.now(), base = `/rooms/${r.id}/recordings/${rid}`;
  await request(`/rooms/${r.id}/recordings`, { id: rid, take: 1, kind: 'av', mime: 'video/webm', started }, host.headers);
  const results = await Promise.all([
    request(`${base}/finish`, { expected: 0, stopped: started + 10, interrupted: false }, host.headers),
    request(`${base}/chunks`, { seq: 0, size: 4, checksum: 'a'.repeat(64) }, host.headers),
  ]);
  expect(results.map(r => r.status).sort()).toEqual([200, 409]);
  const cold = new BucketState(), source = (await cold.get<any>(recordingPath(r.id, rid)))!;
  const chunks = await cold.list(`chunks/${r.id}/${rid}/`);
  expect(source.expected === 0 ? chunks.length === 0 : chunks.length === 1).toBe(true);
});


test('a slow source publication does not block readiness or host stop', async () => {
  const r = await room(), host = await join(r, true);
  await request(`/rooms/${r.id}/control`, { action: 'start' }, host.headers);
  const rid = crypto.randomUUID(), base = `/rooms/${r.id}/recordings/${rid}`;
  await request(`/rooms/${r.id}/recordings`, { id: rid, take: 1, kind: 'av', mime: 'video/webm', started: Date.now() }, host.headers);
  await request(`${base}/chunks`, { seq: 0, size: 4, checksum: 'a'.repeat(64) }, host.headers);
  const chunk = (await state.get<any>(chunkPath(r.id, rid, 0)))!;
  objects.set(chunk.upload_key, { size: 4, checksum: chunk.checksum });
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const pending = new Promise<void>(resolve => { entered = resolve; });
  beforePublish = async () => { entered(); await gate; };
  const confirmation = request(`${base}/chunks/0/confirm`, {}, host.headers);
  await pending;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const commands = Promise.all([
      request(`/rooms/${r.id}/heartbeat`, { ready: true }, host.headers),
      request(`/rooms/${r.id}/control`, { action: 'stop' }, host.headers),
    ]);
    const responses = await Promise.race([commands, new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('Source held the room lock')), 1000); })]);
    expect(responses.map(r => r.status)).toEqual([200, 200]);
  } finally { clearTimeout(timeout); beforePublish = undefined; release(); }
  expect((await confirmation).status).toBe(200);
});

test('P2P vends short-lived TURN credentials without exposing the TURN key', async () => {
  const { config } = await import('../../src/server/config');
  const { callCredentials } = await import('../../src/server/calls');
  const previous = { ...config };
  Object.assign(config, { callProvider: 'p2p', turnKeyId: 'key-id', turnKeyToken: 'private-turn-key' });
  try {
    const r = await room(), host = await join(r, true);
    const rr = (await state.get<any>(roomPath(r.id)))!, p = (await state.get<any>(participantPath(r.id, host.identity.participantId)))!;
    const result = await callCredentials(rr, p, (async (url: string, options: any) => {
      expect(url).toContain('/turn/keys/key-id/credentials/generate-ice-servers');
      expect(options.headers.Authorization).toBe('Bearer private-turn-key');
      expect(JSON.parse(options.body).ttl).toBe(21600);
      return Response.json({ iceServers: [{ urls: ['turns:turn.cloudflare.com:443?transport=tcp'], username: 'short-lived-user', credential: 'short-lived-secret' }] });
    }) as typeof fetch);
    expect(result.provider).toBe('p2p'); expect(JSON.stringify(result)).not.toContain('private-turn-key');
  } finally { Object.assign(config, previous); }
});


test('cold receipt reconstruction reads pages, while room auth remains fresh', async () => {
  const room = crypto.randomUUID(), rid = crypto.randomUUID();
  for (let page = 0; page < 3; page++) {
    const rows: Record<string, unknown> = {};
    for (let i = 0; i < 512; i++) { const seq = page * 512 + i; rows[seq] = { recording: rid, seq, uploaded: 1 }; }
    records.set(`chunk-pages/${room}/${rid}/${String(page).padStart(8, '0')}`, { value: { rows }, etag: String(++revision) });
  }
  const cold = new BucketState(['admins/']), reads = jsonReads;
  expect(await cold.list(`chunks/${room}/${rid}/`)).toHaveLength(1536);
  expect(jsonReads - reads).toBe(3);
  await cold.list(`chunks/${room}/${rid}/`);
  expect(jsonReads - reads).toBe(3);
  const session = `admins/${crypto.randomUUID()}`;
  records.set(session, { value: { expires: Date.now() + 10000 }, etag: String(++revision) });
  expect(await cold.get(session)).not.toBeNull();
  records.delete(session);
  expect(await cold.get(session)).toBeNull();
});


describe('Clerk host ownership', () => {
  let hostA: Record<string, string>, hostB: Record<string, string>, runtimeConfig: ReturnType<typeof import('../../src/server/config').workerConfig>;
  let context: Parameters<typeof import('../../src/server/runtime').withRuntime>[0];
  let sign: (user: string, claims?: Record<string, unknown>) => Promise<string>;
  beforeAll(async () => {
    const { generateKeyPair, exportSPKI, SignJWT } = await import('jose');
    const { workerConfig } = await import('../../src/server/config');
    const keys = await generateKeyPair('RS256', { extractable: true });
    runtimeConfig = workerConfig({ APP_ORIGIN: 'http://localhost:3000', CALL_PROVIDER: 'none', CLERK_PUBLISHABLE_KEY: 'pk_live_' + Buffer.from('clerk.studio.test$').toString('base64'), CLERK_SECRET_KEY: 'sk_live_contract_only', CLERK_JWT_KEY: await exportSPKI(keys.publicKey) });
    const bucket = { get: async () => null, head: async () => null, put: async () => ({ etag: 'unused' }), delete: async () => {}, list: async () => ({ objects: [], truncated: false }) };
    context = { config: runtimeConfig, state: new BucketState(), presence: new Map(), locks: new Map(), bucket, variables: {} };
    sign = (user, claims = {}) => new SignJWT({ sid: 'sess_contract', azp: 'http://localhost:3000', v: 2, ...claims }).setProtectedHeader({ alg: 'RS256', kid: 'test' }).setIssuer(typeof claims.iss === 'string' ? claims.iss : 'https://clerk.studio.test').setSubject(user).setIssuedAt().setNotBefore(Math.floor(Date.now() / 1000) - 1).setExpirationTime(typeof claims.exp === 'number' ? claims.exp : '5m').sign(keys.privateKey);
    hostA = { Authorization: 'Bearer ' + await sign('user_host_a') };
    hostB = { Authorization: 'Bearer ' + await sign('user_host_b') };
  });
  async function clerkRequest(path: string, body?: unknown, headers: Record<string, string> = {}) {
    const { withRuntime } = await import('../../src/server/runtime');
    return withRuntime(context, () => request(path, body, headers));
  }
  test('verifies Clerk signatures, origin, expiry, issuer, and invalidates legacy cookies', async () => {
    expect((await clerkRequest('/rooms', undefined, hostA)).status).toBe(200);
    expect((await clerkRequest('/rooms', undefined, { Cookie: cookie })).status).toBe(401);
    expect((await clerkRequest('/login', { password: 'unit-test-password' })).status).toBe(401);
    expect((await clerkRequest('/auth/google/start')).status).toBe(404);
    const parts = hostA.Authorization.slice(7).split('.'); parts[2] = (parts[2][0] === 'A' ? 'B' : 'A') + parts[2].slice(1);
    for (const token of [parts.join('.'), await sign('user_bad', { azp: undefined }), await sign('user_bad', { azp: 'https://evil.invalid' }), 'forged', await sign('user_bad', { exp: 1 }), await sign('user_bad', { iss: 'https://wrong.clerk.test' })]) {
      expect((await clerkRequest('/rooms', undefined, { Authorization: 'Bearer ' + token })).status).toBe(401);
    }
  });
  test('each signed-in host sees and controls only their own rooms; invite guests remain accountless', async () => {
    const a = await (await clerkRequest('/rooms', { name: 'Clerk A' }, hostA)).json() as any;
    const b = await (await clerkRequest('/rooms', { name: 'Clerk B' }, hostB)).json() as any;
    expect((await clerkRequest('/rooms', undefined, hostA)).status).toBe(200);
    const list = await (await clerkRequest('/rooms', undefined, hostA)).json() as any[];
    expect(list.some(r => r.id === a.id)).toBe(true); expect(list.some(r => r.id === b.id)).toBe(false);
    for (const suffix of ['host-link', 'invite', 'closed', 'control']) {
      expect((await clerkRequest(`/rooms/${a.id}/${suffix}`, { action: 'start', closed: true }, hostB)).status).toBe(403);
    }
    expect((await clerkRequest(`/rooms/${a.id}` , undefined, hostB)).status).toBe(401);
    expect((await clerkRequest(`/rooms/${a.id}/join`, { name: 'Fake host', capability: a.hostToken })).status).toBe(403);
    expect((await clerkRequest(`/rooms/${a.id}/join`, { name: 'Fake host', capability: a.hostToken }, hostB)).status).toBe(403);
    const host = await (await clerkRequest(`/rooms/${a.id}/join`, { name: 'Host', capability: a.hostToken }, hostA)).json() as any;
    const guestResponse = await clerkRequest(`/rooms/${a.id}/join`, { name: 'Guest', capability: a.guestToken }); expect(guestResponse.status).toBe(200);
    const guest = await guestResponse.json() as any;
    const guestHeaders = { Authorization: `Bearer ${guest.token}`, 'X-Participant-Id': guest.participantId };
    expect((await clerkRequest(`/rooms/${a.id}`, undefined, guestHeaders)).status).toBe(200);
    expect((await clerkRequest(`/rooms/${a.id}/control`, { action: 'start' }, guestHeaders)).status).toBe(403);
    const sourceOnly = { Authorization: `Bearer ${host.token}`, 'X-Participant-Id': host.participantId };
    expect((await clerkRequest(`/rooms/${a.id}/invite`, {}, sourceOnly)).status).toBe(403);
    const combined = { ...hostA, 'X-Participant-Id': host.participantId, 'X-Participant-Token': host.token };
    expect((await clerkRequest(`/rooms/${a.id}/invite`, {}, combined)).status).toBe(200);
    const cookieHost = { Cookie: '__session=' + hostA.Authorization.slice(7) + '; __client_uat=' + Math.floor(Date.now() / 1000), ...sourceOnly };
    expect((await clerkRequest(`/rooms/${a.id}/invite`, {}, cookieHost)).status).toBe(200);
    await clerkRequest(`/rooms/${a.id}/heartbeat`, { ready: true }, sourceOnly);
    await clerkRequest(`/rooms/${a.id}/heartbeat`, { ready: true }, guestHeaders);
    expect((await clerkRequest(`/rooms/${a.id}/control`, { action: 'start' }, hostA)).status).toBe(200);
    const rid = crypto.randomUUID();
    expect((await clerkRequest(`/rooms/${a.id}/recordings`, { id: rid, take: 1, kind: 'av', mime: 'video/webm', started: Date.now() }, sourceOnly)).status).toBe(201);
    expect((await clerkRequest(`/rooms/${a.id}/recordings/${rid}/chunks`, { seq: 0, size: 4, checksum: 'd'.repeat(64) }, sourceOnly)).status).toBe(200);
    expect((await clerkRequest(`/rooms/${a.id}/control`, { action: 'stop' }, hostA)).status).toBe(200);
  });
  test('legacy rooms require old host proof to acquire an owner, never first-user ownership', async () => {
    const old = await room();
    expect((await clerkRequest(`/rooms/${old.id}/host-link`, {}, hostB)).status).toBe(403);
    expect((await clerkRequest(`/rooms/${old.id}/join`, { name: 'No proof' }, hostB)).status).toBe(403);
    expect((await clerkRequest(`/rooms/${old.id}/join`, { name: 'Migrated host', capability: old.hostToken }, hostA)).status).toBe(200);
    expect((await clerkRequest(`/rooms/${old.id}/join`, { name: 'Late claim', capability: old.hostToken }, hostB)).status).toBe(403);
    expect((await clerkRequest(`/rooms/${old.id}/host-link`, {}, hostA)).status).toBe(200);
  });
});
