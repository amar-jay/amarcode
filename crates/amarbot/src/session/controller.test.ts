import { beforeEach, expect, it, vi } from "vitest";
import type { VoiceConversationOptions } from "../engine";

// The engine's browser pieces are replaced; the conversation is captured so
// tests can feed it turn events.
let conversationOptions: VoiceConversationOptions | undefined;
const conversation = {
  close: vi.fn(),
  startSpeaking: vi.fn(),
  finishSpeaking: vi.fn(),
  interruptResponse: vi.fn(),
  stopPlayback: vi.fn(),
  setMicrophoneMuted: vi.fn(),
  setHandsFreeEnabled: vi.fn(async () => {}),
  echo: vi.fn(() => undefined),
};
vi.mock("../engine", async (actual) => ({
  ...(await actual<typeof import("../engine")>()),
  speechCaptureSupported: () => true,
  connectRecordingConversation: vi.fn(
    async (options: VoiceConversationOptions) => {
      conversationOptions = options;
      return conversation;
    },
  ),
}));

import { createVoiceSession } from "./controller";
import { loadAmarbotHistory } from "./history";
import { installTestDaemon } from "./test-daemon";

const { daemon } = installTestDaemon();
const store = new Map<string, string>();
const track = {
  enabled: true,
  stop: vi.fn(),
  addEventListener: vi.fn(),
  label: "Test microphone",
};

beforeEach(() => {
  store.clear();
  conversationOptions = undefined;
  vi.clearAllMocks();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  });
  vi.stubGlobal("window", { isSecureContext: true });
  vi.stubGlobal("navigator", {
    platform: "Linux",
    mediaDevices: {
      getUserMedia: vi.fn(async () => ({
        getAudioTracks: () => [track],
        getTracks: () => [track],
      })),
      enumerateDevices: vi.fn(async () => []),
    },
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  daemon.isRemote.mockResolvedValue(false);
  daemon.getVoiceMemory.mockResolvedValue({ exchanges: [], constraints: [] });
});

async function connected() {
  const session = createVoiceSession({
    agentId: "agent",
    createChat: async () => "chat-1",
  });
  await session.connect();
  expect(session.getState()).toMatchObject({
    status: "connected",
    chatId: "chat-1",
  });
  return session;
}

const turn = (
  phase: Parameters<NonNullable<VoiceConversationOptions["onTurn"]>>[0]["phase"],
  text?: string,
) =>
  conversationOptions!.onTurn!({
    type: "turn",
    turnId: "t1",
    phase,
    elapsedMs: 0,
    ...(text === undefined ? {} : { text }),
  });

it("starts idle and ignores controls before connecting", () => {
  const session = createVoiceSession({
    agentId: "agent",
    createChat: async () => "chat-1",
  });
  expect(session.getState().status).toBe("idle");
  expect(session.startTalking()).toBe(false);
  session.disconnect();
  expect(session.getState().status).toBe("idle");
});

it("connects in the given chat and restores its memory first", async () => {
  await connected();
  expect(daemon.getVoiceMemory).toHaveBeenCalledWith("chat-1");
  expect(daemon.discoverCommands).toHaveBeenCalledWith("chat-1", "agent");
});

it("follows a turn's phases and saves the exchange when the reply arrives", async () => {
  const session = await connected();
  turn("listening");
  expect(session.getState().phase).toBe("listening");
  turn("transcript", "fix the build");
  expect(session.getState()).toMatchObject({
    phase: "waiting",
    transcript: "fix the build",
  });
  turn("reply_delta");
  expect(session.getState().phase).toBe("replying");
  turn("reply", "I asked the agent to fix the build.");
  expect(session.getState().phase).toBe("ready");
  expect(loadAmarbotHistory("chat-1").exchanges).toMatchObject([
    { user: "fix the build", reply: "I asked the agent to fix the build." },
  ]);
});

it("keeps an approval phase while the reply streams", async () => {
  const session = await connected();
  turn("approval_required");
  turn("reply_delta");
  expect(session.getState().phase).toBe("approval_required");
});

it("shows turn errors and logs them to the daemon", async () => {
  const session = await connected();
  turn("error", "The transcription service could not process the recording.");
  expect(session.getState().error).toBe(
    "The transcription service could not process the recording.",
  );
  await vi.waitFor(() =>
    expect(daemon.clientLog).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error", chat_id: "chat-1" }),
    ),
  );
});

it("runs push-to-talk turns and mutes the microphone track", async () => {
  const session = await connected();
  expect(session.startTalking()).toBe(true);
  expect(session.getState().recording).toBe(true);
  session.finishTalking();
  expect(conversation.finishSpeaking).toHaveBeenCalled();
  expect(session.getState().phase).toBe("transcribing");
  session.setMicrophoneMuted(true);
  expect(track.enabled).toBe(false);
  expect(session.startTalking()).toBe(false);
});

it("switches to hands-free only through selectMode", async () => {
  const session = await connected();
  session.selectMode("hands-free");
  await vi.waitFor(() => expect(session.getState().handsFree).toBe(true));
  expect(session.startTalking()).toBe(false);
});

it("reports a failed connection and returns to idle", async () => {
  vi.mocked(navigator.mediaDevices.getUserMedia).mockRejectedValueOnce(
    new DOMException("denied", "NotAllowedError"),
  );
  const session = createVoiceSession({
    agentId: "agent",
    createChat: async () => "chat-1",
  });
  await session.connect();
  expect(session.getState()).toMatchObject({
    status: "idle",
    error: "Allow microphone access in this window to start voice.",
  });
});

it("releases the microphone when disconnected", async () => {
  const session = await connected();
  session.disconnect();
  expect(track.stop).toHaveBeenCalled();
  expect(conversation.close).toHaveBeenCalled();
  expect(session.getState().status).toBe("idle");
});
