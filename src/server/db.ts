import { Database } from 'bun:sqlite';
import { dataDir } from './config';
export const db = new Database(`${dataDir}/studio.sqlite`, { create: true });
db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS admins (token TEXT PRIMARY KEY, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS rooms (id TEXT PRIMARY KEY, name TEXT NOT NULL, host_hash TEXT NOT NULL, guest_hash TEXT NOT NULL, created INTEGER NOT NULL, take INTEGER NOT NULL DEFAULT 0, recording INTEGER NOT NULL DEFAULT 0, started INTEGER);
CREATE TABLE IF NOT EXISTS participants (id TEXT PRIMARY KEY, room TEXT NOT NULL REFERENCES rooms(id), name TEXT NOT NULL, token_hash TEXT NOT NULL, is_host INTEGER NOT NULL, heartbeat INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS recordings (id TEXT PRIMARY KEY, room TEXT NOT NULL REFERENCES rooms(id), participant TEXT NOT NULL REFERENCES participants(id), take INTEGER NOT NULL, kind TEXT NOT NULL, mime TEXT NOT NULL, sample_rate INTEGER, started REAL NOT NULL, stopped REAL, expected INTEGER, status TEXT NOT NULL DEFAULT 'recording', interrupted INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS takes (room TEXT NOT NULL REFERENCES rooms(id), take INTEGER NOT NULL, started INTEGER NOT NULL, stopped INTEGER, PRIMARY KEY(room,take));
CREATE TABLE IF NOT EXISTS chunks (recording TEXT NOT NULL REFERENCES recordings(id), seq INTEGER NOT NULL, size INTEGER NOT NULL, checksum TEXT NOT NULL, object_key TEXT NOT NULL, uploaded INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(recording, seq));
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
  db.run('UPDATE recordings SET status=? WHERE id=?', [complete ? 'complete' : 'uploading', id]);
}
