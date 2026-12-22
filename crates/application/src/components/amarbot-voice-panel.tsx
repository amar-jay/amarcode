import {
  matchesShortcut,
  PUSH_TO_TALK_SHORTCUT,
  shortcutHint,
} from "@/lib/app-shortcuts";
import { amarbotHandsFreeAtom, ambientVoiceAtom } from "@/state/preferences";
import { voicePresence } from "@/lib/voice-presence";
import { createDirectTranscriber } from "@/lib/amarbot-direct-transcription";
import {
  echoDeviceKey,
  loadEchoDelay,
  saveEchoDelay,
} from "@/lib/amarbot-echo-memory";
import { createPortal } from "react-dom";
import { voiceHeaderHostAtom } from "@/state/chat-header";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { type OrbTurn } from "./amarbot-orb";
import { AmarbotAvatar } from "./amarbot-face";
import { useAtomValue } from "jotai";
import { PendingAgentRequestCard } from "@/components/pending-agent-request";
import {
  sessionSnapshotsAtom,
  subscribeDaemonEvents,
} from "@/state/daemon-events";
import { AmarbotSessionOptions } from "@/components/amarbot-session-options";
import {
  amarbotSessionConfig,
  loadAmarbotOptions,
  loadAmarbotOverrides,
  loadAmarbotPermissionMode,
  nextAmarbotAssignment,
  rememberAmarbotOptions,
  rememberAmarbotOverride,
  rememberAmarbotPermissionMode,
} from "@/state/amarbot-config";
import {
  automaticApprovalResult,
  shouldAutoApprove,
  type PermissionMode,
} from "@/state/permission-mode";
import {
  applyAssignments,
  assignmentsFromOptions,
} from "@/state/session-config";
import type {
  ChatDetail,
  SessionConfigOption,
  SessionConfigValue,
} from "@/types";
import { subagentRequester } from "@/state/subagents";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import {
  connectRecordingConversation,
  createBrowserSpeechPlayback,
  createStreamingSpeechPlayback,
  createVoiceAudio,
  speechCaptureSupported,
  voiceContext,
  type VoiceConversation,
  type VoiceConversationOptions,
  type SpeechPlaybackOptions,
  type VoiceAudio,
} from "@amarcode/amarbot";
import { isTauri } from "@tauri-apps/api/core";
import {
  AudioLines,
  Mic,
  MicOff,
  MicVocal,
  Phone,
  PhoneOff,
  Square,
  TriangleAlert,
  VolumeX,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { createDesktopSpeechPlayback } from "@/lib/amarbot-speech";
import {
  runBrowserVoiceTurn,
  withdrawVoiceTurn,
} from "@/lib/amarbot-browser-turn";
import { daemonApi } from "@/api";
import { amarbotLog } from "@/lib/amarbot-log";

import { Alert, AlertAction, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ButtonGroup } from "@/components/ui/button-group";
import { TooltipButton } from "@/components/ui/tooltip-button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

/** Amarcode's keyless gateway streams Qwen TTS as 24 kHz PCM. */
const SPEECH_ENDPOINT = "https://free.amarcode.amarjay.com/v1/audio/speech";
const ECHO_WARNING_TOAST_ID = "amarbot-echo-warning";
const ECHO_WARNING_MESSAGE =
  "Echo detected. Lower your microphone or speaker volume, or use headphones.";

type VoiceAttempt = {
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

function dispose(attempt: VoiceAttempt | null) {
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

function voiceConnectionError(cause: unknown): string {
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

type VoicePhase =
  | "ready"
  | "listening"
  | "transcribing"
  | "waiting"
  | "agent_queued"
  | "agent_queue_paused"
  | "replying"
  | "approval_required"
  | "input_required";
const phaseLabels: Record<VoicePhase, string> = {
  ready: "Ready to listen",
  listening: "Listening",
  transcribing: "Transcribing",
  waiting: "Waiting for the agent",
  agent_queued: "Voice prompt queued",
  agent_queue_paused: "Queue paused. Resume it in the chat.",
  replying: "Agent replying",
  approval_required: "The agent needs your approval",
  input_required: "The agent has a question",
};

export function AmarbotVoicePanel({
  createVoiceChat,
  agentId,
  agentName,
  selectors,
  background = false,
  onOpen,
  onActiveChange,
}: {
  createVoiceChat: () => Promise<string>;
  agentId: string;
  agentName: string;
  selectors: React.ReactNode;
  /** Render as a compact floating dock while another screen is open. */
  background?: boolean;
  onOpen?: () => void;
  /** Reports whether a voice session is connecting or connected. */
  onActiveChange?: (active: boolean) => void;
}) {
  const attempt = useRef<VoiceAttempt | null>(null);
  const ambient = useAtomValue(ambientVoiceAtom);
  const handsFreeAllowed = useAtomValue(amarbotHandsFreeAtom);
  const [notice, setNotice] = useState("");
  const [voiceChatId, setVoiceChatId] = useState<string>();
  useEffect(() => {
    attempt.current?.presence?.ambient(ambient);
  }, [ambient, voiceChatId]);
  const [answeredRequests, setAnsweredRequests] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const voiceHost = useAtomValue(voiceHeaderHostAtom);
  const snapshots = useAtomValue(sessionSnapshotsAtom);
  const snapshot = voiceChatId ? snapshots[voiceChatId] : undefined;
  const pendingRequest = snapshot?.pending_requests.find(
    (request) =>
      !answeredRequests.has(request.request_id) &&
      (request.kind === "approval" || request.kind === "input"),
  );
  // The agent's ACP options as Amarbot wants them. Before a session starts,
  // they preview the options seen last time.
  const [sessionConfig, setSessionConfig] = useState<SessionConfigOption[]>(
    () =>
      amarbotSessionConfig(
        loadAmarbotOptions(agentId),
        loadAmarbotOverrides(agentId),
      ),
  );
  const [permissionMode, setPermissionMode] = useState(
    loadAmarbotPermissionMode,
  );
  // Read by voice callbacks created when the session connects.
  const sessionConfigRef = useRef(sessionConfig);
  const permissionModeRef = useRef(permissionMode);
  useEffect(() => {
    sessionConfigRef.current = sessionConfig;
    permissionModeRef.current = permissionMode;
  }, [sessionConfig, permissionMode]);
  /** The agent run whose session Amarbot has configured. */
  const configuredRun = useRef<string | undefined>(undefined);
  const autoApproved = useRef(new Set<string>());
  const runId = snapshot?.run_id ?? undefined;
  const [status, setStatus] = useState<"idle" | "connecting" | "connected">(
    "idle",
  );
  const [phase, setPhase] = useState<VoicePhase>("ready");
  const [inputMode, setInputMode] = useState<"push-to-talk" | "hands-free">(
    "push-to-talk",
  );
  const [handsFree, setHandsFree] = useState(false);
  const pushToTalk = inputMode === "push-to-talk";
  const [changingMode, setChangingMode] = useState(false);
  const [recording, setRecording] = useState(false);
  const talkHold = useRef<number | "space" | undefined>(undefined);
  const [microphoneMuted, setMicrophoneMuted] = useState(false);
  const [replyReconnecting, setReplyReconnecting] = useState(false);
  const [hasSpeechPlayback, setHasSpeechPlayback] = useState(true);
  const [playingReply, setPlayingReply] = useState(false);
  const [transcript, setTranscript] = useState("");
  /** Hands-free speech judged not meant for the agent, which can still be sent. */
  const [ignoredSpeech, setIgnoredSpeech] = useState<string>();
  const [error, setErrorState] = useState("");
  const voiceChatIdRef = useRef(voiceChatId);
  useEffect(() => {
    voiceChatIdRef.current = voiceChatId;
  }, [voiceChatId]);
  /** Show an error and record it in the daemon log; "" clears it. */
  function setError(message: string, cause?: unknown) {
    setErrorState(message);
    if (message)
      amarbotLog("error", message, {
        detail: cause,
        chatId: voiceChatIdRef.current,
      });
  }
  const [echoWarning, setEchoWarning] = useState(false);
  const [echoWarningDismissed, setEchoWarningDismissed] = useState(false);
  const backgroundRef = useRef(background);
  useEffect(() => {
    backgroundRef.current = background;
  }, [background]);
  const [unsupported] = useState(voiceUnsupportedReason);
  const active = status !== "idle";
  const reportActive = useEffectEvent((value: boolean) =>
    onActiveChange?.(value),
  );
  useEffect(() => {
    reportActive(active);
    return () => reportActive(false);
  }, [active]);

  useEffect(
    () => () => {
      toast.dismiss(ECHO_WARNING_TOAST_ID);
      const session = attempt.current;
      attempt.current = null;
      dispose(session);
    },
    [],
  );

  useEffect(() => {
    if (!voiceChatId) return;
    return subscribeDaemonEvents((event) => {
      if (
        event.type !== "sessionConfigUpdated" ||
        event.payload.chat_id !== voiceChatId
      )
        return;
      setSessionConfig(event.payload.options);
      rememberAmarbotOptions(agentId, event.payload.options);
    });
  }, [voiceChatId, agentId]);

  // Configure each agent session for voice when it starts, including one the
  // daemon restarts mid-conversation.
  useEffect(() => {
    if (!voiceChatId || !runId || configuredRun.current === runId) return;
    configuredRun.current = runId;
    const chatId = voiceChatId;
    const current = () =>
      configuredRun.current === runId && attempt.current !== null;
    void (async () => {
      try {
        const detail = (await daemonApi.getChat(chatId, true, false, {
          messageLimit: 1,
        })) as ChatDetail;
        let options = detail.session_config;
        const overrides = loadAmarbotOverrides(agentId);
        // One change at a time: a new model can change its reasoning choices.
        for (let step = 0; step <= options.length && current(); step++) {
          const next = nextAmarbotAssignment(options, overrides);
          if (!next) break;
          options = (
            await daemonApi.setSessionConfigOption(
              chatId,
              next.config_id,
              next.value,
            )
          ).options;
        }
        if (!current()) return;
        setSessionConfig(options);
        rememberAmarbotOptions(agentId, options);
      } catch (cause) {
        amarbotLog("warn", "Could not apply Amarbot session options", {
          detail: cause,
          chatId,
        });
      }
    })();
  }, [voiceChatId, runId, agentId]);

  // Answer approval requests as the Approvals setting allows.
  useEffect(() => {
    if (!voiceChatId || pendingRequest?.kind !== "approval") return;
    const id = pendingRequest.request_id;
    if (
      autoApproved.current.has(id) ||
      !shouldAutoApprove(permissionMode, pendingRequest.details)
    )
      return;
    autoApproved.current.add(id);
    const session = attempt.current;
    void daemonApi
      .respondPermission(id, {
        result: automaticApprovalResult(pendingRequest.details),
      })
      .then(() => {
        if (attempt.current === session)
          setAnsweredRequests((previous) => new Set(previous).add(id));
      })
      .catch((cause: unknown) =>
        amarbotLog("warn", "Amarbot could not approve the request", {
          detail: cause,
          chatId: voiceChatId,
        }),
      );
  }, [voiceChatId, pendingRequest, permissionMode]);

  async function changeSessionConfig(
    configId: string,
    value: SessionConfigValue,
  ) {
    rememberAmarbotOverride(agentId, configId, value);
    const chatId = voiceChatId;
    if (!chatId || !runId) {
      setSessionConfig((options) =>
        applyAssignments(options, [{ config_id: configId, value }]),
      );
      return;
    }
    try {
      const result = await daemonApi.setSessionConfigOption(
        chatId,
        configId,
        value,
      );
      if (configuredRun.current === runId) setSessionConfig(result.options);
    } catch (cause) {
      setError("Could not change the agent option. Try again.", cause);
    }
  }

  function changePermissionMode(mode: PermissionMode) {
    rememberAmarbotPermissionMode(mode);
    setPermissionMode(mode);
  }

  function disconnect() {
    talkHold.current = undefined;
    const session = attempt.current;
    attempt.current = null;
    dispose(session);
    setVoiceChatId(undefined);
    configuredRun.current = undefined;
    setIgnoredSpeech(undefined);
    setAnsweredRequests(new Set());
    setStatus("idle");
    setPhase("ready");
    setInputMode("push-to-talk");
    setHandsFree(false);
    setChangingMode(false);
    setRecording(false);
    setMicrophoneMuted(false);
    setReplyReconnecting(false);
    setPlayingReply(false);
    setEchoWarning(false);
    setEchoWarningDismissed(false);
    toast.dismiss(ECHO_WARNING_TOAST_ID);
  }

  async function connect() {
    if (attempt.current || unsupported) return;
    const session: VoiceAttempt = { abort: new AbortController() };
    attempt.current = session;
    setError("");
    setEchoWarning(false);
    setEchoWarningDismissed(false);
    toast.dismiss(ECHO_WARNING_TOAST_ID);
    setTranscript("");
    setStatus("connecting");
    try {
      // Streaming and fallback engines share one playing state.
      const syncPlaying = () => {
        if (attempt.current !== session) return;
        session.presence?.sync();
        setPlayingReply(
          session.presence?.recovering() ||
            (session.speech?.isPlaying() ??
              fallbackPlayback?.isPlaying() ??
              false),
        );
      };
      const playbackOptions: SpeechPlaybackOptions = {
        onPlayingChange: syncPlaying,
        onError(message) {
          if (attempt.current === session) {
            setError(
              `Could not play the reply (${message}). You can read it in the chat.`,
            );
          }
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
        isTauri() &&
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
      const playback = audio
        ? createStreamingSpeechPlayback({
            audioContext: audio.context,
            output: audio.output,
            endpoint: SPEECH_ENDPOINT,
            fallback: fallbackPlayback,
            onPlayingChange: syncPlaying,
            onError(message) {
              amarbotLog("warn", "Streaming speech unavailable", {
                detail: message,
                chatId: voiceChatIdRef.current,
              });
            },
          })
        : fallbackPlayback;
      if (playback && playback !== fallbackPlayback) {
        session.speech = playback as ReturnType<
          typeof createStreamingSpeechPlayback
        >;
      }
      const connection = await daemonApi.getConnection();
      if (attempt.current !== session) return;
      // Every client records each turn in the browser and runs it over the
      // daemon connection, local or remote.
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error("This window cannot access a microphone.");
      }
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
      if (attempt.current !== session) {
        dispose(session);
        return;
      }
      const microphone = stream.getAudioTracks()[0];
      if (!microphone)
        throw new Error("The microphone provided no audio track.");
      microphone.addEventListener(
        "ended",
        () => {
          if (attempt.current !== session) return;
          disconnect();
          setError("The microphone disconnected. Connect it and try again.");
        },
        { once: true },
      );
      // Start echo cancellation from the delay measured last time on this
      // microphone and speaker; it is measured again either way.
      const echoKey = await echoDeviceKey(microphone);
      const initialDelayMs = loadEchoDelay(echoKey);

      const chatId = await createVoiceChat();
      if (attempt.current !== session) return;
      session.presence = voicePresence(
        playback,
        audio?.context,
        undefined,
        setNotice,
        syncPlaying,
        audio?.output,
      );
      let progressTarget: { runId: string; messageId: string } | undefined;
      session.unsubscribeProgress = subscribeDaemonEvents((event) => {
        if (attempt.current !== session) return;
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
          ) {
            session.presence?.progress(undefined);
          }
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
      setVoiceChatId(chatId);
      // Start the agent session now so it is configured before the first turn.
      void daemonApi.discoverCommands(chatId, agentId).catch(() => {});
      const options: VoiceConversationOptions = {
        microphone,
        signal: session.abort.signal,
        playback: session.presence.playback,
        // Approvals Amarbot answers itself need no spoken notice.
        announceRequest: (phase) =>
          phase !== "approval_required" ||
          permissionModeRef.current !== "full-agentic",
        onTurnTiming(timing) {
          if (attempt.current !== session) return;
          performance.measure(`amarbot:${timing.phase}`, {
            end: performance.now(),
            duration: timing.elapsedMs,
            detail: { turnId: timing.turnId, source: timing.source },
          });
        },
        onControlError(message) {
          if (attempt.current === session) setError(message);
        },
        onHandsFreeError(cause) {
          if (attempt.current !== session) return;
          setHandsFree(false);
          setError(
            "Hands-free listening stopped. Use the mic to try again.",
            cause,
          );
        },
        onEchoWarning(active) {
          if (attempt.current !== session) return;
          setEchoWarning(active);
          amarbotLog(
            active ? "warn" : "info",
            active
              ? "Echo warning raised: Amarbot hears its own playback"
              : "Echo warning cleared",
            {
              detail: session.conversation?.echo?.(),
              chatId: voiceChatIdRef.current,
            },
          );
          if (active) {
            if (backgroundRef.current) {
              toast.warning("Echo detected", {
                id: ECHO_WARNING_TOAST_ID,
                description:
                  "Lower your microphone or speaker volume, or use headphones.",
              });
            }
          } else {
            setEchoWarningDismissed(false);
            toast.dismiss(ECHO_WARNING_TOAST_ID);
          }
        },
        onTurn(event) {
          if (attempt.current !== session) return;
          session.presence?.turn(event);
          switch (event.phase) {
            case "listening":
              setError("");
              setIgnoredSpeech(undefined);
              setPhase("listening");
              setReplyReconnecting(false);
              break;
            case "transcribing":
              setRecording(false);
              setPhase("transcribing");
              break;
            case "transcript":
              setTranscript(event.text ?? "");
              setPhase("waiting");
              break;
            case "agent_queued":
            case "agent_queue_paused":
              setPhase(event.phase);
              break;
            case "agent_started":
              setPhase("waiting");
              break;
            case "reply_delta":
              setPhase((previous) =>
                previous === "approval_required" ||
                previous === "input_required"
                  ? previous
                  : "replying",
              );
              break;
            case "approval_required":
            case "input_required":
              setPhase(event.phase);
              break;
            case "agent_resumed":
              setPhase("waiting");
              break;
            case "reply_reconnecting":
              setReplyReconnecting(true);
              break;
            case "reply_reconnected":
              setReplyReconnecting(false);
              break;
            case "error":
            case "reply":
            case "interrupted":
            case "ignored":
              if (event.phase === "error") {
                setError(event.text ?? "The voice turn could not finish.");
              }
              // Control speech such as "stop talking" was acted on, not withheld.
              if (
                event.phase === "ignored" &&
                (!event.action || event.action === "prompt")
              ) {
                setIgnoredSpeech(event.text ?? "");
              }
              setPhase("ready");
              setRecording(false);
              setReplyReconnecting(false);
              break;
          }
        },
      };
      // A remote daemon only relays audio to the transcription gateway, so
      // send it there directly and give the daemon just the text.
      const directTranscription = connection.remote
        ? createDirectTranscriber(chatId)
        : undefined;
      const conversation = await connectRecordingConversation({
        ...options,
        audio: audio?.capture,
        ...(initialDelayMs === undefined
          ? {}
          : { echoCancellation: { initialDelayMs } }),
        // Prompts are queued under their turn IDs, desktop and web alike.
        withdraw: (turnId) => withdrawVoiceTurn(chatId, turnId),
        async submit(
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
          // Refresh hints so the next turn sees this exchange.
          return runBrowserVoiceTurn({
            chatId,
            agentId,
            audio: blob,
            signal,
            checkIntent: source === "voice_activity",
            interrupting,
            requestId: turnId,
            approvalRequestId,
            playbackContext,
            withdrawEarlier,
            transcribe: directTranscription?.transcribe,
            configValues: assignmentsFromOptions(sessionConfigRef.current),
            emit: (event) =>
              emit({ ...event, type: "turn", turnId, elapsedMs: 0 }),
          }).finally(() => directTranscription?.refresh());
        },
      });
      session.conversation = conversation;
      session.saveEcho = () => {
        const echo = conversation.echo?.();
        if (echo?.stats.delayMeasured && echo.delayMs !== undefined)
          saveEchoDelay(echoKey, echo.delayMs);
      };
      if (attempt.current !== session) {
        dispose(session);
        return;
      }
      setHasSpeechPlayback(Boolean(playback));
      setStatus("connected");
    } catch (cause) {
      if (attempt.current !== session) return;
      disconnect();
      setError(voiceConnectionError(cause), cause);
    }
  }

  async function setHandsFreeListening(enabled: boolean) {
    const session = attempt.current;
    if (!session?.conversation || changingMode || enabled === handsFree) return;
    setChangingMode(true);
    setError("");
    try {
      await session.conversation.setHandsFreeEnabled(enabled);
      if (attempt.current === session) setHandsFree(enabled);
    } catch (cause) {
      if (attempt.current === session)
        setError(
          enabled
            ? "Could not start hands-free listening."
            : "Could not pause hands-free listening.",
          cause,
        );
    } finally {
      if (attempt.current === session) setChangingMode(false);
    }
  }

  function startTalking(owner: number | "space") {
    const conversation = attempt.current?.conversation;
    if (
      !conversation ||
      microphoneMuted ||
      !pushToTalk ||
      changingMode ||
      talkHold.current !== undefined
    )
      return false;
    talkHold.current = owner;
    setError("");
    try {
      conversation.startSpeaking();
      setRecording(true);
      setPhase("listening");
      return true;
    } catch (cause) {
      talkHold.current = undefined;
      setError("Could not start recording. Reconnect to Amarbot.", cause);
      return false;
    }
  }

  function releaseTalk(owner: number | "space", cancelled = false) {
    if (talkHold.current !== owner) return;
    talkHold.current = undefined;
    const conversation = attempt.current?.conversation;
    if (!conversation) return;
    setRecording(false);
    setPhase(cancelled ? "ready" : "transcribing");
    try {
      if (cancelled) conversation.interruptResponse();
      else conversation.finishSpeaking();
    } catch (cause) {
      setPhase("ready");
      setError("Could not finish recording. Reconnect to Amarbot.", cause);
    }
  }

  const talkShortcut = shortcutHint(PUSH_TO_TALK_SHORTCUT.id);
  const onTalkKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.code !== "Space" && event.key !== " ") return;
    if (talkHold.current === "space") {
      event.preventDefault();
      return;
    }
    if (!matchesShortcut(event, PUSH_TO_TALK_SHORTCUT)) return;
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      (target.isContentEditable ||
        (!target.closest("[data-push-to-talk]") &&
          target.closest(
            "input, textarea, select, button, a, [role='button'], [role='textbox'], [role='combobox'], [role='menu']",
          )))
    )
      return;
    if (startTalking("space")) event.preventDefault();
  });
  const onTalkKeyUp = useEffectEvent((event: KeyboardEvent) => {
    const releasedSpace = event.code === "Space" || event.key === " ";
    const releasedControl = event.key === "Control" && !event.ctrlKey;
    if (talkHold.current !== "space" || !(releasedSpace || releasedControl))
      return;
    event.preventDefault();
    releaseTalk("space");
  });
  const cancelTalkHold = useEffectEvent(() => {
    const owner = talkHold.current;
    if (owner !== undefined) releaseTalk(owner, true);
  });

  useEffect(() => {
    if (status !== "connected") return;
    window.addEventListener("keydown", onTalkKeyDown);
    window.addEventListener("keyup", onTalkKeyUp, true);
    window.addEventListener("blur", cancelTalkHold);
    return () => {
      window.removeEventListener("keydown", onTalkKeyDown);
      window.removeEventListener("keyup", onTalkKeyUp, true);
      window.removeEventListener("blur", cancelTalkHold);
    };
  }, [status]);

  function toggleMicrophoneMuted() {
    const session = attempt.current;
    if (!session?.conversation) return;
    const muted = !microphoneMuted;
    if (muted) talkHold.current = undefined;
    setMicrophoneMuted(muted);
    session.stream?.getAudioTracks().forEach((track) => {
      track.enabled = !muted;
    });
    try {
      session.conversation.setMicrophoneMuted(muted);
    } catch (cause) {
      setError(
        "The microphone is muted. Could not send the stop request.",
        cause,
      );
    }
  }

  function stopVoiceTurn() {
    talkHold.current = undefined;
    const conversation = attempt.current?.conversation;
    if (!conversation) return;
    setPhase("ready");
    setRecording(false);
    setReplyReconnecting(false);
    try {
      attempt.current?.presence?.silence();
      conversation.interruptResponse();
    } catch (cause) {
      setError("Could not stop the voice turn.", cause);
    }
  }

  /** Send speech the intent check held back as an ordinary prompt. */
  async function sendIgnoredSpeech() {
    const text = ignoredSpeech;
    const chatId = voiceChatId;
    if (!text || !chatId) return;
    setIgnoredSpeech(undefined);
    try {
      await daemonApi.enqueuePrompt(
        crypto.randomUUID(),
        chatId,
        agentId,
        text,
        [],
        assignmentsFromOptions(sessionConfigRef.current),
        voiceContext,
      );
      setTranscript(text);
    } catch (cause) {
      setError("Could not send that to the agent. Check the chat.", cause);
    }
  }

  const connected = status === "connected";
  const personaState: OrbTurn = !connected
    ? status
    : phase === "listening" || recording
      ? "listening"
      : playingReply
        ? "speaking"
        : replyReconnecting
          ? "reconnecting"
          : phase === "ready" && microphoneMuted
            ? "muted"
            : phase;
  const description = connected
    ? recording
      ? "Listening… Release to send"
      : replyReconnecting
        ? "Reconnecting to the agent’s reply"
        : phase === "ready" && playingReply
          ? "Playing reply"
          : phase === "ready" && microphoneMuted
            ? "Microphone muted"
            : phase === "ready" && handsFree
              ? "Speak to start a turn"
              : phase === "ready" && !pushToTalk
                ? "Hands-free paused"
                : notice ||
                  (phase === "ready"
                    ? "Hold the mic to talk"
                    : phaseLabels[phase])
    : status === "connecting"
      ? "Connecting…"
      : `Talk to ${agentName}`;

  // The talk hint names the keyboard shortcut, which mobile devices don't have.
  const talkHintActive =
    connected &&
    pushToTalk &&
    phase === "ready" &&
    !playingReply &&
    !replyReconnecting &&
    !microphoneMuted &&
    !notice;
  const talkHint = (
    <>
      <span className="sm:hidden">Hold the mic to talk</span>
      <span className="hidden sm:inline">
        Hold the mic or {talkShortcut} to talk
      </span>
    </>
  );

  const pendingCard = pendingRequest && (
    <PendingAgentRequestCard
      key={pendingRequest.request_id}
      request={{
        requestId: pendingRequest.request_id,
        kind: pendingRequest.kind === "approval" ? "approval" : "input",
        details: pendingRequest.details,
      }}
      requester={subagentRequester(pendingRequest.details, snapshot?.subagents)}
      onRespond={async (result) => {
        const session = attempt.current;
        if (!session) return;
        const id = pendingRequest.request_id;
        if (pendingRequest.kind === "approval") {
          await daemonApi.respondPermission(id, { result });
        } else {
          await daemonApi.respondInput(id, { result });
        }
        if (attempt.current === session) {
          setAnsweredRequests((previous) => new Set(previous).add(id));
        }
      }}
    />
  );

  const micLabel = pushToTalk
    ? recording
      ? "Release to send"
      : `Hold to talk (${talkShortcut})`
    : handsFree
      ? "Pause hands-free listening"
      : "Start hands-free listening";
  function selectInputMode(mode: "push-to-talk" | "hands-free") {
    setInputMode(mode);
    void setHandsFreeListening(mode === "hands-free" && !microphoneMuted);
  }
  // Turning the setting off mid-session returns to push-to-talk.
  const leaveHandsFree = useEffectEvent(() => {
    if (!pushToTalk) selectInputMode("push-to-talk");
  });
  useEffect(() => {
    // Deferred: the switch updates session state outside this render.
    if (!handsFreeAllowed) queueMicrotask(leaveHandsFree);
  }, [handsFreeAllowed]);
  // Hands-free is experimental: the mode switch only appears once it is
  // turned on in Settings; otherwise voice is push-to-talk.
  const modeButtons = handsFreeAllowed && (
    <ButtonGroup aria-label="Voice input mode" className="shrink-0">
      <Button
        type="button"
        size={background ? "sm" : "lg"}
        variant={pushToTalk ? "default" : "outline"}
        aria-pressed={pushToTalk}
        disabled={changingMode || recording}
        className={cn(
          background
            ? "h-7 px-2"
            : "h-7 px-1.5 text-[10px] sm:h-8 sm:px-2 sm:text-xs",
        )}
        onClick={() => selectInputMode("push-to-talk")}
      >
        Push to talk
      </Button>
      <Button
        type="button"
        size={background ? "sm" : "lg"}
        variant={!pushToTalk ? "default" : "outline"}
        aria-pressed={!pushToTalk}
        disabled={changingMode || recording}
        className={cn(
          background
            ? "h-7 px-2"
            : "h-7 px-1.5 text-[10px] sm:h-8 sm:px-2 sm:text-xs",
        )}
        onClick={() => selectInputMode("hands-free")}
      >
        Hands-free
      </Button>
    </ButtonGroup>
  );
  const inputButton = (
    <TooltipButton
      type="button"
      size={background ? "icon" : "icon-lg"}
      data-push-to-talk={pushToTalk ? "" : undefined}
      aria-label={micLabel}
      aria-keyshortcuts={pushToTalk ? "Control+Space" : undefined}
      aria-pressed={pushToTalk ? recording : handsFree}
      title={micLabel}
      variant={recording || handsFree ? "default" : "outline"}
      disabled={changingMode || (microphoneMuted && !handsFree)}
      className={cn(
        background ? "size-7" : "size-7 sm:size-8",
        pushToTalk && "touch-none select-none",
      )}
      onClick={() => {
        if (!pushToTalk) void setHandsFreeListening(!handsFree);
      }}
      onPointerDown={(event) => {
        if (!pushToTalk || event.button !== 0 || !event.isPrimary) return;
        event.currentTarget.focus();
        if (startTalking(event.pointerId)) {
          event.currentTarget.setPointerCapture(event.pointerId);
          event.preventDefault();
        }
      }}
      onPointerUp={(event) => releaseTalk(event.pointerId)}
      onPointerCancel={(event) => releaseTalk(event.pointerId, true)}
      onLostPointerCapture={(event) => releaseTalk(event.pointerId, true)}
      onContextMenu={(event) => {
        if (pushToTalk) event.preventDefault();
      }}
    >
      {pushToTalk ? <MicVocal /> : <AudioLines />}
    </TooltipButton>
  );
  const muteButton = (
    <TooltipButton
      type="button"
      variant={microphoneMuted ? "secondary" : "outline"}
      size={background ? "icon" : "icon-lg"}
      aria-label={microphoneMuted ? "Unmute microphone" : "Mute microphone"}
      aria-pressed={microphoneMuted}
      title={microphoneMuted ? "Unmute microphone" : "Mute microphone"}
      className={background ? "size-7" : "size-7 sm:size-8"}
      onClick={toggleMicrophoneMuted}
    >
      {microphoneMuted ? <MicOff /> : <Mic />}
    </TooltipButton>
  );
  const endButton = (
    <TooltipButton
      type="button"
      variant="outline"
      size={background ? "icon" : "icon-lg"}
      aria-label="End voice"
      title="End voice"
      onClick={disconnect}
      className={cn(
        "text-destructive hover:text-destructive",
        background ? "size-7" : "size-7 sm:size-8",
      )}
    >
      <PhoneOff />
    </TooltipButton>
  );

  const showEchoWarning = connected && echoWarning && !echoWarningDismissed;
  const echoWarningAlert = showEchoWarning && (
    <Alert className="border-amber-500/40 bg-amber-500/10 text-amber-900 dark:text-amber-200 [&>svg]:text-amber-600 dark:[&>svg]:text-amber-400">
      <TriangleAlert />
      <AlertDescription className="pr-6 text-amber-900/90 dark:text-amber-200/90">
        {ECHO_WARNING_MESSAGE}
      </AlertDescription>
      <AlertAction>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Dismiss echo warning"
          title="Dismiss"
          onClick={() => {
            setEchoWarningDismissed(true);
            toast.dismiss(ECHO_WARNING_TOAST_ID);
          }}
        >
          <X />
        </Button>
      </AlertAction>
    </Alert>
  );

  if (background) {
    if (status === "idle" || !voiceHost) return null;
    const label =
      error || (pendingRequest ? "Needs your response" : description);
    return createPortal(
      <Popover>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={`Amarbot voice controls — ${label}`}
            title={`Amarbot — ${label}`}
            className="relative grid h-9 w-10 place-items-center hover:bg-muted data-[state=open]:bg-muted [&>.amarbot-face]:w-5 [&>.amarbot-orb]:w-5"
          >
            <AmarbotAvatar state={personaState} />
            {error || pendingRequest ? (
              <span className="absolute top-1 right-1 size-2 rounded-full bg-destructive ring-2 ring-sidebar" />
            ) : showEchoWarning ? (
              <span className="absolute top-1 right-1 size-2 rounded-full bg-amber-500 ring-2 ring-sidebar" />
            ) : (
              microphoneMuted && (
                <MicOff className="absolute right-0.5 bottom-0.5 size-3.5 rounded-full bg-sidebar p-px" />
              )
            )}
          </button>
        </PopoverTrigger>
        <PopoverContent
          align="end"
          aria-label="Amarbot voice"
          className="z-70 w-72 max-w-[95vw] gap-3"
        >
          <button
            type="button"
            aria-label="Open Amarbot"
            title="Open Amarbot"
            onClick={onOpen}
            className="flex min-w-0 items-center gap-2 rounded-full text-left"
          >
            <span className="min-w-0 flex-1">
              <span className="block truncate text-xs font-semibold">
                Amarbot
              </span>
              <span
                role="status"
                className={cn(
                  "block truncate text-xs",
                  error || pendingRequest
                    ? "text-destructive"
                    : "text-muted-foreground",
                )}
              >
                {label}
              </span>
            </span>
          </button>
          {connected && (
            <div
              role="group"
              aria-label="Voice controls"
              className="flex min-w-0 items-center justify-between gap-2"
            >
              {modeButtons}
              <ButtonGroup aria-label="Microphone and connection controls">
                {inputButton}
                {muteButton}
                {endButton}
              </ButtonGroup>
            </div>
          )}
          {echoWarningAlert}
          {connected &&
            pushToTalk &&
            phase === "ready" &&
            !microphoneMuted &&
            !notice && (
              <p className="hidden text-center text-[11px] text-muted-foreground sm:block">
                Hold the mic or {talkShortcut} to talk
              </p>
            )}
        </PopoverContent>
      </Popover>,
      voiceHost,
    );
  }

  const unavailableReason =
    unsupported ??
    "Start voice. Amarcode sends recorded turns to its online transcription service.";

  return (
    <section
      aria-label="Amarbot voice"
      className="my-auto flex w-full max-w-2xl shrink-0 flex-col items-center gap-3 px-4 py-8"
    >
      <AmarbotAvatar state={personaState} />
      <div className="mt-3 flex w-full flex-col items-center gap-2 text-center">
        <p
          role="status"
          className="max-w-full text-balance text-base font-medium [overflow-wrap:anywhere]"
        >
          {talkHintActive ? talkHint : description}
        </p>
        {error ? (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        ) : connected && !hasSpeechPlayback ? (
          <p className="text-xs text-muted-foreground">
            Spoken replies are unavailable here. Read replies in the chat.
          </p>
        ) : ignoredSpeech !== undefined ? (
          <div className="flex max-w-xl flex-col items-center gap-1">
            <p className="text-xs text-muted-foreground">
              Not sent: this didn’t sound addressed to the agent.
            </p>
            {ignoredSpeech && (
              <p className="line-clamp-2 text-xs text-muted-foreground">
                “{ignoredSpeech}”
              </p>
            )}
            {ignoredSpeech && (
              <Button
                type="button"
                variant="link"
                size="sm"
                className="h-auto p-0 text-xs"
                onClick={() => void sendIgnoredSpeech()}
              >
                Send anyway
              </Button>
            )}
          </div>
        ) : (
          transcript && (
            <p className="line-clamp-2 max-w-xl text-sm text-muted-foreground">
              “{transcript}”
            </p>
          )
        )}
      </div>
      <div className="flex w-full min-w-0 max-w-full flex-col items-center gap-1 rounded-lg border bg-input/20 p-1.5 dark:bg-input/30">
        {selectors}
        <div className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-1 border-t pt-1.5 sm:flex sm:justify-between sm:gap-2">
          <AmarbotSessionOptions
            options={sessionConfig}
            permissionMode={permissionMode}
            disabled={status === "connecting"}
            onConfigChange={(configId, value) =>
              void changeSessionConfig(configId, value)
            }
            onPermissionModeChange={changePermissionMode}
          />
          {connected && modeButtons}
          <div
            role="group"
            aria-label="Microphone, speaker, and connection controls"
            className="col-span-2 flex min-w-0 justify-end sm:col-auto"
          >
            {connected ? (
              <ButtonGroup className="max-w-full">
                {inputButton}
                {muteButton}
                {hasSpeechPlayback && (
                  <TooltipButton
                    type="button"
                    variant="outline"
                    size="icon-lg"
                    aria-label="Silence reply"
                    title="Silence reply"
                    disabled={!playingReply && phase !== "waiting"}
                    className="size-7 sm:size-8"
                    onClick={() => {
                      attempt.current?.presence?.silence();
                      attempt.current?.conversation?.stopPlayback();
                    }}
                  >
                    <VolumeX />
                  </TooltipButton>
                )}
                {phase !== "ready" && (
                  <TooltipButton
                    type="button"
                    variant="outline"
                    size="icon-lg"
                    aria-label="Stop voice turn"
                    title="Stop voice turn"
                    className="size-7 sm:size-8"
                    onClick={stopVoiceTurn}
                  >
                    <Square />
                  </TooltipButton>
                )}
                {endButton}
              </ButtonGroup>
            ) : status === "connecting" ? (
              <TooltipButton
                type="button"
                variant="outline"
                size="icon-lg"
                aria-label="Cancel"
                title="Cancel"
                onClick={disconnect}
              >
                <X />
              </TooltipButton>
            ) : (
              <Tooltip>
                <TooltipTrigger asChild>
                  {/* Disabled buttons swallow hover, so the span carries the tooltip. */}
                  <span tabIndex={unsupported ? 0 : undefined}>
                    <Button
                      type="button"
                      size="icon-lg"
                      className="size-10 [&_svg]:size-5"
                      aria-label="Start voice"
                      disabled={Boolean(unsupported)}
                      onClick={() => void connect()}
                    >
                      <Phone />
                    </Button>
                  </span>
                </TooltipTrigger>
                <TooltipContent side="bottom" className="max-w-64">
                  {unavailableReason}
                </TooltipContent>
              </Tooltip>
            )}
          </div>
        </div>
      </div>
      {echoWarningAlert}
      {pendingCard && <div className="w-full">{pendingCard}</div>}
    </section>
  );
}

function voiceUnsupportedReason(): string | undefined {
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
