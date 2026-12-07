import { expect, test } from "bun:test";
import { createVoiceActivityDetector } from "../src/voice-activity";

test("calibrates above the minimum RMS without treating steady room noise as speech", () => {
  const detector = createVoiceActivityDetector();
  detector.calibrate();
  for (let frame = 0; frame < 100; frame++) {
    expect(detector.observe(0.025, 20, false)).toBeUndefined();
  }
  expect(detector.observe(0.065, 20, false)).toBeUndefined();
  expect(detector.observe(0.065, 20, false)).toBeUndefined();
  expect(detector.observe(0.065, 20, false)).toBe("started");
  for (let frame = 0; frame < 19; frame++) {
    expect(detector.observe(0.025, 20, false)).toBeUndefined();
  }
  expect(detector.observe(0.025, 20, false)).toBe("ended");
});

test("rejects short sounds and keeps a turn open through brief pauses", () => {
  const detector = createVoiceActivityDetector();
  expect(detector.observe(0.05, 20, false)).toBeUndefined();
  expect(detector.observe(0, 20, false)).toBeUndefined();
  expect(detector.observe(0.05, 20, false)).toBeUndefined();
  expect(detector.observe(0.05, 20, false)).toBeUndefined();
  expect(detector.observe(0.05, 20, false)).toBe("started");

  for (let frame = 0; frame < 15; frame++) {
    expect(detector.observe(0, 20, false)).toBeUndefined();
  }
  expect(detector.observe(0.05, 20, false)).toBeUndefined();
  for (let frame = 0; frame < 19; frame++) {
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
