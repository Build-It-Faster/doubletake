import { chmodSync, existsSync } from 'node:fs';
import { Database } from 'bun:sqlite';
import { dataDir } from './config';
export const db = new Database(`${dataDir}/studio.sqlite`, { create: true });
for (const suffix of ['', '-wal', '-shm']) { const path = `${dataDir}/studio.sqlite${suffix}`; if (existsSync(path)) chmodSync(path, 0o600); }
db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS admins (token TEXT PRIMARY KEY, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS rooms (id TEXT PRIMARY KEY, name TEXT NOT NULL, host_hash TEXT NOT NULL, guest_hash TEXT NOT NULL, created INTEGER NOT NULL, take INTEGER NOT NULL DEFAULT 0, recording INTEGER NOT NULL DEFAULT 0, started INTEGER);
CREATE TABLE IF NOT EXISTS participants (id TEXT PRIMARY KEY, room TEXT NOT NULL REFERENCES rooms(id), name TEXT NOT NULL, token_hash TEXT NOT NULL, is_host INTEGER NOT NULL, heartbeat INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS recordings (id TEXT PRIMARY KEY, room TEXT NOT NULL REFERENCES rooms(id), participant TEXT NOT NULL REFERENCES participants(id), take INTEGER NOT NULL, kind TEXT NOT NULL, mime TEXT NOT NULL, sample_rate INTEGER, started REAL NOT NULL, stopped REAL, expected INTEGER, status TEXT NOT NULL DEFAULT 'recording', interrupted INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS takes (room TEXT NOT NULL REFERENCES rooms(id), take INTEGER NOT NULL, started INTEGER NOT NULL, stopped INTEGER, PRIMARY KEY(room,take));
CREATE TABLE IF NOT EXISTS chunks (recording TEXT NOT NULL REFERENCES recordings(id), seq INTEGER NOT NULL, size INTEGER NOT NULL, checksum TEXT NOT NULL, object_key TEXT NOT NULL, uploaded INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(recording, seq));
`);
// Additive schema: existing POC studios and recovery credentials remain usable.
db.exec(`
CREATE TABLE IF NOT EXISTS oauth_states (state TEXT PRIMARY KEY, nonce TEXT NOT NULL, verifier TEXT NOT NULL, browser TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS room_settings (room TEXT PRIMARY KEY REFERENCES rooms(id), closed INTEGER NOT NULL DEFAULT 0, invite_expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS participant_state (participant TEXT PRIMARY KEY REFERENCES participants(id), ready INTEGER NOT NULL DEFAULT 0, recording_take INTEGER, detail TEXT NOT NULL DEFAULT '{}');
CREATE TABLE IF NOT EXISTS call_meetings (room TEXT NOT NULL REFERENCES rooms(id), provider TEXT NOT NULL, external_id TEXT NOT NULL, PRIMARY KEY(room,provider));
CREATE TABLE IF NOT EXISTS call_participants (participant TEXT PRIMARY KEY REFERENCES participants(id), external_id TEXT NOT NULL, token TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS recordings_room ON recordings(room);
CREATE INDEX IF NOT EXISTS participants_room ON participants(room);
PRAGMA user_version=2;
`);
export type RoomRow = { id: string; name: string; host_hash: string; guest_hash: string; created: number; take: number; recording: number; started: number | null };
export type ParticipantRow = { id: string; room: string; name: string; token_hash: string; is_host: number; heartbeat: number };
export type RecordingRow = { id: string; room: string; participant: string; take: number; kind: string; mime: string; sample_rate: number | null; started: number; stopped: number | null; expected: number | null; status: string; interrupted: number };
export type ChunkRow = { recording: string; seq: number; size: number; checksum: string; object_key: string; uploaded: number };
export function refreshStatus(id: string) {
  const rec = db.query<RecordingRow, [string]>('SELECT * FROM recordings WHERE id=?').get(id);
  if (!rec || rec.expected === null) return;
  const chunks = db.query<ChunkRow, [string]>('SELECT * FROM chunks WHERE recording=? ORDER BY seq').all(id);
  const complete = chunks.length === rec.expected && chunks.every((c, i) => c.seq === i && c.uploaded);
  db.run('UPDATE recordings SET status=? WHERE id=?', [rec.expected === 0 ? 'empty' : complete ? 'complete' : 'uploading', id]);
}
