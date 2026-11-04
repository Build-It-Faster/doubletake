import { runtime } from './runtime';
import { getJSON, putJSON, removeJSON, listJSON } from './storage';

export type Take = { take: number; started: number; stopped: number | null };
export type RoomRow = { owner_id?: string; id: string; name: string; host_hash: string; guest_hash: string; created: number; take: number; recording: number; started: number | null; closed: number; invite_expires: number; takes: Take[] };
export type ParticipantRow = { id: string; room: string; name: string; token_hash: string; is_host: number };
export type RecordingRow = { id: string; room: string; participant: string; take: number; kind: string; mime: string; sample_rate: number | null; started: number; stopped: number | null; expected: number | null; status: string; interrupted: number };
export type ChunkRow = { recording: string; seq: number; size: number; checksum: string; object_key: string; upload_key: string; uploaded: number };
export type Presence = { heartbeat: number; ready: number; recording_take: number | null; detail: string };

// One backend owns a bucket prefix. These caches are disposable, never the durable authority.
// Return copies: a failed bucket write must not leak uncommitted changes into reads.
export class BucketState {
  constructor(private freshPrefixes: readonly string[] = []) {}
  private records = new Map<string, unknown>();
  private versions = new Map<string, string>();
  private loading = new Map<string, Promise<unknown>>();
  private listings = new Map<string, Set<string>>();
  async get<T>(path: string): Promise<T | null> {
    const chunk = chunkLocation(path);
    if (chunk) return (await this.get<{ rows: Record<string, T> }>(chunk.page))?.rows[chunk.seq] ?? null;
    const fresh = this.freshPrefixes.some(prefix => path.startsWith(prefix));
    if (!fresh && this.records.has(path)) return structuredClone(this.records.get(path)) as T;
    let pending = this.loading.get(path);
    if (!pending) {
      pending = (async () => {
        const record = await getJSON<T>(path);
        if (record !== null) {
          this.records.set(path, structuredClone(record.value));
          this.versions.set(path, record.etag);
        } else {
          this.records.delete(path);
          this.versions.delete(path);
        }
        return record?.value ?? null;
      })();
      this.loading.set(path, pending);
    }
    try { return structuredClone(await pending) as T | null; }
    finally { if (this.loading.get(path) === pending) this.loading.delete(path); }
  }
  async put<T>(path: string, value: T): Promise<void> {
    const chunk = chunkLocation(path);
    if (chunk) {
      const page = await this.get<{ rows: Record<string, T> }>(chunk.page);
      return this.put(chunk.page, { rows: { ...page?.rows, [chunk.seq]: value } });
    }
    if (!this.records.has(path)) await this.get(path);
    try {
      const etag = await putJSON(path, value, this.versions.get(path) ?? null);
      this.versions.set(path, etag);
    } catch (error) {
      // Also discard on ambiguous network failures: the write might have committed.
      this.records.delete(path);
      this.versions.delete(path);
      this.listings.clear();
      throw error;
    }
    this.records.set(path, structuredClone(value));
    for (const [prefix, keys] of this.listings) if (path.startsWith(prefix)) keys.add(path);
  }
  async remove(path: string) {
    await this.get(path);
    try { await removeJSON(path); }
    finally {
      this.records.delete(path);
      this.versions.delete(path);
      this.listings.clear();
    }
  }
  async list<T>(prefix: string): Promise<T[]> {
    if (/^chunks\/[^/]+\/[^/]+\/$/.test(prefix)) {
      const pages = await this.list<{ rows: Record<string, T> }>(prefix.replace(/^chunks\//, 'chunk-pages/'));
      return pages.flatMap(page => Object.values(page.rows));
    }
    if (!this.listings.has(prefix)) {
      const keys = new Set(await listJSON(prefix));
      for (const path of this.records.keys()) if (path.startsWith(prefix)) keys.add(path);
      this.listings.set(prefix, keys);
    }
    const values: T[] = [];
    // Bound network concurrency during cold reconstruction.
    const keys = [...this.listings.get(prefix)!];
    for (let i = 0; i < keys.length; i += 16) {
      const batch = await Promise.all(keys.slice(i, i + 16).map(key => this.get<T>(key)));
      for (const value of batch) if (value !== null) values.push(value);
    }
    return values;
  }
}
const CHUNKS_PER_PAGE = 512;
function chunkLocation(path: string) {
  const match = path.match(/^chunks\/([^/]+)\/([^/]+)\/(\d{8})$/);
  if (!match) return null;
  const seq = Number(match[3]);
  return { seq: String(seq), page: `chunk-pages/${match[1]}/${match[2]}/${String(Math.floor(seq / CHUNKS_PER_PAGE)).padStart(8, '0')}` };
}
const localState = new BucketState();
export const state = new Proxy(localState, { get(target, key: keyof BucketState) {
  const selected = runtime()?.state || target;
  return selected[key].bind(selected);
} });
const locks = new Map<string, Promise<unknown>>();
export async function exclusive<T>(key: string, action: () => Promise<T>): Promise<T> {
  const activeLocks = runtime()?.locks || locks;
  while (activeLocks.has(key)) await activeLocks.get(key)!.catch(() => {});
  const task = action(); activeLocks.set(key, task);
  try { return await task; } finally { if (activeLocks.get(key) === task) activeLocks.delete(key); }
}
const presence = new Map<string, Presence>();
export function participantPresence(id: string): Presence {
  return (runtime()?.presence || presence).get(id) || { heartbeat: 0, ready: 0, recording_take: null, detail: '{}' };
}
export function reportPresence(id: string, value: Presence) { (runtime()?.presence || presence).set(id, value); }
export const roomPath = (room: string) => `rooms/${room}`;
export const participantPath = (room: string, id: string) => `participants/${room}/${id}`;
export const recordingPath = (room: string, id: string) => `recordings/${room}/${id}`;
export const chunkPath = (room: string, recording: string, seq: number) => `chunks/${room}/${recording}/${String(seq).padStart(8, '0')}`;
export const roomRecordings = (room: string) => state.list<RecordingRow>(`recordings/${room}/`);
export const roomParticipants = (room: string) => state.list<ParticipantRow>(`participants/${room}/`);
export async function recordingChunks(room: string, recording: string) {
  return (await state.list<ChunkRow>(`chunks/${room}/${recording}/`)).sort((a, b) => a.seq - b.seq);
}
export async function refreshStatus(rec: RecordingRow) {
  if (rec.expected === null) return rec;
  const chunks = await recordingChunks(rec.room, rec.id);
  const complete = chunks.length === rec.expected && chunks.every((c, i) => c.seq === i && c.uploaded);
  const status = rec.expected === 0 ? 'empty' : complete ? 'complete' : 'uploading';
  // Completion is derived from durable receipts, so a crash between receipt and finalization is safe.
  return { ...rec, status };
}
