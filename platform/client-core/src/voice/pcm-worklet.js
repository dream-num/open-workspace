// The browser converts the input to the AudioContext's 16 kHz clock before it reaches this worklet.
class VoicePcm extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples = new Int16Array(640); // 40 ms
    this.used = 0;
    this.energy = 0;
    this.port.onmessage = event => {
      if (event.data === "stop") {
        this.flush();
        this.port.postMessage("stopped");
      }
    };
  }
  flush() {
    if (!this.used) return;
    const pcm = this.samples.slice(0, this.used);
    this.port.postMessage({ pcm: pcm.buffer, level: Math.sqrt(this.energy / this.used) }, [pcm.buffer]);
    this.used = 0;
    this.energy = 0;
  }
  process(inputs) {
    const mono = inputs[0]?.[0];
    if (!mono) return true;
    for (const value of mono) {
      const sample = Math.max(-1, Math.min(1, value));
      this.samples[this.used++] = Math.round(sample < 0 ? sample * 32768 : sample * 32767);
      this.energy += sample * sample;
      if (this.used === this.samples.length) this.flush();
    }
    return true;
  }
}
registerProcessor("workspace-voice-pcm", VoicePcm);
