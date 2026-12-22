import { configureAmarbot } from "@amarcode/amarbot";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { daemonApi } from "@/api";
import { hostPreferenceKey } from "@/lib/connection-preferences";
import { subscribeDaemonEvents } from "@/state/daemon-events";

/** Connect Amarbot to this app's daemon client, storage, and desktop shell. */
export function connectAmarbot() {
  configureAmarbot({
    daemon: {
      transcribeAudio: daemonApi.transcribeAudio,
      enqueuePrompt: daemonApi.enqueuePrompt,
      getChat: daemonApi.getChat,
      cancelTurn: daemonApi.cancelTurn,
      updatePromptQueue: daemonApi.updatePromptQueue,
      transcriptionHints: daemonApi.transcriptionHints,
      getVoiceMemory: daemonApi.getVoiceMemory,
      voiceContext: daemonApi.voiceContext,
      recordVoiceExchange: daemonApi.recordVoiceExchange,
      approveVoiceRequest: daemonApi.approveVoiceRequest,
      restoreVoiceMemory: daemonApi.restoreVoiceMemory,
      clientLog: daemonApi.clientLog,
      discoverCommands: daemonApi.discoverCommands,
      isRemote: async () => (await daemonApi.getConnection()).remote,
      subscribeEvents: subscribeDaemonEvents,
    },
    storageKey: hostPreferenceKey,
    synthesize: (text) => invoke<string>("amarbot_synthesize", { text }),
    desktop: isTauri(),
  });
}
