// Amarbot's conversation layer: running voice turns against the daemon,
// spoken replies and presence, history and memory, and diagnostics. The app
// connects it to its daemon client with `configureAmarbot`.
export {
  amarbotDaemon,
  amarbotHost,
  configureAmarbot,
  type AmarbotDaemon,
  type AmarbotHost,
} from "./host";
export { amarbotLog, describeDetail } from "./log";
export { summarizeAgentReply } from "./agent-summary";
export { runBrowserVoiceTurn, withdrawVoiceTurn } from "./daemon-turn";
export {
  createDirectTranscriber,
  TRANSCRIPTION_ENDPOINT,
  type DirectTranscriber,
} from "./direct-transcription";
export {
  amarbotHistorySnapshot,
  appendAmarbotExchange,
  loadAmarbotHistory,
  parseAmarbotHistory,
  refreshAmarbotMemory,
  saveAmarbotHistory,
  subscribeAmarbotHistory,
  syncAmarbotMemory,
  type AmarbotExchange,
  type AmarbotHistory,
} from "./history";
export { echoDeviceKey, loadEchoDelay, saveEchoDelay } from "./echo-memory";
export {
  describeEchoResult,
  runEchoCheck,
  type EchoCheckReport,
  type EchoCheckResult,
  type EchoEngine,
} from "./echo-diagnostics";
export { createDesktopSpeechPlayback } from "./desktop-speech";
export {
  createVoiceSession,
  SPEECH_ENDPOINT,
  voiceUnsupportedReason,
  type VoiceInputMode,
  type VoicePhase,
  type VoiceSession,
  type VoiceSessionCallbacks,
  type VoiceSessionOptions,
  type VoiceSessionState,
} from "./controller";
export { progress as voiceProgress, voicePresence } from "./presence";
