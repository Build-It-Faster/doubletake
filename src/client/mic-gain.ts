import { assetURL } from './navigation';
// Level analysis and guidance adapted from https://github.com/bioshazard/mic-gain
// at ba95dbce240d213fd171b39482b8ab28160feb37. Shares the selected capture stream.
export const dbfs = (amplitude: number) => amplitude > 0 ? Math.max(-60, 20 * Math.log10(amplitude)) : -60;
export function gainAdvice(peak: number, ceiling: boolean) {
  if (ceiling) return { tone: 'bad', title: 'Digital ceiling reached', detail: 'Lower input gain, then repeat your loudest phrase.' };
  if (peak > -3) return { tone: 'bad', title: 'Too hot — lower gain', detail: 'Turn down the microphone or audio interface gain.' };
  if (peak > -6) return { tone: 'warn', title: 'A little high', detail: 'Lower input gain slightly and try again.' };
  if (peak >= -12) return { tone: 'good', title: 'In the target range', detail: 'Try one loud phrase to confirm there is headroom.' };
  if (peak >= -35) return { tone: 'warn', title: 'Peak is below target', detail: 'If you were speaking, raise input gain a little.' };
  return { tone: 'idle', title: 'Speak at your normal distance', detail: 'Then try your loudest expected phrase.' };
}
type Point = { time: number; peak: number; rms: number; hit: boolean };
const format = (value: number) => value <= -60 ? '≤−60' : value.toFixed(1).replace('-', '−');
export class MicGainMeter {
  private node?: AudioWorkletNode;
  private source?: MediaStreamAudioSourceNode;
  private sink?: GainNode;
  private points: Point[] = [];
  private hits = 0;
  private frame = 0;
  private observer: ResizeObserver;
  private resetButtons: HTMLElement[];
  constructor() {
    this.resetButtons = [...document.querySelectorAll<HTMLElement>('[data-mic-reset]')];
    this.resetButtons.forEach(button => { button.onclick = () => this.reset(); });
    this.observer = new ResizeObserver(() => this.scheduleDraw());
    document.querySelectorAll('canvas[data-mic-chart]').forEach(canvas => this.observer.observe(canvas));
    this.reset();
  }
  async attach(context: AudioContext, stream: MediaStream) {
    this.disconnect();
    await context.audioWorklet.addModule(assetURL('mic-meter-worklet.js'));
    this.source = context.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
    this.node = new AudioWorkletNode(context, 'peak-meter');
    this.sink = context.createGain(); this.sink.gain.value = 0;
    this.source.connect(this.node).connect(this.sink).connect(context.destination);
    this.node.port.onmessage = event => this.receive(event.data);
    this.reset();
  }
  disconnect() {
    if (this.node) { this.node.port.onmessage = null; this.node.disconnect(); }
    this.source?.disconnect(); this.sink?.disconnect();
    this.node = undefined; this.source = undefined; this.sink = undefined;
    this.reset();
  }
  dispose() {
    this.disconnect(); this.observer.disconnect(); cancelAnimationFrame(this.frame);
    this.resetButtons.forEach(button => { button.onclick = null; }); this.resetButtons = [];
  }
  private reset() {
    this.points = []; this.hits = 0;
    this.update('[data-mic-current]', '—'); this.update('[data-mic-loudest]', '—'); this.update('[data-mic-hits]', '0');
    this.update('[data-mic-advice]', 'Check your microphone before recording.');
    this.update('[data-mic-detail]', 'Aim for loudest peaks between −12 and −6 dBFS.');
    document.querySelectorAll('[data-mic-advice]').forEach(el => { (el as HTMLElement).dataset.tone = 'idle'; });
    for (const id of ['mic-meter', 'studio-mic-meter']) { const meter = document.getElementById(id) as HTMLMeterElement | null; if (meter) meter.value = 0; }
    this.scheduleDraw();
  }
  private update(selector: string, value: string) { document.querySelectorAll(selector).forEach(el => { el.textContent = value; }); }
  private receive(data: { peak: number; rms: number }) {
    const now = performance.now();
    this.points.push({ time: now, peak: dbfs(data.peak), rms: dbfs(data.rms), hit: data.peak >= 0.995 });
    this.points = this.points.filter(p => now - p.time <= 10000);
    if (data.peak >= 0.995) this.hits++;
    const recent = this.points.filter(p => now - p.time <= 5000);
    const advice = gainAdvice(Math.max(-60, ...recent.map(p => p.peak)), recent.some(p => p.hit));
    this.update('[data-mic-current]', format(dbfs(data.peak)));
    this.update('[data-mic-loudest]', format(Math.max(-60, ...this.points.map(p => p.peak))));
    this.update('[data-mic-hits]', String(this.hits));
    this.update('[data-mic-advice]', advice.title); this.update('[data-mic-detail]', advice.detail);
    document.querySelectorAll('[data-mic-advice]').forEach(el => { (el as HTMLElement).dataset.tone = advice.tone; });
    for (const id of ['mic-meter', 'studio-mic-meter']) {
      const meter = document.getElementById(id) as HTMLMeterElement | null;
      if (meter) meter.value = Math.min(1, data.peak);
    }
    this.scheduleDraw();
  }
  private scheduleDraw() {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => { this.frame = 0; document.querySelectorAll<HTMLCanvasElement>('[data-mic-chart]').forEach(canvas => this.draw(canvas)); });
  }
  private draw(canvas: HTMLCanvasElement) {
    const rect = canvas.getBoundingClientRect(); if (rect.width < 1 || rect.height < 1) return;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.round(rect.width * ratio); canvas.height = Math.round(rect.height * ratio);
    const g = canvas.getContext('2d'); if (!g) return;
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    const w = rect.width, h = rect.height, left = 34, right = w - 12, top = 12, bottom = h - 22;
    const y = (db: number) => bottom - (Math.max(-60, Math.min(0, db)) + 60) / 60 * (bottom - top);
    g.clearRect(0, 0, w, h);
    for (const [lower, upper, color] of [[-12, -6, '#dae6d4'], [-6, -3, '#f2e4c7'], [-3, 0, '#f1d8d2']] as const) { g.fillStyle = color; g.fillRect(left, y(upper), right - left, y(lower) - y(upper)); }
    g.font = '10px ui-monospace,monospace'; g.textAlign = 'right'; g.textBaseline = 'middle';
    for (const db of [0, -6, -12, -24, -36, -48, -60]) { g.strokeStyle = '#c9cfc3'; g.lineWidth = 0.5; g.beginPath(); g.moveTo(left, y(db)); g.lineTo(right, y(db)); g.stroke(); g.fillStyle = '#65715e'; g.fillText(String(db), left - 7, y(db)); }
    const now = performance.now();
    const x = (point: Point) => right - (now - point.time) / 10000 * (right - left);
    for (const [field, color, width] of [['rms', '#879b86', 1.2], ['peak', '#253e2d', 1.8]] as const) {
      g.beginPath(); g.strokeStyle = color; g.lineWidth = width; let first = true;
      for (const point of this.points) { if (x(point) < left) continue; if (first) { g.moveTo(x(point), y(point[field])); first = false; } else g.lineTo(x(point), y(point[field])); } g.stroke();
    }
    for (const point of this.points.filter(p => p.hit)) { g.strokeStyle = '#ba4436'; g.beginPath(); g.moveTo(x(point), top); g.lineTo(x(point), bottom); g.stroke(); }
    g.textAlign = 'left'; g.fillStyle = '#65715e'; g.fillText('−10 SEC', left, h - 7); g.textAlign = 'right'; g.fillText('NOW', right, h - 7);
  }
}
