import { afterEach, beforeEach, expect, test } from "bun:test";
import type { VoiceTurnEvent } from "../src/protocol";
import { connectRecordingConversation } from "../src/recording-conversation";
import { maxTurnMs, turnLimitMessage } from "../src/voice-activity";

/** Browser audio stand-ins: a speaking microphone and an instant recorder. */
const globals = ["AudioContext", "MediaStream", "MediaRecorder"] as const;
const prior = new Map<string, PropertyDescriptor | undefined>();
const node = () => ({ connect: (next: unknown) => next, disconnect() {} });
const microphone = {
  enabled: true,
  muted: false,
  readyState: "live",
  stop() {},
} as unknown as MediaStreamTrack;

beforeEach(() => {
  for (const name of globals)
    prior.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  const define = (name: string, value: unknown) =>
    Object.defineProperty(globalThis, name, { configurable: true, value });
  define(
    "MediaStream",
    class {
      constructor(readonly tracks: unknown[] = []) {}
    },
  );
  define(
    "AudioContext",
    class {
      state = "running";
      currentTime = 0;
      async resume() {}
      async close() {}
      createMediaStreamSource = node;
      createGain = () => ({ ...node(), gain: { setValueAtTime() {} } });
      createDelay = () => ({ ...node(), delayTime: { value: 0 } });
      createMediaStreamDestination = () => ({
        ...node(),
        stream: { getAudioTracks: () => [microphone] },
      });
      createAnalyser = () => ({
        ...node(),
        fftSize: 32,
        getFloatTimeDomainData: (samples: Float32Array) => samples.fill(0.05),
      });
    },
  );
  define(
    "MediaRecorder",
    class {
      static isTypeSupported = (type: string) =>
        type === "audio/webm;codecs=opus";
      state: RecordingState = "inactive";
      mimeType = "audio/webm;codecs=opus";
      ondataavailable?: (event: { data: Blob }) => void;
      onstop?: () => void;
      onerror?: () => void;
      start() {
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
        this.ondataavailable?.({ data: new Blob(["audio"]) });
        this.onstop?.();
      }
    },
  );
});

afterEach(() => {
  for (const name of globals) {
    const descriptor = prior.get(name);
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Submission {
  id: string;
  signal: AbortSignal;
  emit(event: VoiceTurnEvent): void;
  finish(): void;
}

function recordingHarness() {
  const submissions: Submission[] = [];
  const turns: VoiceTurnEvent[] = [];
  const notices: string[] = [];
  const spoken: string[] = [];
  const conversation = connectRecordingConversation({
    microphone,
    playback: {
      play: (text) => spoken.push(text),
      enqueue: (text) => spoken.push(text),
      stop() {},
    },
    onTurn: (event) => turns.push(event),
    onControlError: (message) => notices.push(message),
    submit: (id, _audio, signal, emit) =>
      new Promise<void>((finish) =>
        submissions.push({ id, signal, emit, finish }),
      ),
  });
  /** Hold Talk long enough to pass the speech meter. */
  async function talk() {
    const id = conversation.startSpeaking();
    await wait(200);
    return id;
  }
  /** Speak, then release Talk. */
  async function speak() {
    const id = await talk();
    conversation.finishSpeaking();
    // The recorder stops after the 160 ms pre-roll delay.
    await wait(220);
    return id;
  }
  const phase = (event: Partial<VoiceTurnEvent> & { turnId: string }) => ({
    type: "turn" as const,
    elapsedMs: 0,
    phase: "agent_queued" as const,
    ...event,
  });
  return {
    conversation,
    submissions,
    turns,
    notices,
    spoken,
    talk,
    speak,
    phase,
  };
}

test("new speech keeps a turn that has not reached the daemon and orders the prompts", async () => {
  const { conversation, submissions, turns, speak, phase } = recordingHarness();
  const first = await speak();
  expect(submissions.map((s) => s.id)).toEqual([first]);

  const second = await speak();
  const [earlier] = submissions;
  expect(earlier!.signal.aborted).toBe(false);
  // The second prompt waits until the first reaches the daemon.
  expect(submissions).toHaveLength(1);

  earlier!.emit(phase({ turnId: first, phase: "agent_queued" }));
  await wait(0);
  // The detached turn stays to speak its reply.
  expect(earlier!.signal.aborted).toBe(false);
  expect(submissions.map((s) => s.id)).toEqual([first, second]);
  // The screen follows only the newest turn.
  expect(turns.filter((t) => t.turnId === first).map((t) => t.phase)).toEqual([
    "listening",
    "transcribing",
  ]);
  conversation.close();
});

test("speaks a detached reply after the user finishes the newer turn", async () => {
  const { conversation, submissions, spoken, talk, speak, phase } =
    recordingHarness();
  const first = await speak();
  await talk();
  const earlier = submissions[0]!;
  earlier.emit(phase({ turnId: first, phase: "agent_started" }));
  earlier.emit(
    phase({ turnId: first, phase: "reply_delta", text: "Earlier answer. " }),
  );
  // Held while the user is still speaking.
  expect(spoken).toEqual([]);

  conversation.finishSpeaking();
  expect(spoken).toEqual(["Earlier answer."]);

  earlier.emit(
    phase({ turnId: first, phase: "reply", text: "Earlier answer." }),
  );
  expect(earlier.signal.aborted).toBe(true);
  expect(spoken).toEqual(["Earlier answer."]);
  conversation.close();
});

test("new speech interrupts a detached reply that is under way", async () => {
  const { conversation, submissions, spoken, speak, phase } =
    recordingHarness();
  const first = await speak();
  await speak();
  const earlier = submissions[0]!;
  earlier.emit(phase({ turnId: first, phase: "agent_started" }));

  conversation.startSpeaking();
  expect(earlier.signal.aborted).toBe(true);
  earlier.emit(
    phase({ turnId: first, phase: "reply_delta", text: "Too late. " }),
  );
  conversation.finishSpeaking();
  expect(spoken).toEqual([]);
  conversation.close();
});

test("silencing replies mutes a detached turn but still delivers its prompt", async () => {
  const { conversation, submissions, spoken, speak, phase } =
    recordingHarness();
  const first = await speak();
  await speak();
  const earlier = submissions[0]!;

  conversation.stopPlayback();
  expect(earlier.signal.aborted).toBe(false);
  earlier.emit(phase({ turnId: first, phase: "agent_queued" }));
  expect(earlier.signal.aborted).toBe(true);
  expect(spoken).toEqual([]);
  conversation.close();
});

test("new speech still interrupts a turn whose prompt already reached the daemon", async () => {
  const { conversation, submissions, turns, speak, phase } = recordingHarness();
  const first = await speak();
  submissions[0]!.emit(phase({ turnId: first, phase: "agent_started" }));

  const second = conversation.startSpeaking();
  expect(submissions[0]!.signal.aborted).toBe(true);
  expect(
    turns.some((t) => t.turnId === first && t.phase === "interrupted"),
  ).toBe(true);
  expect(second).not.toBe(first);
  conversation.close();
});

test("closing voice cancels a detached turn", async () => {
  const { conversation, submissions, speak } = recordingHarness();
  await speak();
  conversation.startSpeaking();
  expect(submissions[0]!.signal.aborted).toBe(false);
  conversation.close();
  expect(submissions[0]!.signal.aborted).toBe(true);
});

test("at the time limit, sends the turn so far and keeps listening in a new one", async () => {
  const realSetTimeout = globalThis.setTimeout;
  let limit: (() => void) | undefined;
  globalThis.setTimeout = ((handler: () => void, ms?: number) => {
    if (ms === maxTurnMs) {
      limit = handler;
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }
    return realSetTimeout(handler, ms);
  }) as typeof setTimeout;
  try {
    const { conversation, submissions, notices, turns, phase } =
      recordingHarness();
    const first = conversation.startSpeaking();
    await wait(200);
    limit!();
    const second = turns.at(-1)!.turnId;
    expect(second).not.toBe(first);
    expect(turns.at(-1)!.phase).toBe("listening");
    expect(notices).toEqual([turnLimitMessage]);
    await wait(220);
    expect(submissions.map((s) => s.id)).toEqual([first]);

    // The user keeps talking, then stops; the continuation follows the first part.
    await wait(200);
    conversation.finishSpeaking();
    await wait(220);
    expect(submissions).toHaveLength(1);
    submissions[0]!.emit(phase({ turnId: first, phase: "agent_queued" }));
    await wait(0);
    expect(submissions.map((s) => s.id)).toEqual([first, second]);
    conversation.close();
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});
