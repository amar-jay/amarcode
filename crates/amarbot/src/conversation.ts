import { connectVoicePeer } from "./peer";
import { createSpeechHold } from "./speech-hold";
import { createSpokenReplyFormatter } from "./spoken-reply";
import type { VoicePeer, VoicePeerOptions } from "./peer";
import type { InterruptReason, SpeechSource, VoiceTurnEvent } from "./protocol";
import {
  createSpeechInput,
  type SpeechInput,
  type SpeechInputOptions,
  type SpeechTurn,
} from "./speech-input";
import {
  cannotHearMessage,
  minimumSpeechMs,
  noSpeechMessage,
  silentMicrophoneMessage,
  turnLimitMessage,
  type VoiceActivityOptions,
} from "./speech-turns";

export type VoiceTurnTiming = {
  turnId: string;
  source: SpeechSource;
  phase: "transcript_ready" | "reply_text_ready" | "playback_started";
  /** Time since the client decided to end the turn, before any audio tail. */
  elapsedMs: number;
};

export interface VoiceConversationOptions extends VoicePeerOptions {
  /**
   * Set to true to use the default hands-free voice activity settings. Speech
   * detection also screens push-to-talk turns, so none is sent without speech.
   */
  handsFree?: true | VoiceActivityOptions;
  /** Creates the speech input; tests replace the Web Audio capture. */
  speechInput?: (
    microphone: MediaStreamTrack,
    options: SpeechInputOptions,
  ) => Promise<SpeechInput>;
  onHandsFreeError?: (error: unknown) => void;
  onTurnTiming?: (timing: VoiceTurnTiming) => void;
  /**
   * Whether to speak a notice when the agent needs approval or input. Return
   * false for requests the host answers itself, such as automatic approvals.
   */
  announceRequest?: (phase: "approval_required" | "input_required") => boolean;
  /** Optional playback controlled by the host, such as streaming TTS. */
  playback?: {
    play(text: string, turnId: string, onStarted?: () => void): void;
    enqueue?(text: string, turnId: string, onStarted?: () => void): void;
    stop(): void;
    isPlaying?(): boolean;
  };
}

export interface VoiceConversation {
  startSpeaking(source?: SpeechSource): string;
  finishSpeaking(): void;
  setHandsFreeEnabled(enabled: boolean): Promise<void>;
  setMicrophoneMuted(muted: boolean): void;
  stopPlayback(): void;
  stopAgent(): string | undefined;
  interruptResponse(reason?: InterruptReason): void;
  close(): void;
}

type Turn = {
  id: string;
  source: SpeechSource;
  speaking: boolean;
  captureEnded: boolean;
  streamed: boolean;
  muted: boolean;
  canStopAgent: boolean;
  /** This turn queued speech, which an error or interruption must cut. */
  spoke: boolean;
  /** The prompt reached the daemon, as far as this client has heard. */
  delivered: boolean;
  /**
   * The speech began over agent work or a playing reply. Earlier replies
   * are held until it is `resolved`: classified, delivered, or ended.
   */
  interrupting: boolean;
  resolved: boolean;
  endedAt?: number;
  reportedTiming: Set<VoiceTurnTiming["phase"]>;
  speakable: ReturnType<typeof createSpokenReplyFormatter>;
  /** Speech detected while the turn is open; nothing is sent without it. */
  speech?: SpeechTurn;
};

const terminalPhases = new Set<VoiceTurnEvent["phase"]>([
  "reply",
  "error",
  "interrupted",
  "ignored",
]);
/** Phases showing the turn's prompt reached the daemon. */
const deliveredPhases = new Set<VoiceTurnEvent["phase"]>([
  "agent_queued",
  "agent_queue_paused",
  "agent_started",
  "reply_delta",
  "approval_required",
  "input_required",
  ...terminalPhases,
]);

export async function connectVoiceConversation(
  options: VoiceConversationOptions,
): Promise<VoiceConversation> {
  options.signal?.throwIfAborted();
  if (
    options.microphone.kind !== "audio" ||
    options.microphone.readyState !== "live"
  ) {
    throw new Error("Amarbot requires a live microphone track");
  }
  let closed = false;
  const activity = options.handsFree
    ? await (options.speechInput ?? createSpeechInput)(options.microphone, {
        ...(options.handsFree === true ? {} : options.handsFree),
        outgoing: true,
        onSilentInput: () => {
          if (!closed) options.onControlError?.(silentMicrophoneMessage);
        },
      })
    : undefined;
  if (options.signal?.aborted) {
    activity?.close();
    options.signal.throwIfAborted();
  }
  const outgoing = activity?.outgoing ?? options.microphone.clone();
  outgoing.enabled = false;
  let current: Turn | undefined;
  // Playback can begin after the reply's terminal event clears current.
  let playbackTurn: Turn | undefined;
  let microphoneMuted = false;
  let handsFreeEnabled = false;
  let activityGeneration = 0;
  let endTimer: ReturnType<typeof setTimeout> | undefined;
  /** Sends a manual turn's end marker once the delay line has flushed. */
  let pendingEnd: (() => void) | undefined;
  let transport: VoicePeer | undefined;
  /**
   * Turns replaced by newer speech once their capture ended. The peer keeps
   * them working; their replies are held until the newer speech is
   * understood, so neither talks over the other and nothing is lost.
   */
  const background = new Map<string, Turn>();
  const hold = createSpeechHold(
    options.playback,
    () =>
      current !== undefined &&
      (current.speaking || (current.interrupting && !current.resolved)),
  );

  function requestNotice(phase: "approval_required" | "input_required") {
    if (options.announceRequest?.(phase) === false) return;
    return phase === "approval_required"
      ? "The agent is waiting for your approval."
      : "The agent has a question for you.";
  }

  /** Act on what interrupting speech asked for, once. */
  function resolve(turn: Turn, event: VoiceTurnEvent) {
    if (!turn.interrupting || turn.resolved) return;
    if (
      !event.action &&
      !deliveredPhases.has(event.phase) &&
      event.phase !== "transcript"
    )
      return;
    turn.resolved = true;
    if (hold.apply(event.action)) {
      // "Stop talking", "stop", or "do this instead": earlier replies end.
      for (const detached of background.values()) detached.muted = true;
      if (playbackTurn && playbackTurn !== turn) playbackTurn.muted = true;
    }
  }

  function onBackgroundTurn(turn: Turn, event: VoiceTurnEvent) {
    if (deliveredPhases.has(event.phase)) turn.delivered = true;
    if (
      event.phase === "agent_started" ||
      event.phase === "agent_queued" ||
      event.phase === "agent_queue_paused"
    )
      turn.canStopAgent = true;
    let text: string | undefined;
    if (event.phase === "approval_required" || event.phase === "input_required")
      text = requestNotice(event.phase);
    else if (
      event.text &&
      options.playback?.enqueue &&
      event.phase === "reply_delta"
    ) {
      turn.streamed = true;
      text = turn.speakable(event.text);
    } else if (event.text && event.phase === "reply" && !turn.streamed)
      text = turn.speakable(event.text);
    if (text && !turn.muted) hold.say(text, turn.id);
    if (terminalPhases.has(event.phase)) background.delete(turn.id);
  }

  function close() {
    if (closed) return;
    closed = true;
    options.signal?.removeEventListener("abort", close);
    clearTimeout(endTimer);
    current?.speech?.stop();
    current = undefined;
    playbackTurn = undefined;
    background.clear();
    handsFreeEnabled = false;
    outgoing.enabled = false;
    if (activity) activity.close();
    else outgoing.stop();
    transport?.close();
    hold.clear();
  }

  function markTiming(turn: Turn, phase: VoiceTurnTiming["phase"]) {
    if (turn.endedAt === undefined || turn.reportedTiming.has(phase)) return;
    turn.reportedTiming.add(phase);
    options.onTurnTiming?.({
      turnId: turn.id,
      source: turn.source,
      phase,
      elapsedMs: performance.now() - turn.endedAt,
    });
  }

  /** Stop speech now and mute the turn that owned it. */
  function haltPlayback() {
    if (playbackTurn) playbackTurn.muted = true;
    hold.clear();
  }

  function stopPlayback() {
    // Silenced detached turns still deliver their prompt.
    for (const turn of background.values()) turn.muted = true;
    haltPlayback();
  }

  const onTurn = (event: VoiceTurnEvent) => {
    if (closed) return;
    const detached = background.get(event.turnId);
    if (detached) return onBackgroundTurn(detached, event);
    const turn = current;
    if (event.turnId !== turn?.id) return;
    if (deliveredPhases.has(event.phase)) turn.delivered = true;
    resolve(turn, event);
    if (
      event.phase === "agent_started" ||
      event.phase === "agent_queued" ||
      event.phase === "agent_queue_paused"
    ) {
      turn.canStopAgent = true;
    }
    if (event.phase === "transcribing") turn.speech?.stop();
    if (event.phase === "transcribing" && !turn.captureEnded) {
      // The peer ends a capture that reaches its time limit.
      const stillSpeaking = turn.speaking;
      clearTimeout(endTimer);
      outgoing.enabled = false;
      turn.speaking = false;
      turn.captureEnded = true;
      if (stillSpeaking && !microphoneMuted) {
        // Keep listening in a new turn; the peer delivers this part first.
        try {
          startSpeaking(turn.source);
          options.onControlError?.(turnLimitMessage);
        } catch (error) {
          options.onControlError?.(String(error));
        }
        return;
      }
    }
    if (event.phase === "transcript" && event.text)
      markTiming(turn, "transcript_ready");
    if (
      (event.phase === "reply" || event.phase === "reply_delta") &&
      event.text?.trim()
    ) {
      markTiming(turn, "reply_text_ready");
    }
    if (closed || current !== turn) return;

    const onReplyStarted = () => {
      if (!closed && playbackTurn === turn && !turn.muted) {
        markTiming(turn, "playback_started");
      }
    };
    const notice =
      (event.phase === "approval_required" ||
        event.phase === "input_required") &&
      requestNotice(event.phase);
    if (!turn.muted && notice) {
      turn.spoke = true;
      hold.speak(notice, turn.id);
    }
    if (
      event.phase === "reply_delta" &&
      event.text &&
      !turn.muted &&
      options.playback?.enqueue
    ) {
      turn.streamed = true;
      turn.spoke = true;
      const spoken = turn.speakable(event.text);
      if (spoken) hold.speak(spoken, turn.id, onReplyStarted);
    }
    if (
      event.phase === "reply" ||
      event.phase === "error" ||
      event.phase === "interrupted" ||
      event.phase === "ignored"
    ) {
      clearTimeout(endTimer);
      pendingEnd = undefined;
      outgoing.enabled = false;
      current = undefined;
    }
    if (
      event.phase === "reply" &&
      event.text &&
      !turn.streamed &&
      !turn.muted
    ) {
      const spoken = turn.speakable(event.text);
      if (spoken) hold.speak(spoken, turn.id, onReplyStarted);
    } else if (
      (event.phase === "interrupted" || event.phase === "error") &&
      turn.spoke
    ) {
      // Cut this turn's partial reply; a detached turn's reply may be playing.
      haltPlayback();
    }
    // Held replies resume after this turn's own words.
    if (terminalPhases.has(event.phase)) hold.flush();
    options.onTurn?.(event);
  };
  options.signal?.addEventListener("abort", close, { once: true });
  const peer = await connectVoicePeer({
    ...options,
    microphone: outgoing,
    onTurn,
    onDisconnect(error) {
      close();
      options.onDisconnect?.(error);
    },
  }).catch((error: unknown) => {
    close();
    throw error;
  });
  transport = peer;
  if (closed) {
    peer.close();
    options.signal?.throwIfAborted();
    throw new Error("The Amarbot voice connection closed during setup.");
  }

  /** End a turn that held no speech without uploading it for transcription. */
  function discardSilentTurn(turn: Turn, message: string) {
    clearTimeout(endTimer);
    outgoing.enabled = false;
    current = undefined;
    // A cough or noise resumes the reply it cut.
    hold.flush();
    try {
      peer.send({
        type: "interrupt",
        id: crypto.randomUUID(),
        targetId: turn.id,
        scope: "response",
        reason: "user_stop",
      });
    } finally {
      options.onTurn?.({
        type: "turn",
        turnId: turn.id,
        phase: "error",
        elapsedMs: 0,
        text: message,
      });
    }
  }

  function finishSpeaking() {
    const turn = current;
    if (!turn?.speaking) return;
    turn.speaking = false;
    turn.endedAt = performance.now();
    const captured = turn.speech?.stop();
    turn.speech = undefined;
    // Whisper turns silence and noise into phrases such as "Thank you", so a
    // turn without detected speech, or one we could not hear, is not sent.
    if (captured && !captured.heard) {
      discardSilentTurn(turn, cannotHearMessage);
      return;
    }
    if (captured && captured.voicedMs < minimumSpeechMs) {
      discardSilentTurn(turn, noSpeechMessage);
      return;
    }
    const end = () => {
      if (current !== turn) return;
      outgoing.enabled = false;
      try {
        peer.send({
          type: "speech",
          turnId: turn.id,
          phase: "ended",
          source: turn.source,
        });
      } catch (cause) {
        // Without the end marker, the peer could treat a partial recording as a prompt.
        close();
        const error = new Error("Could not end the Amarbot recording.", {
          cause,
        });
        options.onDisconnect?.(error);
        throw error;
      }
      turn.captureEnded = true;
    };
    if (activity && turn.source === "manual") {
      // Flush the end of a manual utterance through the delay line.
      pendingEnd = () => {
        pendingEnd = undefined;
        clearTimeout(endTimer);
        try {
          end();
        } catch {
          // end() already closed the session and reported the disconnect.
        }
      };
      endTimer = setTimeout(pendingEnd, activity.delayMs);
    } else {
      end();
    }
    hold.flush();
  }

  function startSpeaking(source: SpeechSource = "manual") {
    if (closed) throw new Error("Amarbot voice conversation is closed");
    if (microphoneMuted) throw new Error("Amarbot microphone is muted");
    if (current?.speaking) return current.id;
    if (activity && source === "manual" && !handsFreeEnabled) {
      void activity.resume().catch((error: unknown) => {
        if (!closed) options.onControlError?.(String(error));
      });
    }
    // End a manual turn still flushing its tail, so the peer keeps it.
    pendingEnd?.();
    clearTimeout(endTimer);
    outgoing.enabled = false;
    // New speech pauses replies under way but stops nothing yet: the
    // previous turn keeps working in the background, and what happens to
    // its work and reply waits until this speech is understood. The peer
    // applies the same rule.
    const previous = current;
    const interrupting =
      previous !== undefined ||
      background.size > 0 ||
      hold.pending() ||
      (options.playback?.isPlaying?.() ?? false);
    if (previous?.captureEnded) background.set(previous.id, previous);
    hold.suspend();
    const id = crypto.randomUUID();
    peer.send({
      type: "speech",
      turnId: id,
      phase: "started",
      source,
      ...(interrupting ? { interrupting } : {}),
    });
    current = {
      id,
      source,
      speaking: true,
      captureEnded: false,
      streamed: false,
      muted: false,
      canStopAgent: false,
      delivered: false,
      interrupting,
      resolved: !interrupting,
      spoke: false,
      reportedTiming: new Set(),
      speakable: createSpokenReplyFormatter(),
      speech: activity?.beginTurn(source),
    };
    playbackTurn = current;
    outgoing.enabled = true;
    return id;
  }

  async function setHandsFreeEnabled(enabled: boolean) {
    if (closed || enabled === handsFreeEnabled) return;
    if (!activity) throw new Error("Hands-free voice was not configured");
    const generation = ++activityGeneration;
    handsFreeEnabled = enabled;
    if (!enabled) {
      activity.stop();
      if (current?.source === "voice_activity") finishSpeaking();
      return;
    }
    try {
      await activity.start(
        (phase) => {
          if (!handsFreeEnabled || closed || microphoneMuted) return;
          try {
            if (phase === "started") startSpeaking("voice_activity");
            else if (current?.source === "voice_activity") finishSpeaking();
          } catch (error) {
            outgoing.enabled = false;
            handsFreeEnabled = false;
            activity.stop();
            options.onHandsFreeError?.(error);
          }
        },
        () => options.playback?.isPlaying?.() ?? false,
      );
    } catch (error) {
      if (generation !== activityGeneration || closed) return;
      handsFreeEnabled = false;
      throw error;
    }
  }

  function interruptResponse(reason: InterruptReason = "user_stop") {
    stopPlayback();
    const target = current;
    if (!target) return;
    target.speech?.stop();
    clearTimeout(endTimer);
    outgoing.enabled = false;
    current = undefined;
    try {
      peer.send({
        type: "interrupt",
        id: crypto.randomUUID(),
        targetId: target.id,
        scope: "response",
        reason,
      });
    } finally {
      options.onTurn?.({
        type: "turn",
        turnId: target.id,
        phase: "interrupted",
        elapsedMs: 0,
      });
    }
  }

  return {
    startSpeaking,
    finishSpeaking,
    setHandsFreeEnabled,
    setMicrophoneMuted(muted) {
      if (closed || muted === microphoneMuted) return;
      microphoneMuted = muted;
      const target = current;
      if (muted) outgoing.enabled = false;
      activity?.setMuted(muted);
      if (!muted || !target || target.captureEnded) return;
      interruptResponse();
    },
    stopPlayback,
    stopAgent() {
      // The work may belong to a turn the user has since talked over.
      const target = current?.canStopAgent
        ? current
        : [...background.values()].reverse().find((turn) => turn.canStopAgent);
      if (!target) return;
      const id = crypto.randomUUID();
      peer.send({
        type: "interrupt",
        id,
        targetId: target.id,
        scope: "agent",
        reason: "user_stop",
      });
      stopPlayback();
      return id;
    },
    interruptResponse,
    close,
  };
}
