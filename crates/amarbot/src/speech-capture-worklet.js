// AudioWorklet that downmixes microphone audio and resamples it to the
// speech model's rate, posting fixed-size 16-bit PCM frames to the page.
// Kept as a real file, not a blob, so a strict `script-src 'self'` CSP (as
// on the remote web app) allows it: worklets are governed by script-src.
class AmarbotSpeechCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const { targetRate, frameSamples } = options.processorOptions;
    this.ratio = sampleRate / targetRate;
    this.frameSamples = frameSamples;
    this.pending = new Float32Array(0);
    this.position = 0;
    this.frame = new Int16Array(frameSamples);
    this.filled = 0;
  }
  process(inputs) {
    const channels = inputs[0];
    if (!channels || channels.length === 0) return true;
    const length = channels[0].length;
    const offset = this.pending.length;
    const mixed = new Float32Array(offset + length);
    mixed.set(this.pending);
    for (const data of channels)
      for (let i = 0; i < length; i++)
        mixed[offset + i] += data[i] / channels.length;
    const ratio = this.ratio;
    let position = this.position;
    // Average each output sample's span of input: a box filter that keeps
    // speech intelligible without aliasing from the downsampling.
    while (position + ratio <= mixed.length) {
      const from = Math.floor(position);
      const to = Math.max(from + 1, Math.floor(position + ratio));
      let sum = 0;
      for (let i = from; i < to; i++) sum += mixed[i];
      const value = Math.max(-1, Math.min(1, sum / (to - from)));
      this.frame[this.filled++] = value < 0 ? value * 32768 : value * 32767;
      if (this.filled === this.frameSamples) {
        this.port.postMessage(this.frame.buffer, [this.frame.buffer]);
        this.frame = new Int16Array(this.frameSamples);
        this.filled = 0;
      }
      position += ratio;
    }
    const consumed = Math.floor(position);
    this.pending = mixed.slice(consumed);
    this.position = position - consumed;
    return true;
  }
}
registerProcessor("amarbot-speech-capture", AmarbotSpeechCapture);
