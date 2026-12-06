import { MicGainMeter } from './mic-gain';
export function captureErrorMessage(error: unknown) {
  if (error instanceof DOMException && error.name === 'NotAllowedError') return 'Allow microphone or camera access in your browser, then try again.';
  return error instanceof Error ? error.message : String(error);
}

export class DevicePreview {
  stream?: MediaStream;
  private selection = '';
  private context?: AudioContext;
  private levels = new MicGainMeter();
  constructor(private video: HTMLVideoElement, private meter: HTMLMeterElement, private label: HTMLElement) {}
  async acquire(camera: string, microphone: string) {
    const selection = `${camera}:${microphone}`;
    if (this.stream && this.selection === selection && this.stream.getTracks().every(t => t.readyState === 'live')) return this.stream;
    await this.stop();
    this.stream = await navigator.mediaDevices.getUserMedia({ video: camera === 'none' ? false : { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 }, ...(camera ? { deviceId: { exact: camera } } : {}) }, audio: { sampleRate: { ideal: 48000 }, echoCancellation: false, noiseSuppression: false, autoGainControl: false, ...(microphone ? { deviceId: { exact: microphone } } : {}) } });
    this.selection = selection;
    this.video.srcObject = this.stream; void this.video.play().catch(() => {});
    const settings = this.stream.getVideoTracks()[0]?.getSettings();
    this.label.textContent = settings ? `${settings.width} × ${settings.height} · ${Math.round(settings.frameRate || 0)} fps` : 'Audio only';
    try {
      this.context = new AudioContext(); await this.context.resume();
      await this.levels.attach(this.context, this.stream);
    } catch (error) { await this.stop(); throw error; }
    return this.stream;
  }
  async stop() {
    this.levels.disconnect();
    await this.context?.close(); this.context = undefined;
    this.stream?.getTracks().forEach(t => t.stop()); this.stream = undefined;
    this.video.srcObject = null; this.meter.value = 0;
  }
  async dispose() { await this.stop(); this.levels.dispose(); }
}
