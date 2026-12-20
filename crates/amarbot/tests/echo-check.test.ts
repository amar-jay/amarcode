import { beforeAll, expect, test } from "bun:test";
import {
  analyzeEchoFrames,
  runEchoPass,
  type EchoCheckPlayback,
  type EchoFrame,
} from "../src/echo-check";
import type { SpeechInput, SpeechInputOptions } from "../src/speech-input";
import { msToSamples } from "../src/speech-turns";
import {
  loadTenVad,
  speechFrameSamples,
  type SpeechModel,
} from "../src/ten-vad";

let model: SpeechModel;
let speech: Int16Array;

beforeAll(async () => {
  model = await loadTenVad();
  const bytes = await Bun.file(
    new URL("./fixtures/speech.s16le", import.meta.url),
  ).arrayBuffer();
  speech = new Int16Array(bytes);
});

function scaled(audio: Int16Array, gain: number) {
  return audio.map((sample) => Math.round(sample * gain));
}

function noise(ms: number, amplitude: number, seed = 11) {
  const samples = new Int16Array(msToSamples(ms));
  let state = seed;
  for (let index = 0; index < samples.length; index++) {
    state = (state * 1_103_515_245 + 12_345) & 0x7fffffff;
    samples[index] = ((state / 0x7fffffff) * 2 - 1) * amplitude * 32767;
  }
  return samples;
}

/** Score audio with the real model in 16 ms frames, marked playing or not. */
function frames(audio: Int16Array, playing: boolean): EchoFrame[] {
  const result: EchoFrame[] = [];
  for (
    let offset = 0;
    offset + speechFrameSamples <= audio.length;
    offset += speechFrameSamples
  ) {
    const samples = audio.slice(offset, offset + speechFrameSamples);
    result.push({ samples, probability: model.probability(samples), playing });
  }
  return result;
}

test("loud echo of a spoken reply registers as speech and opens turns", () => {
  const result = analyzeEchoFrames([
    ...frames(noise(1_000, 0.001), false),
    ...frames(speech, true),
    ...frames(noise(1_000, 0.001), false),
  ]);
  expect(result.playbackMs).toBeGreaterThan(1_000);
  expect(result.echoAboveNoiseDb).toBeGreaterThan(20);
  expect(result.voicedPlaybackMs).toBeGreaterThan(300);
  expect(result.maxProbability).toBeGreaterThan(0.8);
  expect(result.falseTurns.normal).toBeGreaterThanOrEqual(1);
  expect(result.falseTurns.playback).toBeGreaterThanOrEqual(1);
  // With barge-in off, echo that ends with playback opens nothing.
  expect(result.falseTurns.bargeInOff).toBe(0);
});

test("echo arriving after playback is reported done stays inside the hangover", () => {
  // Output and input latency: the last 200 ms of the echo arrive after the
  // engine says playback ended.
  const tail = msToSamples(200);
  const result = analyzeEchoFrames([
    ...frames(noise(1_000, 0.001), false),
    ...frames(speech.slice(0, speech.length - tail), true),
    ...frames(speech.slice(speech.length - tail), false),
    ...frames(noise(1_000, 0.001), false),
  ]);
  expect(result.falseTurns.bargeInOff).toBe(0);
});

test("cancelled echo stays at the noise floor and opens no turns", () => {
  const result = analyzeEchoFrames([
    ...frames(noise(1_000, 0.001), false),
    ...frames(noise(speech.length / 16, 0.001, 23), true),
    ...frames(noise(1_000, 0.001, 31), false),
  ]);
  expect(Math.abs(result.echoAboveNoiseDb)).toBeLessThan(3);
  expect(result.voicedPlaybackMs).toBe(0);
  expect(result.falseTurns).toEqual({ auto: 0, bargeInOff: 0, playback: 0, normal: 0 });
});

test("quiet residual echo can pass the playback thresholds but not normal ones", () => {
  // Not asserted exactly: it depends on the model. Both counts must be
  // consistent: the stricter playback thresholds never open more turns.
  const result = analyzeEchoFrames([
    ...frames(noise(1_000, 0.001), false),
    ...frames(scaled(speech, 0.05), true),
    ...frames(noise(1_000, 0.001), false),
  ]);
  expect(result.falseTurns.playback).toBeLessThanOrEqual(
    result.falseTurns.normal,
  );
});

test("playback that never starts reports no playback", () => {
  const result = analyzeEchoFrames(frames(noise(1_000, 0.001), false));
  expect(result.playbackMs).toBe(0);
  expect(result.echoAboveNoiseDb).toBe(0);
  expect(result.falseTurns).toEqual({ auto: 0, bargeInOff: 0, playback: 0, normal: 0 });
});

/** Capture that emits one frame per tick, loud while playback plays. */
function fakeCapture(playback: { isPlaying(): boolean }) {
  let closed = false;
  const speechInput = async (
    _microphone: MediaStreamTrack,
    options: SpeechInputOptions,
  ): Promise<SpeechInput> => {
    const timer = setInterval(() => {
      if (closed) return;
      const loud = playback.isPlaying();
      options.onFrame?.(
        new Int16Array(speechFrameSamples).fill(loud ? 8_000 : 10),
        loud ? 0.95 : 0.01,
      );
    }, 2);
    return {
      delayMs: 0,
      async resume() {},
      setMuted() {},
      async start() {},
      stop() {},
      beginTurn: () => ({
        stop: () => ({ heard: false, voicedMs: 0, audio: new Int16Array(0) }),
      }),
      close() {
        closed = true;
        clearInterval(timer);
      },
    };
  };
  return { speechInput, closed: () => closed };
}

function fakePlayback(durationMs: number | undefined) {
  let playing = false;
  let stops = 0;
  const playback: EchoCheckPlayback & { stops(): number } = {
    play(_text, _id, onStarted, onEnded) {
      playing = true;
      onStarted?.();
      if (durationMs !== undefined)
        setTimeout(() => {
          playing = false;
          onEnded?.();
        }, durationMs);
    },
    stop() {
      playing = false;
      stops++;
    },
    isPlaying: () => playing,
    stops: () => stops,
  };
  return playback;
}

const microphone = (echoCancellation?: boolean) =>
  ({
    getSettings: () =>
      echoCancellation === undefined ? {} : { echoCancellation },
  }) as MediaStreamTrack;

test("a pass records the lead-in, playback, and tail, then releases capture", async () => {
  const playback = fakePlayback(80);
  const capture = fakeCapture(playback);
  const result = await runEchoPass({
    microphone: microphone(true),
    playback,
    text: "Echo check.",
    requestedEchoCancellation: true,
    quietMs: 40,
    tailMs: 40,
    speechInput: capture.speechInput,
  });
  expect(result.requestedEchoCancellation).toBe(true);
  expect(result.reportedEchoCancellation).toBe(true);
  expect(result.playbackMs).toBeGreaterThan(0);
  expect(result.echoAboveNoiseDb).toBeGreaterThan(40);
  expect(result.falseTurns.normal).toBe(1);
  expect(capture.closed()).toBe(true);
  expect(playback.stops()).toBeGreaterThan(0);
});

test("a pass gives up on playback that never ends", async () => {
  const playback = fakePlayback(undefined);
  const capture = fakeCapture(playback);
  const result = await runEchoPass({
    microphone: microphone(),
    playback,
    text: "Echo check.",
    requestedEchoCancellation: false,
    quietMs: 20,
    tailMs: 20,
    maxPlaybackMs: 60,
    speechInput: capture.speechInput,
  });
  expect(result.reportedEchoCancellation).toBeUndefined();
  expect(capture.closed()).toBe(true);
});

test("aborting a pass stops playback and releases capture", async () => {
  const playback = fakePlayback(undefined);
  const capture = fakeCapture(playback);
  const controller = new AbortController();
  const pass = runEchoPass({
    microphone: microphone(true),
    playback,
    text: "Echo check.",
    requestedEchoCancellation: true,
    quietMs: 20,
    signal: controller.signal,
    speechInput: capture.speechInput,
  });
  setTimeout(() => controller.abort(new Error("cancelled")), 50);
  await expect(pass).rejects.toThrow("cancelled");
  expect(capture.closed()).toBe(true);
  expect(playback.isPlaying()).toBe(false);
});

test("a microphone that sends nothing fails the pass", async () => {
  const playback = fakePlayback(10);
  const silentInput = async (): Promise<SpeechInput> => ({
    delayMs: 0,
    async resume() {},
    setMuted() {},
    async start() {},
    stop() {},
    beginTurn: () => ({
      stop: () => ({ heard: false, voicedMs: 0, audio: new Int16Array(0) }),
    }),
    close() {},
  });
  await expect(
    runEchoPass({
      microphone: microphone(true),
      playback,
      text: "Echo check.",
      requestedEchoCancellation: true,
      quietMs: 20,
      speechInput: silentInput,
    }),
  ).rejects.toThrow("no audio");
});
