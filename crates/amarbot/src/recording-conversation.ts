import type {
  VoiceConversation,
  VoiceConversationOptions,
} from "./conversation";
import type { VoiceTurnEvent } from "./protocol";
import { createSpokenReplyFormatter } from "./spoken-reply";
import {
  createVoiceActivityInput,
  maxTurnMs,
  noSpeechMessage,
  turnHasSpeech,
  turnLimitMessage,
} from "./voice-activity";

const terminalPhases = new Set<VoiceTurnEvent["phase"]>([
  "reply",
  "error",
  "interrupted",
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

export function recordingMimeType() {
  if (typeof MediaRecorder !== "function" || typeof AudioContext !== "function")
    return;
  return ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4"].find(
    (type) => MediaRecorder.isTypeSupported(type),
  );
}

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
  submit(
    id: string,
    audio: Blob,
    signal: AbortSignal,
    emit: (event: VoiceTurnEvent) => void,
  ): Promise<void>;
}

export function connectRecordingConversation(
  options: RecordingOptions,
): VoiceConversation {
  options.signal?.throwIfAborted();
  const supportedFormat = recordingMimeType();
  if (!supportedFormat)
    throw new Error("This window cannot record Amarbot audio.");
  const mimeType = supportedFormat;
  const activity = createVoiceActivityInput(options.microphone, {});
  const stream = new MediaStream([activity.outgoing]);
  let closed = false;
  let muted = false;
  let handsFree = false;
  let playbackMuted = false;
  let active: Turn | undefined;
  type Turn = {
    id: string;
    recorder: MediaRecorder;
    cancel: AbortController;
    timer?: ReturnType<typeof setTimeout>;
    finishing: boolean;
    meter: ReturnType<typeof activity.meter>;
    silent?: boolean;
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
    turn.meter.stop();
    clearTimeout(turn.timer);
    turn.cancel.abort();
    if (turn.recorder.state !== "inactive") turn.recorder.stop();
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
    if (!turn || turn.finishing || turn.recorder.state !== "recording") return;
    turn.finishing = true;
    turn.captured = true;
    flushHeld();
    clearTimeout(turn.timer);
    // Skip uploading silence; Whisper invents phrases such as "Thank you."
    turn.silent = turnHasSpeech(turn.meter.stop()) === false;
    // Allow the last speech to leave the pre-roll delay before stopping.
    turn.timer = setTimeout(() => {
      if (
        (active === turn || turn.detached) &&
        turn.recorder.state === "recording"
      )
        turn.recorder.stop();
    }, activity.delayMs);
  }

  function startSpeaking() {
    if (closed || muted) throw new Error("Amarbot cannot open the microphone.");
    if (active?.recorder.state === "recording" && !active.finishing)
      return active.id;
    // New speech interrupts replies already under way, but not prompts that
    // have yet to reach the daemon; those keep their spoken order.
    silenceBackground(false);
    const previous = detachUndeliveredTurn();
    interruptActive();
    void activity
      .resume()
      .catch((error: unknown) => options.onControlError?.(String(error)));
    const recorder = new MediaRecorder(stream, {
      mimeType,
      audioBitsPerSecond: 64_000,
    });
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
      recorder,
      cancel: new AbortController(),
      finishing: false,
      meter: activity.meter(),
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
    const chunks: Blob[] = [];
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
        turn.meter.stop();
        active = undefined;
        if (recorder.state !== "inactive") recorder.stop();
        // Cut this turn's partial reply; a detached turn's reply may be playing.
        if (event.phase !== "reply" && spoke) haltPlayback();
        flushHeld();
      }
      options.onTurn?.(event);
    };
    const fail = (text: string) =>
      emit({ type: "turn", turnId: id, phase: "error", elapsedMs: 0, text });
    recorder.ondataavailable = ({ data }) => {
      if (data.size) chunks.push(data);
    };
    recorder.onerror = () => fail("Could not record this voice turn.");
    recorder.onstop = () => {
      if (active !== turn && !turn.detached) return turn.settle();
      const audio = new Blob(chunks, {
        type: (recorder.mimeType || mimeType).split(";")[0],
      });
      if (!audio.size || turn.silent) {
        turn.settle();
        return fail(audio.size ? noSpeechMessage : "No audio was recorded.");
      }
      emit({ type: "turn", turnId: id, phase: "transcribing", elapsedMs: 0 });
      void (previous ?? Promise.resolve())
        .then(() => {
          turn.cancel.signal.throwIfAborted();
          return options.submit(id, audio, turn.cancel.signal, emit);
        })
        .catch((error: unknown) => {
          if (turn.cancel.signal.aborted) return;
          fail(error instanceof Error ? error.message : String(error));
        })
        .finally(() => turn.settle());
    };
    recorder.start();
    active = turn;
    playbackMuted = false;
    turn.timer = setTimeout(() => {
      if (active !== turn || turn.finishing) return;
      // The user is still speaking: send this part and keep recording in a
      // new turn, which the detached part precedes.
      finishSpeaking();
      try {
        startSpeaking();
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
        finishSpeaking();
        return;
      }
      try {
        await activity.start(
          (boundary) => {
            if (closed || muted || !handsFree) return;
            try {
              if (boundary === "started") startSpeaking();
              else finishSpeaking();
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
      if (next && active && active.recorder.state !== "inactive")
        interruptResponse();
    },
    stopPlayback,
    stopAgent: () => undefined,
    interruptResponse,
    close,
  };
}
