import { afterEach, it, expect, vi } from "vitest";
import { voicePresence, progress } from "./voice-presence";
import type { VoiceTurnEvent } from "@amarcode/amarbot";
import type { ChatDetail } from "@/generated/protocol";

afterEach(() => {
  vi.useRealTimers();
});
function setup(activity = async () => "Reading files.") {
  vi.useFakeTimers();
  const engine = {
    play: vi.fn(),
    enqueue: vi.fn(),
    stop: vi.fn(),
    isPlaying: () => false,
  };
  const start = vi.fn(),
    stop = vi.fn();
  const audio = {
    createGain: () => ({
      gain: {
        linearRampToValueAtTime: vi.fn(),
        cancelScheduledValues: vi.fn(),
        setTargetAtTime: vi.fn(),
      },
      connect: vi.fn(),
    }),
    createOscillator: () => ({ start, stop, frequency: {}, connect: vi.fn() }),
    currentTime: 0,
  } as unknown as AudioContext;
  const controller = voicePresence(engine, audio, activity, vi.fn());
  const turn = (phase: VoiceTurnEvent["phase"], turnId = "one") =>
    controller.turn({ type: "turn", phase, turnId, elapsedMs: 0 });
  turn("listening");
  turn("agent_started");
  return { engine, controller, turn, start, stop };
}
it("keeps fast replies quiet and never stops real playback on terminal events", () => {
  const { controller, turn, engine } = setup();
  controller.playback?.enqueue("Done", "one");
  turn("reply");
  vi.advanceTimersByTime(20000);
  expect(engine.play).not.toHaveBeenCalled();
  expect(engine.stop).not.toHaveBeenCalled();
});
it("acknowledges once without tones when ambience is disabled", () => {
  const { engine, start, turn } = setup();
  vi.advanceTimersByTime(1999);
  expect(engine.play).not.toHaveBeenCalled();
  vi.advanceTimersByTime(4000);
  expect(engine.play).toHaveBeenCalledTimes(1);
  expect(start).not.toHaveBeenCalled();
  turn("listening", "two");
  expect(engine.stop).toHaveBeenCalled();
});
it("stops optional tones on interruption and drops delayed activity", async () => {
  const { controller, turn, engine, start, stop } = setup();
  controller.ambient(true);
  vi.advanceTimersByTime(15000);
  expect(start).toHaveBeenCalled();
  turn("reply_delta");
  await vi.advanceTimersByTimeAsync(30000);
  expect(stop).toHaveBeenCalled();
  expect(engine.play).toHaveBeenCalledTimes(1);
});
it("spaces progress, avoids repetition and respects silence", async () => {
  const { controller, engine } = setup();
  await vi.advanceTimersByTimeAsync(34000);
  expect(engine.play).toHaveBeenCalledTimes(2);
  controller.silence();
  await vi.advanceTimersByTimeAsync(40000);
  expect(engine.play).toHaveBeenCalledTimes(2);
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
  detail.messages[1].parts.pop();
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
