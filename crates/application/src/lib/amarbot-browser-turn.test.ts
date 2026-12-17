import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatDetail, EditorEvent } from "@/generated/protocol";

vi.mock("@/api", () => ({
  daemonApi: {
    transcribeAudio: vi.fn(),
    enqueuePrompt: vi.fn(),
    getChat: vi.fn(),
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
import { voiceContext } from "@amarcode/amarbot";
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

async function run(signal = new AbortController().signal, checkIntent = false) {
  const events: { phase: string; text?: string }[] = [];
  await runBrowserVoiceTurn({
    chatId: "chat-1",
    agentId: "agent-1",
    audio: new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm" }),
    signal,
    emit: (event) => events.push(event),
    checkIntent,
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
});
