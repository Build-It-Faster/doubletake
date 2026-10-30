import { describe, test, expect, beforeAll, mock } from 'bun:test';
import { mkdirSync } from 'node:fs';
process.env.DATA_DIR = `./work/test-${crypto.randomUUID()}`;
process.env.HOST_PASSWORD = 'unit-test-password';
process.env.APP_ORIGIN = 'http://localhost:3000';
mkdirSync(process.env.DATA_DIR, { recursive: true });
const objects = new Map<string, { size: number; checksum: string }>();
mock.module('../../src/server/storage', () => ({
  storage: async () => ({ prefix: 'test/' }),
  objectKey: async (room: string, recording: string, seq: number) => `test/${room}/${recording}/${seq}`,
  signPut: async (key: string) => `https://storage.invalid/${key}`,
  verifyObject: async (key: string, size: number, checksum: string) => { const o = objects.get(key); return o?.size === size && o.checksum === checksum; },
  putObject: async (key: string, body: Uint8Array, checksum: string) => { objects.set(key, { size: body.length, checksum }); },
  readObject: async () => new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1, 2, 3, 4])); c.close(); } }),
}));
const { app } = await import('../../src/server/app');
const { db } = await import('../../src/server/db');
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
  return { identity, headers: { Authorization: `Bearer ${identity.token}`, 'X-Participant-Id': identity.participantId } };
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
    objects.set(`test/${r.id}/${rid}/0`, { size: 4, checksum });
    expect((await request(`${base}/chunks/0/confirm`, {}, host.headers)).status).toBe(200);
    expect((await request(`${base}/finish`, { expected: 2, stopped: Date.now(), interrupted: false }, host.headers)).status).toBe(200);
    expect((await request(`${base}/download`, {}, host.headers)).status).toBe(409);
    expect(db.query<{ status: string }, [string]>('SELECT status FROM recordings WHERE id=?').get(rid)?.status).toBe('uploading');
    await request(`${base}/chunks`, { seq: 1, size: 4, checksum }, host.headers);
    objects.set(`test/${r.id}/${rid}/1`, { size: 4, checksum });
    await request(`${base}/chunks/1/confirm`, {}, host.headers);
    expect(db.query<{ status: string }, [string]>('SELECT status FROM recordings WHERE id=?').get(rid)?.status).toBe('complete');
    expect((await request(`${base}/finish`, { expected: 3, stopped: Date.now(), interrupted: false }, host.headers)).status).toBe(409);
    const link = await (await request(`${base}/download`, {}, host.headers)).json() as any;
    expect(link.url).toMatch(/^\/api\/downloads\//);
    const download = await app.request(`http://localhost:3000${link.url}`);
    expect(download.status).toBe(200); expect((await download.arrayBuffer()).byteLength).toBe(8);
    expect((await app.request('http://localhost:3000/api/downloads/unknown')).status).toBe(401);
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
  });
  test('rejects invalid manifests and oversized request bodies', async () => {
    const r = await room(), host = await join(r, true);
    expect((await request(`/rooms/${r.id}/recordings`, { id: crypto.randomUUID(), take: 999, kind: 'av', mime: 'video/webm', started: Date.now() }, host.headers)).status).toBe(400);
    expect((await request('/rooms', { name: 'x'.repeat(40000) }, { Cookie: cookie })).status).toBe(413);
  });
});
