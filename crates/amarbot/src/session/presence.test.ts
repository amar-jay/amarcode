import { afterEach, it, expect, vi } from "vitest";
import { voicePresence, progress } from "./presence";
import type { VoiceTurnEvent } from "../engine";
import type { ChatDetail } from "@amarcode/protocol";

afterEach(() => {
  vi.useRealTimers();
});
function setup(
  activity: (() => Promise<string | undefined>) | null = async () =>
    "Reading files.",
) {
  vi.useFakeTimers();
  const engine = {
    play: vi.fn(),
    enqueue: vi.fn(),
    stop: vi.fn(),
    isPlaying: vi.fn(() => false),
  };
  const start = vi.fn(),
    stop = vi.fn();
  const source = {
    start,
    stop,
    connect: vi.fn(),
    disconnect: vi.fn(),
    loop: false,
    buffer: null as AudioBuffer | null,
  };
  const createBuffer = vi.fn((_channels: number, length: number) => {
    const samples = new Float32Array(length);
    return { getChannelData: () => samples };
  });
  const audio = {
    createGain: () => ({
      gain: {
        linearRampToValueAtTime: vi.fn(),
        cancelScheduledValues: vi.fn(),
        setTargetAtTime: vi.fn(),
      },
      connect: vi.fn(),
    }),
    createBuffer,
    createBufferSource: () => source,
    currentTime: 0,
  } as unknown as AudioContext;
  const controller = voicePresence(
    engine,
    audio,
    activity ?? undefined,
    vi.fn(),
  );
  const turn = (phase: VoiceTurnEvent["phase"], turnId = "one") =>
    controller.turn({ type: "turn", phase, turnId, elapsedMs: 0 });
  turn("listening");
  turn("agent_started");
  return { engine, controller, turn, start, stop, source, createBuffer };
}
it("keeps fast replies quiet and never stops real playback on terminal events", () => {
  const { controller, turn, engine } = setup();
  controller.playback?.enqueue("Done", "one");
  turn("reply");
  vi.advanceTimersByTime(20000);
  expect(engine.play).not.toHaveBeenCalled();
  expect(engine.stop).not.toHaveBeenCalled();
});
it("waits for real activity without tones when ambience is disabled", async () => {
  const { engine, start, turn } = setup();
  vi.advanceTimersByTime(6999);
  expect(engine.play).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(engine.play).toHaveBeenCalledTimes(1);
  expect(start).not.toHaveBeenCalled();
  turn("listening", "two");
  expect(engine.stop).toHaveBeenCalled();
});
it("loops optional music after a delay and stops it on interruption", async () => {
  const { controller, turn, engine, start, stop, source } = setup();
  controller.ambient(true);
  await vi.advanceTimersByTimeAsync(4999);
  expect(start).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(start).toHaveBeenCalledTimes(1);
  expect(source.loop).toBe(true);
  const buffer = source.buffer;
  expect(buffer).not.toBeNull();
  engine.isPlaying.mockReturnValue(true);
  controller.sync();
  expect(stop).toHaveBeenCalledTimes(1);
  engine.isPlaying.mockReturnValue(false);
  controller.sync();
  expect(source.buffer).toBe(buffer);
  turn("reply_delta");
  await vi.advanceTimersByTimeAsync(30000);
  expect(stop).toHaveBeenCalled();
  expect(engine.play).not.toHaveBeenCalled();
});
it("rotates through four quiet loops across audible waits and reuses the buffers", () => {
  const { controller, turn, source, createBuffer } = setup();
  controller.ambient(true);
  const tracks = Array.from({ length: 5 }, (_, index) => {
    const id = String(index);
    turn("listening", id);
    turn("agent_started", id);
    vi.advanceTimersByTime(5000);
    return source.buffer!;
  });
  expect(createBuffer).toHaveBeenCalledTimes(4);
  expect(new Set(tracks.slice(0, 4)).size).toBe(4);
  expect(tracks[4]).toBe(tracks[0]);
  for (const track of tracks.slice(0, 4)) {
    const samples = track.getChannelData(0);
    expect(samples.some((sample) => Math.abs(sample) > 0.05)).toBe(true);
    expect(
      samples.every(
        (sample) => Number.isFinite(sample) && Math.abs(sample) < 0.5,
      ),
    ).toBe(true);
  }
});
it("spaces progress, avoids repetition and respects silence", async () => {
  const { controller, engine } = setup();
  await vi.advanceTimersByTimeAsync(34000);
  expect(engine.play).toHaveBeenCalledTimes(1);
  controller.silence();
  await vi.advanceTimersByTimeAsync(40000);
  expect(engine.play).toHaveBeenCalledTimes(1);
});
it("plays only the latest pushed progress and discards it on interruption", async () => {
  const { controller, engine, turn } = setup(null);
  controller.progress("Reading files.");
  controller.progress("Running tests.");
  await vi.advanceTimersByTimeAsync(7_000);
  expect(engine.play).toHaveBeenCalledExactlyOnceWith(
    "Running tests.",
    "presence-one",
    expect.any(Function),
    expect.any(Function),
  );
  const [, , started, ended] = engine.play.mock.calls[0]!;
  started();
  expect(controller.playback?.narrationContext().playing).toBe(
    "Running tests.",
  );
  ended();
  expect(controller.playback?.narrationContext().completed?.text).toBe(
    "Running tests.",
  );
  controller.progress("Finished running tests.");
  turn("listening", "two");
  await vi.advanceTimersByTimeAsync(20_000);
  expect(engine.play).toHaveBeenCalledTimes(1);
  expect(engine.stop).toHaveBeenCalled();
});
it("ignores completed tools even when an earlier event says running", () => {
  const detail = {
    session_state: { turn: { user_message_id: "u" } },
    messages: [
      { message: { id: "u" } },
      {
        message: { role: "assistant" },
        parts: ["in_progress", "completed"].map((status) => ({
          kind: "tool_call",
          content_json: JSON.stringify({
            toolCallId: "t",
            kind: "read",
            status,
          }),
        })),
      },
    ],
  } as unknown as ChatDetail;
  expect(progress(detail)).toBeUndefined();
  detail.messages[1]!.parts.pop();
  expect(progress(detail)).toContain("reading");
});

it("cancels slow cues on fresh speech and distinguishes repeated failures", async () => {
  vi.useFakeTimers();
  const status = vi.fn();
  const controller = voicePresence(
    undefined,
    undefined,
    async () => undefined,
    status,
  );
  function turn(phase: VoiceTurnEvent["phase"], turnId = "a") {
    controller.turn({ type: "turn", turnId, phase, elapsedMs: 0 });
  }
  turn("transcribing");
  vi.advanceTimersByTime(2200);
  expect(status).toHaveBeenLastCalledWith("One second, please.");
  turn("listening", "b");
  turn("error");
  expect(status).toHaveBeenLastCalledWith("");
  turn("transcribing", "b");
  turn("error", "b");
  expect(status).toHaveBeenLastCalledWith(expect.stringContaining("missed"));
  turn("listening", "c");
  turn("transcribing", "c");
  turn("error", "c");
  expect(status).toHaveBeenLastCalledWith(expect.stringContaining("trouble"));
});

it("keeps resumed narration ahead of the next turn until explicit interruption", () => {
  const { controller, engine } = setup();
  const playback = controller.playback!;
  playback.enqueue("First answer.", "first");
  playback.enqueue("Second answer.", "second");
  expect(engine.enqueue.mock.calls.map(([text, id]) => [text, id])).toEqual([
    ["First answer.", "first"],
    ["Second answer.", "first"],
  ]);
  playback.stop();
  playback.enqueue("New answer.", "third");
  expect(engine.enqueue.mock.calls.at(-1)?.[1]).toBe("third");
});
