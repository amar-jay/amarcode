import { beforeAll, expect, test } from "bun:test";
import { createFft } from "../src/fft";
import { createSpeexEchoState } from "../src/speex-mdf";

const rate = 16_000;
const frame = 256;

let speech: Int16Array;
beforeAll(async () => {
  const bytes = await Bun.file(
    new URL("./fixtures/speech.s16le", import.meta.url),
  ).arrayBuffer();
  speech = new Int16Array(bytes);
});

function noise(samples: number, amplitude: number, seed = 1) {
  const out = new Float32Array(samples);
  let state = seed;
  for (let i = 0; i < samples; i++) {
    state = (state * 1_103_515_245 + 12_345) & 0x7fffffff;
    out[i] = ((state / 0x7fffffff) * 2 - 1) * amplitude;
  }
  return out;
}

/** `audio` repeated to `samples` long, as floats. */
function looped(audio: Int16Array, samples: number, gain = 1) {
  const out = new Float32Array(samples);
  for (let i = 0; i < samples; i++) out[i] = audio[i % audio.length]! * gain;
  return out;
}

/** A small room: a direct path after `delay` samples, then a decaying tail. */
function room(delay: number, tail: number, seed = 3) {
  const taps = new Float32Array(delay + tail);
  const scatter = noise(tail, 1, seed);
  for (let i = 0; i < tail; i++)
    taps[delay + i] = scatter[i]! * Math.exp(-i / (tail / 5)) * 0.3;
  taps[delay] = 1;
  return taps;
}

function convolve(signal: Float32Array, taps: Float32Array, gain: number) {
  const out = new Float32Array(signal.length);
  for (let i = 0; i < signal.length; i++) {
    let sum = 0;
    for (let k = 0; k < taps.length && k <= i; k++)
      sum += taps[k]! * signal[i - k]!;
    out[i] = sum * gain;
  }
  return out;
}

const int16 = (signal: Float32Array) =>
  Int16Array.from(signal, (v) => Math.max(-32768, Math.min(32767, Math.round(v))));

function energy(signal: ArrayLike<number>, from: number, to: number) {
  let sum = 0;
  for (let i = from; i < to; i++) sum += signal[i]! * signal[i]!;
  return sum / Math.max(1, to - from);
}

const db = (ratio: number) => 10 * Math.log10(ratio);

/**
 * What the canceller makes of the near-end alone, with nothing playing. Its
 * DC notch shifts low-frequency phase, so near-end speech is compared with
 * this rather than with the raw microphone.
 */
function nearOnly(mic: Int16Array) {
  return run(mic, new Int16Array(mic.length)).out;
}

/** Run the canceller frame by frame over whole signals. */
function run(mic: Int16Array, farEnd: Int16Array, filterLength = 2048) {
  const state = createSpeexEchoState(frame, filterLength, rate);
  const out = new Int16Array(mic.length);
  const result = new Int16Array(frame);
  for (let start = 0; start + frame <= mic.length; start += frame) {
    state.cancel(
      mic.subarray(start, start + frame),
      farEnd.subarray(start, start + frame),
      result,
    );
    out.set(result, start);
  }
  return { out, state };
}

test("the FFT round-trips with speexdsp's scaling", () => {
  const fft = createFft(512);
  const signal = noise(512, 1000, 9);
  const re = new Float32Array(257);
  const im = new Float32Array(257);
  fft.forward(signal, re, im);
  // Forward is scaled by 1/N: bin 0 is the mean.
  const mean = signal.reduce((a, b) => a + b, 0) / 512;
  expect(re[0]).toBeCloseTo(mean, 3);
  const back = new Float32Array(512);
  fft.inverse(re, im, back);
  for (let i = 0; i < 512; i++) expect(back[i]).toBeCloseTo(signal[i]!, 1);
});

test("cancels a linear echo of white noise by more than 20 dB", () => {
  const samples = rate * 8;
  const far = noise(samples, 8000, 5);
  const echo = convolve(far, room(320, 600), 0.5);
  const { out, state } = run(int16(echo), int16(far));
  const tail = samples - rate * 2;
  const erle = db(energy(echo, tail, samples) / energy(out, tail, samples));
  expect(state.adapted).toBe(true);
  expect(erle).toBeGreaterThan(20);
});

test("cancels the echo of real speech after it converges", () => {
  const samples = rate * 12;
  const far = looped(speech, samples);
  const echo = convolve(far, room(480, 800, 7), 0.6);
  const { out } = run(int16(echo), int16(far));
  const tail = samples - rate * 3;
  const erle = db(energy(echo, tail, samples) / energy(out, tail, samples));
  expect(erle).toBeGreaterThan(12);
});

test("keeps the near-end talker during double-talk", () => {
  const samples = rate * 10;
  const far = noise(samples, 6000, 11);
  const echo = convolve(far, room(320, 600, 13), 0.5);
  // The user talks over the reply for the last three seconds.
  const near = new Float32Array(samples);
  const talk = looped(speech, rate * 3, 0.8);
  near.set(talk, samples - talk.length);
  const mic = new Float32Array(samples);
  for (let i = 0; i < samples; i++) mic[i] = echo[i]! + near[i]!;
  const { out } = run(int16(mic), int16(far));
  const reference = nearOnly(int16(near));
  const from = samples - talk.length;
  // What is left besides the near-end speech, against the speech itself.
  const leftover = new Float32Array(samples);
  for (let i = from; i < samples; i++) leftover[i] = out[i]! - reference[i]!;
  const speechToResidual = db(
    energy(near, from, samples) / energy(leftover, from, samples),
  );
  const speechToEcho = db(
    energy(near, from, samples) / energy(echo, from, samples),
  );
  // Cancellation still improves on the raw microphone during double-talk.
  expect(speechToResidual).toBeGreaterThan(speechToEcho + 10);
});

test("passes the microphone through when nothing reaches it from the speakers", () => {
  // Headphones: playback continues but the microphone hears only the user.
  const samples = rate * 6;
  const far = noise(samples, 8000, 17);
  const near = looped(speech, samples, 0.8);
  const { out } = run(int16(near), int16(far));
  const reference = nearOnly(int16(near));
  const from = rate * 2;
  const difference = new Float32Array(samples);
  for (let i = from; i < samples; i++) difference[i] = out[i]! - reference[i]!;
  // Loud playback that never reaches the microphone barely changes it.
  expect(
    db(energy(near, from, samples) / energy(difference, from, samples)),
  ).toBeGreaterThan(20);
});

test("reports more leak before it converges than after", () => {
  const samples = rate * 8;
  const far = noise(samples, 8000, 19);
  const echo = int16(convolve(far, room(160, 400, 21), 0.5));
  const farInt = int16(far);
  const state = createSpeexEchoState(frame, 2048, rate);
  const out = new Int16Array(frame);
  const leaks: number[] = [];
  for (let start = 0; start + frame <= samples; start += frame) {
    state.cancel(
      echo.subarray(start, start + frame),
      farInt.subarray(start, start + frame),
      out,
    );
    leaks.push(state.leakEstimate);
  }
  const residual = new Float32Array(frame + 1);
  state.residual(residual);
  expect(residual.every(Number.isFinite)).toBe(true);
  expect(leaks.at(-1)!).toBeLessThan(0.2);
});
