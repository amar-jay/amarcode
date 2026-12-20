import {
  matchesShortcut,
  PUSH_TO_TALK_SHORTCUT,
  shortcutHint,
} from "@/lib/app-shortcuts";
import { ambientVoiceAtom } from "@/state/preferences";
import { voicePresence } from "@/lib/voice-presence";
import { createDirectTranscriber } from "@/lib/amarbot-direct-transcription";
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
  speechCaptureSupported,
  voiceContext,
  type VoiceConversation,
  type VoiceConversationOptions,
  type SpeechPlaybackOptions,
} from "@amarcode/amarbot";
import { isTauri } from "@tauri-apps/api/core";
import {
  AudioLines,
  ChevronDown,
  Mic,
  MicOff,
  MicVocal,
  Phone,
  PhoneOff,
  Square,
  VolumeX,
  X,
} from "lucide-react";
import { createDesktopSpeechPlayback } from "@/lib/amarbot-speech";
import {
  runBrowserVoiceTurn,
  withdrawVoiceTurn,
} from "@/lib/amarbot-browser-turn";
import { daemonApi } from "@/api";

import { Button } from "@/components/ui/button";
import { ButtonGroup } from "@/components/ui/button-group";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { TooltipButton } from "@/components/ui/tooltip-button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

/** Amarcode's keyless gateway streams Qwen TTS as 24 kHz PCM. */
const SPEECH_ENDPOINT = "https://free.amarcode.amarjay.com/v1/audio/speech";

type VoiceAttempt = {
  presence?: ReturnType<typeof voicePresence>;
  unsubscribeProgress?: () => void;
  abort: AbortController;
  stream?: MediaStream;
  conversation?: VoiceConversation;
  desktopPlayback?: ReturnType<typeof createDesktopSpeechPlayback>;
  speech?: ReturnType<typeof createStreamingSpeechPlayback>;
};

function dispose(attempt: VoiceAttempt | null) {
  attempt?.unsubscribeProgress?.();
  attempt?.presence?.cancel();
  attempt?.abort.abort();
  attempt?.conversation?.close();
  attempt?.speech?.close();
  attempt?.desktopPlayback?.close();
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
  const [error, setError] = useState("");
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
        console.warn("Could not apply Amarbot session options", cause);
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
        console.warn("Amarbot could not approve the request", cause),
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
    } catch {
      setError("Could not change the agent option. Try again.");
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
  }

  async function connect() {
    if (attempt.current || unsupported) return;
    const session: VoiceAttempt = { abort: new AbortController() };
    attempt.current = session;
    setError("");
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
      const hasBrowserSpeech =
        globalThis.speechSynthesis &&
        typeof SpeechSynthesisUtterance === "function";
      if (
        !hasBrowserSpeech &&
        isTauri() &&
        /linux/i.test(navigator.platform) &&
        typeof AudioContext === "function"
      ) {
        const desktopPlayback = createDesktopSpeechPlayback(playbackOptions);
        session.desktopPlayback = desktopPlayback;
        // Unlock audio while Start voice still has the user's activation.
        void desktopPlayback.resume().catch(() => {});
      }
      const fallbackPlayback = hasBrowserSpeech
        ? createBrowserSpeechPlayback(playbackOptions)
        : session.desktopPlayback;
      // Prefer streamed Qwen speech from the gateway. Local engines take over
      // whenever the service is unreachable or fails.
      const audio =
        typeof AudioContext === "function" ? new AudioContext() : undefined;
      const playback = audio
        ? createStreamingSpeechPlayback({
            audioContext: audio,
            endpoint: SPEECH_ENDPOINT,
            fallback: fallbackPlayback,
            onPlayingChange: syncPlaying,
            onError(message) {
              console.warn(`Streaming speech unavailable: ${message}`);
            },
          })
        : fallbackPlayback;
      if (playback && playback !== fallbackPlayback) {
        session.speech = playback as ReturnType<
          typeof createStreamingSpeechPlayback
        >;
        // Unlock audio while Start voice still has the user's activation.
        void session.speech.resume().catch(() => {});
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
          autoGainControl: true,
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

      const chatId = await createVoiceChat();
      if (attempt.current !== session) return;
      session.presence = voicePresence(
        playback,
        audio,
        undefined,
        setNotice,
        syncPlaying,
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
        onHandsFreeError() {
          if (attempt.current !== session) return;
          setHandsFree(false);
          setError(
            "Hands-free listening stopped. Use the mic to try again.",
          );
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
      if (attempt.current !== session) {
        dispose(session);
        return;
      }
      setHasSpeechPlayback(Boolean(playback));
      setStatus("connected");
    } catch (cause) {
      if (attempt.current !== session) return;
      disconnect();
      setError(voiceConnectionError(cause));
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
    } catch {
      if (attempt.current === session)
        setError(
          enabled
            ? "Could not start hands-free listening."
            : "Could not pause hands-free listening.",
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
    } catch {
      talkHold.current = undefined;
      setError("Could not start recording. Reconnect to Amarbot.");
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
    } catch {
      setPhase("ready");
      setError("Could not finish recording. Reconnect to Amarbot.");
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
    } catch {
      setError("The microphone is muted. Could not send the stop request.");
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
    } catch {
      setError("Could not stop the voice turn.");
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
    } catch {
      setError("Could not send that to the agent. Check the chat.");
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
                    ? `Hold the mic or ${talkShortcut} to talk`
                    : phaseLabels[phase])
    : status === "connecting"
      ? "Connecting…"
      : `Talk to ${agentName}`;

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

  const modeLabel = pushToTalk ? "Push to talk" : "Hands-free";
  const micLabel = pushToTalk
    ? recording
      ? "Release to send"
      : `Hold to talk (${talkShortcut})`
    : handsFree
      ? "Pause hands-free listening"
      : "Start hands-free listening";
  const inputControls = (
    <ButtonGroup aria-label="Microphone input">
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
        className={cn(pushToTalk && "touch-none select-none")}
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
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="outline"
            size={background ? "sm" : "lg"}
            aria-label={`Voice input mode: ${modeLabel}`}
            disabled={changingMode || recording}
          >
            {modeLabel}
            <ChevronDown />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="z-80">
          <DropdownMenuRadioGroup
            value={inputMode}
            onValueChange={(value) => {
              if (value !== "push-to-talk" && value !== "hands-free") return;
              setInputMode(value);
              void setHandsFreeListening(
                value === "hands-free" && !microphoneMuted,
              );
            }}
          >
            <DropdownMenuRadioItem value="push-to-talk">
              Push to talk
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="hands-free">
              Hands-free
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </ButtonGroup>
  );
  const muteButton = (
    <TooltipButton
      type="button"
      variant={microphoneMuted ? "secondary" : "outline"}
      size={background ? "icon" : "icon-lg"}
      aria-label={microphoneMuted ? "Unmute microphone" : "Mute microphone"}
      aria-pressed={microphoneMuted}
      title={microphoneMuted ? "Unmute microphone" : "Mute microphone"}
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
      className="text-destructive hover:text-destructive"
    >
      <PhoneOff />
    </TooltipButton>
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
              className="flex flex-wrap items-center gap-1.5"
            >
              {inputControls}
              <ButtonGroup className="ml-auto">
                {muteButton}
                {endButton}
              </ButtonGroup>
            </div>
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
          {description}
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
      <div className="flex max-w-full flex-col items-center gap-1 rounded-lg border bg-input/20 p-1.5 dark:bg-input/30">
        {selectors}
        <div className="flex w-full min-w-0 items-center justify-between gap-2 border-t pt-1.5">
          <AmarbotSessionOptions
            options={sessionConfig}
            permissionMode={permissionMode}
            disabled={status === "connecting"}
            onConfigChange={(configId, value) =>
              void changeSessionConfig(configId, value)
            }
            onPermissionModeChange={changePermissionMode}
          />
          <div
            role="group"
            aria-label="Voice controls"
            className="flex max-w-full flex-wrap items-center justify-center gap-1.5"
          >
            {connected ? (
              <>
                {inputControls}
                {muteButton}
                {hasSpeechPlayback && (
                  <TooltipButton
                    type="button"
                    variant="outline"
                    size="icon-lg"
                    aria-label="Silence reply"
                    title="Silence reply"
                    disabled={!playingReply && phase !== "waiting"}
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
                    onClick={stopVoiceTurn}
                  >
                    <Square />
                  </TooltipButton>
                )}
                {endButton}
              </>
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
