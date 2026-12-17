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
} from "./voice-activity";

/** Phases showing the turn's prompt reached the daemon, which keeps it if the voice turn is cancelled. */
const deliveredPhases = new Set<VoiceTurnEvent["phase"]>([
  "agent_queued",
  "agent_queue_paused",
  "agent_started",
  "reply_delta",
  "approval_required",
  "input_required",
  "reply",
  "error",
  "interrupted",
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
  const detached = new Set<AbortController>();
  let active:
    | {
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
        /** Replaced by newer speech: deliver the prompt silently, then stop. */
        detached: boolean;
      }
    | undefined;

  function stopPlayback() {
    playbackMuted = true;
    options.playback?.stop();
  }

  function interruptResponse() {
    stopPlayback();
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
   * daemon. Interrupting it would drop what the user just said, so let it
   * reach the daemon without its spoken reply, then release it.
   */
  function detachUndeliveredTurn() {
    const turn = active;
    if (!turn?.captured || turn.settled) return;
    stopPlayback();
    active = undefined;
    turn.detached = true;
    detached.add(turn.cancel);
    void turn.delivered.then(() => {
      detached.delete(turn.cancel);
      turn.cancel.abort();
    });
    return turn.delivered;
  }

  function close() {
    if (closed) return;
    closed = true;
    options.signal?.removeEventListener("abort", close);
    interruptResponse();
    for (const cancel of detached) cancel.abort();
    detached.clear();
    activity.close();
  }
  options.signal?.addEventListener("abort", close, { once: true });

  function finishSpeaking() {
    const turn = active;
    if (!turn || turn.finishing || turn.recorder.state !== "recording") return;
    turn.finishing = true;
    turn.captured = true;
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
    // Keep prompts in the order they were spoken.
    const previous = detachUndeliveredTurn();
    interruptResponse();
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
    const turn: NonNullable<typeof active> = {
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
    };
    turn.cancel.signal.addEventListener("abort", settle, { once: true });
    const speakable = createSpokenReplyFormatter();
    let streamed = false;
    const chunks: Blob[] = [];
    const id = turn.id;
    const emit = (event: VoiceTurnEvent) => {
      if (event.turnId !== id) return;
      if (deliveredPhases.has(event.phase)) turn.settle();
      if (active !== turn) return;
      if (
        !playbackMuted &&
        (event.phase === "approval_required" ||
          event.phase === "input_required")
      ) {
        const notice =
          event.phase === "approval_required"
            ? "The agent is waiting for your approval."
            : "The agent has a question for you.";
        if (options.playback?.enqueue) options.playback.enqueue(notice, id);
        else options.playback?.play(notice, id);
      }
      if (
        !playbackMuted &&
        event.text &&
        (event.phase === "reply_delta" ||
          (event.phase === "reply" && !streamed))
      ) {
        const speech = speakable(event.text);
        if (speech) {
          if (options.playback?.enqueue) options.playback.enqueue(speech, id);
          else options.playback?.play(speech, id);
        }
        if (event.phase === "reply_delta") streamed = true;
      }
      if (
        event.phase === "reply" ||
        event.phase === "error" ||
        event.phase === "interrupted"
      ) {
        clearTimeout(turn.timer);
        turn.meter.stop();
        active = undefined;
        if (recorder.state !== "inactive") recorder.stop();
        if (event.phase !== "reply") stopPlayback();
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
      finishSpeaking();
      options.onControlError?.(
        `Amarbot sent this turn when it reached the ${maxTurnMs / 60_000}-minute limit. Start a new turn to keep talking.`,
      );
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
