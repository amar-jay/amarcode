import { useEffect, useRef, useState } from "react";
import {
  connectVoiceConversation,
  createBrowserSpeechPlayback,
  VoiceOfferError,
  type VoiceConversation,
  type VoiceOfferExchange,
} from "@amarcode/amarbot";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { Mic, MicOff, VolumeX } from "lucide-react";
import { daemonApi } from "@/api";
import { Button } from "@/components/ui/button";

type VoiceAttempt = {
  abort: AbortController;
  stream?: MediaStream;
  conversation?: VoiceConversation;
};

function dispose(attempt: VoiceAttempt | null) {
  attempt?.abort.abort();
  attempt?.conversation?.close();
  attempt?.stream?.getTracks().forEach((track) => track.stop());
}

/** The desktop app starts its bundled peer and relays the offer natively. */
function desktopOfferExchange(
  chatId: string,
  agentId: string,
): VoiceOfferExchange {
  return async (offer, signal) => {
    try {
      const answer = await invoke<RTCSessionDescriptionInit>("amarbot_offer", {
        chatId,
        agentId,
        offer,
      });
      signal.throwIfAborted();
      return answer;
    } catch (cause) {
      if (signal.aborted) throw signal.reason;
      const failure = cause as { status?: number | null; message?: string };
      if (typeof failure?.status === "number") {
        throw new VoiceOfferError(failure.status);
      }
      throw new Error(
        failure?.message ?? "Could not reach the Amarbot voice peer.",
        { cause },
      );
    }
  };
}

function voiceConnectionError(cause: unknown): string {
  if (cause instanceof VoiceOfferError) {
    switch (cause.status) {
      case 404:
        return "Amarbot could not find this chat on the local daemon.";
      case 409:
        return "The Amarbot peer is configured for a different chat or agent.";
      case 500:
      case 502:
      case 503:
        return "Could not reach the local Amarbot peer. Check that it is running.";
    }
  }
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
  approval_required: "The agent needs your approval in the chat",
  input_required: "The agent has a question in the chat",
};

export function AmarbotVoicePanel({
  chatId,
  agentId,
  agentName,
  needsInput,
}: {
  chatId: string;
  agentId: string;
  agentName: string;
  needsInput: boolean;
}) {
  const attempt = useRef<VoiceAttempt | null>(null);
  const stopRequest = useRef<string | undefined>(undefined);
  const [status, setStatus] = useState<"idle" | "connecting" | "connected">(
    "idle",
  );
  const [phase, setPhase] = useState<VoicePhase>("ready");
  const [handsFree, setHandsFree] = useState(false);
  const [changingMode, setChangingMode] = useState(false);
  const [recording, setRecording] = useState(false);
  const [microphoneMuted, setMicrophoneMuted] = useState(false);
  const [agentCanStop, setAgentCanStop] = useState(false);
  const [stoppingAgent, setStoppingAgent] = useState(false);
  const [replyReconnecting, setReplyReconnecting] = useState(false);
  const [hasSpeechPlayback, setHasSpeechPlayback] = useState(true);
  const [playingReply, setPlayingReply] = useState(false);
  const [transcript, setTranscript] = useState("");
  const [error, setError] = useState("");
  const [unsupported] = useState(voiceUnsupportedReason);

  useEffect(
    () => () => {
      const session = attempt.current;
      attempt.current = null;
      dispose(session);
    },
    [],
  );

  function disconnect() {
    const session = attempt.current;
    attempt.current = null;
    dispose(session);
    setStatus("idle");
    setPhase("ready");
    setHandsFree(false);
    setChangingMode(false);
    setRecording(false);
    setMicrophoneMuted(false);
    setAgentCanStop(false);
    setStoppingAgent(false);
    setReplyReconnecting(false);
    setPlayingReply(false);
    stopRequest.current = undefined;
  }

  async function connect() {
    if (attempt.current || unsupported) return;
    const session: VoiceAttempt = { abort: new AbortController() };
    attempt.current = session;
    setError("");
    setTranscript("");
    setStatus("connecting");
    try {
      const connection = await daemonApi.getConnection();
      if (attempt.current !== session) return;
      if (connection.remote) {
        throw new Error(
          "Amarbot voice in this preview requires a local Amarcode daemon.",
        );
      }
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error("This window cannot access a microphone.");
      }
      const playback =
        globalThis.speechSynthesis &&
        typeof SpeechSynthesisUtterance === "function"
          ? createBrowserSpeechPlayback({
              onPlayingChange(playing) {
                if (attempt.current === session) setPlayingReply(playing);
              },
              onError(message) {
                if (attempt.current === session) {
                  setError(
                    `Could not play the reply (${message}). You can read it in the chat.`,
                  );
                }
              },
            })
          : undefined;
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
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

      const target = new URLSearchParams({
        chat_id: chatId,
        agent_id: agentId,
      });
      const conversation = await connectVoiceConversation({
        ...(isTauri()
          ? { exchangeOffer: desktopOfferExchange(chatId, agentId) }
          : { offerUrl: `/amarbot/offer?${target}` }),
        microphone,
        signal: session.abort.signal,
        handsFree: true,
        playback,
        onDisconnect() {
          if (attempt.current !== session) return;
          disconnect();
          setError("The voice connection was lost. Start voice to reconnect.");
        },
        onControlError(message) {
          if (attempt.current === session) setError(message);
        },
        onInterruptAcknowledgement(event) {
          if (attempt.current !== session || stopRequest.current !== event.id)
            return;
          stopRequest.current = undefined;
          setStoppingAgent(false);
          if (!event.accepted)
            setError("The voice request could not be stopped. Check the chat.");
        },
        onHandsFreeError() {
          if (attempt.current !== session) return;
          setHandsFree(false);
          setError(
            "Hands-free mode stopped. You can still use the microphone button.",
          );
        },
        onTurn(event) {
          if (attempt.current !== session) return;
          switch (event.phase) {
            case "listening":
              setError("");
              setPhase("listening");
              setAgentCanStop(false);
              setStoppingAgent(false);
              setReplyReconnecting(false);
              stopRequest.current = undefined;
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
              setAgentCanStop(true);
              setPhase(event.phase);
              break;
            case "agent_started":
              setAgentCanStop(true);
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
              if (event.phase === "error") {
                setError(event.text ?? "The voice turn could not finish.");
              }
              setPhase("ready");
              setRecording(false);
              setAgentCanStop(false);
              setStoppingAgent(false);
              setReplyReconnecting(false);
              stopRequest.current = undefined;
              break;
          }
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

  async function toggleHandsFree() {
    const session = attempt.current;
    if (!session?.conversation || changingMode) return;
    setChangingMode(true);
    setError("");
    try {
      await session.conversation.setHandsFreeEnabled(!handsFree);
      if (attempt.current === session) setHandsFree(!handsFree);
    } catch {
      if (attempt.current === session)
        setError("Could not enable hands-free mode.");
    } finally {
      if (attempt.current === session) setChangingMode(false);
    }
  }

  function toggleRecording() {
    const session = attempt.current;
    const conversation = session?.conversation;
    if (!conversation || microphoneMuted) return;
    setError("");
    try {
      if (recording) conversation.finishSpeaking();
      else conversation.startSpeaking();
      setRecording(!recording);
      setPhase(recording ? "transcribing" : "listening");
    } catch {
      if (attempt.current === session) {
        setError("Could not send microphone controls. Reconnect to Amarbot.");
      }
    }
  }

  function toggleMicrophoneMuted() {
    const session = attempt.current;
    if (!session?.conversation) return;
    const muted = !microphoneMuted;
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
    const conversation = attempt.current?.conversation;
    if (!conversation) return;
    setPhase("ready");
    setRecording(false);
    setAgentCanStop(false);
    setStoppingAgent(false);
    setReplyReconnecting(false);
    stopRequest.current = undefined;
    try {
      conversation.interruptResponse();
    } catch {
      setError("Could not notify the peer that the voice turn stopped.");
    }
  }

  function stopAgent() {
    if (stopRequest.current) return;
    try {
      const id = attempt.current?.conversation?.stopAgent();
      if (!id) {
        setAgentCanStop(false);
        return;
      }
      setError("");
      stopRequest.current = id;
      setStoppingAgent(true);
    } catch {
      setError("Could not send the stop request. Check the chat.");
    }
  }

  const connected = status === "connected";
  const queued = phase === "agent_queued" || phase === "agent_queue_paused";
  const description = connected
    ? replyReconnecting
      ? "Reconnecting to the agent’s reply"
      : needsInput && phase === "waiting"
        ? "The agent needs your input in the chat"
        : phase === "ready" && microphoneMuted
          ? "Microphone muted"
          : phase === "ready" && playingReply
            ? "Playing reply"
            : phase === "ready" && handsFree
              ? "Speak to start a turn"
              : phaseLabels[phase]
    : status === "connecting"
      ? "Connecting…"
      : agentName;

  return (
    <section
      aria-label="Amarbot voice"
      className="shrink-0 border-b border-border bg-card"
    >
      <div className="mx-auto flex w-full max-w-3xl flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <div
            aria-hidden="true"
            className={`flex h-8 w-9 shrink-0 items-center justify-center gap-[3px] rounded-md ${phase === "listening" || phase === "replying" || playingReply ? "bg-primary/15 text-primary" : "bg-muted text-muted-foreground"}`}
          >
            <span className="h-2 w-0.5 rounded-full bg-current" />
            <span className="h-4 w-0.5 rounded-full bg-current" />
            <span className="h-6 w-0.5 rounded-full bg-current" />
            <span className="h-3 w-0.5 rounded-full bg-current" />
            <span className="h-1.5 w-0.5 rounded-full bg-current" />
          </div>
          <div className="min-w-0">
            <h2 className="truncate text-xs font-semibold">Amarbot</h2>
            <p role="status" className="text-xs text-muted-foreground">
              {description}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {connected ? (
            <>
              <Button
                type="button"
                aria-pressed={handsFree}
                variant={handsFree ? "default" : "outline"}
                disabled={changingMode || recording}
                onClick={() => void toggleHandsFree()}
              >
                Hands-free
              </Button>
              {!handsFree && (
                <Button
                  type="button"
                  variant={recording ? "default" : "outline"}
                  disabled={microphoneMuted}
                  onClick={toggleRecording}
                >
                  <Mic />
                  {recording ? "Send recording" : "Talk"}
                </Button>
              )}
              <Button
                type="button"
                variant={microphoneMuted ? "secondary" : "ghost"}
                size="icon"
                aria-label="Mute microphone"
                aria-pressed={microphoneMuted}
                title={
                  microphoneMuted ? "Unmute microphone" : "Mute microphone"
                }
                onClick={toggleMicrophoneMuted}
              >
                {microphoneMuted ? <MicOff /> : <Mic />}
              </Button>
              {hasSpeechPlayback && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Silence reply"
                  title="Silence reply"
                  onClick={() => attempt.current?.conversation?.stopPlayback()}
                >
                  <VolumeX />
                </Button>
              )}
              {phase !== "ready" && (
                <Button type="button" variant="outline" onClick={stopVoiceTurn}>
                  Stop voice turn
                </Button>
              )}
              {agentCanStop && (
                <Button
                  type="button"
                  variant="destructive"
                  disabled={stoppingAgent}
                  onClick={stopAgent}
                >
                  {stoppingAgent
                    ? "Sending stop…"
                    : queued
                      ? "Cancel prompt"
                      : "Stop agent"}
                </Button>
              )}
              <Button type="button" variant="ghost" onClick={disconnect}>
                <MicOff />
                End voice
              </Button>
            </>
          ) : status === "connecting" ? (
            <Button type="button" variant="ghost" onClick={disconnect}>
              Cancel
            </Button>
          ) : (
            <Button
              type="button"
              disabled={Boolean(unsupported)}
              title={unsupported}
              onClick={() => void connect()}
            >
              <Mic />
              Start voice
            </Button>
          )}
        </div>
        {status === "idle" && !error && unsupported && (
          <p className="basis-full text-xs text-muted-foreground">
            {unsupported}
          </p>
        )}
        {status === "idle" && !error && !unsupported && (
          <p className="basis-full text-xs text-muted-foreground">
            Amarcode sends recorded turns to its online transcription service.
          </p>
        )}
        {connected && !hasSpeechPlayback && (
          <p className="basis-full text-xs text-muted-foreground">
            Spoken replies are unavailable in this window. Read replies in the
            chat.
          </p>
        )}
        {error ? (
          <p role="alert" className="basis-full text-xs text-destructive">
            {error}
          </p>
        ) : (
          transcript && (
            <p className="line-clamp-2 basis-full text-xs text-muted-foreground">
              {transcript}
            </p>
          )
        )}
      </div>
    </section>
  );
}

function voiceUnsupportedReason(): string | undefined {
  if (typeof RTCPeerConnection !== "function") {
    return "Voice is unavailable here because this window does not support WebRTC.";
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    return "Voice is unavailable here because this window cannot access a microphone.";
  }
  return undefined;
}
