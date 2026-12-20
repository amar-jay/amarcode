import { createDelayEstimator } from "./echo-delay";
import { createFft } from "./fft";
import { createSpeexEchoState } from "./speex-mdf";

/**
 * Amarbot's echo canceller: removes its own playback from the microphone,
 * given the playback reference on the same clock (see `createVoiceAudio`).
 *
 * 1. A delay estimator measures how far the echo lags the reference and the
 *    reference is delayed to match, so the adaptive filter models only the
 *    room, not device latency.
 * 2. speexdsp's MDF filter (`speex-mdf.ts`) cancels the linear echo.
 * 3. A spectral post-filter suppresses what is left, including echo the
 *    linear filter cannot model, such as a clipping microphone or a
 *    distorting speaker. Its echo estimate combines speexdsp's residual
 *    with a per-band fit of output power on the reference (least squares on
 *    the band's own reference power and on total playback power, which
 *    catches distortion spread across bands), so it scales with the echo
 *    actually measured: with headphones it fits nothing and leaves the
 *    microphone alone. Where echo is cut, comfort noise at the measured
 *    noise floor keeps the background steady, so suppression does not
 *    modulate the noise with the reply's rhythm.
 * 4. It reports whether echo is under control: whether, while something
 *    plays, the output stays near the noise floor. That decides whether
 *    speech may interrupt a reply.
 *
 * The output lags the input by one frame (the post-filter's overlap-add).
 */
export interface EchoCanceller {
  readonly frameSize: number;
  /**
   * Cancel echo in one microphone frame; returns the processed frame.
   * `userSpeaking` marks frames of an open turn. They never train the echo
   * estimate, which would teach the post-filter to cut the user's voice,
   * and they do not count against control unless the output has the
   * playback's spectral shape: a turn opened by echo still counts, so it
   * cannot keep control on.
   */
  process(
    microphone: Int16Array,
    reference: Int16Array,
    userSpeaking?: boolean,
  ): Int16Array;
  /** Echo delay measured this session or restored, in ms. */
  readonly delayMs: number | undefined;
  /** While playing, echo left in the output stays near the noise floor. */
  readonly controlled: boolean;
  /** Live permission to open a hands-free turn over referenced playback. */
  readonly bargeIn: boolean;
  /**
   * Acoustic echo has been measured and stayed uncontrolled long enough to
   * advise lowering microphone or speaker volume. Clears once controlled.
   */
  readonly echoWarning: boolean;
  /**
   * The delayed playback reference is currently carrying audio. Keeps
   * playback mode active until the echo finishes arriving at the microphone,
   * regardless of device latency.
   */
  readonly referencePlaying: boolean;
  /**
   * The reference carried audio within the last 500 ms. Playback that does
   * not pass through the reference (browser speech synthesis) cannot be
   * cancelled, so `controlled` says nothing about it.
   */
  readonly referenceRecent: boolean;
  readonly stats: EchoCancellerStats;
}

export interface EchoCancellerStats {
  /** Confirmed by measurement this session, not only restored. */
  delayMeasured: boolean;
  /** Raw microphone level over the output level while playing, in dB. */
  reductionDb: number;
  /** Output level over the noise floor while playing, in dB (median). */
  residualAboveNoiseDb: number;
  /** Seconds of playback the control decision is based on. */
  observedSeconds: number;
  /** speexdsp's leak estimate: 1 means its filter removes nothing. */
  leak: number;
  /**
   * While playing, how closely the output's band energies follow the
   * playback's over the last ~250 ms: near 1 for leftover echo, near 0 for
   * a user talking over it.
   */
  echoTracking: number;
}

export interface EchoCancellerOptions {
  sampleRate?: number;
  frameSize?: number;
  /** Echo tail the adaptive filter covers beyond the measured delay. */
  filterMs?: number;
  maxDelayMs?: number;
  /** A delay learned earlier on this device pair, as a starting point. */
  initialDelayMs?: number;
}

/** Start the filter this far before the measured delay, for its onset. */
const delayMarginMs = 24;
/** The post-filter never cuts deeper than this (amplitude, about -40 dB). */
const minimumGain = 0.01;
/** Echo gain estimates are scaled up to stay on the safe side. */
const overestimate = 2;
/** Per-frame decay of held reference power (~190 ms for -20 dB, room reverb). */
const spreadDecay = 0.68;
/** Quiet frames after delayed playback stops before updating the noise floor. */
const noiseWaitFrames = 12;
/** Initial quiet frames averaged to seed the noise floor without startup bias. */
const noiseWarmupFrames = 20;
/** Per-frame memory of the echo gain fit: about 1.6 s. */
const fitMemory = 0.99;
/** Linear leak above which the saturated broadband regressor trains. */
const saturatedLeakThreshold = 0.08;
/** Saturation knee relative to average playback power (~ -13 dB). */
const saturatedKnee = 0.05;
/** Decay applied to the saturated regressor while linear cancellation holds. */
const saturatedDecay = 0.95;
/** Output band energies following playback this closely look like echo. */
const echoTrackingThreshold = 0.5;
/** Playback needed before deciding echo is under control. */
const decisionSeconds = 2;
/** Minimum active-syllable playback seconds in the control window. */
const minActiveDecisionSeconds = 1;
/** Reference power relative to average playback required for active control frames. */
const activeReferenceRatio = 0.1;
/** Linear leak + heavy post-filter ducking means echo is only muted, not cancelled. */
const duckingLeakThreshold = 0.5;
const duckingSpeechGainThreshold = 0.35;
/** Median output over noise while playing, for control on and off. */
const controlledDb = 4;
const uncontrolledDb = 8;
/** Uncontrolled playback with measured echo before warning the user to lower volume. */
const echoWarningSeconds = 4;

export const maxDefaultEchoDelayMs = 2_000;

export function createEchoCanceller(
  options: EchoCancellerOptions = {},
): EchoCanceller {
  const rate = options.sampleRate ?? 16_000;
  const n = options.frameSize ?? 256;
  const N = 2 * n;
  const B = n + 1;
  const msToSamples = (ms: number) => Math.round((ms / 1000) * rate);
  const filterLength = msToSamples(options.filterMs ?? 128);
  const maxDelay = msToSamples(options.maxDelayMs ?? maxDefaultEchoDelayMs);
  const margin = msToSamples(delayMarginMs);
  const mdf = createSpeexEchoState(n, filterLength, rate);
  const estimator = createDelayEstimator({ sampleRate: rate, maxDelaySamples: maxDelay });
  const fft = createFft(N);

  // Reference delay line, long enough for the largest delay.
  const referenceRing = new Int16Array(maxDelay + n);
  let ringWrite = 0;
  /** Echo delay in samples, measured or restored. */
  let echoDelay =
    options.initialDelayMs !== undefined && Number.isFinite(options.initialDelayMs)
      ? Math.min(maxDelay, Math.max(0, msToSamples(options.initialDelayMs)))
      : undefined;
  /** How far the MDF reference is delayed: the echo delay less the margin. */
  let delay = echoDelay === undefined ? 0 : Math.max(0, echoDelay - margin);
  let delayMeasured = false;
  const delayed = new Int16Array(n);
  /** Reference aligned to the measured echo arrival for the post-filter. */
  const pfRef = new Int16Array(n);
  const cancelled = new Int16Array(n);

  // Post-filter state.
  const analysis = new Float32Array(N);
  for (let i = 0; i < N; i++)
    analysis[i] = Math.sqrt(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
  const lastOut = new Float32Array(n);
  const lastRef = new Float32Array(n);
  const overlap = new Float32Array(n);
  const frame = new Float32Array(N);
  const re = new Float32Array(B);
  const im = new Float32Array(B);
  const refRe = new Float32Array(B);
  const refIm = new Float32Array(B);
  const residual = new Float32Array(B);
  const outputPower = new Float32Array(B);
  const referencePower = new Float32Array(B);
  /** Reference power held over the echo tail: reverb outlasts the frame. */
  const referenceSpread = new Float32Array(B);
  const keptPower = new Float32Array(B);
  const noise = new Float32Array(B).fill(1e-9);
  let noiseReady = false;
  let noiseFrames = 0;
  /**
   * Per-band echo gain left after the linear filter: a recursive least
   * squares fit of output power above noise on reference power. The user
   * talking over a reply is uncorrelated with the reference, so it biases
   * the fit far less than it would an average of ratios.
   */
  // Running sums for the two-regressor fit per band: x = band reference
  // power, t = total reference power, o = output power above noise.
  const sxx = new Float64Array(B);
  const sxt = new Float64Array(B);
  const stt = new Float64Array(B);
  const sox = new Float64Array(B);
  const sot = new Float64Array(B);
  const bandGain = new Float32Array(B);
  const totalGain = new Float32Array(B);
  // Saturated broadband regressor for clipping/distorting echo where output
  // flattens at moderate playback levels; trained only when MDF leaks.
  let refPowAvg = 0;
  let satS = 0;
  const satO = new Float64Array(B);
  const satGain = new Float32Array(B);
  let spreadTotal = 0;
  let seed = 0x2545f491;
  const random = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 0x100000000;
  };
  const gain = new Float32Array(B).fill(1);
  const output = new Int16Array(n);
  const synthesis = new Float32Array(N);
  // speexdsp's residual uses a Hann window; ours a root-Hann (4/3 the energy).
  const residualScale = 4 / 3;

  // Control measurement over active playback frames, checked across the full
  // spectrum and speech sub-bands so low-frequency fan noise cannot mask
  // speech-band or harmonic echo residuals.
  const controlBands: ReadonlyArray<readonly [number, number]> = [
    [0, B - 1],
    [Math.ceil((300 / rate) * N), Math.floor((800 / rate) * N)],
    [Math.ceil((800 / rate) * N), Math.floor((2_000 / rate) * N)],
    [Math.ceil((2_000 / rate) * N), Math.floor((4_000 / rate) * N)],
  ];
  const speechLowBin = controlBands[1]![0];
  const speechHighBin = controlBands[3]![1];
  const speechBinCount = Math.max(1, speechHighBin - speechLowBin + 1);
  const historyFrames = Math.round((3 * rate) / n);
  const minActiveHistoryFrames = Math.round((minActiveDecisionSeconds * rate) / n);
  /**
   * About 0.8 s of active syllables (~1.1-1.2 s wall-clock speech), so echo
   * returning switches control off within ~700 ms, while 300-400 ms of user
   * speech onset before VAD opens stays below half the window.
   */
  const recentFrames = Math.round((0.8 * rate) / n);
  // Echo tracking: per-band log energies of output and reference over the
  // last ~250 ms, in eight log-spaced bands from 125 Hz to 6 kHz.
  const trackBands = 8;
  const trackFrames = Math.max(8, Math.round((0.25 * rate) / n));
  const bandEdges = Array.from({ length: trackBands + 1 }, (_, index) =>
    Math.min(n, Math.round(((125 * (6_000 / 125) ** (index / trackBands)) / rate) * N)),
  );
  const outTrack = new Float32Array(trackBands * trackFrames);
  const refTrack = new Float32Array(trackBands * trackFrames);
  let trackIndex = 0;
  let trackFilled = 0;
  const residualHistory: number[] = [];
  let observedFrames = 0;
  let speechGainAvg = 1;
  const echoWarningFrames = Math.round((echoWarningSeconds * rate) / n);
  let uncontrolledFrames = 0;
  let micEnergy = 0;
  let outEnergy = 0;
  let controlled = false;
  let echoWarning = false;
  let lastShape = 0;
  /** Frames since the reference last carried audio. */
  let quietFrames = Infinity;
  const recentReferenceFrames = Math.round((0.5 * rate) / n);
  let reductionDb = 0;
  let residualAboveNoiseDb = 0;

  function resetControl() {
    controlled = false;
    observedFrames = 0;
    residualHistory.length = 0;
    speechGainAvg = 1;
  }

  function setDelay(next: number) {
    echoDelay = next;
    const target = Math.max(0, next - margin);
    if (target === delay) return;
    delay = target;
    // The filter modelled the old alignment.
    mdf.reset();
    for (const sums of [sxx, sxt, stt, sox, sot, satO]) sums.fill(0);
    satS = 0;
    bandGain.fill(0);
    totalGain.fill(0);
    satGain.fill(0);
    uncontrolledFrames = 0;
    // A different alignment invalidates the evidence for automatic barge-in.
    resetControl();
    trackFilled = 0;
  }

  function readFromRing(delaySamples: number, dest: Int16Array) {
    // The newest sample sits just before ringWrite.
    const start = ringWrite - n - delaySamples;
    const len = referenceRing.length;
    for (let i = 0; i < n; i++) {
      const index = (((start + i) % len) + len) % len;
      dest[i] = referenceRing[index]!;
    }
  }

  function readDelayed(reference: Int16Array) {
    for (let i = 0; i < n; i++) {
      referenceRing[ringWrite] = reference[i]!;
      ringWrite = (ringWrite + 1) % referenceRing.length;
    }
    readFromRing(delay, delayed);
    readFromRing(echoDelay ?? 0, pfRef);
  }

  function spectrum(previous: Float32Array, current: ArrayLike<number>, outRe: Float32Array, outIm: Float32Array) {
    for (let i = 0; i < n; i++) {
      frame[i] = previous[i]! * analysis[i]!;
      frame[i + n] = current[i]! * analysis[i + n]!;
    }
    fft.forward(frame, outRe, outIm);
  }

  function process(
    microphone: Int16Array,
    reference: Int16Array,
    userSpeaking = false,
  ): Int16Array {
    const measured = estimator.push(microphone, reference);
    if (measured !== undefined) {
      delayMeasured = true;
      setDelay(measured);
    }
    readDelayed(reference);
    mdf.cancel(microphone, delayed, cancelled);
    mdf.residual(residual);

    spectrum(lastOut, cancelled, re, im);
    spectrum(lastRef, pfRef, refRe, refIm);
    for (let i = 0; i < n; i++) {
      lastOut[i] = cancelled[i]!;
      lastRef[i] = pfRef[i]!;
    }

    let referenceTotal = 0;
    spreadTotal = 0;
    for (let k = 0; k < B; k++) {
      outputPower[k] = re[k]! * re[k]! + im[k]! * im[k]!;
      referencePower[k] = refRe[k]! * refRe[k]! + refIm[k]! * refIm[k]!;
      referenceSpread[k] = Math.max(
        referencePower[k]!,
        spreadDecay * referenceSpread[k]!,
      );
      referenceTotal += referencePower[k]!;
      spreadTotal += referenceSpread[k]!;
    }
    // Total playback power per band, comparable in scale to one band.
    const spreadMean = spreadTotal / B;
    // Something is playing: about -60 dBFS in this frame's spectrum.
    const playing = referenceTotal > 1e-3 * B;
    quietFrames = playing ? 0 : quietFrames + 1;

    // With no measured alignment, a heavily clipped frame during playback
    // invalidates the earlier evidence that the mic was free of echo.
    let clippedSamples = 0;
    if (!delayMeasured && quietFrames <= recentReferenceFrames) {
      for (const sample of microphone) {
        if (Math.abs(sample) >= 32767) clippedSamples++;
      }
    }
    const saturated = clippedSamples >= Math.ceil(n * 0.2);
    if (saturated) resetControl();

    // Noise floor: unbiased mean power per bin, learned only while nothing
    // plays (past the room tail) and the user is not speaking. Digital-zero
    // startup frames from the audio stack are skipped so they cannot poison
    // the floor.
    let micNonZero = false;
    for (let i = 0; i < n; i++) {
      if (microphone[i] !== 0) {
        micNonZero = true;
        break;
      }
    }
    const quietEnough =
      !playing && !userSpeaking && quietFrames >= noiseWaitFrames;
    if (micNonZero && (quietEnough || !noiseReady)) {
      if (quietEnough && noiseFrames < noiseWarmupFrames) {
        noiseFrames++;
        for (let k = 0; k < B; k++) {
          const value = outputPower[k]! + 1e-9;
          noise[k] = noise[k]! + (value - noise[k]!) / noiseFrames;
        }
        noiseReady = true;
      } else if (quietEnough) {
        let outputTotal = 0;
        let currentNoiseTotal = 0;
        for (let k = 0; k < B; k++) {
          outputTotal += outputPower[k]!;
          currentNoiseTotal += noise[k]!;
        }
        // Stationary noise tracks smoothly up or down; brief loud bursts
        // (speech onsets before VAD opens, clicks) creep very slowly.
        const alpha = outputTotal <= 4 * currentNoiseTotal ? 0.04 : 0.004;
        for (let k = 0; k < B; k++) {
          const value = outputPower[k]! + 1e-9;
          noise[k] = (1 - alpha) * noise[k]! + alpha * value;
        }
      } else if (!noiseReady) {
        for (let k = 0; k < B; k++) noise[k] = outputPower[k]! + 1e-9;
        noiseReady = true;
      }
    }

    if (playing) {
      refPowAvg =
        refPowAvg === 0 ? spreadMean : 0.98 * refPowAvg + 0.02 * spreadMean;
    }
    const satT =
      refPowAvg > 0
        ? spreadMean / (spreadMean + saturatedKnee * refPowAvg)
        : 0;

    if (playing && !userSpeaking) {
      const trainSat =
        delayMeasured && mdf.leakEstimate > saturatedLeakThreshold;
      if (trainSat) {
        satS = fitMemory * satS + satT * satT;
      } else {
        satS *= saturatedDecay;
      }
      for (let k = 0; k < B; k++) {
        const o = Math.max(0, outputPower[k]! - noise[k]!);
        const x = referenceSpread[k]!;
        const t = spreadMean;
        sxx[k] = fitMemory * sxx[k]! + x * x;
        sxt[k] = fitMemory * sxt[k]! + x * t;
        stt[k] = fitMemory * stt[k]! + t * t;
        sox[k] = fitMemory * sox[k]! + o * x;
        sot[k] = fitMemory * sot[k]! + o * t;
        // Solve the 2x2 normal equations; fall back to one regressor when
        // they are ill-conditioned, and keep both gains non-negative.
        const det = sxx[k]! * stt[k]! - sxt[k]! * sxt[k]!;
        let a = 0;
        let b = 0;
        if (det > 1e-6 * sxx[k]! * stt[k]!) {
          a = (sox[k]! * stt[k]! - sot[k]! * sxt[k]!) / det;
          b = (sot[k]! * sxx[k]! - sox[k]! * sxt[k]!) / det;
        }
        if (a < 0 || b < 0 || det <= 1e-6 * sxx[k]! * stt[k]!) {
          const aOnly = sox[k]! / (sxx[k]! + 1e-12);
          const bOnly = sot[k]! / (stt[k]! + 1e-12);
          // Whichever single regressor explains more of the output.
          if (aOnly * sox[k]! >= bOnly * sot[k]!) {
            a = aOnly;
            b = 0;
          } else {
            a = 0;
            b = bOnly;
          }
        }
        bandGain[k] = a;
        totalGain[k] = b;
        if (trainSat) {
          satO[k] = fitMemory * satO[k]! + o * satT;
          satGain[k] = satO[k]! / (satS + 1e-12);
        } else {
          satO[k] = satO[k]! * saturatedDecay;
          satGain[k] = satGain[k]! * saturatedDecay;
        }
      }
    }

    let speechGainSum = 0;
    for (let k = 0; k < B; k++) {
      const echo = Math.max(
        residualScale * residual[k]!,
        overestimate *
          (bandGain[k]! * referenceSpread[k]! + totalGain[k]! * spreadMean),
        overestimate * satGain[k]! * satT,
      );
      const target = Math.min(
        1,
        Math.max(minimumGain, 1 - echo / (outputPower[k]! + 1e-9)),
      );
      // Cut at once, recover over a few frames, to avoid musical noise.
      gain[k] = target < gain[k]! ? target : 0.5 * gain[k]! + 0.5 * target;
      re[k] = re[k]! * gain[k]!;
      im[k] = im[k]! * gain[k]!;
      // Comfort noise replaces only the background noise cut by the post-filter,
      // leaving untouched bins (`gain === 1`) and louder near-end speech alone.
      const g2 = gain[k]! * gain[k]!;
      const kept = outputPower[k]! * g2;
      const deficit = Math.min(
        (1 - g2) * noise[k]!,
        Math.max(0, noise[k]! - kept),
      );
      if (deficit > 0 && k !== 0 && k !== n) {
        const amplitude = Math.sqrt(
          deficit * -Math.log(Math.max(1e-6, random())),
        );
        const phase = 2 * Math.PI * random();
        re[k] = re[k]! + amplitude * Math.cos(phase);
        im[k] = im[k]! + amplitude * Math.sin(phase);
      }
      keptPower[k] = Math.max(kept, noise[k]!);
      if (k >= speechLowBin && k <= speechHighBin) speechGainSum += gain[k]!;
    }
    fft.inverse(re, im, synthesis);
    for (let i = 0; i < n; i++) {
      const value = overlap[i]! + synthesis[i]! * analysis[i]!;
      output[i] = Math.max(-32768, Math.min(32767, Math.round(value)));
      overlap[i] = synthesis[i + n]! * analysis[i + n]!;
    }

    // An open turn counts against control if the output looks like the
    // playback: log spectra correlate across the speech band.
    recordTrack();
    lastShape = playing ? echoTracking() : 0;
    const echoLike = playing && userSpeaking && lastShape > echoTrackingThreshold;
    if (playing && (!userSpeaking || echoLike)) {
      observedFrames++;
      let mic = 0;
      let out = 0;
      for (let i = 0; i < n; i++) {
        mic += microphone[i]! * microphone[i]!;
        out += output[i]! * output[i]!;
      }
      micEnergy = 0.95 * micEnergy + 0.05 * mic;
      outEnergy = 0.95 * outEnergy + 0.05 * out;
      reductionDb = 10 * Math.log10((micEnergy + 1) / (outEnergy + 1));

      if (!saturated && spreadMean >= activeReferenceRatio * refPowAvg) {
        speechGainAvg =
          0.95 * speechGainAvg + 0.05 * (speechGainSum / speechBinCount);
        let frameDb = 0;
        for (const [low, high] of controlBands) {
          let bandKept = 0;
          let bandNoise = 0;
          for (let k = low; k <= high; k++) {
            bandKept += keptPower[k]!;
            bandNoise += noise[k]!;
          }
          const db = 10 * Math.log10((bandKept + 1e-9) / (bandNoise + 1e-9));
          if (db > frameDb) frameDb = db;
        }
        residualHistory.push(frameDb);
        if (residualHistory.length > historyFrames) residualHistory.shift();
        residualAboveNoiseDb = median(residualHistory);
        const recent = median(residualHistory.slice(-recentFrames));
        const observed = (observedFrames * n) / rate;
        const nonlinearDucking =
          delayMeasured &&
          mdf.leakEstimate > duckingLeakThreshold &&
          speechGainAvg < duckingSpeechGainThreshold;
        if (
          nonlinearDucking ||
          residualAboveNoiseDb > uncontrolledDb ||
          recent > uncontrolledDb
        )
          controlled = false;
        else if (
          observed >= decisionSeconds &&
          residualHistory.length >= minActiveHistoryFrames &&
          residualAboveNoiseDb <= controlledDb
        )
          controlled = true;
      }

      if (controlled) {
        uncontrolledFrames = 0;
        echoWarning = false;
      } else if (delayMeasured || saturated) {
        uncontrolledFrames++;
        if (uncontrolledFrames >= echoWarningFrames) echoWarning = true;
      }
    }
    return output;
  }

  function recordTrack() {
    for (let band = 0; band < trackBands; band++) {
      let out = 0;
      let ref = 0;
      for (let k = bandEdges[band]!; k < bandEdges[band + 1]!; k++) {
        out += outputPower[k]!;
        ref += referenceSpread[k]!;
      }
      outTrack[band * trackFrames + trackIndex] = Math.log(out + 1e-9);
      refTrack[band * trackFrames + trackIndex] = Math.log(ref + 1e-9);
    }
    trackIndex = (trackIndex + 1) % trackFrames;
    trackFilled = Math.min(trackFrames, trackFilled + 1);
  }

  /**
   * How closely the output's band energies have followed the playback's
   * over the last ~250 ms: the mean, across bands, of their correlation over
   * time. Leftover echo rises and falls with the playback even when
   * distorted; a user talking over it follows their own rhythm.
   */
  function echoTracking(): number {
    if (trackFilled < trackFrames) return 0;
    let total = 0;
    let bands = 0;
    for (let band = 0; band < trackBands; band++) {
      const o = band * trackFrames;
      let sumA = 0;
      let sumB = 0;
      for (let i = 0; i < trackFrames; i++) {
        sumA += outTrack[o + i]!;
        sumB += refTrack[o + i]!;
      }
      const meanA = sumA / trackFrames;
      const meanB = sumB / trackFrames;
      let covariance = 0;
      let varianceA = 0;
      let varianceB = 0;
      for (let i = 0; i < trackFrames; i++) {
        const a = outTrack[o + i]! - meanA;
        const b = refTrack[o + i]! - meanB;
        covariance += a * b;
        varianceA += a * a;
        varianceB += b * b;
      }
      // A band the playback leaves still says nothing either way.
      if (varianceB < 1e-3 * trackFrames) continue;
      total += covariance / Math.sqrt(varianceA * varianceB + 1e-12);
      bands++;
    }
    return bands ? total / bands : 0;
  }

  return {
    frameSize: n,
    process,
    get delayMs() {
      return echoDelay === undefined ? undefined : (echoDelay * 1000) / rate;
    },
    get controlled() {
      return controlled;
    },
    get bargeIn() {
      return (
        controlled &&
        quietFrames <= recentReferenceFrames &&
        lastShape <= echoTrackingThreshold
      );
    },
    get echoWarning() {
      return echoWarning;
    },
    get referencePlaying() {
      return quietFrames === 0;
    },
    get referenceRecent() {
      return quietFrames <= recentReferenceFrames;
    },
    get stats() {
      return {
        delayMeasured,
        reductionDb,
        residualAboveNoiseDb,
        observedSeconds: (residualHistory.length * n) / rate,
        leak: mdf.leakEstimate,
        echoTracking: lastShape,
      };
    },
  };
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}
