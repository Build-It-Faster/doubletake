import { mkdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { db, type ChunkRow, type RecordingRow } from './db';
import { dataDir } from './config';
import { readObject } from './storage';

import { wavHeader } from './wav';
export function recordingStream(recording: RecordingRow, chunks: ChunkRow[], range?: { start: number; end: number }) {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const pcmBytes = chunks.reduce((n, chunk) => n + chunk.size, 0);
  const header = recording.kind === 'pcm' ? wavHeader(pcmBytes, recording.sample_rate!) : undefined;
  const start = range?.start ?? 0, end = range?.end ?? pcmBytes + (header?.length || 0) - 1;
  let position = header?.length || 0;
  const selected = chunks.flatMap(chunk => {
    const offset = position; position += chunk.size;
    return position > start && offset <= end ? [{ key: chunk.object_key, start: Math.max(0, start - offset), end: Math.min(chunk.size - 1, end - offset), size: chunk.size }] : [];
  });
  let index = 0, sentHeader = !header || start >= header.length;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (!sentHeader) {
          sentHeader = true;
          controller.enqueue(header!.slice(start, Math.min(header!.length, end + 1)));
          return;
        }
        while (true) {
          if (!reader) {
            if (index === selected.length) { controller.close(); return; }
            const chunk = selected[index++];
            reader = (await readObject(chunk.key, chunk.start === 0 && chunk.end === chunk.size - 1 ? undefined : { start: chunk.start, end: chunk.end })).getReader();
          }
          const next = await reader.read();
          if (next.done) { reader.releaseLock(); reader = undefined; }
          else { controller.enqueue(next.value); return; }
        }
      } catch { controller.error(new Error('Storage playback/download failed. Retry the recording.')); }
    },
    async cancel() { await reader?.cancel(); },
  });
}

type Job = { id: string; recording: string; room: string; status: string; path: string | null; error: string | null };
db.exec('CREATE TABLE IF NOT EXISTS exports (id TEXT PRIMARY KEY, recording TEXT NOT NULL, room TEXT NOT NULL, status TEXT NOT NULL, path TEXT, error TEXT)');
db.run("UPDATE exports SET status='failed', error='Server restarted; retry export.' WHERE status IN ('queued','processing')");
let queue = Promise.resolve();
export function exportJob(recording: RecordingRow) {
  const existing = db.query<Job, [string]>("SELECT * FROM exports WHERE recording=? AND status IN ('queued','processing','complete') ORDER BY rowid DESC LIMIT 1").get(recording.id);
  if (existing) return existing;
  const id = crypto.randomUUID();
  db.run('INSERT INTO exports(id,recording,room,status) VALUES(?,?,?,?)', [id, recording.id, recording.room, 'queued']);
  queue = queue.then(async () => {
    const folder = resolve(dataDir, 'exports', id);
    const input = join(folder, 'input.webm');
    try {
      db.run("UPDATE exports SET status='processing' WHERE id=?", [id]);
      await mkdir(folder, { recursive: true, mode: 0o700 });
      const chunks = db.query<ChunkRow, [string]>('SELECT * FROM chunks WHERE recording=? ORDER BY seq').all(recording.id);
      const reader = recordingStream(recording, chunks).getReader();
      const writer = Bun.file(input).writer();
      try {
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          writer.write(next.value);
          await writer.flush();
        }
      } finally {
        await reader.cancel();
        await writer.end();
      }
      const output = join(folder, 'recording.mkv');
      const proc = Bun.spawn([process.env.FFMPEG_BIN || 'ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', '-i', input, '-map', '0', '-c', 'copy', output], { stdout: 'ignore', stderr: 'pipe' });
      // Consume stderr while the child runs to avoid blocking on a full pipe.
      const errorOutput = new Response(proc.stderr).text();
      const code = await proc.exited;
      await errorOutput;
      if (code !== 0) throw new Error('FFmpeg could not finalize this recording. The original download remains available.');
      db.run("UPDATE exports SET status='complete', path=? WHERE id=?", [output, id]);
    } catch (error) {
      const message = error instanceof Error && error.message.includes('FFmpeg could not') ? error.message : 'Export failed. Ensure FFmpeg is installed and storage is reachable.';
      db.run("UPDATE exports SET status='failed', error=? WHERE id=?", [message, id]);
    } finally { await rm(input, { force: true }); }
  }).catch(() => {});
  return getJob(id)!;
}
export function getJob(id: string) { return db.query<Job, [string]>('SELECT * FROM exports WHERE id=?').get(id); }
