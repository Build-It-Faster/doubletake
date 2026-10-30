// Adapted from bioshazard/mic-gain (ba95dbce240d213fd171b39482b8ab28160feb37).
// Observe every input sample; no audio is played or modified.
class PeakMeter extends AudioWorkletProcessor {
  constructor() { super(); this.peak = 0; this.sum = 0; this.count = 0; this.frames = 0; }
  process(inputs) {
    const channels = inputs[0] || [];
    for (const channel of channels) for (const sample of channel) {
      this.peak = Math.max(this.peak, Math.abs(sample)); this.sum += sample * sample; this.count++;
    }
    this.frames += channels[0]?.length || 128;
    if (this.frames >= sampleRate * 0.05) {
      this.port.postMessage({ peak: this.peak, rms: this.count ? Math.sqrt(this.sum / this.count) : 0 });
      this.peak = 0; this.sum = 0; this.count = 0; this.frames = 0;
    }
    return true;
  }
}
registerProcessor('peak-meter', PeakMeter);
