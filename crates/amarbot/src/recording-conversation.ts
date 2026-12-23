import { deliveredPhases, terminalPhases } from "./voice-turn";
import type {
  VoiceConversation,
  VoiceConversationOptions,
  VoiceTurnTiming,
} from "./voice-conversation";
import type {
  SpeechSource,
  VoicePlaybackContext,
  VoiceTurnEvent,
} from "./protocol";
import { createSpeechHold } from "./speech-hold";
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
  turnLimitMessage,
  type VoiceActivityOptions,
} from "./speech-turns";

/** Keep a short release buffer for speech ending as the button goes up. */
const manualFlushMs = 300;

interface RecordingOptions extends Pick<
  VoiceConversationOptions,
  | "microphone"
  | "signal"
  | "playback"
  | "onTurn"
  | "onTurnTiming"
  | "onControlError"
  | "onHandsFreeError"
  | "onEchoWarning"
  | "announceRequest"
> {
  voiceActivity?: VoiceActivityOptions;
  /**
   * Capture in the host's audio context, where `reference` carries all of
   * Amarbot's playback, so capture can see what is being played.
   */
  audio?: SpeechInputOptions["audio"];
  /** Echo cancellation of the referenced playback; see `SpeechInputOptions`. */
  echoCancellation?: SpeechInputOptions["echoCancellation"];
  /** Creates the speech input; tests replace the Web Audio capture. */
  speechInput?: (
    microphone: MediaStreamTrack,
    options: SpeechInputOptions,
  ) => Promise<SpeechInput>;
  /**
   * Receives each turn's speech as 16 kHz mono WAV. Hands-free turns
   * (`voice_activity`) should be checked for whether they address the agent.
   * `interrupting` speech began over agent work or a playing reply; its
   * events should carry the classified `action`.
   */
  submit(
    id: string,
    audio: Blob,
    signal: AbortSignal,
    emit: (event: VoiceTurnEvent) => void,
    source: SpeechSource,
    interrupting: boolean,
    /**
     * Withdraw earlier turns still on their way or working. Call it before
     * "stop" or "do this instead" cancels the running task; the
     * conversation also calls it once the turn reports either action.
     */
    withdrawEarlier: () => Promise<boolean>,
    approvalRequestId?: string,
    playbackContext?: VoicePlaybackContext,
  ): Promise<void>;
  /**
   * Take back a turn's prompt from the daemon, queued under the turn ID:
   * remove it if waiting, cancel it if started. Without it, "stop" and
   * "do this instead" only silence earlier turns.
   */
  withdraw?: (turnId: string) => Promise<void>;
}

export async function connectRecordingConversation(
  options: RecordingOptions,
): Promise<VoiceConversation> {
  options.signal?.throwIfAborted();
  const activity = await (options.speechInput ?? createSpeechInput)(
    options.microphone,
    {
      ...options.voiceActivity,
      audio: options.audio,
      echoCancellation: options.echoCancellation,
      // A silent microphone is not reported: muted or idle input is normal
      // and gives the user nothing to act on.
      onEchoWarning: (active) => {
        if (!closed) options.onEchoWarning?.(active);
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
  /** Counts turns, to tell which were spoken earlier. */
  let spoken = 0;
  type Turn = {
    id: string;
    order: number;
    source: SpeechSource;
    speech: SpeechTurn;
    /** Upload the captured speech, or report why there is none. */
    send(): void;
    cancel: AbortController;
    timer?: ReturnType<typeof setTimeout>;
    finishing: boolean;
    endedAt?: number;
    /** Set once speaking ends; the recording then only needs delivery. */
    captured: boolean;
    /** Settles when the prompt reaches the daemon or the turn ends. */
    delivered: Promise<void>;
    settled: boolean;
    settle(): void;
    /** Settles once submission has stopped, after `send`. */
    finished?: Promise<void>;
    /**
     * Replaced by newer speech after its capture ended. It still delivers
     * the prompt and speaks the reply once the newer speech is understood.
     */
    detached: boolean;
    /**
     * The speech began over agent work or a playing reply. Earlier replies
     * are held until it is `resolved`: classified, delivered, or ended.
     */
    interrupting: boolean;
    resolved: boolean;
    /** A detached turn whose reply the user silenced. */
    speechMuted: boolean;
  };
  /** Detached turns still delivering their prompt or speaking their reply. */
  const background = new Set<Turn>();
  /** Replies held while the user speaks and until their speech is understood. */
  const hold = createSpeechHold(
    options.playback,
    () =>
      active !== undefined &&
      (!active.captured || (active.interrupting && !active.resolved)),
  );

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
    hold.clear();
  }

  function stopPlayback() {
    silenceBackground(true);
    haltPlayback();
  }

  function interruptResponse() {
    silenceBackground(true);
    interruptActive();
  }

  function interruptActive(silence = true) {
    if (silence) haltPlayback();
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
   * New speech arrived after the previous turn's capture ended. It moves to
   * the background, where it keeps delivering its prompt and its reply
   * until the new speech says otherwise. Returns its delivery signal while
   * its prompt is still on the way, to keep prompts in spoken order.
   */
  function detachPreviousTurn() {
    const turn = active;
    if (!turn?.captured) return;
    active = undefined;
    turn.detached = true;
    background.add(turn);
    return turn.settled ? undefined : turn.delivered;
  }

  /**
   * "Stop" or "do this instead": earlier turns are part of what the user is
   * stopping. Abort them so none still on its way is submitted, then take
   * back from the daemon any prompt that got there.
   */
  async function withdrawEarlier(turn: Turn): Promise<boolean> {
    const earlier = [...background].filter((other) => other.order < turn.order);
    for (const other of earlier) release(other);
    const results = await Promise.all(
      earlier.map(async (other) => {
        await other.finished;
        if (!options.withdraw) return true;
        return options.withdraw(other.id).then(
          () => true,
          () => false,
        );
      }),
    );
    return results.every(Boolean);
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
    turn.endedAt = performance.now();
    turn.finishing = true;
    turn.captured = true;
    hold.flush();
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

  let announcedApproval: string | undefined;

  function startSpeaking(source: SpeechSource = "manual") {
    if (closed || muted) throw new Error("Amarbot cannot open the microphone.");
    if (active && !active.finishing) return active.id;
    // New speech pauses replies under way but stops nothing yet: what
    // happens to earlier work waits until this speech is understood.
    const interrupting =
      active !== undefined ||
      background.size > 0 ||
      hold.pending() ||
      (options.playback?.isPlaying?.() ?? false);
    const approvalRequestId = announcedApproval;
    announcedApproval = undefined;
    const previous = detachPreviousTurn();
    const playbackContext = hold.suspend();
    interruptActive(false);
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
      order: ++spoken,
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
      interrupting,
      resolved: !interrupting,
    };
    const timings = new Set<VoiceTurnTiming["phase"]>();
    const reportTiming = (phase: VoiceTurnTiming["phase"]) => {
      if (
        turn.endedAt === undefined ||
        turn.cancel.signal.aborted ||
        timings.has(phase)
      )
        return;
      timings.add(phase);
      options.onTurnTiming?.({
        turnId: turn.id,
        source,
        phase,
        elapsedMs: performance.now() - turn.endedAt,
      });
    };
    turn.cancel.signal.addEventListener("abort", settle, { once: true });
    const speakable = createSpokenReplyFormatter();
    let streamed = false;
    let spoke = false;
    const id = turn.id;
    const emit = (event: VoiceTurnEvent) => {
      if (event.turnId !== id) return;
      if (turn.cancel.signal.aborted) return;
      if (deliveredPhases.has(event.phase)) turn.settle();
      const foreground = active === turn;
      if (event.action === "stop_work" || event.action === "replace")
        void withdrawEarlier(turn);
      if (
        foreground &&
        turn.interrupting &&
        !turn.resolved &&
        (event.action ||
          event.phase === "transcript" ||
          deliveredPhases.has(event.phase))
      ) {
        turn.resolved = true;
        // "Stop talking", "stop", or "do this instead": earlier replies end.
        if (hold.apply(event.action)) silenceBackground(true);
      }
      // Detached turns only speak; the screen follows the newest turn.
      if (!foreground && !background.has(turn)) return;
      if (event.phase === "transcript") reportTiming("transcript_ready");
      const audible = foreground ? !playbackMuted : !turn.speechMuted;
      const speak = (text: string, started?: () => void) => {
        spoke = true;
        // A turn's own words are never held behind itself.
        if (foreground) hold.speak(text, id, started);
        else hold.say(text, id, started);
      };
      if (
        audible &&
        (event.phase === "approval_required" ||
          event.phase === "input_required") &&
        options.announceRequest?.(event.phase) !== false
      ) {
        speak(
          event.phase === "approval_required"
            ? event.text || "I need your approval to continue."
            : "I have a question for you.",
          event.approvalRequestId
            ? () => {
                announcedApproval = event.approvalRequestId;
              }
            : undefined,
        );
      }
      // Said before the work starts; the reply that follows is spoken in full.
      if (audible && event.phase === "acknowledged" && event.text)
        speak(event.text);
      if (
        audible &&
        (event.phase === "reply_delta" || event.phase === "reply")
      ) {
        const final = event.phase === "reply";
        const speech = speakable(
          final && streamed ? "" : (event.text ?? ""),
          final,
        );
        if (speech) {
          reportTiming("reply_text_ready");
          speak(speech, () => reportTiming("playback_started"));
        }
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
        hold.flush();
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
      turn.finished = (previous ?? Promise.resolve())
        .then(() => {
          turn.cancel.signal.throwIfAborted();
          return options.submit(
            id,
            audio,
            turn.cancel.signal,
            emit,
            source,
            interrupting,
            () => withdrawEarlier(turn),
            approvalRequestId,
            playbackContext,
          );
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
      if (next && active && !active.captured) interruptActive(false);
    },
    stopPlayback,
    interruptResponse,
    close,
    echo: () => activity.echo,
  };
}
