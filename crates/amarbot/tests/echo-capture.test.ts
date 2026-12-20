import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { createSpeechTrack } from "../src/speech-input";
import { loadTenVad, type SpeechModel } from "../src/ten-vad";
import { buildScene, frame, loadFixture, rate, type Scene } from "./echo-scene";

// Hands-free capture with a playback reference: the speech track cancels
// echo before detection, and `bargeIn: "auto"` lets speech interrupt a
// reply only once the echo of what is playing is measured as under control.

let reply: Int16Array;
let user: Int16Array;
let model: SpeechModel;

beforeAll(async () => {
  reply = await loadFixture("speech.s16le");
  user = await loadFixture("near.s16le");
});

// TEN VAD keeps state between frames: a fresh instance per test.
beforeEach(async () => {
  model = await loadTenVad();
});
afterEach(() => model.close());

/** The fixture's leading silence: the user's first word starts this late. */
const userOnsetSeconds = 0.32;

function listen(scene: Scene, options: { reference?: boolean } = {}) {
  const built = buildScene(scene, reply, user);
  const track = createSpeechTrack(model);
  // Like a playback engine's isPlaying(): audio is actually coming out.
  let playing = false;
  const starts: number[] = [];
  let index = 0;
  let controlledAt: number | undefined;
  track.listen(
    (phase) => {
      if (phase === "started") starts.push(index / rate);
    },
    () => playing,
    "auto",
  );
  for (; index + frame <= built.microphone.length; index += frame) {
    let energy = 0;
    for (let i = index; i < index + frame; i++)
      energy += built.reference[i]! * built.reference[i]!;
    playing = energy / frame > 1_000;
    track.push(
      built.microphone.subarray(index, index + frame),
      options.reference === false
        ? undefined
        : built.reference.subarray(index, index + frame),
    );
    if (track.echo?.bargeIn) controlledAt ??= index / rate;
  }
  return { starts, controlledAt, echo: track.echo, built };
}

test("echo of a reply never opens a hands-free turn", () => {
  const result = listen({ delayMs: 120, echo: 1, noise: 200 });
  expect(result.controlledAt).toBeLessThan(6);
  expect(result.starts).toEqual([]);
});

test("once echo is under control, the user can talk over a reply", () => {
  const result = listen({ delayMs: 120, echo: 1, noise: 200, userAt: 7 });
  expect(result.controlledAt).toBeLessThan(7);
  expect(result.starts.length).toBe(1);
  // The turn opens within 300 ms of the user's first word.
  const onset = 7 + userOnsetSeconds;
  expect(result.starts[0]!).toBeGreaterThan(onset - 0.05);
  expect(result.starts[0]!).toBeLessThan(onset + 0.3);
});

test("without a playback reference, speech over a reply is ignored", () => {
  const result = listen(
    { delayMs: 120, echo: 1, noise: 200, userAt: 7 },
    { reference: false },
  );
  expect(result.echo).toBeUndefined();
  expect(result.starts).toEqual([]);
});

test("echo the canceller cannot remove keeps barge-in off", () => {
  // A clipping microphone: the user is not heard over the reply, as today,
  // rather than the reply interrupting itself.
  const result = listen({ delayMs: 120, echo: 3, noise: 200, userAt: 7 });
  expect(result.controlledAt).toBeUndefined();
  expect(result.starts).toEqual([]);
});

test("with headphones, barge-in turns on and the user is heard", () => {
  const result = listen({ delayMs: 0, echo: 0, userAt: 6 });
  expect(result.controlledAt).toBeLessThan(4);
  expect(result.starts.length).toBe(1);
  const onset = 6 + userOnsetSeconds;
  expect(result.starts[0]!).toBeGreaterThan(onset - 0.05);
  expect(result.starts[0]!).toBeLessThan(onset + 0.3);
});

test("echo appearing mid-session switches barge-in off again", () => {
  // Headphones come off at 7 s: no echo was ever learned, then loud echo.
  const built = buildScene(
    { delayMs: 120, echo: 1, noise: 200, echoFrom: 7, seconds: 12 },
    reply,
    user,
  );
  const track = createSpeechTrack(model);
  let index = 0;
  let playing = false;
  const starts: number[] = [];
  let controlledBefore = false;
  let offAt: number | undefined;
  track.listen(
    (phase) => {
      if (phase === "started") starts.push(index / rate);
    },
    () => playing,
    "auto",
  );
  for (; index + frame <= built.microphone.length; index += frame) {
    let energy = 0;
    for (let i = index; i < index + frame; i++)
      energy += built.reference[i]! * built.reference[i]!;
    playing = energy / frame > 1_000;
    track.push(
      built.microphone.subarray(index, index + frame),
      built.reference.subarray(index, index + frame),
    );
    const t = index / rate;
    if (t > 6.5 && t < 7) controlledBefore ||= track.echo!.controlled;
    if (t >= 7 && !track.echo!.controlled) offAt ??= t;
  }
  expect(controlledBefore).toBe(true);
  expect(offAt).toBeDefined();
  expect(offAt! - 7).toBeLessThan(1.5);
  expect(starts).toEqual([]);
});

test("clipping invalidates a previously clean playback path", () => {
  const result = listen({
    delayMs: 120,
    echo: 6,
    noise: 200,
    echoFrom: 7,
    seconds: 12,
  });
  expect(result.controlledAt).toBeLessThan(7);
  expect(result.starts).toEqual([]);
  expect(result.echo?.controlled).toBe(false);
});

test("recordings carry the cancelled signal", () => {
  const built = buildScene({ delayMs: 120, echo: 1, noise: 200 }, reply, user);
  const track = createSpeechTrack(model);
  let turn = track.beginTurn("manual");
  let index = 0;
  for (; index + frame <= built.microphone.length; index += frame) {
    // Record the last two seconds, after the canceller has converged.
    if (index === built.microphone.length - 2 * rate) {
      turn.stop();
      turn = track.beginTurn("manual");
    }
    track.push(
      built.microphone.subarray(index, index + frame),
      built.reference.subarray(index, index + frame),
    );
  }
  const recorded = turn.stop().audio;
  const raw = built.microphone.subarray(built.microphone.length - recorded.length);
  const energy = (audio: Int16Array) =>
    audio.reduce((sum, sample) => sum + sample * sample, 0) / audio.length;
  expect(10 * Math.log10(energy(raw) / energy(recorded))).toBeGreaterThan(25);
});

test("high-latency echo tail after playback ends does not open a false turn", () => {
  // 1,110 ms device latency exceeds the fixed 400 ms hangover; playback mode
  // must stay active while the delayed reference is still arriving.
  const built = buildScene({ delayMs: 1_110, echo: 1, noise: 4_000, seconds: 8 }, reply, user);
  const tailSamples = rate * 2;
  const total = built.microphone.length + tailSamples;
  const reference = new Int16Array(total);
  reference.set(built.reference);
  const microphone = new Int16Array(total);
  microphone.set(built.microphone);
  // Delay the last 1,110 ms of playback into the silent tail, plus fan noise.
  const delaySamples = Math.round((1_110 * rate) / 1000);
  for (let i = built.microphone.length; i < total; i++) {
    const delayedRef = i - delaySamples < built.reference.length ? built.reference[i - delaySamples]! : 0;
    const fanSample = built.microphone[i % built.lead]!;
    microphone[i] = Math.max(-32768, Math.min(32767, delayedRef + fanSample));
  }
  microphone.fill(0, 0, frame * 3);

  const track = createSpeechTrack(model);
  let playbackActive = false;
  const starts: number[] = [];
  let index = 0;
  track.listen(
    (phase) => {
      if (phase === "started") starts.push(index / rate);
    },
    () => playbackActive,
    "auto",
  );
  for (; index + frame <= total; index += frame) {
    playbackActive = index >= built.lead && index < built.microphone.length;
    track.push(
      microphone.subarray(index, index + frame),
      reference.subarray(index, index + frame),
    );
  }
  expect(track.echo?.delayMs).toBeCloseTo(1_110, 0);
  expect(starts).toEqual([]);
});

test("notifies onEchoWarning when echo stays uncontrolled and clears when volume drops", () => {
  const warnings: boolean[] = [];
  const track = createSpeechTrack(model, {
    onEchoWarning: (active) => warnings.push(active),
  });
  const loud = buildScene({ delayMs: 120, echo: 3, noise: 200, seconds: 8 }, reply, user);
  const quiet = buildScene({ delayMs: 120, echo: 0.5, noise: 200, seconds: 10 }, reply, user);
  for (let i = 0; i + frame <= loud.microphone.length; i += frame) {
    track.push(
      loud.microphone.subarray(i, i + frame),
      loud.reference.subarray(i, i + frame),
    );
  }
  expect(track.echo?.echoWarning).toBe(true);
  for (let i = quiet.lead; i + frame <= quiet.microphone.length; i += frame) {
    track.push(
      quiet.microphone.subarray(i, i + frame),
      quiet.reference.subarray(i, i + frame),
    );
  }
  expect(track.echo?.echoWarning).toBe(false);
  expect(warnings).toEqual([true, false]);
});

