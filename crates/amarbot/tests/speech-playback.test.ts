import { expect, test } from "bun:test";
import {
  createBrowserSpeechPlayback,
  speechChunks,
} from "../src/speech-playback";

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
    // A failure cancels the engine, so speech resumes on the next task.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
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

test("abandons utterances the engine never starts or finishes", async () => {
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
  const errors: string[] = [];
  let cancellations = 0;
  Object.defineProperty(globalThis, "speechSynthesis", {
    configurable: true,
    value: {
      speak: (utterance: Utterance) => spoken.push(utterance),
      cancel: () => cancellations++,
    },
  });
  Object.defineProperty(globalThis, "SpeechSynthesisUtterance", {
    configurable: true,
    value: Utterance,
  });
  const wait = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));
  try {
    const playback = createBrowserSpeechPlayback({
      startTimeoutMs: 10,
      speakingMsPerCharacter: 0,
      onError: (message) => errors.push(message),
    });
    playback.enqueue("Never starts.", "turn-a");
    expect(playback.isPlaying()).toBe(false);
    await wait(30);
    expect(errors).toEqual(["speech did not start"]);
    expect(cancellations).toBe(1);

    await wait(0);
    playback.enqueue("Recovered.", "turn-b");
    expect(spoken.at(-1)?.text).toBe("Recovered.");
    spoken.at(-1)?.onend?.();
    expect(playback.isPlaying()).toBe(false);
    expect(errors).toHaveLength(1);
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

test("splits long replies at sentence boundaries", () => {
  const sentence = "This sentence has a handful of words in it. ";
  const chunks = speechChunks(sentence.repeat(10), 100);
  expect(chunks.every((chunk) => chunk.length <= 100)).toBe(true);
  expect(chunks.every((chunk) => chunk.endsWith("."))).toBe(true);
  expect(chunks.join(" ")).toBe(sentence.repeat(10).trim());
  expect(speechChunks("x".repeat(250), 100).map((c) => c.length)).toEqual([
    100, 100, 50,
  ]);
  expect(speechChunks("  short  ")).toEqual(["short"]);
});
