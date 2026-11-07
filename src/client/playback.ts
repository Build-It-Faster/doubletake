export class RecordingPlayback {
  private generation = 0;
  private objectUrl?: string;
  private video: HTMLVideoElement;
  private audio: HTMLAudioElement;
  constructor(private dialog: HTMLDialogElement) {
    this.video = dialog.querySelector('video')!;
    this.audio = dialog.querySelector('audio')!;
    dialog.querySelector<HTMLButtonElement>('[data-close-preview]')!.onclick = () => dialog.close();
    dialog.addEventListener('close', () => { this.generation++; this.release(); });
    dialog.addEventListener('click', event => { if (event.target === dialog) { const rect = dialog.getBoundingClientRect(); if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close(); } });
  }
  private release() {
    for (const media of [this.video, this.audio]) { media.pause(); media.removeAttribute('src'); media.load(); media.hidden = true; }
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
    this.objectUrl = undefined;
  }
  dispose() { this.generation++; this.release(); if (this.dialog.open) this.dialog.close(); }
  async open(options: { title: string; mime: string; source: 'local' | 'bucket'; interrupted: boolean; load: () => Promise<Blob | string> }) {
    const generation = ++this.generation;
    this.release();
    this.dialog.querySelector<HTMLElement>('#playback-title')!.textContent = options.title;
    const status = this.dialog.querySelector<HTMLElement>('#playback-status')!;
    status.textContent = options.source === 'local' ? 'Preparing playback from your saved local copy…' : 'Opening the uploaded original…';
    const hint = this.dialog.querySelector<HTMLElement>('#playback-hint')!;
    hint.textContent = options.interrupted ? 'This capture was interrupted. Saved video may need repair; try the separate WAV track if playback fails.' : 'Original capture. Seeking depends on the browser and recording container.';
    if (!this.dialog.open) this.dialog.showModal();
    try {
      const source = await options.load();
      if (generation !== this.generation || !this.dialog.open) return;
      const url = typeof source === 'string' ? source : (this.objectUrl = URL.createObjectURL(source));
      const media = options.mime.startsWith('video/') ? this.video : this.audio;
      media.hidden = false;
      media.onerror = () => { if (generation === this.generation && this.dialog.open) status.textContent = 'This original could not play here. Try its WAV track or download it to inspect in another player. For uploaded previews, closing and reopening also refreshes an expired link.'; };
      media.onloadedmetadata = () => { if (generation === this.generation) status.textContent = options.source === 'local' ? 'Playing from this device · no upload needed' : 'Uploaded original · streamed from your bucket'; };
      media.src = url; media.load();
    } catch (error) {
      if (generation === this.generation) status.textContent = error instanceof Error ? error.message : 'Could not open this recording.';
    }
  }
}
