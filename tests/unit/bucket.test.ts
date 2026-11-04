import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { BucketObjects, delegate } from '../../src/client/bucket/connection';
import { BucketWorkspace } from '../../src/client/bucket/workspace';
import { bucketSession, setBucketSession } from '../../src/client/bucket/session';
import { api } from '../../src/client/api';
import { jwtVerify } from 'jose';

const connection = { accountId: 'a'.repeat(32), bucket: 'test-bucket', prefix: 'test', accessKeyId: 'test-access', secretAccessKey: 'test-parent-secret' };
const records = new Map<string, { value: unknown; etag: string }>();
let revision = 0;
let spies: { mockRestore(): void }[] = [];
beforeEach(() => {
  records.clear(); revision = 0;
  spies = [
    spyOn(BucketObjects.prototype, 'get').mockImplementation(async key => structuredClone(records.get(key) || null) as any),
    spyOn(BucketObjects.prototype, 'list').mockImplementation(async prefix => [...records.keys()].filter(k => k.startsWith(prefix))),
    spyOn(BucketObjects.prototype, 'put').mockImplementation(async (key, value, etag) => {
      if ((records.get(key)?.etag || null) !== etag) throw new Error('Concurrent write');
      records.set(key, { value: structuredClone(value), etag: String(++revision) });
    }),
  ];
});
afterEach(() => { spies.forEach(s => s.mockRestore()); setBucketSession(); });
async function studio() {
  const workspace = await BucketWorkspace.connect(connection), room = await workspace.request('/rooms', { method: 'POST', body: { name: 'Bucket studio' } });
  return { workspace, room: room.id as string };
}
function insert(key: string, value: unknown) { records.set(key, { value, etag: String(++revision) }); }
function source(room: string, participant: string, id: string) {
  return { id, room, participant, take: 1, kind: 'av', mime: 'video/webm', sample_rate: null, started: 1, stopped: 2, expected: 1, status: 'complete', interrupted: 0, chunks: [{ recording: id, seq: 0, size: 2, checksum: 'a'.repeat(64), uploaded: 1, object_key: 'another-studio/private', upload_key: 'another-studio/private' }] };
}
test('guest source paths are derived from their storage location, never supplied manifest keys', async () => {
  const { workspace, room } = await studio(), participant = crypto.randomUUID(), id = crypto.randomUUID();
  insert(`${workspace.roomRoot(room)}sources/${participant}/${id}/manifest.json`, source(room, participant, id));
  const state = await workspace.request(`/rooms/${room}`);
  expect(state.recordings[0].chunks[0].object_key).toBe(`${workspace.roomRoot(room)}sources/${participant}/${id}/chunks/0-${'a'.repeat(64)}`);
});
test('guest manifests cannot impersonate another participant or inject recording IDs into the UI', async () => {
  const { workspace, room } = await studio(), participant = crypto.randomUUID(), id = crypto.randomUUID();
  const key = `${workspace.roomRoot(room)}sources/${participant}/${id}/manifest.json`;
  insert(key, { ...source(room, participant, id), participant: crypto.randomUUID() });
  await expect(workspace.request(`/rooms/${room}`)).rejects.toThrow('storage location');
  insert(key, { ...source(room, participant, id), id: '\" onmouseover=alert(1)' });
  await expect(workspace.request(`/rooms/${room}`)).rejects.toThrow('Invalid source');
});
test('guest profiles cannot impersonate a participant with another storage path', async () => {
  const { workspace, room } = await studio(), participant = crypto.randomUUID();
  insert(`${workspace.roomRoot(room)}public/participants/${participant}/profile.json`, { id: crypto.randomUUID(), room, name: 'Forged host', token_hash: '', is_host: 1, heartbeat: Date.now(), ready: 1, recording_take: null, detail: '{}' });
  await expect(workspace.request(`/rooms/${room}`)).rejects.toThrow('Invalid participant');
});
test('guest-controlled nested control files never become workspace catalog entries', async () => {
  const { workspace, room } = await studio();
  insert(`${workspace.roomRoot(room)}public/participants/${crypto.randomUUID()}/nested/public/control.json`, { id: '\" onmouseover=alert(1)', name: 'Forged studio' });
  expect((await workspace.request('/rooms')).map((r: any) => r.id)).toEqual([room]);
});
test('bucket recording recovery fails closed without the matching memory session', async () => {
  const { workspace, room } = await studio();
  setBucketSession(workspace); expect(bucketSession()).toBe(workspace); setBucketSession();
  await expect(api(`/rooms/${room}`, { identity: { workspace: workspace.id, room, participantId: crypto.randomUUID(), token: 'bucket-session', isHost: true, name: 'Host', roomName: 'Studio' } })).rejects.toThrow('Reconnect');
});
test('guest delegation grants only explicit paths/actions and does not embed the parent secret', async () => {
  const prefix = 'test/_studio/v1/rooms/room/sources/guest/';
  const keys = await delegate(connection, [prefix], ['GetObject', 'PutObject'], Date.now() + 900000);
  const jwt = atob(keys.sessionToken!).slice(4);
  const { payload } = await jwtVerify(jwt, new TextEncoder().encode(connection.secretAccessKey), { algorithms: ['HS256'], audience: `${connection.accountId}.r2.cloudflarestorage.com`, issuer: connection.accessKeyId });
  expect(payload.paths).toEqual({ prefixPaths: [prefix], objectPaths: [] });
  expect(payload.actions).toEqual(['GetObject', 'PutObject']);
  expect(payload.scope).toBeUndefined();
  expect(JSON.stringify(keys)).not.toContain(connection.secretAccessKey);
});
