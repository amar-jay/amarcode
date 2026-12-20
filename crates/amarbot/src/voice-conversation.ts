import type { InterruptReason, SpeechSource, VoiceTurnEvent } from "./protocol";
import type { EchoStatus } from "./speech-input";

export type VoiceTurnTiming = {
  turnId: string;
  source: SpeechSource;
  phase: "transcript_ready" | "reply_text_ready" | "playback_started";
  /** Time since the client decided to end the turn, before any audio tail. */
  elapsedMs: number;
};

export interface VoiceConversationOptions {
  microphone: MediaStreamTrack;
  /** Aborts setup or closes the conversation. The caller owns the track. */
  signal?: AbortSignal;
  onTurn?: (event: VoiceTurnEvent) => void;
  onControlError?: (message: string) => void;
  onHandsFreeError?: (error: unknown) => void;
  /** Fires when sustained uncontrolled echo appears or clears. */
  onEchoWarning?: (active: boolean) => void;
  onTurnTiming?: (timing: VoiceTurnTiming) => void;
  /**
   * Whether to speak a notice when the agent needs approval or input. Return
   * false for requests the host answers itself, such as automatic approvals.
   */
  announceRequest?: (phase: "approval_required" | "input_required") => boolean;
  /** Optional playback controlled by the host, such as streaming TTS. */
  playback?: {
    play(
      text: string,
      turnId: string,
      onStarted?: () => void,
      onEnded?: () => void,
    ): void;
    enqueue?(
      text: string,
      turnId: string,
      onStarted?: () => void,
      onEnded?: () => void,
    ): void;
    stop(): void;
    isPlaying?(): boolean;
    narrationContext?(): {
      playing?: string;
      completed?: { text: string; at: number };
    };
  };
}

export interface VoiceConversation {
  startSpeaking(source?: SpeechSource): string;
  finishSpeaking(): void;
  setHandsFreeEnabled(enabled: boolean): Promise<void>;
  setMicrophoneMuted(muted: boolean): void;
  stopPlayback(): void;
  interruptResponse(reason?: InterruptReason): void;
  close(): void;
  /** Echo canceller status, once capture has seen a playback reference. */
  echo?(): EchoStatus | undefined;
}
