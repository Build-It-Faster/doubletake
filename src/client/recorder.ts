import { assetURL } from './navigation';
import { localDB, saveChunk, updateRecording, type Identity, type LocalRecording } from './local';
export class LocalRecorder {
  private media?: MediaRecorder;
  private audio?: AudioContext;
  private worklet?: AudioWorkletNode;
  private writes: Promise<void> = Promise.resolve();
  private failed = false;
  private queuedBytes = 0;
  private offset = 0;
  private stopping?: Promise<void>;
  ids = new Set<string>();
  take = 0;
  constructor(private onError: (message: string) => void, private onChange: () => void) {}
  async start(stream: MediaStream, identity: Identity, take: number, offset: number) {
    if (this.media) throw new Error('A recorder is already running');
    this.take = take;
    this.offset = offset;
    this.writes = Promise.resolve();
    this.queuedBytes = 0;
    this.failed = false;
    this.stopping = undefined;
    const hasVideo = stream.getVideoTracks().length > 0;
    const candidates = hasVideo ? ['video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'] : ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'];
    const mime = candidates.find(m => MediaRecorder.isTypeSupported(m));
    if (!mime) throw new Error('No supported recording codec. Try current desktop Chrome or Edge.');
    this.audio = new AudioContext({ sampleRate: 48000 });
    await this.audio.audioWorklet.addModule(assetURL('pcm-worklet.js'));
    await this.audio.resume();
    const started = performance.timeOrigin + performance.now() + offset;
    const av: LocalRecording = { id: crypto.randomUUID(), room: identity.room, identity, take, kind: 'av', mime: mime.split(';')[0], started, stopped: null, expected: 0, interrupted: false, synced: false, bytes: 0, uploadedBytes: 0, clockOffset: offset, lastWritten: started };
    const pcm: LocalRecording = { ...av, id: crypto.randomUUID(), kind: 'pcm', mime: 'audio/pcm', sampleRate: this.audio.sampleRate };
    const db = await localDB;
    this.ids = new Set([av.id, pcm.id]);
    const tx = db.transaction('recordings', 'readwrite');
    await tx.store.put(av); await tx.store.put(pcm); await tx.done;
    this.worklet = new AudioWorkletNode(this.audio, 'pcm-recorder');
    const source = this.audio.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
    const silent = this.audio.createGain(); silent.gain.value = 0;
    source.connect(this.worklet).connect(silent).connect(this.audio.destination);
    this.worklet.port.onmessage = event => { if (event.data.bytes) this.enqueue(pcm.id, new Blob([event.data.bytes])); };
    this.media = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 8000000, audioBitsPerSecond: 192000 });
    this.media.ondataavailable = event => this.enqueue(av.id, event.data);
    this.media.onerror = () => { this.failed = true; this.onError('The browser recorder failed. Capture stopped; inspect the recovered tracks.'); void this.stop(this.offset); };
    this.audio.addEventListener('statechange', () => {
      if (this.audio?.state === 'suspended' && this.media?.state === 'recording' && !this.stopping) {
        this.failed = true; this.onError('Audio capture was suspended by the device. Capture stopped; keep the device awake and rejoin.'); void this.stop(this.offset);
      }
    });
    this.media.start(2000);
    this.onChange();
  }
  private enqueue(id: string, blob: Blob) {
    if (!blob.size) return;
    this.queuedBytes += blob.size;
    if (this.queuedBytes > 128 * 1024 * 1024 && !this.failed) {
      this.failed = true; this.onError('Local disk cannot keep up with capture. Recording is stopping to save buffered media.'); void this.stop(this.offset);
    }
    this.writes = this.writes.then(() => saveChunk(id, blob)).then(() => this.onChange()).catch(() => {
      if (!this.failed) this.onError('Local disk write failed. Recording is stopping; free disk space before another take.');
      this.failed = true;
      // Stop capture instead of silently dropping media for the rest of the take.
      void this.stop(this.offset);
    }).finally(() => { this.queuedBytes -= blob.size; });
  }
  async stop(offset: number, interrupted = false) {
    if (interrupted) this.failed = true;
    if (this.stopping) return this.stopping;
    this.stopping = this.finish(offset);
    return this.stopping;
  }
  private async finish(offset: number) {
    const media = this.media;
    if (!media && !this.audio && !this.ids.size) return;
    if (media && media.state !== 'inactive') await new Promise<void>(resolve => {
      const timeout = setTimeout(() => { this.failed = true; resolve(); }, 5000);
      media.addEventListener('stop', () => { clearTimeout(timeout); resolve(); }, { once: true }); media.stop();
    });
    if (this.worklet) {
      const worklet = this.worklet;
      await new Promise<void>(resolve => {
        const timeout = setTimeout(() => { this.failed = true; resolve(); }, 2000);
        worklet.port.onmessage = event => {
          if (event.data.bytes) {
            const pcmId = [...this.ids][1];
            if (pcmId) this.enqueue(pcmId, new Blob([event.data.bytes]));
          }
          if (event.data.stopped) { clearTimeout(timeout); resolve(); }
        };
        worklet.port.postMessage('stop');
      });
      worklet.disconnect();
    }
    await this.audio?.close();
    await this.writes;
    const stopped = performance.timeOrigin + performance.now() + offset;
    for (const id of this.ids) await updateRecording(id, { stopped, interrupted: this.failed });
    this.media = undefined; this.audio = undefined; this.worklet = undefined;
    this.ids.clear();
    this.onChange();
  }
  get active() { return !!this.media; }
}
