import { beforeAll, expect, test } from "bun:test";
import { createEchoCanceller, type EchoCanceller } from "../src/echo-canceller";
import { createTurnDetector } from "../src/speech-turns";
import { loadTenVad, type SpeechModel } from "../src/ten-vad";
import { buildScene, frame, loadFixture, rate, type Scene } from "./echo-scene";

// Synthetic rooms around Amarbot's real speech detector: echo of a reply
// (`speech.s16le`), a user talking over it (`near.s16le`, another voice),
// background noise, and device delays from wired to Bluetooth.

let reply: Int16Array;
let user: Int16Array;
let model: SpeechModel;

beforeAll(async () => {
  reply = await loadFixture("speech.s16le");
  user = await loadFixture("near.s16le");
  model = await loadTenVad();
});

type CancellerScene = Scene & { initialDelayMs?: number };

type Result = {
  canceller: EchoCanceller;
  controlledAt?: number;
  /** After 5 s: share of echo-only frames the detector calls speech. */
  echoVoiced: number;
  /** Share of the user's frames the detector calls speech. */
  userVoiced?: number;
  /** After 5 s, echo-only turns with the thresholds used while playing. */
  falseTurns: number;
  /** Raw microphone over output, first second of playback, in dB. */
  firstSecondReductionDb: number;
};

function play(scene: CancellerScene): Result {
  const { microphone: mic, reference, lead, userStart, userEnd } = buildScene(
    scene,
    reply,
    user,
  );
  const samples = mic.length;
  const canceller = createEchoCanceller(
    scene.initialDelayMs === undefined ? {} : { initialDelayMs: scene.initialDelayMs },
  );
  const strict = createTurnDetector();
  let controlledAt: number | undefined;
  let echoFrames = 0;
  let echoVoiced = 0;
  let userFrames = 0;
  let userVoiced = 0;
  let falseTurns = 0;
  let micFirst = 0;
  let outFirst = 0;
  for (let start = 0; start + frame <= samples; start += frame) {
    const input = mic.subarray(start, start + frame);
    const out = canceller.process(input, reference.subarray(start, start + frame));
    if (canceller.controlled) controlledAt ??= start / rate;
    if (start >= lead + frame && start < lead + rate) {
      for (let i = 0; i < frame; i++) {
        micFirst += input[i]! ** 2;
        outFirst += out[i]! ** 2;
      }
    }
    const probability = model.probability(out);
    // The output lags the microphone by one frame.
    const at = start - frame;
    const userTalking = at >= userStart && at < userEnd;
    const echoOnly = at < userStart || at >= userEnd + rate;
    if (userTalking) {
      userFrames++;
      if (probability >= 0.5) userVoiced++;
    }
    if (start >= rate * 5) {
      if (strict.observe(probability, start, true) === "started" && echoOnly)
        falseTurns++;
      if (echoOnly) {
        echoFrames++;
        if (probability >= 0.5) echoVoiced++;
      }
    }
  }
  return {
    canceller,
    controlledAt,
    echoVoiced: echoVoiced / Math.max(1, echoFrames),
    ...(userFrames ? { userVoiced: userVoiced / userFrames } : {}),
    falseTurns,
    firstSecondReductionDb: 10 * Math.log10((micFirst + 1) / (outFirst + 1)),
  };
}

test("removes loud laptop-speaker echo until it no longer sounds like speech", () => {
  const result = play({ delayMs: 120, echo: 1, noise: 200 });
  expect(result.canceller.delayMs).toBeCloseTo(120, 0);
  expect(result.controlledAt).toBeLessThan(6);
  expect(result.canceller.stats.reductionDb).toBeGreaterThan(30);
  expect(result.echoVoiced).toBeLessThan(0.1);
  expect(result.falseTurns).toBe(0);
});

test("measures a Bluetooth-length delay and cancels behind it", () => {
  const result = play({ delayMs: 280, echo: 0.5 });
  expect(result.canceller.delayMs).toBeCloseTo(280, 0);
  expect(result.canceller.stats.delayMeasured).toBe(true);
  expect(result.controlledAt).toBeLessThan(6);
  expect(result.falseTurns).toBe(0);
});

test("still hears the user talking over a reply", () => {
  const result = play({ delayMs: 120, echo: 1, noise: 200, userAt: 7 });
  expect(result.controlledAt).toBeLessThan(6);
  expect(result.userVoiced).toBeGreaterThan(0.7);
});

test("leaves the microphone alone with headphones", () => {
  const quiet = play({ delayMs: 0, echo: 0 });
  expect(quiet.controlledAt).toBeLessThan(4);
  expect(quiet.falseTurns).toBe(0);
  const talking = play({ delayMs: 0, echo: 0, userAt: 6 });
  expect(talking.userVoiced).toBeGreaterThan(0.8);
});

test("never reports clipped echo it cannot remove as under control", () => {
  // A clipping microphone, as on a laptop at high volume: barge-in must stay off.
  const result = play({ delayMs: 120, echo: 3, noise: 200 });
  expect(result.controlledAt).toBeUndefined();
  expect(result.canceller.controlled).toBe(false);
});

test("a delay learned earlier on the device cancels from the first second", () => {
  const cold = play({ delayMs: 280, echo: 0.5, seconds: 4 });
  const warm = play({ delayMs: 280, echo: 0.5, seconds: 4, initialDelayMs: 280 });
  expect(warm.firstSecondReductionDb).toBeGreaterThan(
    cold.firstSecondReductionDb + 3,
  );
  expect(warm.canceller.delayMs).toBeCloseTo(280, 0);
});

test("leading digital-zero startup frames and loud fan noise do not poison the noise floor", () => {
  const built = buildScene({ delayMs: 175, echo: 1, noise: 4_000, userAt: 7 }, reply, user);
  // Some audio stacks emit silent frames when first opening a microphone.
  built.microphone.fill(0, 0, frame * 4);
  const canceller = createEchoCanceller();
  const strict = createTurnDetector();
  let controlledAt: number | undefined;
  let echoFrames = 0;
  let echoVoiced = 0;
  let falseTurns = 0;
  let userFrames = 0;
  let userVoiced = 0;
  for (let start = 0; start + frame <= built.microphone.length; start += frame) {
    const out = canceller.process(
      built.microphone.subarray(start, start + frame),
      built.reference.subarray(start, start + frame),
    );
    if (canceller.controlled) controlledAt ??= start / rate;
    const probability = model.probability(out);
    const at = start - frame;
    const echoOnly = at < built.userStart || at >= built.userEnd + rate;
    if (at >= built.userStart && at < built.userEnd) {
      userFrames++;
      if (probability >= 0.5) userVoiced++;
    }
    if (start >= rate * 5 && echoOnly) {
      if (strict.observe(probability, start, true) === "started") falseTurns++;
      echoFrames++;
      if (probability >= 0.5) echoVoiced++;
    }
  }
  expect(controlledAt).toBeLessThan(6);
  expect(canceller.stats.residualAboveNoiseDb).toBeLessThan(4);
  expect(echoVoiced / Math.max(1, echoFrames)).toBeLessThan(0.1);
  expect(falseTurns).toBe(0);
  // Over noise=4000, raw user speech without echo scores ~0.69.
  expect(userVoiced / userFrames).toBeGreaterThan(0.5);
});

test("heavy clipping under loud fan noise stays uncontrolled while still suppressing echo", () => {
  // Low-frequency fan noise must not mask speech-band clipping harmonics or
  // let heavy nonlinear post-filter ducking report echo as under control.
  const result = play({ delayMs: 175, echo: 5, noise: 4_000 });
  expect(result.controlledAt).toBeUndefined();
  expect(result.canceller.controlled).toBe(false);
  expect(result.canceller.echoWarning).toBe(true);
  expect(result.canceller.stats.reductionDb).toBeGreaterThan(18);
});

test("suppresses moderately clipped echo without reporting it under control", () => {
  const result = play({ delayMs: 120, echo: 2, noise: 200 });
  expect(result.controlledAt).toBeUndefined();
  expect(result.canceller.controlled).toBe(false);
  expect(result.canceller.echoWarning).toBe(true);
  expect(result.canceller.stats.reductionDb).toBeGreaterThan(28);
});

test("quiet echo under loud fan noise still reaches controlled", () => {
  const result = play({ delayMs: 175, echo: 0.2, noise: 4_000 });
  expect(result.controlledAt).toBeLessThan(6);
  expect(result.canceller.controlled).toBe(true);
  expect(result.canceller.echoWarning).toBe(false);
  expect(result.falseTurns).toBe(0);
});

test("echoWarning stays off for controllable echo and clears once volume is lowered", () => {
  expect(play({ delayMs: 0, echo: 0 }).canceller.echoWarning).toBe(false);
  expect(play({ delayMs: 120, echo: 1, noise: 200 }).canceller.echoWarning).toBe(false);
  expect(play({ delayMs: 280, echo: 0.5 }).canceller.echoWarning).toBe(false);

  // Start with clipping echo for 8 s, then lower speaker/mic level to clean linear echo.
  const loud = buildScene({ delayMs: 120, echo: 3, noise: 200, seconds: 8 }, reply, user);
  const reduced = buildScene({ delayMs: 120, echo: 0.5, noise: 200, seconds: 10 }, reply, user);
  const canceller = createEchoCanceller();
  for (let start = 0; start + frame <= loud.microphone.length; start += frame) {
    canceller.process(
      loud.microphone.subarray(start, start + frame),
      loud.reference.subarray(start, start + frame),
    );
  }
  expect(canceller.echoWarning).toBe(true);
  // Skip the quiet lead-in of `reduced` so playback continues smoothly at the lower level.
  for (let start = reduced.lead; start + frame <= reduced.microphone.length; start += frame) {
    canceller.process(
      reduced.microphone.subarray(start, start + frame),
      reduced.reference.subarray(start, start + frame),
    );
  }
  expect(canceller.controlled).toBe(true);
  expect(canceller.echoWarning).toBe(false);
});


