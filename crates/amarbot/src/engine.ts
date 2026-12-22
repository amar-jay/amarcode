export type {
  VoiceConversation,
  VoiceConversationOptions,
  VoiceTurnTiming,
} from "./voice-conversation";

export type {
  InterruptReason,
  SpeechSource,
  VoiceAction,
  VoicePlaybackContext,
  VoiceTurnEvent,
} from "./protocol";

export { createBrowserSpeechPlayback, speechChunks } from "./speech-playback";
export type { SpeechPlaybackOptions } from "./speech-playback";
export { createStreamingSpeechPlayback } from "./streaming-speech";
export { canEncodeOpus, encodeOggOpus } from "./ogg-opus";
export {
  isSilenceTranscript,
  sentenceBoundary,
  voiceContext,
} from "./voice-turn";
export {
  cannotHearMessage,
  minimumSpeechMs,
  noSpeechMessage,
  silentMicrophoneMessage,
} from "./speech-turns";
export type { StreamingSpeechOptions } from "./streaming-speech";
export type { VoiceActivityOptions } from "./speech-turns";
export {
  createSpeechInput,
  encodeWav,
  speechCaptureSupported,
} from "./speech-input";
export type {
  EchoStatus,
  SpeechInput,
  SpeechTurn,
  SpeechTurnResult,
} from "./speech-input";
export { loadTenVad } from "./ten-vad";
export type { SpeechModel } from "./ten-vad";
export { connectRecordingConversation } from "./recording-conversation";
export { analyzeEchoFrames, runEchoPass } from "./echo-check";
export type {
  EchoAnalysis,
  EchoCancellation,
  EchoCheckPlayback,
  EchoFrame,
  EchoPassResult,
} from "./echo-check";
export { createVoiceAudio } from "./voice-audio";
export type { VoiceAudio } from "./voice-audio";
export { createEchoCanceller } from "./echo-canceller";
export type {
  EchoCanceller,
  EchoCancellerOptions,
  EchoCancellerStats,
} from "./echo-canceller";

export { maxDefaultEchoDelayMs } from "./echo-canceller";
