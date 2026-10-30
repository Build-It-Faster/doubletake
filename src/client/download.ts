import { localDB, type LocalRecording } from './local';

type SaveWindow = Window & {
  showSaveFilePicker?: (options: { suggestedName: string }) => Promise<{ createWritable(): Promise<{ write(data: Blob | ArrayBuffer): Promise<void>; close(): Promise<void>; abort(): Promise<void> }> }>;
};
function wavHeader(bytes: number, sampleRate: number) {
  if (bytes > 0xffffffff - 36) throw new Error('WAV exceeds 4 GiB; export a shorter take.');
  const header = new ArrayBuffer(44), view = new DataView(header);
  const str = (start: number, value: string) => [...value].forEach((c, i) => view.setUint8(start + i, c.charCodeAt(0)));
  str(0, 'RIFF'); view.setUint32(4, 36 + bytes, true); str(8, 'WAVEfmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true); str(36, 'data'); view.setUint32(40, bytes, true);
  return header;
}
export async function saveLocalRecording(recording: LocalRecording) {
  const name = `take-${recording.take}-${recording.kind}.${recording.kind === 'pcm' ? 'wav' : recording.mime.split('/')[1]}`;
  const header = recording.kind === 'pcm' ? wavHeader(recording.bytes, recording.sampleRate!) : undefined;
  const picker = (window as SaveWindow).showSaveFilePicker;
  // Stream to a chosen file on supported desktops, keeping long recordings out of RAM.
  const handle = picker ? await picker.call(window, { suggestedName: name }) : undefined;
  const db = await localDB;
  const keys = await db.getAllKeysFromIndex('chunks', 'recording', recording.id);
  if (handle) {
    const writer = await handle.createWritable();
    try {
      if (header) await writer.write(header);
      for (const key of keys) {
        const chunk = await db.get('chunks', key);
        if (!chunk) throw new Error('A local chunk is missing. Download the uploaded original instead.');
        await writer.write(chunk.blob);
      }
      await writer.close();
    } catch (error) { await writer.abort().catch(() => {}); throw error; }
    return;
  }
  const parts: BlobPart[] = header ? [header] : [];
  for (const key of keys) {
    const chunk = await db.get('chunks', key);
    if (!chunk) throw new Error('A local chunk is missing. Download the uploaded original instead.');
    parts.push(chunk.blob);
  }
  const url = URL.createObjectURL(new Blob(parts, { type: recording.kind === 'pcm' ? 'audio/wav' : recording.mime }));
  const link = document.createElement('a'); link.href = url; link.download = name; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
