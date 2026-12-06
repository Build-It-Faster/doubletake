import { openDB, type DBSchema } from 'idb';
export const localWorkspace = 'local-device';
export async function availableRecordingBytes() {
  const { quota, usage } = await navigator.storage.estimate();
  return quota === undefined ? undefined : Math.max(0, quota - (usage ?? 0));
}
export type Identity = { workspace?: string; room: string; participantId: string; token: string; isHost: boolean; name: string; roomName: string };
export type LocalRecording = { id: string; room: string; identity: Identity; take: number; kind: 'av' | 'pcm'; mime: string; sampleRate?: number; started: number; stopped: number | null; expected: number; interrupted: boolean; synced: boolean; bytes: number; uploadedBytes: number; clockOffset: number; lastWritten: number };
export type LocalChunk = { recording: string; seq: number; blob: Blob; uploaded: boolean };
interface LocalDB extends DBSchema {
  identities: { key: string; value: Identity };
  recordings: { key: string; value: LocalRecording };
  chunks: { key: [string, number]; value: LocalChunk; indexes: { recording: string } };
}
export const localDB = openDB<LocalDB>('doubletake-v1', 1, { upgrade(db) {
  db.createObjectStore('identities', { keyPath: 'room' });
  db.createObjectStore('recordings', { keyPath: 'id' });
  db.createObjectStore('chunks', { keyPath: ['recording', 'seq'] }).createIndex('recording', 'recording');
} });
export async function saveChunk(id: string, blob: Blob) {
  if (!blob.size) return;
  const db = await localDB;
  // Split large browser blobs into transport chunks without changing the encoded byte stream.
  for (let offset = 0; offset < blob.size; offset += 8 * 1024 * 1024) {
    const part = blob.slice(offset, offset + 8 * 1024 * 1024);
    const tx = db.transaction(['recordings', 'chunks'], 'readwrite');
    const recording = (await tx.objectStore('recordings').get(id))!;
    await tx.objectStore('chunks').put({ recording: id, seq: recording.expected, blob: part, uploaded: false });
    recording.expected++;
    recording.bytes += part.size;
    recording.lastWritten = performance.timeOrigin + performance.now() + recording.clockOffset;
    await tx.objectStore('recordings').put(recording);
    await tx.done;
  }
}
export async function updateRecording(id: string, changes: Partial<LocalRecording>) {
  const db = await localDB;
  const tx = db.transaction('recordings', 'readwrite');
  const recording = await tx.store.get(id);
  if (recording) await tx.store.put({ ...recording, ...changes });
  await tx.done;
}
export async function recoverInterrupted(active: Set<string>) {
  const db = await localDB;
  for (const rec of await db.getAll('recordings')) {
    if (rec.stopped === null && !active.has(rec.id)) {
      await updateRecording(rec.id, { stopped: Math.max(rec.started, rec.lastWritten), interrupted: true });
    }
  }
}
export async function forgetRecording(id: string) {
  const db = await localDB;
  const tx = db.transaction(['chunks', 'recordings'], 'readwrite');
  for (const key of await tx.objectStore('chunks').index('recording').getAllKeys(id)) await tx.objectStore('chunks').delete(key);
  await tx.objectStore('recordings').delete(id);
  await tx.done;
}
