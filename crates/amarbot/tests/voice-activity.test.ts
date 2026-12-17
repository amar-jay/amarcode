import { expect, test } from "bun:test";
import {
  createVoiceActivityDetector,
  defaultSilenceMs,
} from "../src/voice-activity";

/** Silent 20 ms frames that keep a turn open before the one that ends it. */
const silenceFrames = defaultSilenceMs / 20 - 1;

test("calibrates above the minimum RMS without treating steady room noise as speech", () => {
  const detector = createVoiceActivityDetector();
  detector.calibrate();
  for (let frame = 0; frame < 100; frame++) {
    expect(detector.observe(0.025, 20, false)).toBeUndefined();
  }
  expect(detector.observe(0.065, 20, false)).toBeUndefined();
  expect(detector.observe(0.065, 20, false)).toBeUndefined();
  expect(detector.observe(0.065, 20, false)).toBe("started");
  for (let frame = 0; frame < silenceFrames; frame++) {
    expect(detector.observe(0.035, 20, false)).toBeUndefined();
  }
  expect(detector.observe(0.035, 20, false)).toBe("ended");
});

test("ignores initial zero warmup frames during calibration while allowing silent mics", () => {
  const noisy = createVoiceActivityDetector();
  noisy.calibrate();
  expect(noisy.observe(0, 20, false)).toBeUndefined();
  expect(noisy.observe(0, 20, false)).toBeUndefined();
  expect(noisy.observe(0.004, 20, false)).toBeUndefined();
  for (let frame = 0; frame < 5; frame++) {
    expect(noisy.observe(0.025, 20, false)).toBeUndefined();
  }
  for (let frame = 0; frame < 20; frame++) {
    expect(noisy.observe(0.025, 20, false)).toBeUndefined();
  }
  expect(noisy.observe(0.065, 20, false)).toBeUndefined();
  expect(noisy.observe(0.065, 20, false)).toBeUndefined();
  expect(noisy.observe(0.065, 20, false)).toBe("started");

  const silent = createVoiceActivityDetector();
  silent.calibrate();
  for (let frame = 0; frame < 8; frame++) {
    expect(silent.observe(0, 20, false)).toBeUndefined();
  }
  expect(silent.observe(0.02, 20, false)).toBeUndefined();
  expect(silent.observe(0.02, 20, false)).toBeUndefined();
  expect(silent.observe(0.02, 20, false)).toBe("started");
});

test("waits for playback to end before calibrating instead of running uncalibrated", () => {
  const detector = createVoiceActivityDetector();
  detector.calibrate();
  for (let frame = 0; frame < 10; frame++) {
    expect(detector.observe(0.04, 20, true)).toBeUndefined();
  }
  for (let frame = 0; frame < 8; frame++) {
    expect(detector.observe(0.025, 20, false)).toBeUndefined();
  }
  for (let frame = 0; frame < 10; frame++) {
    expect(detector.observe(0.025, 20, false)).toBeUndefined();
  }
  expect(detector.observe(0.065, 20, false)).toBeUndefined();
  expect(detector.observe(0.065, 20, false)).toBeUndefined();
  expect(detector.observe(0.065, 20, false)).toBe("started");
});

test("rejects short sounds and keeps a turn open through a pause to think", () => {
  const detector = createVoiceActivityDetector();
  expect(detector.observe(0.05, 20, false)).toBeUndefined();
  expect(detector.observe(0, 20, false)).toBeUndefined();
  expect(detector.observe(0.05, 20, false)).toBeUndefined();
  expect(detector.observe(0.05, 20, false)).toBeUndefined();
  expect(detector.observe(0.05, 20, false)).toBe("started");

  // A one-second pause mid-sentence does not end the turn.
  for (let frame = 0; frame < 50; frame++) {
    expect(detector.observe(0, 20, false)).toBeUndefined();
  }
  expect(detector.observe(0.05, 20, false)).toBeUndefined();
  for (let frame = 0; frame < silenceFrames; frame++) {
    expect(detector.observe(0, 20, false)).toBeUndefined();
  }
  expect(detector.observe(0, 20, false)).toBe("ended");
});

test("raises only the opening threshold during playback", () => {
  const detector = createVoiceActivityDetector();
  for (let frame = 0; frame < 10; frame++) {
    expect(detector.observe(0.022, 20, true)).toBeUndefined();
  }
  expect(detector.observe(0.055, 20, true)).toBeUndefined();
  expect(detector.observe(0.055, 20, true)).toBeUndefined();
  expect(detector.observe(0.055, 20, true)).toBe("started");
  for (let frame = 0; frame < 25; frame++) {
    expect(detector.observe(0.012, 20, true)).toBeUndefined();
  }
});

test("a suspended timer cannot declare speech from one late frame", () => {
  const detector = createVoiceActivityDetector();
  expect(detector.observe(0.05, 20, false)).toBeUndefined();
  expect(detector.observe(0.05, 20, false)).toBeUndefined();
  expect(detector.observe(0.05, 3_000, false)).toBeUndefined();
  expect(detector.observe(0.05, 20, false)).toBeUndefined();
  expect(detector.observe(0.05, 20, false)).toBe("started");
  detector.reset();
  expect(detector.observe(0.05, 20, false)).toBeUndefined();
});
