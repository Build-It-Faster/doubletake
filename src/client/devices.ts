export class DevicePreview {
  stream?: MediaStream;
  private selection = '';
  private context?: AudioContext;
  private timer?: ReturnType<typeof setInterval>;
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
    this.context = new AudioContext(); await this.context.resume();
    const source = this.context.createMediaStreamSource(this.stream), analyser = this.context.createAnalyser();
    analyser.fftSize = 1024; source.connect(analyser);
    const values = new Float32Array(analyser.fftSize);
    this.timer = setInterval(() => { analyser.getFloatTimeDomainData(values); const rms = Math.sqrt(values.reduce((sum, x) => sum + x * x, 0) / values.length); this.meter.value = Math.min(1, rms * 4); }, 80);
    return this.stream;
  }
  async stop() {
    clearInterval(this.timer); this.timer = undefined;
    await this.context?.close(); this.context = undefined;
    this.stream?.getTracks().forEach(t => t.stop()); this.stream = undefined;
    this.video.srcObject = null; this.meter.value = 0;
  }
}
