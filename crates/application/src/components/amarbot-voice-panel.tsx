import {
  matchesShortcut,
  PUSH_TO_TALK_SHORTCUT,
  shortcutHint,
} from "@/lib/app-shortcuts";
import { amarbotHandsFreeAtom, ambientVoiceAtom } from "@/state/preferences";
import { createPortal } from "react-dom";
import { voiceHeaderHostAtom } from "@/state/chat-header";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { type OrbTurn } from "./amarbot-orb";
import { AmarbotAvatar } from "./amarbot-face";
import { useAtomValue, useSetAtom } from "jotai";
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
import {
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  amarbotHistorySnapshot,
  amarbotLog,
  createVoiceSession,
  parseAmarbotHistory,
  subscribeAmarbotHistory,
  voiceUnsupportedReason,
  type VoiceInputMode,
  type VoicePhase,
} from "@amarcode/amarbot";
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
import { daemonApi } from "@/api";
import { useIsMobile } from "@/hooks/use-mobile";
import { isWeb } from "@/lib/platform";
import { amarbotCallAtom } from "@/state/amarbot-call";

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

const ECHO_WARNING_TOAST_ID = "amarbot-echo-warning";
const ECHO_WARNING_MESSAGE =
  "Echo detected. Lower your microphone or speaker volume, or use headphones.";

const phaseLabels: Record<VoicePhase, string> = {
  ready: "Ready to listen",
  listening: "Listening",
  transcribing: "Transcribing",
  waiting: "Working on it",
  agent_queued: "Queued after the current work",
  agent_queue_paused: "Queue paused. Resume it in the chat.",
  replying: "Replying",
  approval_required: "Needs your approval",
  input_required: "Has a question for you",
};

export function AmarbotVoicePanel({
  createVoiceChat,
  chatId: resumeChatId,
  autoStart = false,
  agentId,
  agentName,
  selectors,
  background = false,
  onOpen,
  onActiveChange,
}: {
  createVoiceChat: () => Promise<string>;
  /** The existing chat this panel resumes, if any; its history shows at once. */
  chatId?: string;
  /** Start the call on mount, as when resuming from a chat's top bar. */
  autoStart?: boolean;
  agentId: string;
  agentName: string;
  selectors: React.ReactNode;
  /** Render as a compact floating dock while another screen is open. */
  background?: boolean;
  onOpen?: () => void;
  /** Reports whether a voice session is connecting or connected. */
  onActiveChange?: (active: boolean) => void;
}) {
  const ambient = useAtomValue(ambientVoiceAtom);
  const handsFreeAllowed = useAtomValue(amarbotHandsFreeAtom);
  const [answeredRequests, setAnsweredRequests] = useState<ReadonlySet<string>>(
    new Set(),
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
  const [echoWarningDismissed, setEchoWarningDismissed] = useState(false);

  // The call itself (microphone, playback, daemon turns) lives in Amarbot's
  // voice session; this component renders its state.
  const [session] = useState(() =>
    createVoiceSession({ agentId, createChat: createVoiceChat }),
  );
  useEffect(() => {
    session.setCallbacks({
      configValues: () => assignmentsFromOptions(sessionConfig),
      // Approvals Amarbot answers itself need no spoken notice.
      announceRequest: (phase) =>
        phase !== "approval_required" || permissionMode !== "full-agentic",
      onEchoWarning(active) {
        if (active) {
          if (background) {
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
    });
  }, [session, sessionConfig, permissionMode, background]);
  const {
    status,
    phase,
    chatId: voiceChatId,
    mode: inputMode,
    handsFree,
    changingMode,
    recording,
    microphoneMuted,
    replyReconnecting,
    playingReply,
    hasSpeechPlayback,
    transcript,
    ignoredSpeech,
    error,
    echoWarning,
    notice,
  } = useSyncExternalStore(session.subscribe, session.getState);
  const pushToTalk = inputMode === "push-to-talk";
  const isMobile = useIsMobile();
  useEffect(() => {
    session.setAmbient(ambient);
  }, [session, ambient]);

  // Amarbot's past exchanges in this chat, saved on this device.
  const historyChatId = voiceChatId ?? resumeChatId;
  const historyRaw = useSyncExternalStore(
    (onChange) =>
      subscribeAmarbotHistory((id) => {
        if (id === historyChatId) onChange();
      }),
    () => (historyChatId ? amarbotHistorySnapshot(historyChatId) : null),
  );
  const history = useMemo(
    () => parseAmarbotHistory(historyRaw).exchanges,
    [historyRaw],
  );
  const setCall = useSetAtom(amarbotCallAtom);
  const voiceHost = useAtomValue(voiceHeaderHostAtom);
  const snapshots = useAtomValue(sessionSnapshotsAtom);
  const snapshot = voiceChatId ? snapshots[voiceChatId] : undefined;
  const pendingRequest = snapshot?.pending_requests.find(
    (request) =>
      !answeredRequests.has(request.request_id) &&
      (request.kind === "approval" || request.kind === "input"),
  );
  /** The agent run whose session Amarbot has configured. */
  const configuredRun = useRef<string | undefined>(undefined);
  const autoApproved = useRef(new Set<string>());
  const runId = snapshot?.run_id ?? undefined;
  const talkHold = useRef<number | "space" | undefined>(undefined);
  const [unsupported] = useState(voiceUnsupportedReason);
  const active = status !== "idle";
  const reportActive = useEffectEvent((value: boolean) =>
    onActiveChange?.(value),
  );
  useEffect(() => {
    reportActive(active);
    return () => reportActive(false);
  }, [active]);
  useEffect(() => {
    if (!active) return;
    setCall({ chatId: voiceChatId });
    return () => setCall(null);
  }, [active, voiceChatId, setCall]);

  useEffect(
    () => () => {
      toast.dismiss(ECHO_WARNING_TOAST_ID);
      session.disconnect();
    },
    [session],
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
      configuredRun.current === runId && session.getState().chatId === chatId;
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
  }, [session, voiceChatId, runId, agentId]);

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
    void daemonApi
      .respondPermission(id, {
        result: automaticApprovalResult(pendingRequest.details),
      })
      .then(() => {
        if (session.getState().chatId === voiceChatId)
          setAnsweredRequests((previous) => new Set(previous).add(id));
      })
      .catch((cause: unknown) =>
        amarbotLog("warn", "Amarbot could not approve the request", {
          detail: cause,
          chatId: voiceChatId,
        }),
      );
  }, [session, voiceChatId, pendingRequest, permissionMode]);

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
      session.reportError(
        "Could not change the agent option. Try again.",
        cause,
      );
    }
  }

  function changePermissionMode(mode: PermissionMode) {
    rememberAmarbotPermissionMode(mode);
    setPermissionMode(mode);
  }

  function disconnect() {
    talkHold.current = undefined;
    configuredRun.current = undefined;
    setAnsweredRequests(new Set());
    setEchoWarningDismissed(false);
    toast.dismiss(ECHO_WARNING_TOAST_ID);
    session.disconnect();
  }

  function connect() {
    if (unsupported) return;
    setEchoWarningDismissed(false);
    toast.dismiss(ECHO_WARNING_TOAST_ID);
    void session.connect();
  }

  function startTalking(owner: number | "space") {
    if (!pushToTalk || talkHold.current !== undefined) return false;
    if (!session.startTalking()) return false;
    talkHold.current = owner;
    return true;
  }

  function releaseTalk(owner: number | "space", cancelled = false) {
    if (talkHold.current !== owner) return;
    talkHold.current = undefined;
    session.finishTalking(cancelled);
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
    const muted = !microphoneMuted;
    if (muted) talkHold.current = undefined;
    session.setMicrophoneMuted(muted);
  }

  function stopVoiceTurn() {
    talkHold.current = undefined;
    session.stopTurn();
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
        const chatId = voiceChatId;
        if (!chatId) return;
        const id = pendingRequest.request_id;
        if (pendingRequest.kind === "approval") {
          await daemonApi.respondPermission(id, { result });
        } else {
          await daemonApi.respondInput(id, { result });
        }
        if (session.getState().chatId === chatId) {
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
  function selectInputMode(mode: VoiceInputMode) {
    session.selectMode(mode);
  }
  // Resuming from a chat's top bar starts the call straight away.
  const autoStarted = useRef(false);
  const startResumed = useEffectEvent(() => connect());
  useEffect(() => {
    if (!autoStart || autoStarted.current) return;
    autoStarted.current = true;
    queueMicrotask(startResumed);
  }, [autoStart]);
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
  // On phones in the web build, push-to-talk gets its own large thumb target.
  const largeTalkButton = isWeb && isMobile && pushToTalk && !background;
  const renderInputButton = (large = false) => (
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
        large
          ? "size-24 rounded-full shadow-md transition-transform [&_svg:not([class*='size-'])]:size-10 aria-pressed:scale-95 aria-pressed:ring-4 aria-pressed:ring-primary/30"
          : background
            ? "size-7"
            : "size-7 sm:size-8",
        pushToTalk && "touch-none select-none",
      )}
      onClick={() => {
        if (!pushToTalk) void session.setHandsFree(!handsFree);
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
  const inputButton = renderInputButton();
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
                onClick={() => void session.sendIgnoredSpeech()}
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
          {connected && largeTalkButton && (
            <div className="col-span-2 flex justify-center py-4">
              {renderInputButton(true)}
            </div>
          )}
          <div
            role="group"
            aria-label="Microphone, speaker, and connection controls"
            className="col-span-2 flex min-w-0 justify-end sm:col-auto"
          >
            {connected ? (
              <ButtonGroup className="max-w-full">
                {!largeTalkButton && inputButton}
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
                      session.silenceReply();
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
                      onClick={connect}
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
      {history.length > 0 && <AmarbotHistoryList exchanges={history} />}
    </section>
  );
}

/** Past exchanges with Amarbot in this chat, newest at the bottom. */
function AmarbotHistoryList({
  exchanges,
}: {
  exchanges: readonly { user: string; reply: string }[];
}) {
  const end = useRef<HTMLLIElement>(null);
  useEffect(() => {
    end.current?.scrollIntoView({ block: "nearest" });
  }, [exchanges.length]);
  return (
    <section
      aria-label="Amarbot history"
      className="mt-2 w-full rounded-lg border bg-input/10 dark:bg-input/20"
    >
      <h3 className="border-b px-3 py-1.5 text-[11px] font-medium text-muted-foreground">
        Conversation
      </h3>
      <ol className="flex max-h-64 flex-col gap-3 overflow-y-auto px-3 py-2 text-left text-xs">
        {exchanges.map((exchange, index) => (
          <li key={index} className="flex flex-col gap-1">
            <p className="self-end rounded-lg bg-muted px-2 py-1 [overflow-wrap:anywhere]">
              {exchange.user}
            </p>
            <p className="text-muted-foreground [overflow-wrap:anywhere]">
              {exchange.reply}
            </p>
          </li>
        ))}
        <li ref={end} aria-hidden />
      </ol>
    </section>
  );
}
