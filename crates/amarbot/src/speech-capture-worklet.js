// AudioWorklet that downmixes microphone audio and resamples it to the
// speech model's rate, posting fixed-size 16-bit PCM frames to the page.
// Kept as a real file, not a blob, so a strict `script-src 'self'` CSP (as
// on the remote web app) allows it: worklets are governed by script-src.
//
// With `reference`, the second input carries what Amarbot is playing. It is
// resampled on the same grid as the microphone, so each posted frame holds
// the microphone frame followed by the playback heard in the same render
// quanta: the reference an echo canceller needs.
class AmarbotSpeechCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const { targetRate, frameSamples, reference } = options.processorOptions;
    this.ratio = sampleRate / targetRate;
    this.frameSamples = frameSamples;
    this.streams = reference ? 2 : 1;
    this.pending = new Float32Array(0);
    this.position = 0;
    this.frame = new Int16Array(frameSamples * this.streams);
    this.filled = 0;
  }
  process(inputs) {
    const microphone = inputs[0];
    if (!microphone || microphone.length === 0) return true;
    const length = microphone[0].length;
    const streams = this.streams;
    const offset = this.pending.length / streams;
    // Interleaved by stream: [mic0, ref0, mic1, ref1, ...] when referenced.
    const mixed = new Float32Array((offset + length) * streams);
    mixed.set(this.pending);
    for (let stream = 0; stream < streams; stream++) {
      // An input with no active sources has no channels: silence.
      const channels = inputs[stream] ?? [];
      for (const data of channels)
        for (let i = 0; i < length; i++)
          mixed[(offset + i) * streams + stream] += data[i] / channels.length;
    }
    const total = offset + length;
    const ratio = this.ratio;
    let position = this.position;
    // Average each output sample's span of input: a box filter that keeps
    // speech intelligible without aliasing from the downsampling.
    while (position + ratio <= total) {
      const from = Math.floor(position);
      const to = Math.max(from + 1, Math.floor(position + ratio));
      for (let stream = 0; stream < streams; stream++) {
        let sum = 0;
        for (let i = from; i < to; i++) sum += mixed[i * streams + stream];
        const value = Math.max(-1, Math.min(1, sum / (to - from)));
        this.frame[stream * this.frameSamples + this.filled] =
          value < 0 ? value * 32768 : value * 32767;
      }
      if (++this.filled === this.frameSamples) {
        this.port.postMessage(this.frame.buffer, [this.frame.buffer]);
        this.frame = new Int16Array(this.frameSamples * streams);
        this.filled = 0;
      }
      position += ratio;
    }
    const consumed = Math.floor(position);
    this.pending = mixed.slice(consumed * streams);
    this.position = position - consumed;
    return true;
  }
}
registerProcessor("amarbot-speech-capture", AmarbotSpeechCapture);
