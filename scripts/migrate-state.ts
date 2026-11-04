import { Database } from 'bun:sqlite';
import { resolve } from 'node:path';
import { dataDir } from '../src/server/config';
import { state, roomPath, participantPath, recordingPath, chunkPath, type RoomRow, type ParticipantRow, type RecordingRow, type ChunkRow } from '../src/server/state';
import { objectKey, publishObject } from '../src/server/storage';

// Offline, additive import. Copy the old bucket prefix to the target bucket first if changing providers.
const source = new Database(resolve(process.argv[2] || `${dataDir}/studio.sqlite`), { readonly: true });
if ((source.query('PRAGMA quick_check').get() as any)?.quick_check !== 'ok') throw new Error('Legacy database integrity check failed');
async function save(path: string, value: unknown) {
  const previous = await state.get(path);
  if (previous !== null) {
    if (JSON.stringify(previous) !== JSON.stringify(value)) throw new Error(`Existing bucket state differs at ${path}; import refused`);
  } else await state.put(path, value);
}
const rooms = source.query<any, []>('SELECT * FROM rooms').all();
for (const old of rooms) {
  const settings = source.query<any, [string]>('SELECT closed,invite_expires FROM room_settings WHERE room=?').get(old.id) || { closed: 0, invite_expires: 0 };
  const takes = source.query<any, [string]>('SELECT take,started,stopped FROM takes WHERE room=? ORDER BY take').all(old.id);
  for (const p of source.query<any, [string]>('SELECT id,room,name,token_hash,is_host FROM participants WHERE room=?').all(old.id)) {
    await save(participantPath(old.id, p.id), p satisfies ParticipantRow);
    const call = source.query<any, [string]>('SELECT external_id,token,expires FROM call_participants WHERE participant=?').get(p.id);
    if (call) await save(`call-participants/${p.id}`, call);
  }
  const meeting = source.query<any, [string]>("SELECT external_id FROM call_meetings WHERE room=? AND provider='realtimekit'").get(old.id);
  if (meeting) await save(`meetings/${old.id}`, meeting);
  for (const rec of source.query<RecordingRow, [string]>('SELECT * FROM recordings WHERE room=?').all(old.id)) {
    for (const chunk of source.query<ChunkRow, [string]>('SELECT * FROM chunks WHERE recording=? ORDER BY seq').all(rec.id)) {
      const target = await objectKey(rec.room, rec.participant, rec.take, rec.id, chunk.seq, chunk.checksum);
      const uploadKey = await objectKey(rec.room, rec.participant, rec.take, rec.id, chunk.seq, chunk.checksum, true);
      const path = chunkPath(rec.room, rec.id, chunk.seq);
      if (!await state.get(path) && chunk.uploaded && !await publishObject(chunk.object_key, target, chunk.size, chunk.checksum)) throw new Error('Legacy media is missing or differs from its manifest');
      await save(path, { ...chunk, object_key: target, upload_key: uploadKey });
    }
    await save(recordingPath(rec.room, rec.id), rec);
  }
  // Publish the room only after every dependent record and accepted original is durable.
  await save(roomPath(old.id), { ...old, ...settings, takes } satisfies RoomRow);
  console.log(`Imported studio ${old.id}`);
}
await state.put('legacy-migration', { version: 1, rooms: rooms.length });
source.close();
console.log('Import complete. Legacy SQLite and original bucket objects were left intact. Sign in again; download tickets and remux jobs are regenerated.');
