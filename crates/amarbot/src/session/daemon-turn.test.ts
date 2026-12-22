import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatDetail, EditorEvent, VoiceContext } from "@amarcode/protocol";

import { installTestDaemon } from "./test-daemon";

vi.mock("./brain", () => ({ decide: vi.fn(), reportResult: vi.fn() }));

const { daemon: daemonApi, listeners } = installTestDaemon();
import { voiceContext } from "../engine";
import { decide, reportResult, type BrainDecision } from "./brain";
import { runVoiceTurn, withdrawVoiceTurn } from "./daemon-turn";

const decideMock = vi.mocked(decide);
const reportMock = vi.mocked(reportResult);
const decideWith = (decision: Partial<BrainDecision>) =>
  decideMock.mockResolvedValue({ addressed: true, checked: true, ...decision });
const emptyContext: VoiceContext = {
  agent: "idle",
  messages: [],
  workspace: null,
  activity: [],
  plan: null,
  memory: { recent: [], older: [], constraints: [] },
};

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
  await runVoiceTurn({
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

type Options = Partial<Parameters<typeof runVoiceTurn>[0]>;

async function turn(extra: Options = {}) {
  const events: { phase: string; text?: string; action?: string }[] = [];
  await runVoiceTurn({
    chatId: "chat-1",
    agentId: "agent-1",
    audio: new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm" }),
    signal: new AbortController().signal,
    emit: (event) => events.push(event),
    ...extra,
  });
  return events;
}

describe("runVoiceTurn", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listeners.clear();
    daemonApi.voiceContext.mockResolvedValue(emptyContext);
    // By default Amarbot sends what was said as the prompt.
    decideMock.mockImplementation(async ({ transcript }) => ({
      addressed: true,
      checked: true,
      prompt: transcript,
    }));
    reportMock.mockImplementation(async ({ report }) => report);
  });

  it("queues Amarbot's prompt with voice context and reads out the result", async () => {
    scriptDaemon("Fix the build", [
      { status: "started", reply: "Looking now. The tests" },
      { status: "completed", reply: "Looking now. The tests fail. Fixed it." },
    ]);
    const events = await run();
    expect(daemonApi.transcribeAudio).toHaveBeenCalledWith(
      "AQID",
      "audio/webm",
      undefined,
      "chat-1",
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
    expect(reportMock).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: "chat-1",
        request: "Fix the build",
        report: "Looking now. The tests fail. Fixed it.",
      }),
    );
    expect(events).toEqual([
      { phase: "transcript", text: "Fix the build" },
      { phase: "agent_started", text: undefined },
      { phase: "reply", text: "Looking now. The tests fail. Fixed it." },
    ]);
  });

  it("streams the spoken result as it arrives", async () => {
    scriptDaemon("Fix the build", [{ status: "completed", reply: "Report." }]);
    reportMock.mockImplementation(async ({ onSpeech }) => {
      onSpeech?.("The build passes.");
      onSpeech?.("The build passes. Two tests were flaky.");
      return "The build passes. Two tests were flaky. Want me to fix them?";
    });
    const events = await run();
    expect(events.slice(-4)).toEqual([
      { phase: "reply_delta", text: "The build passes." },
      { phase: "reply_delta", text: " Two tests were flaky." },
      { phase: "reply_delta", text: " Want me to fix them?" },
      {
        phase: "reply",
        text: "The build passes. Two tests were flaky. Want me to fix them?",
      },
    ]);
  });

  it("loads Amarbot's context while the speech is recognized", async () => {
    let recognize: ((value: { text: string }) => void) | undefined;
    daemonApi.transcribeAudio.mockImplementation(
      () => new Promise((resolve) => (recognize = resolve)),
    );
    decideWith({ reply: "Hi." });
    const running = turn({ approvalRequestId: "approval-1" });
    await vi.waitFor(() => expect(recognize).toBeDefined());
    expect(daemonApi.voiceContext).toHaveBeenCalledWith("chat-1", "approval-1");
    recognize!({ text: "Hello" });
    await running;
    expect(decideMock).toHaveBeenCalledWith(
      expect.objectContaining({ transcript: "Hello", context: emptyContext }),
    );
  });

  it("asks for a daemon update when the daemon has no Amarbot context", async () => {
    scriptDaemon("Fix the build", []);
    daemonApi.voiceContext.mockRejectedValue(
      new Error("unknown method: voice_context"),
    );
    const events = await run();
    expect(events).toEqual([
      {
        phase: "error",
        text: "Update the Amarcode daemon to talk to Amarbot.",
      },
    ]);
    expect(daemonApi.enqueuePrompt).not.toHaveBeenCalled();
  });

  describe("client transcription for a remote daemon", () => {
    const transcribeWith = (
      transcribe: (
        audio: Blob,
        signal: AbortSignal,
      ) => Promise<string | undefined>,
    ) =>
      turn({
        audio: new Blob([new Uint8Array([1, 2, 3])], { type: "audio/wav" }),
        transcribe,
      });

    it("never sends the audio when the client transcribed it", async () => {
      scriptDaemon("Fix the build", [{ status: "completed", reply: "Done." }]);
      const events = await transcribeWith(async () => "Fix the build");
      expect(daemonApi.transcribeAudio).not.toHaveBeenCalled();
      expect(events).toContainEqual(
        expect.objectContaining({ phase: "transcript", text: "Fix the build" }),
      );
    });

    it("sends the audio when client transcription fails or is unavailable", async () => {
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
          "chat-1",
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
    decideWith({ prompt: "Fix the remote audio upload delay." });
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
    decideWith({
      prompt: "Fix the remote audio upload delay.",
      acknowledgement: "On it: I'll fix the upload delay.",
    });
    const phases: string[] = [];
    let queuedAfter: string[] = [];
    daemonApi.enqueuePrompt.mockImplementation(async () => {
      queuedAfter = [...phases];
      return {} as never;
    });
    const events = await turn({
      emit: (event) => phases.push(event.phase),
    }).then(() => phases);
    expect(queuedAfter).toEqual(["transcript", "acknowledged"]);
    expect(events).toEqual([
      "transcript",
      "acknowledged",
      "agent_started",
      "reply",
    ]);
  });

  describe("approvals by voice", () => {
    const approval = { request_id: "approval-1", notice: "Run the tests?" };

    it("accepts the announced approval through the daemon", async () => {
      daemonApi.voiceContext.mockResolvedValue({ ...emptyContext, approval });
      decideWith({ approve: true });
      const events = await turn({ approvalRequestId: "approval-1" });
      expect(daemonApi.approveVoiceRequest).toHaveBeenCalledWith(
        "chat-1",
        "approval-1",
      );
      expect(daemonApi.enqueuePrompt).not.toHaveBeenCalled();
      expect(events.at(-1)).toEqual({
        phase: "reply",
        text: "Approved for this request.",
      });
      // The decision path is not streamed for approvals.
      expect(decideMock.mock.calls[0]![0].onSpeech).toBeUndefined();
    });

    it("says so when the daemon refuses the approval", async () => {
      daemonApi.voiceContext.mockResolvedValue({ ...emptyContext, approval });
      daemonApi.approveVoiceRequest.mockResolvedValueOnce({ approved: false });
      decideWith({ approve: true });
      const events = await turn({ approvalRequestId: "approval-1" });
      expect(events.at(-1)?.text).toContain("couldn't confirm that approval");
    });

    it("sends nothing when the announced approval is no longer pending", async () => {
      decideWith({ prompt: "Go ahead." });
      const events = await turn({ approvalRequestId: "approval-1" });
      expect(daemonApi.approveVoiceRequest).not.toHaveBeenCalled();
      expect(daemonApi.enqueuePrompt).not.toHaveBeenCalled();
      expect(events.at(-1)?.text).toContain("couldn't confirm that approval");
    });
  });

  it("streams Amarbot's answer and fills in what the final text adds", async () => {
    decideMock.mockImplementation(async ({ onSpeech }) => {
      onSpeech?.("The build passed.");
      onSpeech?.("The build passed.");
      return {
        addressed: true,
        checked: true,
        reply: "The build passed. Tests are next.",
      };
    });
    daemonApi.transcribeAudio.mockResolvedValue({ text: "How is it going?" });
    const events = await turn({ requestId: "voice-1" });
    expect(events).toEqual([
      { phase: "reply_delta", text: "The build passed." },
      { phase: "transcript", text: "How is it going?" },
      { phase: "reply_delta", text: " Tests are next." },
      { phase: "reply", text: "The build passed. Tests are next." },
    ]);
    expect(daemonApi.enqueuePrompt).not.toHaveBeenCalled();
  });

  it("passes the situation and playback to Amarbot", async () => {
    scriptDaemon("Fix the build", [{ status: "completed", reply: "Done." }]);
    daemonApi.voiceContext.mockResolvedValue({
      ...emptyContext,
      agent: "working",
    });
    const playbackContext = { speaking: true, completed: "I opened it." };
    await turn({ checkIntent: true, interrupting: true, playbackContext });
    expect(decideMock).toHaveBeenCalledWith(
      expect.objectContaining({
        situation: { agent: "working", speaking: true, screen: true },
        playback: playbackContext,
      }),
    );
  });

  it("does not send hands-free speech meant for someone else", async () => {
    scriptDaemon("Honey, did you feed the cat?", []);
    decideWith({ addressed: false });
    const events = await run(undefined, true);
    expect(daemonApi.enqueuePrompt).not.toHaveBeenCalled();
    expect(events).toEqual([
      { phase: "transcript", text: "Honey, did you feed the cat?" },
      { phase: "ignored", text: "Honey, did you feed the cat?" },
    ]);
  });

  it("sends nothing when Amarbot has nothing to send", async () => {
    scriptDaemon("Okay.", []);
    decideWith({});
    const events = await run();
    expect(daemonApi.enqueuePrompt).not.toHaveBeenCalled();
    expect(events.at(-1)).toEqual({ phase: "ignored", text: "Okay." });
  });

  it("never prompts the agent with Whisper's silence filler", async () => {
    scriptDaemon("Thanks for watching!", []);
    const events = await run();
    expect(decideMock).not.toHaveBeenCalled();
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
    expect(events.map((event) => event.phase)).toEqual([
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
    const interrupt = (
      decision: Partial<BrainDecision>,
      extra: Options = {},
    ) => {
      scriptDaemon("Stop talking.", [
        { status: "started" },
        { status: "completed", reply: "Done." },
      ]);
      daemonApi.cancelTurn.mockResolvedValue({
        cancelled: true,
        chat_id: "chat-1",
      });
      decideWith(decision);
      return turn({ interrupting: true, ...extra });
    };

    it("answers status without queueing", async () => {
      const events = await interrupt({
        action: "status",
        reply: "I'm on the tests.",
      });
      expect(events.at(-1)).toEqual({
        phase: "reply",
        text: "I'm on the tests.",
        action: "status",
      });
      expect(daemonApi.enqueuePrompt).not.toHaveBeenCalled();
      expect(daemonApi.cancelTurn).not.toHaveBeenCalled();
    });

    it("preserves the reply and withholds replacement if cancellation fails", async () => {
      daemonApi.cancelTurn.mockResolvedValueOnce({
        cancelled: false,
        chat_id: "chat-1",
      });
      scriptDaemon("Stop talking.", [{ status: "started" }]);
      decideWith({ action: "replace", prompt: "Do the other thing." });
      const events = await turn({ interrupting: true });
      expect(events.at(-1)).toMatchObject({
        phase: "error",
        action: "backchannel",
      });
      expect(daemonApi.enqueuePrompt).not.toHaveBeenCalled();
    });

    it("leaves control speech to the conversation", async () => {
      for (const action of [
        "backchannel",
        "pause",
        "resume",
        "stop_speaking",
      ] as const) {
        vi.clearAllMocks();
        const events = await interrupt({ action });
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
      daemonApi.getChat.mockImplementation(
        async () =>
          ({
            session_state: {
              run_id: "run",
              turn: { status: "started", user_message_id: task },
            },
          }) as never,
      );
      daemonApi.transcribeAudio.mockImplementation(async () => {
        task = "new";
        return { text: "Stop working" };
      });
      daemonApi.cancelTurn.mockResolvedValue({
        cancelled: false,
        chat_id: "chat-1",
      });
      decideWith({ action: "stop_work" });
      await turn({ interrupting: true });
      expect(daemonApi.cancelTurn).toHaveBeenCalledExactlyOnceWith(
        "chat-1",
        "run",
        "original",
      );
      expect(daemonApi.enqueuePrompt).not.toHaveBeenCalled();
    });

    it("cancels the running turn without pausing the queue", async () => {
      const events = await interrupt({ action: "stop_work" });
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

    it("cancels the running turn before sending the replacement", async () => {
      const events = await interrupt({
        action: "replace",
        prompt: "Revert the settings change.",
        acknowledgement: "Okay, reverting the settings change instead.",
      });
      expect(daemonApi.cancelTurn).toHaveBeenCalledOnce();
      expect(daemonApi.enqueuePrompt.mock.calls[0]?.[3]).toBe(
        "Revert the settings change.",
      );
      expect(daemonApi.cancelTurn.mock.invocationCallOrder[0]).toBeLessThan(
        daemonApi.enqueuePrompt.mock.invocationCallOrder[0]!,
      );
      expect(events[1]).toMatchObject({
        phase: "acknowledged",
        action: "replace",
      });
    });

    it("sends the user's words for a bare replacement", async () => {
      await interrupt({ action: "replace" });
      expect(daemonApi.enqueuePrompt.mock.calls[0]?.[3]).toBe("Stop talking.");
    });

    it("acts on an interruption Amarbot saw though the client did not", async () => {
      scriptDaemon("Stop working.", [{ status: "started" }]);
      daemonApi.cancelTurn.mockResolvedValue({
        cancelled: true,
        chat_id: "chat-1",
      });
      decideWith({ action: "stop_work" });
      const events = await turn();
      expect(daemonApi.cancelTurn).toHaveBeenCalledOnce();
      expect(events.at(-1)).toMatchObject({
        phase: "ignored",
        action: "stop_work",
      });
    });

    it("withdraws earlier turns before cancelling the running task", async () => {
      const withdrawEarlier = vi.fn(async () => true);
      await interrupt(
        { action: "replace", prompt: "Do this instead." },
        { withdrawEarlier, requestId: "turn-2" },
      );
      expect(withdrawEarlier.mock.invocationCallOrder[0]).toBeLessThan(
        daemonApi.cancelTurn.mock.invocationCallOrder[0]!,
      );
      expect(daemonApi.enqueuePrompt.mock.calls[0]?.[0]).toBe("turn-2");
    });

    it("sends no replacement if earlier turns could not be withdrawn", async () => {
      const events = await interrupt(
        { action: "replace", prompt: "Do this instead." },
        { withdrawEarlier: async () => false },
      );
      expect(events.at(-1)).toMatchObject({
        phase: "error",
        action: "backchannel",
      });
      expect(daemonApi.enqueuePrompt).not.toHaveBeenCalled();
    });
  });

  describe("withdrawing earlier prompts", () => {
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
