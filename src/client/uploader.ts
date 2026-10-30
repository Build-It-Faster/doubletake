import { localDB, updateRecording, type LocalRecording } from './local';
import { api, roomPath } from './api';
export class Uploader {
  private running = false;
  private stopped = false;
  private timer?: ReturnType<typeof setTimeout>;
  private backoff = 2000;
  private useProxy = false;
  constructor(private changed: (message?: string) => void) {}
  get transport() { return this.useProxy ? 'Server relay' : 'Direct to bucket'; }
  start() { this.stopped = false; void this.tick(); }
  stop() { this.stopped = true; clearTimeout(this.timer); }
  async tick() {
    if (this.running || this.stopped) return;
    clearTimeout(this.timer);
    this.running = true;
    try {
      const db = await localDB;
      let firstError: unknown;
      for (const rec of await db.getAll('recordings')) {
        if (rec.synced || !rec.expected) continue;
        try { await this.uploadRecording(rec); } catch (error) { firstError ??= error; }
      }
      if (firstError) throw firstError;
      this.backoff = 2000;
      this.changed();
    } catch (error) {
      this.changed(`Upload paused; retrying automatically. ${error instanceof Error ? error.message : ''}`);
      this.backoff = Math.min(30000, this.backoff * 2);
    } finally {
      this.running = false;
      if (!this.stopped) this.timer = setTimeout(() => void this.tick(), this.backoff);
    }
  }
  private async uploadRecording(rec: LocalRecording) {
    const base = `${roomPath(rec.identity)}/recordings`;
    const opts = { method: 'POST', identity: rec.identity };
    await api(base, { ...opts, body: { id: rec.id, take: rec.take, kind: rec.kind, mime: rec.mime, sampleRate: rec.sampleRate, started: rec.started } });
    const db = await localDB;
    // Read blobs one at a time; a multi-hour take must not be loaded into memory.
    const keys = await db.getAllKeysFromIndex('chunks', 'recording', rec.id);
    for (const key of keys) {
      const chunk = await db.get('chunks', key);
      if (!chunk || chunk.uploaded) continue;
      const bytes = await chunk.blob.arrayBuffer();
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      const checksum = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
      const signed = await api(`${base}/${rec.id}/chunks`, { ...opts, body: { seq: chunk.seq, size: chunk.blob.size, checksum } });
      if (!signed.uploaded) {
        if (!this.useProxy) {
          try {
            const response = await fetch(signed.url, { method: 'PUT', headers: signed.headers, body: chunk.blob, signal: AbortSignal.timeout(120000) });
            if (!response.ok) throw new Error(`Bucket upload failed (${response.status}). Check storage credentials.`);
          } catch (error) {
            if (!(error instanceof TypeError) || !navigator.onLine) throw error;
            this.useProxy = true;
            this.changed('Direct upload unavailable (CORS/network). Using the authenticated server relay.');
          }
        }
        if (this.useProxy) {
          const response = await fetch(`/api${base}/${rec.id}/chunks/${chunk.seq}/proxy`, {
            method: 'POST', headers: { Authorization: `Bearer ${rec.identity.token}`, 'X-Participant-Id': rec.identity.participantId, 'Content-Type': 'application/octet-stream' },
            body: chunk.blob, signal: AbortSignal.timeout(120000),
          });
          if (!response.ok) throw new Error(`Upload relay failed (${response.status}).`);
        }
        await api(`${base}/${rec.id}/chunks/${chunk.seq}/confirm`, { ...opts, body: {} });
      }
      // Serialize with recorder writes; never overwrite its expected-count updates.
      const tx = db.transaction(['chunks', 'recordings'], 'readwrite');
      const current = await tx.objectStore('chunks').get(key);
      if (current && !current.uploaded) {
        await tx.objectStore('chunks').put({ ...current, uploaded: true });
        const recording = (await tx.objectStore('recordings').get(rec.id))!;
        await tx.objectStore('recordings').put({ ...recording, uploadedBytes: recording.uploadedBytes + current.blob.size });
      }
      await tx.done;
      this.changed();
    }
    const latest = (await db.get('recordings', rec.id))!;
    if (latest.stopped !== null && latest.expected > 0) {
      const remaining = await db.getAllFromIndex('chunks', 'recording', rec.id);
      if (remaining.every(c => c.uploaded) && remaining.length === latest.expected) {
        await api(`${base}/${rec.id}/finish`, { ...opts, body: { expected: latest.expected, stopped: latest.stopped, interrupted: latest.interrupted } });
        await updateRecording(rec.id, { synced: true });
      }
    }
  }
}
