import type {
  ApproveVoiceRequestResult,
  CancelResult,
  ClientLogParams,
  EditorEvent,
  GetChatResult,
  PromptAttachment,
  PromptQueueState,
  RecordVoiceExchangeParams,
  SessionConfigAssignment,
  TranscribeAudioResult,
  TranscriptionHints,
  TranscriptionHintsParams,
  VoiceContext,
  VoiceMemorySnapshot,
} from "@amarcode/protocol";

/**
 * The daemon calls Amarbot's conversation layer makes. The app provides them
 * (over Tauri on desktop, WebSocket RPC on the web) with `configureAmarbot`.
 */
export interface AmarbotDaemon {
  transcribeAudio(
    audioBase64: string,
    mimeType: string,
    language?: string,
    contextChatId?: string,
  ): Promise<TranscribeAudioResult>;
  /** Everything Amarbot sees besides the user's words. */
  voiceContext(
    chatId: string,
    approvalRequestId?: string,
  ): Promise<VoiceContext>;
  recordVoiceExchange(params: RecordVoiceExchangeParams): Promise<void>;
  approveVoiceRequest(
    chatId: string,
    requestId: string,
  ): Promise<ApproveVoiceRequestResult>;
  enqueuePrompt(
    requestId: string,
    chatId: string,
    agentId: string,
    text: string,
    attachments: PromptAttachment[],
    configValues?: SessionConfigAssignment[],
    context?: string,
  ): Promise<PromptQueueState>;
  getChat(
    chatId: string,
    includeMessages?: boolean,
    includeToolContent?: boolean,
    page?: { messageLimit: number; beforeMessageId?: string },
  ): Promise<GetChatResult>;
  cancelTurn(
    chatId: string,
    runId: string,
    userMessageId: string,
  ): Promise<CancelResult>;
  updatePromptQueue(
    chatId: string,
    action: "pause" | "resume" | "remove" | "edit" | "send_now",
    id?: string,
    text?: string,
  ): Promise<PromptQueueState>;
  transcriptionHints(
    params: TranscriptionHintsParams,
  ): Promise<TranscriptionHints>;
  getVoiceMemory(chatId: string): Promise<VoiceMemorySnapshot>;
  restoreVoiceMemory(
    chatId: string,
    memory: VoiceMemorySnapshot,
  ): Promise<VoiceMemorySnapshot>;
  clientLog(params: ClientLogParams): Promise<void>;
  /** Start the chat's agent session so it is ready before the first turn. */
  discoverCommands(chatId: string, agentId: string): Promise<unknown>;
  /**
   * Whether the daemon is remote. A remote daemon only relays audio to the
   * transcription gateway, so the client transcribes and sends it text.
   */
  isRemote(): Promise<boolean>;
  /** Listen to daemon events; returns a function that stops listening. */
  subscribeEvents(listener: (event: EditorEvent) => void): () => void;
}

/** What Amarbot needs from the app it runs in. */
export interface AmarbotHost {
  daemon: AmarbotDaemon;
  /**
   * Scope a localStorage key to the connected daemon, so saved history and
   * settings stay with the host they came from. Defaults to the key itself.
   */
  storageKey?: (key: string) => string;
  /**
   * Synthesize speech locally as base64 WAV, for Linux desktop webviews
   * without browser speech synthesis.
   */
  synthesize?: (text: string) => Promise<string>;
  /** Running in the desktop app rather than a browser. */
  desktop?: boolean;
}

let current: AmarbotHost | undefined;

/** Connect Amarbot to the app. Call once at startup, before any voice use. */
export function configureAmarbot(host: AmarbotHost): void {
  current = host;
}

export function amarbotHost(): AmarbotHost {
  if (!current)
    throw new Error("Amarbot is not configured: call configureAmarbot first.");
  return current;
}

export function amarbotDaemon(): AmarbotDaemon {
  return amarbotHost().daemon;
}

export function amarbotIsDesktop(): boolean {
  return Boolean(current?.desktop);
}

export function amarbotStorageKey(key: string): string {
  return current?.storageKey?.(key) ?? key;
}
