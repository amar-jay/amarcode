import { expect, test } from "bun:test";
import { createBrowserSpeechPlayback } from "../src/speech-playback";

test("streams speech in order and drops queued speech on interruption", async () => {
  const priorSynthesis = Object.getOwnPropertyDescriptor(
    globalThis,
    "speechSynthesis",
  );
  const priorUtterance = Object.getOwnPropertyDescriptor(
    globalThis,
    "SpeechSynthesisUtterance",
  );
  class Utterance {
    onstart?: () => void;
    onend?: () => void;
    constructor(readonly text: string) {}
  }
  const spoken: Utterance[] = [];
  const started: string[] = [];
  const errors: [string, string][] = [];
  const playing: boolean[] = [];
  let cancellations = 0;
  Object.defineProperty(globalThis, "speechSynthesis", {
    configurable: true,
    value: {
      speak: (utterance: Utterance) => {
        if (utterance.text === "Fail to speak.") throw new Error("Voice failed");
        spoken.push(utterance);
      },
      cancel: () => cancellations++,
    },
  });
  Object.defineProperty(globalThis, "SpeechSynthesisUtterance", {
    configurable: true,
    value: Utterance,
  });
  try {
    const playback = createBrowserSpeechPlayback({
      onStart: (turnId) => started.push(turnId),
      onError: (message, turnId) => errors.push([message, turnId]),
      onPlayingChange: (value) => playing.push(value),
    });
    playback.enqueue("First sentence.", "turn-a");
    playback.enqueue("Second sentence.", "turn-a");
    playback.enqueue("This should be interrupted.", "turn-a");
    expect(spoken.map((item) => item.text)).toEqual(["First sentence."]);

    spoken[0]?.onstart?.();
    spoken[0]?.onend?.();
    spoken[1]?.onstart?.();
    expect(started).toEqual(["turn-a"]);
    expect(playing).toEqual([true]);
    expect(spoken.map((item) => item.text)).toEqual([
      "First sentence.",
      "Second sentence.",
    ]);

    playback.stop();
    expect(playback.isPlaying()).toBe(false);
    expect(cancellations).toBe(1);
    expect(playing).toEqual([true, false]);
    spoken[1]?.onend?.();
    expect(spoken).toHaveLength(2);

    playback.enqueue("A new turn.", "turn-b");
    expect(spoken).toHaveLength(2);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    spoken[2]?.onstart?.();
    expect(spoken[2]?.text).toBe("A new turn.");
    expect(started).toEqual(["turn-a", "turn-b"]);

    playback.enqueue("Fail to speak.", "turn-b");
    playback.enqueue("Discard after failure.", "turn-b");
    spoken[2]?.onend?.();
    expect(errors).toEqual([["Voice failed", "turn-b"]]);
    expect(playback.isPlaying()).toBe(false);
    expect(playing).toEqual([true, false, true, false]);
    playback.enqueue("Recovered.", "turn-c");
    expect(spoken.slice(3).map(({ text }) => text)).toEqual(["Recovered."]);
  } finally {
    if (priorSynthesis)
      Object.defineProperty(globalThis, "speechSynthesis", priorSynthesis);
    else Reflect.deleteProperty(globalThis, "speechSynthesis");
    if (priorUtterance)
      Object.defineProperty(
        globalThis,
        "SpeechSynthesisUtterance",
        priorUtterance,
      );
    else Reflect.deleteProperty(globalThis, "SpeechSynthesisUtterance");
  }
});
