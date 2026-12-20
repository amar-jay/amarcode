import { createFft } from "./fft";

/**
 * Finds how far the microphone's echo lags the playback reference, with
 * GCC-PHAT cross-correlation over the last `windowSamples` of audio. Output
 * and input latency plus the speaker-to-microphone path differ by device
 * (tens of ms wired, a few hundred over Bluetooth), so this is measured, not
 * assumed. An estimate is reported once two consecutive measurements agree.
 */
export interface DelayEstimator {
  /** Feed one aligned frame; returns a new delay in samples when confirmed. */
  push(microphone: Int16Array, reference: Int16Array): number | undefined;
  /** The last confirmed delay in samples, if any. */
  readonly delay: number | undefined;
}

export function createDelayEstimator(options: {
  sampleRate: number;
  maxDelaySamples: number;
  windowSamples?: number;
  /** Samples between measurements while the reference is active. */
  intervalSamples?: number;
}): DelayEstimator {
  const { sampleRate, maxDelaySamples } = options;
  const window = options.windowSamples ?? Math.round(sampleRate / 2);
  const interval = options.intervalSamples ?? Math.round(sampleRate / 4);
  const history = window + maxDelaySamples;
  let size = 1;
  while (size < history) size <<= 1;
  const fft = createFft(size);
  const micRing = new Float32Array(history);
  const refRing = new Float32Array(history);
  let written = 0;
  let sinceMeasure = 0;
  let activeSamples = 0;
  let candidate: number | undefined;
  let delay: number | undefined;
  const ar = new Float64Array(size);
  const ai = new Float64Array(size);
  const br = new Float64Array(size);
  const bi = new Float64Array(size);
  // Speech band only: PHAT whitening would otherwise amplify empty bins.
  const lowBin = Math.ceil((100 / sampleRate) * size);
  const highBin = Math.floor((6_000 / sampleRate) * size);
  // Two measurements agree within 1 ms.
  const agreement = Math.round(sampleRate / 1000);

  function measure(): number | undefined {
    ar.fill(0);
    ai.fill(0);
    br.fill(0);
    bi.fill(0);
    // Oldest first: reference over the whole history, microphone over the
    // most recent `window` samples, aligned at the end.
    for (let i = 0; i < history; i++) {
      const index = (written + i) % history;
      br[i] = refRing[index]!;
      if (i >= history - window) ar[i] = micRing[index]!;
    }
    fft.complex(ar, ai, false);
    fft.complex(br, bi, false);
    // Cross-spectrum mic * conj(ref), PHAT-weighted, band-limited.
    for (let k = 0; k < size; k++) {
      const bin = k <= size / 2 ? k : size - k;
      if (bin < lowBin || bin > highBin) {
        ar[k] = 0;
        ai[k] = 0;
        continue;
      }
      const re = ar[k]! * br[k]! + ai[k]! * bi[k]!;
      const im = ai[k]! * br[k]! - ar[k]! * bi[k]!;
      const magnitude = Math.hypot(re, im) || 1;
      ar[k] = re / magnitude;
      ai[k] = im / magnitude;
    }
    fft.complex(ar, ai, true);
    // ar[lag] is the correlation of mic[t] with ref[t - lag].
    let best = 0;
    let peak = -Infinity;
    let total = 0;
    for (let lag = 0; lag <= maxDelaySamples; lag++) {
      const value = ar[lag]!;
      total += Math.abs(value);
      if (value > peak) {
        peak = value;
        best = lag;
      }
    }
    const mean = total / (maxDelaySamples + 1);
    // A clear peak stands well above the correlation floor.
    return peak > 8 * mean ? best : undefined;
  }

  return {
    get delay() {
      return delay;
    },
    push(microphone, reference) {
      let referenceEnergy = 0;
      for (let i = 0; i < reference.length; i++) {
        micRing[written] = microphone[i]!;
        refRing[written] = reference[i]!;
        written = (written + 1) % history;
        referenceEnergy += reference[i]! * reference[i]!;
      }
      // About -60 dBFS: something is actually playing.
      const active = referenceEnergy / reference.length > 1_000;
      activeSamples = active
        ? Math.min(history, activeSamples + reference.length)
        : Math.max(0, activeSamples - reference.length);
      sinceMeasure += reference.length;
      if (sinceMeasure < interval || activeSamples < window) return;
      sinceMeasure = 0;
      const measured = measure();
      if (measured === undefined) return;
      const confirmed =
        candidate !== undefined && Math.abs(measured - candidate) <= agreement;
      candidate = measured;
      if (!confirmed) return;
      if (delay !== undefined && Math.abs(measured - delay) <= agreement) return;
      delay = measured;
      return delay;
    },
  };
}
