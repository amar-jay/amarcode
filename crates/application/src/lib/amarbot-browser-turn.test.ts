import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatDetail, EditorEvent } from "@/generated/protocol";

vi.mock("@/api", () => ({
  daemonApi: {
    transcribeAudio: vi.fn(),
    enqueuePrompt: vi.fn(),
    getChat: vi.fn(),
    cancelTurn: vi.fn(),
  },
}));
const listeners = new Set<(event: EditorEvent) => void>();
vi.mock("@/state/daemon-events", () => ({
  subscribeDaemonEvents: (listener: (event: EditorEvent) => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
}));

import { daemonApi } from "@/api";
import { voiceContext, type VoiceAction } from "@amarcode/amarbot";
import { runBrowserVoiceTurn } from "./amarbot-browser-turn";

type Step = {
  queued?: "queued" | "failed";
  status?: "started" | "completed" | "cancelled";
  reply?: string;
  pending?: "approval";
};

/** A daemon whose chat detail advances one scripted step per read. */
function scriptDaemon(transcript: string, steps: Step[]) {
  vi.mocked(daemonApi.transcribeAudio).mockResolvedValue({
    text: transcript,
  } as never);
  vi.mocked(daemonApi.enqueuePrompt).mockResolvedValue({} as never);
  let read = 0;
  vi.mocked(daemonApi.getChat).mockImplementation(async () => {
    const step = steps[Math.min(read++, steps.length - 1)];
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
        pending_requests: step.pending ? [{ kind: step.pending }] : [],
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

describe("runBrowserVoiceTurn", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listeners.clear();
  });

  it("queues the transcript with voice context and streams the reply by sentence", async () => {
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
      { phase: "reply_delta", text: "Looking now." },
      { phase: "reply_delta", text: " The tests fail." },
      { phase: "reply_delta", text: " Fixed it." },
      { phase: "reply", text: "Looking now. The tests fail. Fixed it." },
    ]);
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
      { status: "started", pending: "approval" },
      { status: "started" },
      { status: "cancelled" },
    ]);
    const phases = (await run()).map((event) => event.phase);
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
});
