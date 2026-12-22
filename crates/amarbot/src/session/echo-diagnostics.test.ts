import { describe, expect, it } from "vitest";
import type { EchoPassResult } from "../engine";
import { describeEchoResult, type EchoCheckResult } from "./echo-diagnostics";

function pass(
  requestedEchoCancellation: boolean,
  overrides: Partial<EchoPassResult> = {},
): EchoPassResult {
  return {
    requestedEchoCancellation,
    reportedEchoCancellation: requestedEchoCancellation,
    noiseDb: -70,
    playbackDb: -30,
    echoAboveNoiseDb: 40,
    playbackMs: 4_000,
    voicedPlaybackMs: 2_000,
    maxProbability: 0.99,
    referenceDb: -12,
    falseTurns: { auto: 0, bargeInOff: 0, playback: 2, normal: 3 },
    ...overrides,
  };
}

const result = (passes: EchoPassResult[], error?: string): EchoCheckResult => ({
  engine: "streamed",
  label: "Streamed speech",
  referenced: true,
  passes,
  ...(error ? { error } : {}),
});

const removed = {
  playbackDb: -68,
  echoAboveNoiseDb: 2,
  voicedPlaybackMs: 0,
  maxProbability: 0.1,
  falseTurns: { auto: 0, bargeInOff: 0, playback: 0, normal: 0 },
};

describe("describeEchoResult", () => {
  it("reports echo cancellation that removes the playback and by how much", () => {
    const lines = describeEchoResult(
      result([pass(true, removed), pass(false)]),
    );
    expect(lines[0]).toMatch(/did not hear the playback/);
    expect(lines).toContain(
      "The browser's echo cancellation lowered the level during playback by 38.0 dB.",
    );
  });

  it("reports what Amarbot's barge-in rules do by default", () => {
    expect(describeEchoResult(result([pass(true), pass(false)]))).toContain(
      "With Amarbot's barge-in rules, the echo started no turns.",
    );
    expect(
      describeEchoResult(
        result([
          pass(true, {
            falseTurns: { auto: 2, bargeInOff: 2, playback: 2, normal: 3 },
          }),
        ]),
      ),
    ).toContain(
      "With Amarbot's barge-in rules, the echo still started 2 turns.",
    );
  });

  it("reports echo that still starts turns", () => {
    expect(describeEchoResult(result([pass(true), pass(false)]))[0]).toMatch(
      /still starts hands-free turns/,
    );
  });

  it("separates echo only the stricter playback thresholds hide", () => {
    const lines = describeEchoResult(
      result([
        pass(true, {
          falseTurns: { auto: 0, bargeInOff: 0, playback: 0, normal: 1 },
        }),
        pass(false),
      ]),
    );
    expect(lines[0]).toMatch(/not with the stricter thresholds/);
  });

  it("calls out a run with no echo even without cancellation", () => {
    const lines = describeEchoResult(
      result([pass(true, removed), pass(false, removed)]),
    );
    expect(lines[0]).toMatch(/Headphones or a low volume/);
  });

  it("flags a window that ignores the echo cancellation request", () => {
    const ignoredOn = describeEchoResult(
      result([pass(true, { reportedEchoCancellation: false }), pass(false)]),
    );
    expect(ignoredOn[0]).toMatch(/did not apply its echo cancellation/);
    const ignoredOff = describeEchoResult(
      result([
        pass(true, removed),
        pass(false, { reportedEchoCancellation: true }),
      ]),
    );
    expect(ignoredOff).toContainEqual(
      expect.stringMatching(/not a true comparison/),
    );
    expect(ignoredOff).not.toContainEqual(expect.stringMatching(/lowered/));
  });

  it("flags a missing playback reference unless the engine cannot have one", () => {
    expect(
      describeEchoResult(result([pass(true, { referenceDb: -120 })]))[0],
    ).toMatch(/received no copy of the playback/);
    const unrouted = describeEchoResult({
      ...result([pass(true, { referenceDb: -120 })]),
      engine: "local",
      label: "Browser speech synthesis",
      referenced: false,
    });
    expect(unrouted[0]).toMatch(/plays outside Amarbot's audio path/);
    expect(unrouted).not.toContainEqual(
      expect.stringMatching(/received no copy/),
    );
    expect(
      describeEchoResult(result([pass(true), pass(false)])),
    ).not.toContainEqual(expect.stringMatching(/copy of/));
  });

  it("reports what Amarbot's echo canceller measured and decided", () => {
    const controlled = describeEchoResult(
      result([
        pass(true, {
          ...removed,
          cancellation: {
            controlled: true,
            delayMs: 118.4,
            delayMeasured: true,
            reductionDb: 34.2,
            residualAboveNoiseDb: 0.8,
          },
        }),
      ]),
    );
    expect(controlled).toContain(
      "Amarbot's echo canceller measured a 118 ms echo delay and removed 34.2 dB of echo.",
    );
    expect(controlled).toContain(
      "It judged the echo under control, so you can talk over replies from this engine.",
    );
    const clipped = describeEchoResult(
      result([
        pass(true, {
          cancellation: {
            controlled: false,
            delayMs: 120,
            delayMeasured: true,
            reductionDb: 20,
            residualAboveNoiseDb: 23,
          },
        }),
      ]),
    );
    expect(clipped).toContain(
      "It did not get the echo under control, so speech is ignored while this engine plays.",
    );
  });

  it("does not mistake echo the canceller removed for headphones", () => {
    const cancelled = {
      ...removed,
      cancellation: {
        controlled: true,
        delayMs: 120,
        delayMeasured: true,
        reductionDb: 30,
        residualAboveNoiseDb: 0.5,
      },
    };
    const lines = describeEchoResult(
      result([pass(true, cancelled), pass(false, cancelled)]),
    );
    expect(lines).not.toContainEqual(expect.stringMatching(/Headphones/));
    expect(lines[0]).toMatch(/did not hear the playback/);
  });

  it("explains failures and playback that never started", () => {
    expect(
      describeEchoResult(result([], "speech service returned HTTP 502")),
    ).toEqual(["The check could not run: speech service returned HTTP 502"]);
    expect(describeEchoResult(result([pass(true, { playbackMs: 0 })]))).toEqual(
      ["Playback did not start, so nothing was measured."],
    );
    expect(
      describeEchoResult(
        result([pass(true, removed)], "Microphone access was denied."),
      ),
    ).toContain(
      "The pass without the browser's echo cancellation failed: Microphone access was denied.",
    );
  });
});
