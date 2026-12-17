export const controlChannel = "amarbot.control.v1";

export type SpeechSource = "manual" | "voice_activity";
export type InterruptScope = "playback" | "response" | "agent";
export type InterruptReason = "barge_in" | "user_stop" | "superseded";

export type ClientControl =
  | {
      type: "speech";
      turnId: string;
      phase: "started" | "ended";
      source: SpeechSource;
    }
  | {
      type: "interrupt";
      id: string;
      targetId: string;
      scope: InterruptScope;
      reason: InterruptReason;
    };

export type InterruptAcknowledgement = {
  type: "interrupt_ack";
  id: string;
  accepted: boolean;
};

const turnPhases = [
  "listening",
  "transcribing",
  "transcript",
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
};

export type ServerControl =
  | InterruptAcknowledgement
  | VoiceTurnEvent
  | { type: "pong"; id: string }
  | { type: "error"; message: string };

export function parseServerControl(raw: unknown): ServerControl | undefined {
  if (typeof raw !== "string") return;
  let message: Record<string, unknown> | null;
  try {
    message = JSON.parse(raw);
  } catch {
    return;
  }
  if (!message || typeof message !== "object") return;
  switch (message.type) {
    case "turn": {
      const phase = turnPhases.find((phase) => phase === message.phase);
      if (
        phase &&
        typeof message.turnId === "string" &&
        typeof message.elapsedMs === "number" &&
        Number.isFinite(message.elapsedMs) &&
        (message.text === undefined || typeof message.text === "string")
      ) {
        return {
          type: "turn",
          turnId: message.turnId,
          phase,
          elapsedMs: message.elapsedMs,
          text: message.text,
        };
      }
      break;
    }
    case "interrupt_ack":
      if (
        typeof message.id === "string" &&
        typeof message.accepted === "boolean"
      ) {
        return {
          type: message.type,
          id: message.id,
          accepted: message.accepted,
        };
      }
      break;
    case "pong":
      if (typeof message.id === "string")
        return { type: message.type, id: message.id };
      break;
    case "error":
      if (typeof message.message === "string")
        return { type: message.type, message: message.message };
      break;
  }
}
