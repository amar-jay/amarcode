import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatDetail, EditorEvent } from "@amarcode/protocol";

import { installTestDaemon } from "./test-daemon";

const { daemon: daemonApi, listeners } = installTestDaemon();
import { voiceContext, type VoiceAction } from "../engine";
import { runBrowserVoiceTurn, withdrawVoiceTurn } from "./daemon-turn";

type Step = {
  queued?: "queued" | "failed";
  status?: "started" | "completed" | "cancelled";
  reply?: string;
  pending?: "approval";
  spokenNotice?: string;
};

/** A daemon whose chat detail advances one scripted step per read. */
function scriptDaemon(transcript: string, steps: Step[]) {
  vi.mocked(daemonApi.transcribeAudio).mockResolvedValue({
    text: transcript,
  } as never);
  vi.mocked(daemonApi.enqueuePrompt).mockResolvedValue({} as never);
  let read = 0;
  vi.mocked(daemonApi.getChat).mockImplementation(async () => {
    const step = steps[Math.min(read++, steps.length - 1)]!;
    // A live daemon announces each change; wake the runner like one would.
    setTimeout(() =>
      listeners.forEach((listener) =>
        listener({ type: "messageUpdated" } as EditorEvent),
      ),
    );
    const started = Boolean(step.status);
    return {
      prompt_queue: {
        paused: false,
        reason: null,
        items: step.queued
          ? [{ id: requestId(), status: step.queued } as never]
          : [],
      },
      session_state: {
        run_id: started ? "run-1" : null,
        turn: started
          ? {
              user_message_id: "user-1",
              request_id: requestId(),
              status: step.status,
            }
          : null,
        pending_requests: step.pending
          ? [{ kind: step.pending, spoken_notice: step.spokenNotice }]
          : [],
      },
      messages: [
        {
          message: {
            id: "user-1",
            role: "user",
            content: transcript,
            agent_run_id: "run-1",
          },
        },
        ...(step.reply
          ? [
              {
                message: {
                  id: "a-1",
                  role: "assistant",
                  content: step.reply,
                  agent_run_id: "run-1",
                },
              },
            ]
          : []),
      ],
    } as unknown as ChatDetail;
  });
}

const requestId = () =>
  vi.mocked(daemonApi.enqueuePrompt).mock.calls[0]?.[0] as string;

async function run(
  signal = new AbortController().signal,
  checkIntent = false,
  interrupting = false,
) {
  const events: { phase: string; text?: string; action?: string }[] = [];
  await runBrowserVoiceTurn({
    chatId: "chat-1",
    agentId: "agent-1",
    audio: new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm" }),
    signal,
    emit: (event) => events.push(event),
    checkIntent,
    interrupting,
  });
  return events;
}

/** Like `run`, recording each phase name as it is emitted. */
async function runCapturing(phases: string[]) {
  const events: { phase: string; text?: string }[] = [];
  await runBrowserVoiceTurn({
    chatId: "chat-1",
    agentId: "agent-1",
    audio: new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm" }),
    signal: new AbortController().signal,
    emit: (event) => {
      phases.push(event.phase);
      events.push(event);
    },
  });
  return events;
}

describe("runBrowserVoiceTurn", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listeners.clear();
  });

  it("queues the transcript with voice context and waits for the completed reply", async () => {
    scriptDaemon("Fix the build", [
      { status: "started", reply: "Looking now. The tests" },
      { status: "started", reply: "Looking now. The tests fail." },
      { status: "completed", reply: "Looking now. The tests fail. Fixed it." },
    ]);
    const events = await run();
    expect(daemonApi.transcribeAudio).toHaveBeenCalledWith(
      "AQID",
      "audio/webm",
      undefined,
      undefined,
      "chat-1",
      false,
    );
    expect(daemonApi.enqueuePrompt).toHaveBeenCalledWith(
      expect.any(String),
      "chat-1",
      "agent-1",
      "Fix the build",
      [],
      [],
      voiceContext,
    );
    expect(events).toEqual([
      { phase: "transcript", text: "Fix the build" },
      { phase: "agent_started", text: undefined },
      { phase: "reply", text: "Looking now. The tests fail. Fixed it." },
    ]);
  });

  it("speaks only the summary of a Markdown report", async () => {
    const report =
      "Amarcode helps run coding agents.\n\n| Component | Purpose |\n| --- | --- |\n| [Daemon](file:///workspace/crates/daemon) | Runs sessions |";
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        choices: [
          {
            message: {
              content:
                "Amarcode runs coding agents through a background daemon.",
            },
          },
        ],
      }),
    );
    try {
      scriptDaemon("What does this repository do?", [
        { status: "started", reply: report.slice(0, 60) },
        { status: "completed", reply: report },
      ]);
      const events = await run();
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(events.filter(({ phase }) => phase === "reply_delta")).toEqual([]);
      expect(events.at(-1)).toEqual({
        phase: "reply",
        text: "Amarcode runs coding agents through a background daemon.",
      });
    } finally {
      fetch.mockRestore();
    }
  });

  it("keeps the fallback brief when the summary gateway fails", async () => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 503 }));
    try {
      scriptDaemon("What does this repository do?", [
        {
          status: "completed",
          reply: "Amarcode runs coding agents.\n\n| Crate | Description |",
        },
      ]);
      const events = await run();
      expect(events.at(-1)).toEqual({
        phase: "reply",
        text: "Amarcode runs coding agents.",
      });
    } finally {
      fetch.mockRestore();
    }
  });

  describe("client transcription for a remote daemon", () => {
    const transcribeWith = async (
      transcribe: (
        audio: Blob,
        signal: AbortSignal,
      ) => Promise<string | undefined>,
    ) => {
      const events: { phase: string; text?: string }[] = [];
      await runBrowserVoiceTurn({
        chatId: "chat-1",
        agentId: "agent-1",
        audio: new Blob([new Uint8Array([1, 2, 3])], { type: "audio/wav" }),
        signal: new AbortController().signal,
        emit: (event) => events.push(event),
        transcribe,
      });
      return events;
    };

    it("sends only the client transcript, not the audio", async () => {
      scriptDaemon("Fix the build", [{ status: "completed", reply: "Done." }]);
      const events = await transcribeWith(async () => "Fix the build");
      expect(daemonApi.transcribeAudio).toHaveBeenCalledWith(
        "",
        "audio/wav",
        undefined,
        undefined,
        "chat-1",
        undefined,
        undefined,
        undefined,
        undefined,
        "Fix the build",
      );
      expect(events).toContainEqual(
        expect.objectContaining({ phase: "transcript", text: "Fix the build" }),
      );
    });

    it("sends the audio when the gateway fails or the daemon is too old", async () => {
      for (const transcribe of [
        async () => {
          throw new Error("HTTP 502");
        },
        async () => undefined,
      ]) {
        vi.clearAllMocks();
        scriptDaemon("Fix the build", [
          { status: "completed", reply: "Done." },
        ]);
        await transcribeWith(transcribe);
        expect(daemonApi.transcribeAudio).toHaveBeenCalledWith(
          "AQID",
          "audio/wav",
          undefined,
          undefined,
          "chat-1",
          undefined,
        );
      }
    });

    it("reports silence without contacting the daemon", async () => {
      scriptDaemon("", []);
      const events = await transcribeWith(async () => "");
      expect(daemonApi.transcribeAudio).not.toHaveBeenCalled();
      expect(events).toEqual([
        {
          phase: "error",
          text: "No speech was recognized. Try speaking again.",
        },
      ]);
    });
  });

  it("shows the original transcript and queues the technical handoff", async () => {
    scriptDaemon("Fix that too", [{ status: "completed", reply: "Done." }]);
    vi.mocked(daemonApi.transcribeAudio).mockResolvedValue({
      text: "Fix that too",
      intent: {
        addressed: true,
        checked: true,
        prompt: "Fix the remote audio upload delay.",
      },
    });
    const events = await run();
    expect(events[0]).toEqual({ phase: "transcript", text: "Fix that too" });
    expect(daemonApi.enqueuePrompt).toHaveBeenCalledWith(
      expect.any(String),
      "chat-1",
      "agent-1",
      "Fix the remote audio upload delay.",
      [],
      [],
      voiceContext,
    );
  });

  it("says what it is doing before queuing the work, then gives the result", async () => {
    scriptDaemon("Fix that too", [{ status: "completed", reply: "Done." }]);
    vi.mocked(daemonApi.transcribeAudio).mockResolvedValue({
      text: "Fix that too",
      intent: {
        addressed: true,
        checked: true,
        prompt: "Fix the remote audio upload delay.",
        acknowledgement: " On it: I'll fix the upload delay. ",
      },
    });
    let queuedAfter: string[] = [];
    const phases: string[] = [];
    vi.mocked(daemonApi.enqueuePrompt).mockImplementation(async () => {
      queuedAfter = [...phases];
      return {} as never;
    });
    const events = await runCapturing(phases);
    expect(queuedAfter).toEqual(["transcript", "acknowledged"]);
    expect(events).toEqual([
      { phase: "transcript", text: "Fix that too" },
      { phase: "acknowledged", text: "On it: I'll fix the upload delay." },
      { phase: "agent_started", text: undefined },
      { phase: "reply", text: "Done." },
    ]);
  });

  it("passes the announced approval ID and does not enqueue an approved utterance", async () => {
    vi.mocked(daemonApi.transcribeAudio).mockResolvedValue({
      text: "Go ahead",
      intent: {
        addressed: true,
        checked: true,
        reply: "Approved for this request.",
      },
    });
    const emit = vi.fn();
    await runBrowserVoiceTurn({
      chatId: "chat-1",
      agentId: "agent-1",
      audio: new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm" }),
      signal: new AbortController().signal,
      approvalRequestId: "approval-1",
      emit,
    });
    expect(daemonApi.transcribeAudio).toHaveBeenCalledWith(
      "AQID",
      "audio/webm",
      undefined,
      undefined,
      "chat-1",
      undefined,
      "approval-1",
    );
    expect(daemonApi.enqueuePrompt).not.toHaveBeenCalled();
    expect(emit).toHaveBeenLastCalledWith({
      phase: "reply",
      text: "Approved for this request.",
    });
  });

  it("streams only the matching Amarbot reply and fills a missed suffix", async () => {
    let complete: (() => void) | undefined;
    vi.mocked(daemonApi.transcribeAudio).mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = () =>
            resolve({
              text: "How is it going?",
              intent: {
                addressed: true,
                checked: true,
                reply: "The build passed. Tests are next.",
              },
            });
        }),
    );
    const emit = vi.fn();
    const playbackContext = {
      speaking: true,
      completed: "I opened the workspace.",
      interrupted: "The earlier task is still running.",
      queued: "I will check its output.",
    };
    const turn = runBrowserVoiceTurn({
      chatId: "chat-1",
      agentId: "agent-1",
      requestId: "voice-1",
      playbackContext,
      audio: new Blob(["audio"], { type: "audio/webm" }),
      signal: new AbortController().signal,
      emit,
    });
    await vi.waitFor(() => expect(complete).toBeDefined());
    expect(daemonApi.transcribeAudio).toHaveBeenCalledWith(
      expect.any(String),
      "audio/webm",
      undefined,
      undefined,
      "chat-1",
      undefined,
      undefined,
      "voice-1",
      playbackContext,
    );
    for (const listener of listeners) {
      listener({
        type: "voiceReplyUpdated",
        payload: { chat_id: "chat-1", turn_id: "old", text: "Stale." },
      });
      listener({
        type: "voiceReplyUpdated",
        payload: {
          chat_id: "chat-1",
          turn_id: "voice-1",
          text: "The build passed.",
        },
      });
    }
    expect(emit).toHaveBeenCalledExactlyOnceWith({
      phase: "reply_delta",
      text: "The build passed.",
    });
    complete!();
    await turn;
    expect(
      emit.mock.calls
        .filter(([event]) => event.phase === "reply_delta")
        .map(([event]) => event.text),
    ).toEqual(["The build passed.", " Tests are next."]);
    expect(daemonApi.enqueuePrompt).not.toHaveBeenCalled();
  });

  it("does not send hands-free speech meant for someone else", async () => {
    scriptDaemon("Honey, did you feed the cat?", []);
    vi.mocked(daemonApi.transcribeAudio).mockResolvedValue({
      text: "Honey, did you feed the cat?",
      intent: { addressed: false, checked: true },
    });
    const events = await run(undefined, true);
    expect(daemonApi.transcribeAudio).toHaveBeenCalledWith(
      "AQID",
      "audio/webm",
      undefined,
      "chat-1",
      "chat-1",
      false,
    );
    expect(daemonApi.enqueuePrompt).not.toHaveBeenCalled();
    expect(events).toEqual([
      { phase: "transcript", text: "Honey, did you feed the cat?" },
      { phase: "ignored", text: "Honey, did you feed the cat?" },
    ]);
  });

  it("sends addressed speech, and speech an older daemon did not judge", async () => {
    for (const intent of [{ addressed: true, checked: true }, undefined]) {
      vi.clearAllMocks();
      scriptDaemon("Fix the build", [
        { status: "completed", reply: "Fixed it." },
      ]);
      vi.mocked(daemonApi.transcribeAudio).mockResolvedValue({
        text: "Fix the build",
        ...(intent ? { intent } : {}),
      });
      const events = await run(undefined, true);
      expect(daemonApi.enqueuePrompt).toHaveBeenCalledOnce();
      expect(events.at(-1)).toEqual({ phase: "reply", text: "Fixed it." });
    }
  });

  it("does not ask push-to-talk turns to be judged", async () => {
    scriptDaemon("Fix the build", [{ status: "completed", reply: "Done." }]);
    await run();
    expect(daemonApi.transcribeAudio).toHaveBeenCalledWith(
      "AQID",
      "audio/webm",
      undefined,
      undefined,
      "chat-1",
      false,
    );
    expect(daemonApi.enqueuePrompt).toHaveBeenCalledOnce();
  });

  it("never prompts the agent with Whisper's silence filler", async () => {
    scriptDaemon("Thanks for watching!", []);
    const events = await run();
    expect(daemonApi.enqueuePrompt).not.toHaveBeenCalled();
    expect(events).toEqual([
      { phase: "error", text: "No speech was recognized." },
    ]);
  });

  it("reports queue, approval, and cancellation phases", async () => {
    scriptDaemon("Deploy it", [
      { queued: "queued" },
      {
        status: "started",
        pending: "approval",
        spokenNotice: "Approve deploying the build?",
      },
      { status: "started" },
      { status: "cancelled" },
    ]);
    const events = await run();
    expect(events).toContainEqual({
      phase: "approval_required",
      text: "Approve deploying the build?",
    });
    const phases = events.map((event) => event.phase);
    expect(phases).toEqual([
      "transcript",
      "agent_queued",
      "agent_started",
      "approval_required",
      "agent_resumed",
      "interrupted",
    ]);
  });

  it("stops quietly when the turn is interrupted", async () => {
    scriptDaemon("Keep going", [{ status: "started", reply: "Working" }]);
    const abort = new AbortController();
    const running = run(abort.signal);
    await vi.waitFor(() => expect(daemonApi.getChat).toHaveBeenCalled());
    abort.abort();
    const events = await running;
    expect(events.map((event) => event.phase)).not.toContain("reply");
    expect(listeners.size).toBe(0);
  });

  describe("speech over agent work or a playing reply", () => {
    const interrupt = (action?: VoiceAction) => {
      scriptDaemon("Stop talking.", [
        { status: "started" },
        { status: "completed", reply: "Done." },
      ]);
      vi.mocked(daemonApi.cancelTurn).mockResolvedValue({
        cancelled: true,
        chat_id: "chat-1",
      });
      vi.mocked(daemonApi.transcribeAudio).mockResolvedValue({
        text: "Stop talking.",
        intent: { addressed: true, checked: true, action },
      });
      return run(undefined, false, true);
    };

    it("answers status without queueing", async () => {
      const events = await interrupt("status");
      expect(events.at(-1)?.text).toContain("still working");
      expect(daemonApi.enqueuePrompt).not.toHaveBeenCalled();
      expect(daemonApi.cancelTurn).not.toHaveBeenCalled();
    });

    it("preserves the reply and withholds replacement if cancellation fails", async () => {
      vi.mocked(daemonApi.cancelTurn).mockResolvedValueOnce({
        cancelled: false,
        chat_id: "chat-1",
      });
      const events = await interrupt("replace");
      expect(events.at(-1)).toMatchObject({
        phase: "error",
        action: "backchannel",
      });
      expect(daemonApi.enqueuePrompt).not.toHaveBeenCalled();
    });

    it("asks the daemon to classify it", async () => {
      await interrupt("prompt");
      expect(vi.mocked(daemonApi.transcribeAudio).mock.calls[0]?.[5]).toBe(
        true,
      );
    });

    it("leaves control speech to the conversation", async () => {
      for (const action of [
        "backchannel",
        "pause",
        "resume",
        "stop_speaking",
      ] as const) {
        vi.clearAllMocks();
        const events = await interrupt(action);
        expect(daemonApi.enqueuePrompt).not.toHaveBeenCalled();
        expect(daemonApi.cancelTurn).not.toHaveBeenCalled();
        expect(events).toEqual([
          { phase: "transcript", text: "Stop talking.", action },
          { phase: "ignored", text: "Stop talking.", action },
        ]);
      }
    });

    it("never retargets a stop when the queue advances during recognition", async () => {
      let task = "original";
      vi.mocked(daemonApi.getChat).mockImplementation(
        async () =>
          ({
            session_state: {
              run_id: "run",
              turn: { status: "started", user_message_id: task },
            },
          }) as never,
      );
      vi.mocked(daemonApi.transcribeAudio).mockImplementation(async () => {
        task = "new";
        return {
          text: "Stop working",
          intent: { addressed: true, checked: true, action: "stop_work" },
        };
      });
      vi.mocked(daemonApi.cancelTurn).mockResolvedValue({
        cancelled: false,
        chat_id: "chat-1",
      });
      await run(undefined, false, true);
      expect(daemonApi.cancelTurn).toHaveBeenCalledExactlyOnceWith(
        "chat-1",
        "run",
        "original",
      );
      expect(daemonApi.enqueuePrompt).not.toHaveBeenCalled();
    });

    it("cancels the running turn without pausing the queue", async () => {
      const events = await interrupt("stop_work");
      expect(daemonApi.cancelTurn).toHaveBeenCalledWith(
        "chat-1",
        "run-1",
        "user-1",
      );
      expect(daemonApi.enqueuePrompt).not.toHaveBeenCalled();
      expect(events.at(-1)).toEqual({
        phase: "ignored",
        text: "Stop talking.",
        action: "stop_work",
      });
    });

    it("cancels the running turn before sending a replacement", async () => {
      const events = await interrupt("replace");
      expect(daemonApi.cancelTurn).toHaveBeenCalledOnce();
      expect(daemonApi.enqueuePrompt).toHaveBeenCalledOnce();
      expect(
        vi.mocked(daemonApi.cancelTurn).mock.invocationCallOrder[0],
      ).toBeLessThan(
        vi.mocked(daemonApi.enqueuePrompt).mock.invocationCallOrder[0]!,
      );
      expect(events[0]).toMatchObject({ action: "replace" });
    });

    it("queues speech an older daemon could not classify", async () => {
      const events = await interrupt(undefined);
      expect(daemonApi.cancelTurn).not.toHaveBeenCalled();
      expect(daemonApi.enqueuePrompt).toHaveBeenCalledOnce();
      expect(events[0]).toMatchObject({ action: "prompt" });
    });
  });

  describe("Amarbot's own answers and earlier turns", () => {
    const turn = (
      extra: Partial<Parameters<typeof runBrowserVoiceTurn>[0]> = {},
    ) => {
      const events: { phase: string; text?: string; action?: string }[] = [];
      return runBrowserVoiceTurn({
        chatId: "chat-1",
        agentId: "agent-1",
        audio: new Blob([new Uint8Array([1])], { type: "audio/wav" }),
        signal: new AbortController().signal,
        emit: (event) => events.push(event),
        ...extra,
      }).then(() => events);
    };

    it("speaks Amarbot's answer and sends nothing to the agent", async () => {
      scriptDaemon("How's it going?", [
        { status: "completed", reply: "Done." },
      ]);
      vi.mocked(daemonApi.transcribeAudio).mockResolvedValue({
        text: "How's it going?",
        intent: { addressed: true, checked: true, reply: " Going well! " },
      });
      const events = await turn({ checkIntent: true });
      expect(events).toEqual([
        { phase: "transcript", text: "How's it going?" },
        { phase: "reply", text: "Going well!" },
      ]);
      expect(daemonApi.enqueuePrompt).not.toHaveBeenCalled();
    });

    it("acts on an interruption the daemon saw though the client did not", async () => {
      scriptDaemon("Stop working.", [{ status: "started" }]);
      vi.mocked(daemonApi.transcribeAudio).mockResolvedValue({
        text: "Stop working.",
        intent: { addressed: true, checked: true, action: "stop_work" },
      });
      vi.mocked(daemonApi.cancelTurn).mockResolvedValue({
        cancelled: true,
        chat_id: "chat-1",
      });
      const events = await turn();
      expect(daemonApi.cancelTurn).toHaveBeenCalledOnce();
      expect(events.at(-1)).toMatchObject({
        phase: "ignored",
        action: "stop_work",
      });
    });

    it("withdraws earlier turns before cancelling the running task", async () => {
      scriptDaemon("Do this instead.", [
        { status: "started" },
        { status: "completed", reply: "Done." },
      ]);
      vi.mocked(daemonApi.transcribeAudio).mockResolvedValue({
        text: "Do this instead.",
        intent: { addressed: true, checked: true, action: "replace" },
      });
      vi.mocked(daemonApi.cancelTurn).mockResolvedValue({
        cancelled: true,
        chat_id: "chat-1",
      });
      const withdrawEarlier = vi.fn(async () => true);
      await turn({ interrupting: true, withdrawEarlier, requestId: "turn-2" });
      expect(withdrawEarlier.mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(daemonApi.cancelTurn).mock.invocationCallOrder[0]!,
      );
      expect(vi.mocked(daemonApi.enqueuePrompt).mock.calls[0]?.[0]).toBe(
        "turn-2",
      );
    });

    it("sends no replacement if earlier turns could not be withdrawn", async () => {
      scriptDaemon("Do this instead.", [{ status: "started" }]);
      vi.mocked(daemonApi.transcribeAudio).mockResolvedValue({
        text: "Do this instead.",
        intent: { addressed: true, checked: true, action: "replace" },
      });
      vi.mocked(daemonApi.cancelTurn).mockResolvedValue({
        cancelled: true,
        chat_id: "chat-1",
      });
      const events = await turn({
        interrupting: true,
        withdrawEarlier: async () => false,
      });
      expect(events.at(-1)).toMatchObject({
        phase: "error",
        action: "backchannel",
      });
      expect(daemonApi.enqueuePrompt).not.toHaveBeenCalled();
    });

    it("withdraws a queued prompt by removing it", async () => {
      vi.mocked(daemonApi.updatePromptQueue).mockResolvedValue({} as never);
      await withdrawVoiceTurn("chat-1", "turn-1");
      expect(daemonApi.updatePromptQueue).toHaveBeenCalledWith(
        "chat-1",
        "remove",
        "turn-1",
      );
      expect(daemonApi.cancelTurn).not.toHaveBeenCalled();
    });

    it("withdraws a started prompt by cancelling its turn", async () => {
      vi.mocked(daemonApi.updatePromptQueue).mockRejectedValue(
        new Error("started"),
      );
      vi.mocked(daemonApi.getChat).mockResolvedValue({
        session_state: {
          run_id: "run-1",
          turn: {
            user_message_id: "user-1",
            request_id: "turn-1",
            status: "started",
          },
        },
      } as never);
      vi.mocked(daemonApi.cancelTurn).mockResolvedValue({
        cancelled: true,
        chat_id: "chat-1",
      });
      await withdrawVoiceTurn("chat-1", "turn-1");
      expect(daemonApi.cancelTurn).toHaveBeenCalledWith(
        "chat-1",
        "run-1",
        "user-1",
      );

      vi.clearAllMocks();
      vi.mocked(daemonApi.updatePromptQueue).mockRejectedValue(
        new Error("gone"),
      );
      vi.mocked(daemonApi.getChat).mockResolvedValue({
        session_state: {
          run_id: "run-1",
          turn: { request_id: "other", status: "started" },
        },
      } as never);
      await withdrawVoiceTurn("chat-1", "turn-1");
      expect(daemonApi.cancelTurn).not.toHaveBeenCalled();
    });
  });
});
