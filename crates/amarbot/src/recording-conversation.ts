import type {
  VoiceConversation,
  VoiceConversationOptions,
} from "./conversation";
import type { SpeechSource, VoiceTurnEvent } from "./protocol";
import { createSpokenReplyFormatter } from "./spoken-reply";
import {
  createSpeechInput,
  encodeWav,
  type SpeechInput,
  type SpeechInputOptions,
  type SpeechTurn,
} from "./speech-input";
import {
  cannotHearMessage,
  maxTurnMs,
  minimumSpeechMs,
  noSpeechMessage,
  silentMicrophoneMessage,
  turnLimitMessage,
  type VoiceActivityOptions,
} from "./speech-turns";

const terminalPhases = new Set<VoiceTurnEvent["phase"]>([
  "reply",
  "error",
  "interrupted",
  "ignored",
]);
/** Phases showing the turn's prompt reached the daemon, which keeps it if the voice turn is cancelled. */
const deliveredPhases = new Set<VoiceTurnEvent["phase"]>([
  "agent_queued",
  "agent_queue_paused",
  "agent_started",
  "reply_delta",
  "approval_required",
  "input_required",
  ...terminalPhases,
]);

/** Lets the last words of a push-to-talk turn reach the capture buffer. */
const manualFlushMs = 120;

interface RecordingOptions extends Pick<
  VoiceConversationOptions,
  | "microphone"
  | "signal"
  | "playback"
  | "onTurn"
  | "onControlError"
  | "onHandsFreeError"
  | "announceRequest"
> {
  voiceActivity?: VoiceActivityOptions;
  /** Creates the speech input; tests replace the Web Audio capture. */
  speechInput?: (
    microphone: MediaStreamTrack,
    options: SpeechInputOptions,
  ) => Promise<SpeechInput>;
  /**
   * Receives each turn's speech as 16 kHz mono WAV. Hands-free turns
   * (`voice_activity`) should be checked for whether they address the agent.
   */
  submit(
    id: string,
    audio: Blob,
    signal: AbortSignal,
    emit: (event: VoiceTurnEvent) => void,
    source: SpeechSource,
  ): Promise<void>;
}

export async function connectRecordingConversation(
  options: RecordingOptions,
): Promise<VoiceConversation> {
  options.signal?.throwIfAborted();
  const activity = await (options.speechInput ?? createSpeechInput)(
    options.microphone,
    {
      ...options.voiceActivity,
      onSilentInput: () => {
        if (!closed) options.onControlError?.(silentMicrophoneMessage);
      },
    },
  );
  if (options.signal?.aborted) {
    activity.close();
    options.signal.throwIfAborted();
  }
  let closed = false;
  let muted = false;
  let handsFree = false;
  let playbackMuted = false;
  let active: Turn | undefined;
  type Turn = {
    id: string;
    source: SpeechSource;
    speech: SpeechTurn;
    /** Upload the captured speech, or report why there is none. */
    send(): void;
    cancel: AbortController;
    timer?: ReturnType<typeof setTimeout>;
    finishing: boolean;
    /** Set once speaking ends; the recording then only needs delivery. */
    captured: boolean;
    /** Settles when the prompt reaches the daemon or the turn ends. */
    delivered: Promise<void>;
    settled: boolean;
    settle(): void;
    /**
     * Replaced by newer speech before its prompt reached the daemon. It
     * still delivers the prompt and speaks the reply, after the newer
     * speech is captured.
     */
    detached: boolean;
    /** A detached turn whose reply the user silenced. */
    speechMuted: boolean;
  };
  /** Detached turns still delivering their prompt or speaking their reply. */
  const background = new Set<Turn>();
  /** Detached replies held while the user is speaking, so neither talks over the other. */
  let held: { text: string; id: string }[] = [];

  const capturing = () => active !== undefined && !active.captured;

  function say(text: string, id: string) {
    if (options.playback?.enqueue) options.playback.enqueue(text, id);
    else options.playback?.play(text, id);
  }

  function flushHeld() {
    if (capturing()) return;
    const pending = held;
    held = [];
    for (const { text, id } of pending) say(text, id);
  }

  function release(turn: Turn) {
    background.delete(turn);
    turn.cancel.abort();
  }

  /**
   * Stop detached replies. Turns whose prompt already reached the daemon are
   * released; with `all`, turns still on their way are delivered silently.
   */
  function silenceBackground(all: boolean) {
    for (const turn of background) {
      if (turn.settled) release(turn);
      else if (all) turn.speechMuted = true;
    }
  }

  function haltPlayback() {
    playbackMuted = true;
    held = [];
    options.playback?.stop();
  }

  function stopPlayback() {
    silenceBackground(true);
    haltPlayback();
  }

  function interruptResponse() {
    silenceBackground(true);
    interruptActive();
  }

  function interruptActive() {
    haltPlayback();
    const turn = active;
    active = undefined;
    if (!turn) return;
    turn.speech.stop();
    clearTimeout(turn.timer);
    turn.cancel.abort();
    options.onTurn?.({
      type: "turn",
      turnId: turn.id,
      phase: "interrupted",
      elapsedMs: 0,
    });
  }

  /**
   * New speech arrived while the previous turn was still on its way to the
   * daemon. Interrupting it would drop what the user just said, so it moves
   * to the background, where it delivers its prompt and speaks its reply.
   */
  function detachUndeliveredTurn() {
    const turn = active;
    if (!turn?.captured || turn.settled) return;
    active = undefined;
    turn.detached = true;
    background.add(turn);
    return turn.delivered;
  }

  function close() {
    if (closed) return;
    closed = true;
    options.signal?.removeEventListener("abort", close);
    interruptResponse();
    for (const turn of background) release(turn);
    activity.close();
  }
  options.signal?.addEventListener("abort", close, { once: true });

  function finishSpeaking() {
    const turn = active;
    if (!turn || turn.finishing) return;
    turn.finishing = true;
    turn.captured = true;
    flushHeld();
    clearTimeout(turn.timer);
    // Hands-free turns end after trailing silence; push-to-talk turns wait
    // briefly for the last words to arrive from the microphone.
    turn.timer = setTimeout(
      () => {
        if (active === turn || turn.detached) turn.send();
      },
      turn.source === "manual" ? manualFlushMs : 0,
    );
  }

  function startSpeaking(source: SpeechSource = "manual") {
    if (closed || muted) throw new Error("Amarbot cannot open the microphone.");
    if (active && !active.finishing) return active.id;
    // New speech interrupts replies already under way, but not prompts that
    // have yet to reach the daemon; those keep their spoken order.
    silenceBackground(false);
    const previous = detachUndeliveredTurn();
    interruptActive();
    void activity
      .resume()
      .catch((error: unknown) => options.onControlError?.(String(error)));
    let resolveDelivered = () => {};
    const delivered = new Promise<void>(
      (resolve) => (resolveDelivered = resolve),
    );
    const settle = () => {
      turn.settled = true;
      resolveDelivered();
    };
    const turn: Turn = {
      id: crypto.randomUUID(),
      source,
      speech: activity.beginTurn(source),
      cancel: new AbortController(),
      finishing: false,
      send: () => {},
      captured: false,
      delivered,
      settled: false,
      settle,
      detached: false,
      speechMuted: false,
    };
    turn.cancel.signal.addEventListener("abort", settle, { once: true });
    const speakable = createSpokenReplyFormatter();
    let streamed = false;
    let spoke = false;
    const id = turn.id;
    const emit = (event: VoiceTurnEvent) => {
      if (event.turnId !== id) return;
      if (deliveredPhases.has(event.phase)) turn.settle();
      const foreground = active === turn;
      // Detached turns only speak; the screen follows the newest turn.
      if (!foreground && !background.has(turn)) return;
      const audible = foreground ? !playbackMuted : !turn.speechMuted;
      const speak = (text: string) => {
        spoke = true;
        if (foreground || !capturing()) say(text, id);
        else held.push({ text, id });
      };
      if (
        audible &&
        (event.phase === "approval_required" ||
          event.phase === "input_required") &&
        options.announceRequest?.(event.phase) !== false
      ) {
        speak(
          event.phase === "approval_required"
            ? "The agent is waiting for your approval."
            : "The agent has a question for you.",
        );
      }
      if (
        audible &&
        event.text &&
        (event.phase === "reply_delta" ||
          (event.phase === "reply" && !streamed))
      ) {
        const speech = speakable(event.text);
        if (speech) speak(speech);
        if (event.phase === "reply_delta") streamed = true;
      }
      if (!foreground) {
        if (
          terminalPhases.has(event.phase) ||
          (turn.speechMuted && turn.settled)
        )
          release(turn);
        return;
      }
      if (terminalPhases.has(event.phase)) {
        clearTimeout(turn.timer);
        if (!turn.captured) turn.speech.stop();
        active = undefined;
        // Cut this turn's partial reply; a detached turn's reply may be playing.
        if (event.phase !== "reply" && spoke) haltPlayback();
        flushHeld();
      }
      options.onTurn?.(event);
    };
    const fail = (text: string) =>
      emit({ type: "turn", turnId: id, phase: "error", elapsedMs: 0, text });
    turn.send = () => {
      const captured = turn.speech.stop();
      // Never upload a turn without detected speech: Whisper turns silence
      // and noise into phrases such as "Thank you."
      if (!captured.heard || captured.voicedMs < minimumSpeechMs) {
        turn.settle();
        return fail(captured.heard ? noSpeechMessage : cannotHearMessage);
      }
      const audio = encodeWav(captured.audio);
      emit({ type: "turn", turnId: id, phase: "transcribing", elapsedMs: 0 });
      void (previous ?? Promise.resolve())
        .then(() => {
          turn.cancel.signal.throwIfAborted();
          return options.submit(id, audio, turn.cancel.signal, emit, source);
        })
        .catch((error: unknown) => {
          if (turn.cancel.signal.aborted) return;
          fail(error instanceof Error ? error.message : String(error));
        })
        .finally(() => turn.settle());
    };
    active = turn;
    playbackMuted = false;
    turn.timer = setTimeout(() => {
      if (active !== turn || turn.finishing) return;
      // The user is still speaking: send this part and keep recording in a
      // new turn, which the detached part precedes.
      finishSpeaking();
      try {
        startSpeaking(source);
        options.onControlError?.(turnLimitMessage);
      } catch (error) {
        options.onControlError?.(String(error));
      }
    }, maxTurnMs);
    emit({ type: "turn", turnId: id, phase: "listening", elapsedMs: 0 });
    return id;
  }

  return {
    startSpeaking,
    finishSpeaking,
    async setHandsFreeEnabled(enabled) {
      if (closed || handsFree === enabled) return;
      handsFree = enabled;
      if (!enabled) {
        activity.stop();
        if (active?.source === "voice_activity") finishSpeaking();
        return;
      }
      try {
        await activity.start(
          (boundary) => {
            if (closed || muted || !handsFree) return;
            try {
              if (boundary === "started") startSpeaking("voice_activity");
              else if (active?.source === "voice_activity") finishSpeaking();
            } catch (error) {
              handsFree = false;
              activity.stop();
              options.onHandsFreeError?.(error);
            }
          },
          () => options.playback?.isPlaying?.() ?? false,
        );
      } catch (error) {
        handsFree = false;
        throw error;
      }
    },
    setMicrophoneMuted(next) {
      muted = next;
      activity.setMuted(next);
      if (next && active && !active.captured) interruptResponse();
    },
    stopPlayback,
    stopAgent: () => undefined,
    interruptResponse,
    close,
  };
}
