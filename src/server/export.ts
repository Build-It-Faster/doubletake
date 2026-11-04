import { mkdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { recordingChunks, type ChunkRow, type RecordingRow } from './state';
import { dataDir } from './config';
import { readObject } from './storage';
import { runtime, withRuntime } from './runtime';

import { wavHeader } from './wav';
export function recordingStream(recording: RecordingRow, chunks: ChunkRow[], range?: { start: number; end: number }) {
  // Downstream pulls can run after the request's async context has returned.
  const requestRuntime = runtime();
  let reader: Pick<ReadableStreamDefaultReader<Uint8Array>, 'read' | 'cancel' | 'releaseLock'> | undefined;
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
            const read = () => readObject(chunk.key, chunk.start === 0 && chunk.end === chunk.size - 1 ? undefined : { start: chunk.start, end: chunk.end });
            reader = (await (requestRuntime ? withRuntime(requestRuntime, read) : read())).getReader();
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
const jobs = new Map<string, Job>();
let queue = Promise.resolve();
export function exportJob(recording: RecordingRow) {
  const existing = [...jobs.values()].reverse().find(job => job.room === recording.room && job.recording === recording.id && ['queued', 'processing', 'complete'].includes(job.status));
  if (existing) return existing;
  const id = crypto.randomUUID();
  const job: Job = { id, recording: recording.id, room: recording.room, status: 'queued', path: null, error: null };
  jobs.set(id, job);
  queue = queue.then(async () => {
    const folder = resolve(dataDir, 'exports', id);
    const input = join(folder, 'input.webm');
    try {
      job.status = 'processing';
      await mkdir(folder, { recursive: true, mode: 0o700 });
      const chunks = await recordingChunks(recording.room, recording.id);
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
      job.status = 'complete'; job.path = output;
    } catch (error) {
      const message = error instanceof Error && error.message.includes('FFmpeg could not') ? error.message : 'Export failed. Ensure FFmpeg is installed and storage is reachable.';
      job.status = 'failed'; job.error = message;
    } finally { await rm(input, { force: true }); }
  }).catch(() => {});
  return getJob(id)!;
}
export function getJob(id: string) { return jobs.get(id); }
