import { expect, test } from "bun:test";
import type { SpeechSource, VoiceTurnEvent } from "../src/protocol";
import { connectRecordingConversation } from "../src/recording-conversation";
import type {
  SpeechInput,
  SpeechInputOptions,
  SpeechTurnResult,
} from "../src/speech-input";
import {
  cannotHearMessage,
  maxTurnMs,
  noSpeechMessage,
  turnLimitMessage,
} from "../src/speech-turns";

const microphone = {
  enabled: true,
  muted: false,
  readyState: "live",
  stop() {},
} as unknown as MediaStreamTrack;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Submission {
  id: string;
  source: SpeechSource;
  audio: Blob;
  signal: AbortSignal;
  emit(event: VoiceTurnEvent): void;
  finish(): void;
  interrupting: boolean;
  withdrawEarlier(): Promise<boolean>;
}

async function recordingHarness(
  nextResult: () => SpeechTurnResult = () => ({
    heard: true,
    voicedMs: 320,
    audio: new Int16Array([0, 1000, -1000, 500]),
  }),
  extra: { withdraw?: (turnId: string) => Promise<void> } = {},
) {
  const submissions: Submission[] = [];
  const turns: VoiceTurnEvent[] = [];
  const notices: string[] = [];
  const spoken: string[] = [];
  let onSilentInput: (() => void) | undefined;
  let muted = false;
  let onBoundary: ((phase: "started" | "ended") => void) | undefined;

  const speechInput = async (
    _mic: MediaStreamTrack,
    options: SpeechInputOptions,
  ): Promise<SpeechInput> => {
    onSilentInput = options.onSilentInput;
    return {
      delayMs: 0,
      async resume() {},
      setMuted(next) {
        muted = next;
      },
      async start(cb) {
        onBoundary = cb;
      },
      stop() {
        onBoundary = undefined;
      },
      beginTurn() {
        let open = true;
        return {
          stop() {
            if (!open)
              return { heard: false, voicedMs: 0, audio: new Int16Array(0) };
            open = false;
            return nextResult();
          },
        };
      },
      close() {
        onBoundary = undefined;
      },
    };
  };

  const conversation = await connectRecordingConversation({
    microphone,
    speechInput,
    playback: {
      play: (text) => spoken.push(text),
      enqueue: (text) => spoken.push(text),
      stop() {},
    },
    onTurn: (event) => turns.push(event),
    onControlError: (message) => notices.push(message),
    submit: (id, audio, signal, emit, source, interrupting, withdrawEarlier) =>
      new Promise<void>((finish) =>
        submissions.push({
          id,
          source,
          audio,
          signal,
          emit,
          finish,
          interrupting,
          withdrawEarlier,
        }),
      ),
    ...extra,
  });
  /** Start a manual turn. */
  function talk() {
    return conversation.startSpeaking();
  }
  /** Speak, then release Talk and wait for the manual flush delay. */
  async function speak() {
    const id = talk();
    conversation.finishSpeaking();
    await wait(340);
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
    isMuted: () => muted,
    triggerSilentInput: () => onSilentInput?.(),
    triggerBoundary: (boundary: "started" | "ended") => onBoundary?.(boundary),
  };
}

test("new speech keeps a turn that has not reached the daemon and orders the prompts", async () => {
  const { conversation, submissions, turns, speak, phase } =
    await recordingHarness();
  const first = await speak();
  expect(submissions.map((s) => s.id)).toEqual([first]);
  expect(submissions[0]!.audio.type).toBe("audio/wav");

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

test("speaks the handoff line, then the whole reply", async () => {
  const { submissions, spoken, speak, phase } = await recordingHarness();
  const id = await speak();
  const turn = submissions[0]!;
  turn.emit(phase({ turnId: id, phase: "transcript", text: "Fix the build" }));
  turn.emit(
    phase({
      turnId: id,
      phase: "acknowledged",
      text: "On it: I'll fix the build.",
    }),
  );
  turn.emit(phase({ turnId: id, phase: "agent_started" }));
  turn.emit(
    phase({ turnId: id, phase: "reply", text: "The build passes now." }),
  );
  expect(spoken).toEqual([
    "On it: I'll fix the build.",
    "The build passes now.",
  ]);
});

test("holds a detached reply until the newer speech is understood", async () => {
  const { conversation, submissions, spoken, talk, phase } =
    await recordingHarness();
  const first = talk();
  conversation.finishSpeaking();
  await wait(340);
  const second = talk();
  const earlier = submissions[0]!;
  earlier.emit(phase({ turnId: first, phase: "agent_started" }));
  earlier.emit(
    phase({ turnId: first, phase: "reply_delta", text: "Earlier answer. " }),
  );
  // Held while the user is still speaking...
  expect(spoken).toEqual([]);
  conversation.finishSpeaking();
  await wait(340);
  // ...and until their speech is understood.
  expect(spoken).toEqual([]);
  const newer = submissions[1]!;
  expect(newer.interrupting).toBe(true);
  newer.emit(
    phase({
      turnId: second,
      phase: "transcript",
      text: "Also check the tests.",
      action: "prompt",
    }),
  );
  expect(spoken).toEqual(["Earlier answer."]);

  earlier.emit(
    phase({ turnId: first, phase: "reply", text: "Earlier answer." }),
  );
  expect(earlier.signal.aborted).toBe(true);
  expect(spoken).toEqual(["Earlier answer."]);
  conversation.close();
});

test("a detached reply under way ends only when the user asks", async () => {
  const { conversation, submissions, spoken, speak, phase } =
    await recordingHarness();
  const first = await speak();
  const earlier = submissions[0]!;
  earlier.emit(phase({ turnId: first, phase: "agent_started" }));

  const second = conversation.startSpeaking();
  expect(earlier.signal.aborted).toBe(false);
  earlier.emit(
    phase({ turnId: first, phase: "reply_delta", text: "Too late. " }),
  );
  conversation.finishSpeaking();
  await wait(340);
  submissions[1]!.emit(
    phase({
      turnId: second,
      phase: "ignored",
      text: "Stop talking.",
      action: "stop_speaking",
    }),
  );
  earlier.emit(
    phase({ turnId: first, phase: "reply_delta", text: "Still too late. " }),
  );
  expect(spoken).toEqual([]);
  // Its prompt already reached the daemon, so it is released.
  expect(earlier.signal.aborted).toBe(true);
  conversation.close();
});

test("silencing replies mutes a detached turn but still delivers its prompt", async () => {
  const { conversation, submissions, spoken, speak, phase } =
    await recordingHarness();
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

test("new speech keeps a delivered turn working", async () => {
  const { conversation, submissions, turns, speak, phase } =
    await recordingHarness();
  const first = await speak();
  expect(submissions[0]!.interrupting).toBe(false);
  submissions[0]!.emit(phase({ turnId: first, phase: "agent_started" }));

  const second = await speak();
  expect(submissions[0]!.signal.aborted).toBe(false);
  expect(
    turns.some((t) => t.turnId === first && t.phase === "interrupted"),
  ).toBe(false);
  expect(submissions[1]).toMatchObject({ id: second, interrupting: true });
  conversation.close();
});

test("closing voice cancels a detached turn", async () => {
  const { conversation, submissions, speak } = await recordingHarness();
  await speak();
  conversation.startSpeaking();
  expect(submissions[0]!.signal.aborted).toBe(false);
  conversation.close();
  expect(submissions[0]!.signal.aborted).toBe(true);
});

test("tells submit whether a turn was hands-free, and ends ignored turns silently", async () => {
  const { conversation, submissions, turns, spoken, speak, triggerBoundary } =
    await recordingHarness();
  await speak();
  const manual = submissions[0]!;
  expect(manual.source).toBe("manual");
  // Delivered, so the next turn need not wait behind it.
  manual.emit({
    type: "turn",
    turnId: manual.id,
    phase: "reply",
    elapsedMs: 0,
  });

  await conversation.setHandsFreeEnabled(true);
  triggerBoundary("started");
  triggerBoundary("ended");
  await wait(20);
  const handsFree = submissions[1]!;
  expect(handsFree.source).toBe("voice_activity");
  handsFree.emit({
    type: "turn",
    turnId: handsFree.id,
    phase: "ignored",
    elapsedMs: 0,
    text: "Honey, did you feed the cat?",
  });
  expect(turns.at(-1)).toMatchObject({ phase: "ignored" });
  expect(spoken).toEqual([]);
  // The ignored turn ended, so new speech starts a fresh turn.
  triggerBoundary("started");
  expect(turns.at(-1)).toMatchObject({ phase: "listening" });
  conversation.close();
});

test("never uploads a turn with no speech or an unheard microphone", async () => {
  let result: SpeechTurnResult = {
    heard: true,
    voicedMs: 0,
    audio: new Int16Array(0),
  };
  const {
    conversation,
    submissions,
    turns,
    notices,
    speak,
    triggerSilentInput,
  } = await recordingHarness(() => result);

  await speak();
  expect(submissions).toHaveLength(0);
  expect(turns.at(-1)).toMatchObject({
    phase: "error",
    text: noSpeechMessage,
  });

  result = { heard: false, voicedMs: 0, audio: new Int16Array(0) };
  await speak();
  expect(submissions).toHaveLength(0);
  expect(turns.at(-1)).toMatchObject({
    phase: "error",
    text: cannotHearMessage,
  });

  // A silent microphone is not reported as a notice.
  triggerSilentInput();
  expect(notices).toEqual([]);
  conversation.close();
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
      await recordingHarness();
    const first = conversation.startSpeaking();
    limit!();
    const second = turns.at(-1)!.turnId;
    expect(second).not.toBe(first);
    expect(turns.at(-1)!.phase).toBe("listening");
    expect(notices).toEqual([turnLimitMessage]);
    await wait(340);
    expect(submissions.map((s) => s.id)).toEqual([first]);

    // The user keeps talking, then stops; the continuation follows the first part.
    conversation.finishSpeaking();
    await wait(340);
    expect(submissions).toHaveLength(1);
    submissions[0]!.emit(phase({ turnId: first, phase: "agent_queued" }));
    await wait(0);
    expect(submissions.map((s) => s.id)).toEqual([first, second]);
    conversation.close();
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test("stop withdraws an earlier turn that already reached the daemon", async () => {
  const withdrawn: string[] = [];
  const { conversation, submissions, spoken, speak, phase } =
    await recordingHarness(undefined, {
      withdraw: async (turnId) => {
        withdrawn.push(turnId);
      },
    });
  const first = await speak();
  submissions[0]!.emit(phase({ turnId: first, phase: "agent_queued" }));
  const second = await speak();
  await wait(0);
  const [earlier, newer] = submissions;
  expect(newer!.interrupting).toBe(true);

  // The turn runner withdraws earlier turns before cancelling the task.
  const pending = newer!.withdrawEarlier();
  await wait(0);
  // The earlier submission is aborted, and withdrawn once it has stopped.
  expect(earlier!.signal.aborted).toBe(true);
  expect(withdrawn).toEqual([]);
  earlier!.finish();
  expect(await pending).toBe(true);
  expect(withdrawn).toEqual([first]);

  // Its reply never plays, and the action does not withdraw it twice.
  earlier!.emit(phase({ turnId: first, phase: "reply_delta", text: "Old." }));
  newer!.emit(
    phase({
      turnId: second,
      phase: "transcript",
      text: "Stop.",
      action: "stop_work",
    }),
  );
  await wait(0);
  expect(withdrawn).toEqual([first]);
  expect(spoken).toEqual([]);
  conversation.close();
});

test("a stop reported by the peer withdraws earlier turns", async () => {
  const withdrawn: string[] = [];
  const { conversation, submissions, speak, phase } = await recordingHarness(
    undefined,
    {
      withdraw: async (turnId) => {
        withdrawn.push(turnId);
      },
    },
  );
  const first = await speak();
  submissions[0]!.emit(phase({ turnId: first, phase: "agent_started" }));
  const second = await speak();
  await wait(0);
  submissions[0]!.finish();
  submissions[1]!.emit(
    phase({
      turnId: second,
      phase: "transcript",
      text: "Do X instead.",
      action: "replace",
    }),
  );
  await wait(0);
  expect(submissions[0]!.signal.aborted).toBe(true);
  expect(withdrawn).toEqual([first]);
  conversation.close();
});

test("a failed withdrawal is reported to the turn runner", async () => {
  const { conversation, submissions, speak, phase } = await recordingHarness(
    undefined,
    { withdraw: () => Promise.reject(new Error("offline")) },
  );
  const first = await speak();
  submissions[0]!.emit(phase({ turnId: first, phase: "agent_queued" }));
  await speak();
  await wait(0);
  const pending = submissions[1]!.withdrawEarlier();
  submissions[0]!.finish();
  expect(await pending).toBe(false);
  conversation.close();
});
