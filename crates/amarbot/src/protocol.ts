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

export type ServerControl =
  | InterruptAcknowledgement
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
