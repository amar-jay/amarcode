import type { EditorEvent } from "@amarcode/protocol";
import { vi } from "vitest";
import { configureAmarbot, type AmarbotDaemon } from "./host";

/**
 * A daemon of mock functions, installed with `configureAmarbot`, for the
 * conversation layer's tests. `emit` delivers a daemon event to subscribers.
 */
export function installTestDaemon() {
  const listeners = new Set<(event: EditorEvent) => void>();
  const daemon = {
    transcribeAudio: vi.fn<AmarbotDaemon["transcribeAudio"]>(),
    enqueuePrompt: vi.fn<AmarbotDaemon["enqueuePrompt"]>(),
    getChat: vi.fn<AmarbotDaemon["getChat"]>(),
    cancelTurn: vi.fn<AmarbotDaemon["cancelTurn"]>(),
    updatePromptQueue: vi.fn<AmarbotDaemon["updatePromptQueue"]>(),
    transcriptionHints: vi.fn<AmarbotDaemon["transcriptionHints"]>(),
    getVoiceMemory: vi.fn<AmarbotDaemon["getVoiceMemory"]>(),
    voiceContext: vi.fn<AmarbotDaemon["voiceContext"]>(async () => ({
      agent: "idle",
      messages: [],
      workspace: null,
      activity: [],
      plan: null,
      memory: { recent: [], older: [], constraints: [] },
    })),
    recordVoiceExchange: vi.fn<AmarbotDaemon["recordVoiceExchange"]>(
      async () => {},
    ),
    approveVoiceRequest: vi.fn<AmarbotDaemon["approveVoiceRequest"]>(
      async () => ({ approved: true }),
    ),
    restoreVoiceMemory: vi.fn<AmarbotDaemon["restoreVoiceMemory"]>(),
    clientLog: vi.fn<AmarbotDaemon["clientLog"]>(async () => {}),
    discoverCommands: vi.fn<AmarbotDaemon["discoverCommands"]>(
      async () => ({}),
    ),
    isRemote: vi.fn<AmarbotDaemon["isRemote"]>(async () => false),
    subscribeEvents: (listener: (event: EditorEvent) => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  } satisfies AmarbotDaemon;
  configureAmarbot({ daemon });
  return {
    daemon,
    listeners,
    emit(event: EditorEvent) {
      for (const listener of [...listeners]) listener(event);
    },
  };
}
