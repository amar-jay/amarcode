export type SpeechSource = "manual" | "voice_activity";
export type InterruptReason = "barge_in" | "user_stop" | "superseded";
/**
 * What speech over agent work or a playing reply asks for. The daemon
 * classifies it; anything unclear is `prompt`, which never cancels work.
 */
export type VoiceAction =
  | "status"
  | "prompt"
  | "backchannel"
  | "pause"
  | "resume"
  | "stop_speaking"
  | "stop_work"
  | "replace";
export type VoicePlaybackContext = {
  speaking: boolean;
  completed?: string;
  interrupted?: string;
  queued?: string;
};

const turnPhases = [
  "listening",
  "transcribing",
  "transcript",
  // Amarbot says what it is about to do; text is the spoken line.
  "acknowledged",
  "agent_queued",
  "agent_queue_paused",
  "agent_started",
  "reply_delta",
  "approval_required",
  "input_required",
  "agent_resumed",
  "reply_reconnecting",
  "reply_reconnected",
  "reply",
  "interrupted",
  "error",
  // Hands-free speech judged not meant for the agent; text is the transcript.
  "ignored",
] as const;

export type VoiceTurnEvent = {
  type: "turn";
  turnId: string;
  phase: (typeof turnPhases)[number];
  elapsedMs: number;
  text?: string;
  approvalRequestId?: string;
  /** Set once interrupting speech is classified. */
  action?: VoiceAction;
};
