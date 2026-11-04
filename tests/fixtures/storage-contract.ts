import { strict as assert } from 'node:assert';
import { getJSON, putJSON, removeJSON, listJSON, objectKey, signPut, publishObject, readObject } from '../../src/server/storage';
import { BucketState } from '../../src/server/state';

const first = await putJSON('contract/a', { counter: 1 }, null);
assert.equal((await getJSON<any>('contract/a'))?.value.counter, 1);
await assert.rejects(putJSON('contract/a', { counter: 9 }, null));
const second = await putJSON('contract/a', { counter: 2 }, first);
await assert.rejects(putJSON('contract/a', { counter: 9 }, first));
assert.notEqual(first, second);
for (const name of ['b', 'c', 'd', 'e']) await putJSON(`contract/${name}`, { name }, null);
assert.equal((await listJSON('contract/')).length, 5); // Endpoint returns two results per page.
const a = new BucketState(), b = new BucketState();
await a.get('contract/a'); await b.get('contract/a');
await a.put('contract/a', { counter: 3 });
await assert.rejects(b.put('contract/a', { counter: 4 }));
assert.equal((await b.get<any>('contract/a')).counter, 3);
const bytes = new Uint8Array([1, 2, 3, 4]);
const checksum = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
const staging = await objectKey('room', 'participant', 1, 'recording', 0, checksum, true);
const target = await objectKey('room', 'participant', 1, 'recording', 0, checksum);
const url = await signPut(staging, bytes.length, checksum);
assert.match(new URL(url).pathname, /\/uploads\/room\/participant\/recording\//);
const headers = new URL(url).searchParams.get('X-Amz-SignedHeaders')!;
assert(headers.includes('content-type')); assert(headers.includes('content-length')); assert(headers.includes('x-amz-meta-sha256'));
assert.equal((await fetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', 'x-amz-meta-sha256': checksum }, body: bytes })).status, 200);
assert.equal(await publishObject(staging, target, 99, checksum), false);
assert.equal(await publishObject(staging, target, bytes.length, checksum), true);
await fetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', 'x-amz-meta-sha256': checksum }, body: new Uint8Array([9, 9, 9, 9]) });
assert.deepEqual(new Uint8Array(await new Response(await readObject(target)).arrayBuffer()), bytes);
assert.equal(await publishObject('missing', target, bytes.length, checksum), false);
await removeJSON('contract/a'); assert.equal(await getJSON('contract/a'), null);
// Import a stopped legacy studio and its media; reruns must be safe.
const { Database } = await import('bun:sqlite');
const { mkdtemp, rm } = await import('node:fs/promises');
const { tmpdir } = await import('node:os');
const folder = await mkdtemp(`${tmpdir()}/doubletake-import-`), database = `${folder}/legacy.sqlite`;
try {
  const db = new Database(database);
  db.exec(`
    CREATE TABLE rooms (id TEXT, name TEXT, host_hash TEXT, guest_hash TEXT, created INTEGER, take INTEGER, recording INTEGER, started INTEGER);
    CREATE TABLE room_settings (room TEXT, closed INTEGER, invite_expires INTEGER);
    CREATE TABLE takes (room TEXT, take INTEGER, started INTEGER, stopped INTEGER);
    CREATE TABLE participants (id TEXT, room TEXT, name TEXT, token_hash TEXT, is_host INTEGER);
    CREATE TABLE recordings (id TEXT, room TEXT, participant TEXT, take INTEGER, kind TEXT, mime TEXT, sample_rate INTEGER, started REAL, stopped REAL, expected INTEGER, status TEXT, interrupted INTEGER);
    CREATE TABLE chunks (recording TEXT, seq INTEGER, size INTEGER, checksum TEXT, object_key TEXT, uploaded INTEGER);
    CREATE TABLE call_meetings (room TEXT, provider TEXT, external_id TEXT);
    CREATE TABLE call_participants (participant TEXT, external_id TEXT, token TEXT, expires INTEGER);
    INSERT INTO rooms VALUES('legacy-room','Legacy','host-hash','guest-hash',1,1,0,10);
    INSERT INTO room_settings VALUES('legacy-room',0,999);
    INSERT INTO takes VALUES('legacy-room',1,10,20);
    INSERT INTO participants VALUES('legacy-person','legacy-room','Person','person-hash',1);
    INSERT INTO recordings VALUES('legacy-recording','legacy-room','legacy-person',1,'av','video/webm',NULL,10,20,1,'complete',0);
  `);
  // Use the accepted test object as the old source in the same target bucket.
  db.run('INSERT INTO chunks VALUES(?,0,4,?,?,1)', ['legacy-recording', checksum, target]);
  db.close();
  async function migrate() {
    const proc = Bun.spawn([process.execPath, 'scripts/migrate-state.ts', database], { stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    assert.equal(code, 0, stderr); assert(stdout.includes('Import complete'));
  }
  await migrate(); await migrate();
  assert.equal((await getJSON<any>('rooms/legacy-room'))!.value.takes[0].stopped, 20);
  assert.equal((await getJSON<any>('participants/legacy-room/legacy-person'))!.value.token_hash, 'person-hash');
  const chunk = (await new BucketState().get<any>('chunks/legacy-room/legacy-recording/00000000'))!;
  assert.equal(chunk.uploaded, 1); assert.notEqual(chunk.object_key, target);
  assert.deepEqual(new Uint8Array(await new Response(await readObject(chunk.object_key)).arrayBuffer()), bytes);
} finally { await rm(folder, { recursive: true, force: true }); }
console.log('Storage protocol passed');
