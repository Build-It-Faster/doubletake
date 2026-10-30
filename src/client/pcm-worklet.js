class PCMRecorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Int16Array(48000);
    this.used = 0;
    this.finished = false;
    this.port.onmessage = event => {
      if (event.data === 'stop') {
        this.flush();
        this.finished = true;
        this.port.postMessage({ stopped: true });
      }
    };
  }
  flush() {
    if (!this.used) return;
    const bytes = new ArrayBuffer(this.used * 2);
    const view = new DataView(bytes);
    for (let i = 0; i < this.used; i++) view.setInt16(i * 2, this.buffer[i], true);
    this.port.postMessage({ bytes }, [bytes]);
    this.used = 0;
  }
  process(inputs) {
    if (this.finished) return false;
    const channels = inputs[0];
    if (channels?.length) {
      for (let i = 0; i < channels[0].length; i++) {
        let value = 0;
        for (const channel of channels) value += channel[i] / channels.length;
        value = Math.max(-1, Math.min(1, value));
        this.buffer[this.used++] = value < 0 ? Math.round(value * 32768) : Math.round(value * 32767);
        if (this.used === this.buffer.length) this.flush();
      }
    }
    return true;
  }
}
registerProcessor('pcm-recorder', PCMRecorder);
