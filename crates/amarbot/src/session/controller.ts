import type { SessionConfigAssignment } from "@amarcode/protocol";
import {
  connectRecordingConversation,
  createBrowserSpeechPlayback,
  createStreamingSpeechPlayback,
  createVoiceAudio,
  speechCaptureSupported,
  voiceContext,
  type SpeechPlaybackOptions,
  type VoiceAudio,
  type VoiceConversation,
  type VoiceTurnEvent,
} from "../engine";
import { runBrowserVoiceTurn, withdrawVoiceTurn } from "./daemon-turn";
import { createDesktopSpeechPlayback } from "./desktop-speech";
import { createDirectTranscriber } from "./direct-transcription";
import { echoDeviceKey, loadEchoDelay, saveEchoDelay } from "./echo-memory";
import {
  appendAmarbotExchange,
  refreshAmarbotMemory,
  syncAmarbotMemory,
} from "./history";
import { amarbotDaemon, amarbotIsDesktop } from "./host";
import { amarbotLog } from "./log";
import { voicePresence } from "./presence";

/** Amarcode's keyless gateway streams Qwen TTS as 24 kHz PCM. */
export const SPEECH_ENDPOINT =
  "https://free.amarcode.amarjay.com/v1/audio/speech";

export type VoicePhase =
  | "ready"
  | "listening"
  | "transcribing"
  | "waiting"
  | "agent_queued"
  | "agent_queue_paused"
  | "replying"
  | "approval_required"
  | "input_required";

export type VoiceInputMode = "push-to-talk" | "hands-free";

/** Everything a voice UI renders, as one immutable snapshot. */
export interface VoiceSessionState {
  status: "idle" | "connecting" | "connected";
  phase: VoicePhase;
  /** The chat this call talks in, once connected. */
  chatId?: string;
  mode: VoiceInputMode;
  /** Hands-free listening is on (not just selected). */
  handsFree: boolean;
  changingMode: boolean;
  recording: boolean;
  microphoneMuted: boolean;
  replyReconnecting: boolean;
  playingReply: boolean;
  hasSpeechPlayback: boolean;
  transcript: string;
  /** Hands-free speech judged not meant for the agent, which can still be sent. */
  ignoredSpeech?: string;
  error: string;
  echoWarning: boolean;
  /** A spoken status line such as a progress update. */
  notice: string;
}

/** Callbacks a UI may replace while a call runs; see `setCallbacks`. */
export interface VoiceSessionCallbacks {
  /** The agent's session settings to send with each prompt. */
  configValues?: () => SessionConfigAssignment[];
  /** Whether to speak a notice when the agent asks for approval or input. */
  announceRequest?: (phase: "approval_required" | "input_required") => boolean;
  /** Echo warnings as they appear and clear, e.g. to show a toast. */
  onEchoWarning?: (active: boolean) => void;
}

export interface VoiceSessionOptions extends VoiceSessionCallbacks {
  agentId: string;
  /** The chat to talk in: an existing one to resume, or a new one. */
  createChat: () => Promise<string>;
}

const idleState: VoiceSessionState = {
  status: "idle",
  phase: "ready",
  mode: "push-to-talk",
  handsFree: false,
  changingMode: false,
  recording: false,
  microphoneMuted: false,
  replyReconnecting: false,
  playingReply: false,
  hasSpeechPlayback: true,
  transcript: "",
  error: "",
  echoWarning: false,
  notice: "",
};

/** Why voice cannot run in this window, if it cannot. */
export function voiceUnsupportedReason(): string | undefined {
  if (!speechCaptureSupported()) {
    return "Voice is unavailable here because this window cannot run Amarbot's speech detection.";
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    return window.isSecureContext
      ? "Voice is unavailable here because this window cannot access a microphone."
      : "Voice needs a secure (HTTPS) connection to use the microphone.";
  }
  return undefined;
}

function connectionError(cause: unknown): string {
  if (cause instanceof DOMException) {
    switch (cause.name) {
      case "NotAllowedError":
        return "Allow microphone access in this window to start voice.";
      case "NotFoundError":
        return "Connect a microphone to start voice.";
      case "NotReadableError":
        return "Amarbot could not open the microphone. Check your audio settings.";
      case "TimeoutError":
        return "The Amarbot voice connection timed out. Try starting voice again.";
    }
  }
  return cause instanceof Error
    ? cause.message
    : "Could not connect to Amarbot.";
}

type Attempt = {
  presence?: ReturnType<typeof voicePresence>;
  unsubscribeProgress?: () => void;
  abort: AbortController;
  stream?: MediaStream;
  conversation?: VoiceConversation;
  desktopPlayback?: ReturnType<typeof createDesktopSpeechPlayback>;
  speech?: ReturnType<typeof createStreamingSpeechPlayback>;
  /** Shared by capture and every Web Audio speech engine. */
  audio?: VoiceAudio;
  /** Remembers the echo delay measured this session for these devices. */
  saveEcho?: () => void;
};

function release(attempt: Attempt | null) {
  attempt?.saveEcho?.();
  attempt?.unsubscribeProgress?.();
  attempt?.presence?.cancel();
  attempt?.abort.abort();
  attempt?.conversation?.close();
  attempt?.speech?.close();
  attempt?.desktopPlayback?.close();
  attempt?.audio?.close();
  attempt?.stream?.getTracks().forEach((track) => track.stop());
}

export type VoiceSession = ReturnType<typeof createVoiceSession>;

/**
 * One Amarbot voice call at a time: microphone, playback, the daemon turns,
 * and the state a UI renders. UI-independent; subscribe for state changes.
 */
export function createVoiceSession(options: VoiceSessionOptions) {
  let state = idleState;
  let attempt: Attempt | null = null;
  let ambient = false;
  let callbacks: VoiceSessionCallbacks = { ...options };
  const listeners = new Set<() => void>();

  function update(patch: Partial<VoiceSessionState>) {
    state = { ...state, ...patch };
    for (const listener of [...listeners]) listener();
  }

  /** Show an error and record it in the daemon log; "" clears it. */
  function reportError(message: string, cause?: unknown) {
    update({ error: message });
    if (message)
      amarbotLog("error", message, { detail: cause, chatId: state.chatId });
  }

  function disconnect() {
    const current = attempt;
    attempt = null;
    release(current);
    update({ ...idleState, error: state.error, transcript: state.transcript });
  }

  function onTurn(
    session: Attempt,
    chatId: string,
    transcripts: Map<string, string>,
    event: VoiceTurnEvent,
  ) {
    if (attempt !== session) return;
    session.presence?.turn(event);
    switch (event.phase) {
      case "listening":
        update({
          error: "",
          ignoredSpeech: undefined,
          phase: "listening",
          replyReconnecting: false,
        });
        break;
      case "transcribing":
        update({ recording: false, phase: "transcribing" });
        break;
      case "transcript":
        if (event.text) transcripts.set(event.turnId, event.text);
        update({ transcript: event.text ?? "", phase: "waiting" });
        break;
      case "agent_queued":
      case "agent_queue_paused":
      case "approval_required":
      case "input_required":
        update({ phase: event.phase });
        break;
      case "agent_started":
      case "agent_resumed":
        update({ phase: "waiting" });
        break;
      case "reply_delta":
        if (
          state.phase !== "approval_required" &&
          state.phase !== "input_required"
        )
          update({ phase: "replying" });
        break;
      case "reply_reconnecting":
        update({ replyReconnecting: true });
        break;
      case "reply_reconnected":
        update({ replyReconnecting: false });
        break;
      case "error":
      case "reply":
      case "interrupted":
      case "ignored": {
        const said = transcripts.get(event.turnId);
        transcripts.delete(event.turnId);
        if (event.phase === "reply" && event.text && said) {
          appendAmarbotExchange(chatId, {
            user: said,
            reply: event.text,
            at: Date.now(),
          });
          void refreshAmarbotMemory(chatId);
        }
        if (event.phase === "error")
          reportError(event.text ?? "The voice turn could not finish.");
        update({
          // Control speech such as "stop talking" was acted on, not withheld.
          ...(event.phase === "ignored" &&
          (!event.action || event.action === "prompt")
            ? { ignoredSpeech: event.text ?? "" }
            : {}),
          phase: "ready",
          recording: false,
          replyReconnecting: false,
        });
        break;
      }
    }
  }

  async function connect() {
    if (attempt || voiceUnsupportedReason()) return;
    const session: Attempt = { abort: new AbortController() };
    attempt = session;
    update({
      error: "",
      echoWarning: false,
      transcript: "",
      status: "connecting",
    });
    try {
      // Streaming and fallback engines share one playing state.
      const syncPlaying = () => {
        if (attempt !== session) return;
        session.presence?.sync();
        const playing =
          Boolean(session.presence?.recovering()) ||
          (session.speech?.isPlaying() ??
            fallbackPlayback?.isPlaying() ??
            false);
        if (playing !== state.playingReply) update({ playingReply: playing });
      };
      const playbackOptions: SpeechPlaybackOptions = {
        onPlayingChange: syncPlaying,
        onError(message) {
          if (attempt === session)
            reportError(
              `Could not play the reply (${message}). You can read it in the chat.`,
            );
        },
      };
      // One context for capture and all Web Audio playback, created while
      // Start voice still has the user's activation, so capture sees what
      // Amarbot plays on the same clock.
      const audio =
        typeof AudioContext === "function" ? createVoiceAudio() : undefined;
      session.audio = audio;
      const hasBrowserSpeech =
        globalThis.speechSynthesis &&
        typeof SpeechSynthesisUtterance === "function";
      if (
        !hasBrowserSpeech &&
        amarbotIsDesktop() &&
        /linux/i.test(navigator.platform) &&
        audio
      ) {
        session.desktopPlayback = createDesktopSpeechPlayback(
          playbackOptions,
          audio,
        );
      }
      const fallbackPlayback = hasBrowserSpeech
        ? createBrowserSpeechPlayback(playbackOptions)
        : session.desktopPlayback;
      // Prefer streamed Qwen speech from the gateway. Local engines take over
      // whenever the service is unreachable or fails.
      const streaming = audio
        ? createStreamingSpeechPlayback({
            audioContext: audio.context,
            output: audio.output,
            endpoint: SPEECH_ENDPOINT,
            fallback: fallbackPlayback,
            onPlayingChange: syncPlaying,
            onError(message) {
              amarbotLog("warn", "Streaming speech unavailable", {
                detail: message,
                chatId: state.chatId,
              });
            },
          })
        : undefined;
      session.speech = streaming;
      const playback = streaming ?? fallbackPlayback;
      const remote = await amarbotDaemon().isRemote();
      if (attempt !== session) return;
      // Every client records each turn in the browser and runs it over the
      // daemon connection, local or remote.
      if (!navigator.mediaDevices?.getUserMedia)
        throw new Error("This window cannot access a microphone.");
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          // Keep microphone gain fixed: AGC shifts gain between silence and
          // playback, making the echo path non-stationary for the canceller.
          autoGainControl: false,
        },
      });
      session.stream = stream;
      if (attempt !== session) {
        release(session);
        return;
      }
      const microphone = stream.getAudioTracks()[0];
      if (!microphone)
        throw new Error("The microphone provided no audio track.");
      microphone.addEventListener(
        "ended",
        () => {
          if (attempt !== session) return;
          disconnect();
          reportError("The microphone disconnected. Connect it and try again.");
        },
        { once: true },
      );
      // Start echo cancellation from the delay measured last time on this
      // microphone and speaker; it is measured again either way.
      const echoKey = await echoDeviceKey(microphone);
      const initialDelayMs = loadEchoDelay(echoKey);

      const chatId = await options.createChat();
      if (attempt !== session) return;
      // Put back Amarbot's memory of this chat if the daemon lost it.
      await syncAmarbotMemory(chatId);
      if (attempt !== session) return;
      /** Each turn's transcript, until its reply arrives. */
      const transcripts = new Map<string, string>();
      session.presence = voicePresence(
        playback,
        audio?.context,
        undefined,
        (notice) => {
          if (attempt === session) update({ notice });
        },
        syncPlaying,
        audio?.output,
      );
      let progressTarget: { runId: string; messageId: string } | undefined;
      session.unsubscribeProgress = amarbotDaemon().subscribeEvents((event) => {
        if (attempt !== session) return;
        if (event.type === "sessionStateUpdated") {
          const { snapshot } = event.payload;
          if (snapshot.chat_id !== chatId) return;
          const next =
            snapshot.run_id &&
            snapshot.turn?.status === "started" &&
            !snapshot.pending_requests.length
              ? {
                  runId: snapshot.run_id,
                  messageId: snapshot.turn.user_message_id,
                }
              : undefined;
          if (
            next?.runId !== progressTarget?.runId ||
            next?.messageId !== progressTarget?.messageId
          )
            session.presence?.progress(undefined);
          progressTarget = next;
        } else if (
          event.type === "voiceProgressUpdated" &&
          event.payload.chat_id === chatId &&
          event.payload.run_id === progressTarget?.runId &&
          event.payload.user_message_id === progressTarget.messageId
        ) {
          session.presence?.progress(event.payload.text ?? undefined);
        }
      });
      session.presence.ambient(ambient);
      update({ chatId });
      // Start the agent session now so it is configured before the first turn.
      void amarbotDaemon()
        .discoverCommands(chatId, options.agentId)
        .catch(() => {});
      // A remote daemon only relays audio to the transcription gateway, so
      // send it there directly and give the daemon just the text.
      const directTranscription = remote
        ? createDirectTranscriber(chatId)
        : undefined;
      const conversation = await connectRecordingConversation({
        microphone,
        signal: session.abort.signal,
        playback: session.presence.playback,
        audio: audio?.capture,
        ...(initialDelayMs === undefined
          ? {}
          : { echoCancellation: { initialDelayMs } }),
        announceRequest: (phase) => callbacks.announceRequest?.(phase) ?? true,
        onTurnTiming(timing) {
          if (attempt !== session) return;
          performance.measure(`amarbot:${timing.phase}`, {
            end: performance.now(),
            duration: timing.elapsedMs,
            detail: { turnId: timing.turnId, source: timing.source },
          });
        },
        onControlError(message) {
          if (attempt === session) reportError(message);
        },
        onHandsFreeError(cause) {
          if (attempt !== session) return;
          update({ handsFree: false });
          reportError(
            "Hands-free listening stopped. Use the mic to try again.",
            cause,
          );
        },
        onEchoWarning(active) {
          if (attempt !== session) return;
          update({ echoWarning: active });
          amarbotLog(
            active ? "warn" : "info",
            active
              ? "Echo warning raised: Amarbot hears its own playback"
              : "Echo warning cleared",
            { detail: session.conversation?.echo?.(), chatId },
          );
          callbacks.onEchoWarning?.(active);
        },
        onTurn: (event) => onTurn(session, chatId, transcripts, event),
        // Prompts are queued under their turn IDs, desktop and web alike.
        withdraw: (turnId) => withdrawVoiceTurn(chatId, turnId),
        submit(
          turnId,
          blob,
          signal,
          emit,
          source,
          interrupting,
          withdrawEarlier,
          approvalRequestId,
          playbackContext,
        ) {
          return runBrowserVoiceTurn({
            chatId,
            agentId: options.agentId,
            audio: blob,
            signal,
            checkIntent: source === "voice_activity",
            interrupting,
            requestId: turnId,
            approvalRequestId,
            playbackContext,
            withdrawEarlier,
            transcribe: directTranscription?.transcribe,
            configValues: callbacks.configValues?.() ?? [],
            emit: (event) =>
              emit({ ...event, type: "turn", turnId, elapsedMs: 0 }),
            // Refresh hints so the next turn sees this exchange.
          }).finally(() => directTranscription?.refresh());
        },
      });
      session.conversation = conversation;
      session.saveEcho = () => {
        const echo = conversation.echo?.();
        if (echo?.stats.delayMeasured && echo.delayMs !== undefined)
          saveEchoDelay(echoKey, echo.delayMs);
      };
      if (attempt !== session) {
        release(session);
        return;
      }
      update({ hasSpeechPlayback: Boolean(playback), status: "connected" });
    } catch (cause) {
      if (attempt !== session) return;
      disconnect();
      reportError(connectionError(cause), cause);
    }
  }

  async function setHandsFree(enabled: boolean) {
    const session = attempt;
    if (
      !session?.conversation ||
      state.changingMode ||
      enabled === state.handsFree
    )
      return;
    update({ changingMode: true, error: "" });
    try {
      await session.conversation.setHandsFreeEnabled(enabled);
      if (attempt === session) update({ handsFree: enabled });
    } catch (cause) {
      if (attempt === session)
        reportError(
          enabled
            ? "Could not start hands-free listening."
            : "Could not pause hands-free listening.",
          cause,
        );
    } finally {
      if (attempt === session) update({ changingMode: false });
    }
  }

  return {
    getState: () => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    connect,
    /** End the call and release the microphone. Safe to call when idle. */
    disconnect,
    reportError,
    /** Replace callbacks, e.g. when the settings they read change. */
    setCallbacks(next: VoiceSessionCallbacks) {
      callbacks = { ...callbacks, ...next };
    },
    setAmbient(enabled: boolean) {
      ambient = enabled;
      attempt?.presence?.ambient(enabled);
    },
    /** Choose push-to-talk or hands-free; hands-free starts listening. */
    selectMode(mode: VoiceInputMode) {
      update({ mode });
      void setHandsFree(mode === "hands-free" && !state.microphoneMuted);
    },
    setHandsFree,
    /** Begin a push-to-talk turn. Returns false if one cannot start now. */
    startTalking(): boolean {
      const conversation = attempt?.conversation;
      if (
        !conversation ||
        state.microphoneMuted ||
        state.mode !== "push-to-talk" ||
        state.changingMode
      )
        return false;
      update({ error: "" });
      try {
        conversation.startSpeaking();
        update({ recording: true, phase: "listening" });
        return true;
      } catch (cause) {
        reportError("Could not start recording. Reconnect to Amarbot.", cause);
        return false;
      }
    },
    /** End a push-to-talk turn: send it, or discard it when cancelled. */
    finishTalking(cancelled = false) {
      const conversation = attempt?.conversation;
      if (!conversation) return;
      update({ recording: false, phase: cancelled ? "ready" : "transcribing" });
      try {
        if (cancelled) conversation.interruptResponse();
        else conversation.finishSpeaking();
      } catch (cause) {
        update({ phase: "ready" });
        reportError("Could not finish recording. Reconnect to Amarbot.", cause);
      }
    },
    setMicrophoneMuted(muted: boolean) {
      const session = attempt;
      if (!session?.conversation) return;
      update({ microphoneMuted: muted });
      session.stream?.getAudioTracks().forEach((track) => {
        track.enabled = !muted;
      });
      try {
        session.conversation.setMicrophoneMuted(muted);
      } catch (cause) {
        reportError(
          "The microphone is muted. Could not send the stop request.",
          cause,
        );
      }
    },
    /** Stop the current turn and its reply. */
    stopTurn() {
      const conversation = attempt?.conversation;
      if (!conversation) return;
      update({ phase: "ready", recording: false, replyReconnecting: false });
      try {
        attempt?.presence?.silence();
        conversation.interruptResponse();
      } catch (cause) {
        reportError("Could not stop the voice turn.", cause);
      }
    },
    /** Stop speaking the reply while the agent keeps working. */
    silenceReply() {
      attempt?.presence?.silence();
      attempt?.conversation?.stopPlayback();
    },
    /** Send speech the intent check held back as an ordinary prompt. */
    async sendIgnoredSpeech() {
      const text = state.ignoredSpeech;
      const chatId = state.chatId;
      if (!text || !chatId) return;
      update({ ignoredSpeech: undefined });
      try {
        await amarbotDaemon().enqueuePrompt(
          crypto.randomUUID(),
          chatId,
          options.agentId,
          text,
          [],
          callbacks.configValues?.() ?? [],
          voiceContext,
        );
        update({ transcript: text });
      } catch (cause) {
        reportError("Could not send that to the agent. Check the chat.", cause);
      }
    },
  };
}
