import { amarbotDaemon } from "./host";
import {
  isSilenceTranscript,
  voiceContext,
  type VoiceAction,
  type VoiceTurnEvent,
} from "../engine";
import { summarizeAgentReply } from "./agent-summary";
import { amarbotLog } from "./log";
import type {
  ChatDetail,
  EditorEvent,
  SessionConfigAssignment,
} from "@amarcode/protocol";

type Emit = (
  event: Omit<VoiceTurnEvent, "type" | "turnId" | "elapsedMs">,
) => void;
type Identity = { runId: string; userMessageId: string };

/** Minimum gap between chat reads while a reply streams. */
const readIntervalMs = 150;
/** Fallback read cadence if events are missed, as across a reconnect. */
const idleReadMs = 1_500;
const turnTimeoutMs = 20 * 60_000;
const wakeEvents = new Set<EditorEvent["type"]>([
  "turnUpdated",
  "messageUpdated",
  "messagePartAdded",
  "sessionStateUpdated",
  "chatUpdated",
]);

/**
 * Run one recorded voice turn over the daemon RPC connection: the daemon
 * transcribes the audio (or `transcribe` does it on the client, so a remote
 * daemon receives only text). The transcript is queued as a prompt and the
 * completed reply is summarized for playback on desktop and web.
 */
export async function runBrowserVoiceTurn(options: {
  chatId: string;
  agentId: string;
  audio: Blob;
  signal: AbortSignal;
  emit: Emit;
  /** Session settings for the agent, applied when the prompt starts. */
  configValues?: SessionConfigAssignment[];
  /** Check hands-free speech is meant for the agent before sending it. */
  checkIntent?: boolean;
  /**
   * The speech began over agent work or a playing reply. The daemon then
   * classifies what it asks for, and events carry that `action`.
   */
  interrupting?: boolean;
  /**
   * The daemon queue ID for this turn's prompt. Using the turn ID lets the
   * conversation withdraw the prompt later with `withdrawVoiceTurn`.
   */
  requestId?: string;
  approvalRequestId?: string;
  playbackContext?: import("@amarcode/protocol").VoicePlaybackContext;
  /**
   * Transcribe on the client. Resolves `undefined` when the daemon cannot
   * take a client transcript; then, or if it fails, the audio goes to the
   * daemon as before.
   */
  transcribe?: (
    audio: Blob,
    signal: AbortSignal,
  ) => Promise<string | undefined>;
  /**
   * Withdraw earlier voice turns still on their way or working. Called
   * before "stop" or "do this instead" cancels the running task, so the
   * queue cannot start an earlier voice prompt in its place. Resolves
   * false if any could not be confirmed withdrawn.
   */
  withdrawEarlier?: () => Promise<boolean>;
}): Promise<void> {
  const { chatId, agentId, signal } = options;
  const readState = () =>
    amarbotDaemon()
      .getChat(chatId, true, false, { messageLimit: 1 })
      .then((detail) => (detail as ChatDetail).session_state)
      .catch(() => undefined);
  // Pin the target before recognition. A later task may start while we listen.
  const snapshot = options.interrupting ? readState() : undefined;
  let action: VoiceAction | undefined;
  const emit = (
    phase: VoiceTurnEvent["phase"],
    text?: string,
    approvalRequestId?: string,
  ): void => {
    if (!signal.aborted)
      options.emit({
        phase,
        text,
        ...(approvalRequestId ? { approvalRequestId } : {}),
        ...(action ? { action } : {}),
      });
  };

  let streamedReply = "";
  const stopStreaming =
    options.requestId && !options.approvalRequestId
      ? amarbotDaemon().subscribeEvents((event) => {
          if (
            signal.aborted ||
            event.type !== "voiceReplyUpdated" ||
            event.payload.chat_id !== chatId ||
            event.payload.turn_id !== options.requestId
          )
            return;
          const text = event.payload.text;
          if (!text.startsWith(streamedReply) || text === streamedReply) return;
          // A spoken reply keeps any earlier narration held until the model answers.
          action = options.interrupting ? "status" : undefined;
          emit("reply_delta", text.slice(streamedReply.length));
          streamedReply = text;
        })
      : undefined;
  let transcript: string;
  let prompt: string | undefined;
  /** What Amarbot says as it sends the work, such as "On it: …". */
  let acknowledgement: string | undefined;
  let addressed: boolean;
  /** Amarbot's own answer: small talk or a progress question. */
  let reply: string | undefined;
  try {
    const voiceArgs: [
      string?,
      string?,
      import("@amarcode/protocol").VoicePlaybackContext?,
    ] = options.playbackContext
      ? [
          options.approvalRequestId,
          options.approvalRequestId ? undefined : options.requestId,
          options.playbackContext,
        ]
      : options.approvalRequestId
        ? [options.approvalRequestId]
        : options.requestId
          ? [undefined, options.requestId]
          : [];
    let clientTranscript: string | undefined;
    if (options.transcribe) {
      try {
        clientTranscript = await options.transcribe(options.audio, signal);
      } catch (error) {
        if (signal.aborted) return;
        amarbotLog(
          "warn",
          "Direct transcription failed; sending audio to the daemon",
          { detail: error, chatId },
        );
      }
      if (signal.aborted) return;
      if (clientTranscript === "")
        return emit("error", "No speech was recognized. Try speaking again.");
    }
    // The daemon judges intent beside transcription: one round trip.
    const result = await amarbotDaemon().transcribeAudio(
      clientTranscript === undefined ? await blobBase64(options.audio) : "",
      options.audio.type,
      undefined,
      options.checkIntent ? chatId : undefined,
      chatId,
      options.interrupting,
      ...voiceArgs,
      ...(clientTranscript === undefined
        ? []
        : [
            ...Array<undefined>(3 - voiceArgs.length).fill(undefined),
            clientTranscript,
          ]),
    );
    transcript = result.text.trim();
    prompt = result.intent?.prompt;
    acknowledgement = result.intent?.acknowledgement?.trim() || undefined;
    // A daemon without the check omits intent; the speech goes through.
    addressed = result.intent?.addressed ?? true;
    reply = result.intent?.reply?.trim() || undefined;
    // The daemon reports an action whenever it saw work or a reply to
    // interrupt, even if this client did not.
    action =
      result.intent?.action ?? (options.interrupting ? "prompt" : undefined);
  } catch (error) {
    if (signal.aborted) return;
    const message = errorMessage(error);
    amarbotLog("error", "Transcription request failed", {
      detail: error,
      chatId,
    });
    return emit(
      "error",
      message.includes("unknown method")
        ? "This Amarcode daemon does not support transcription. Update the daemon to use voice."
        : message.includes("came back empty")
          ? "No speech was recognized. Try speaking again."
          : "The transcription service could not process the recording. Try speaking again.",
    );
  } finally {
    stopStreaming?.();
  }
  if (signal.aborted) return;
  if (isSilenceTranscript(transcript)) {
    return emit("error", "No speech was recognized.");
  }
  if (options.checkIntent && !addressed) {
    emit("transcript", transcript);
    return emit("ignored", transcript);
  }
  if (reply) {
    emit("transcript", transcript);
    if (
      streamedReply &&
      reply.startsWith(streamedReply) &&
      reply !== streamedReply
    )
      emit("reply_delta", reply.slice(streamedReply.length));
    return emit("reply", reply);
  }
  if (action === "status" || action === "stop_work" || action === "replace") {
    const state = await (snapshot ?? readState());
    if (signal.aborted) return;
    const turn = state?.turn;
    if (action === "status") {
      emit("transcript", transcript);
      return emit(
        "reply",
        !state
          ? "I couldn't check where things stand."
          : state.pending_requests?.length
            ? "I'm waiting on your answer before I go on."
            : turn?.status === "started"
              ? "I'm still working on it."
              : turn?.status === "completed"
                ? "That's done."
                : "Nothing's running right now.",
      );
    }
    // Earlier voice prompts go first: cancelling the running task lets the
    // queue start the next prompt, which may be one of them.
    const withdrawn = (await options.withdrawEarlier?.()) ?? true;
    if (signal.aborted) return;
    const stopped =
      state?.run_id &&
      turn?.status === "started" &&
      (await amarbotDaemon()
        .cancelTurn(chatId, state.run_id, turn.user_message_id)
        .then((result) => result.cancelled)
        .catch(() => false));
    if (signal.aborted) return;
    if (!state || !withdrawn || (turn?.status === "started" && !stopped)) {
      action = "backchannel";
      emit("transcript", transcript);
      return emit(
        "error",
        "I couldn't confirm the task stopped. Check the chat before trying again.",
      );
    }
  }
  emit("transcript", transcript);
  if (action && action !== "prompt" && action !== "replace")
    return emit("ignored", transcript);
  if (acknowledgement) emit("acknowledged", acknowledgement);

  // Listen before submitting so no update can slip between the two.
  let wake: (() => void) | undefined;
  // Remember changes that land while no read is waiting, e.g. mid-throttle.
  let changed = false;
  const unsubscribe = amarbotDaemon().subscribeEvents((event) => {
    if (!wakeEvents.has(event.type)) return;
    changed = true;
    wake?.();
  });
  const stopWaiting = () => wake?.();
  signal.addEventListener("abort", stopWaiting);
  try {
    const requestId = options.requestId ?? crypto.randomUUID();
    try {
      await amarbotDaemon().enqueuePrompt(
        requestId,
        chatId,
        agentId,
        prompt ?? transcript,
        [],
        options.configValues ?? [],
        voiceContext,
      );
    } catch (error) {
      if (signal.aborted) return;
      amarbotLog("error", "Enqueueing the voice prompt failed", {
        detail: error,
        chatId,
      });
      return emit(
        "error",
        "I couldn't confirm I got that request. Check the chat.",
      );
    }

    const deadline = Date.now() + turnTimeoutMs;
    let identity: Identity | undefined;
    let phase: string | undefined;
    let failures = 0;
    const replyStatus = () =>
      identity
        ? "I started on that, but I couldn't confirm it finished. Check the chat."
        : "I took the request, but I couldn't confirm it started. Check the chat.";
    const setPhase = (
      next: VoiceTurnEvent["phase"],
      text?: string,
      approvalRequestId?: string,
    ) => {
      if (phase === next) return;
      phase = next;
      emit(next, text, approvalRequestId);
    };
    while (!signal.aborted) {
      if (Date.now() > deadline) {
        return emit(
          "error",
          `I stopped waiting for the voice reply. ${replyStatus()}`,
        );
      }
      let detail: ChatDetail;
      changed = false;
      try {
        detail = (await amarbotDaemon().getChat(chatId, true, false, {
          messageLimit: 64,
        })) as ChatDetail;
        failures = 0;
      } catch {
        if (signal.aborted) return;
        // Tolerate brief outages, such as an event-stream reconnect.
        if (++failures > 5) {
          return emit(
            "error",
            `I lost the connection while waiting for the voice reply. ${replyStatus()}`,
          );
        }
        if (failures === 1) setPhase("reply_reconnecting");
        await waitForWake(idleReadMs);
        continue;
      }
      if (phase === "reply_reconnecting") setPhase("reply_reconnected");
      if (signal.aborted) return;

      const snapshot = detail.session_state;
      const turn = snapshot.turn;
      if (!identity) {
        if (turn?.request_id === requestId && snapshot.run_id) {
          identity = {
            runId: snapshot.run_id,
            userMessageId: turn.user_message_id,
          };
          setPhase("agent_started");
        } else {
          const job = detail.prompt_queue?.items.find(
            (item) => item.id === requestId,
          );
          if (job?.status === "failed" || job?.status === "interrupted") {
            return emit(
              "error",
              "I couldn't start that request. Check the chat.",
            );
          }
          if (job?.status === "queued") {
            setPhase(
              detail.prompt_queue?.paused
                ? "agent_queue_paused"
                : "agent_queued",
            );
          }
          await waitForWake(idleReadMs);
          continue;
        }
      }

      const current =
        turn?.user_message_id === identity.userMessageId ? turn : undefined;
      // A later turn replacing ours means ours already ended.
      const status = current?.status ?? "completed";
      if (status === "completed") {
        const reply = replyText(detail, identity);
        if (reply === undefined || !reply) {
          return emit(
            "error",
            reply === undefined
              ? "I finished, but I couldn't read back the result."
              : "I finished, but there's nothing to read back.",
          );
        }
        const summary = await summarizeAgentReply(transcript, reply, signal);
        return emit("reply", summary);
      }
      if (status === "cancelled") return emit("interrupted");
      if (status === "failed") {
        return emit(
          "error",
          "I stopped before finishing that.",
        );
      }

      const pending = snapshot.pending_requests;
      const approval = pending.find((request) => request.kind === "approval");
      setPhase(
        approval
          ? "approval_required"
          : pending.some((request) => request.kind === "input")
            ? "input_required"
            : phase === "approval_required" || phase === "input_required"
              ? "agent_resumed"
              : (phase as VoiceTurnEvent["phase"]),
        approval?.spoken_notice,
        approval?.spoken_notice ? approval.request_id : undefined,
      );
      await sleep(readIntervalMs);
      await waitForWake(idleReadMs);
    }
  } finally {
    unsubscribe();
    signal.removeEventListener("abort", stopWaiting);
  }

  function waitForWake(ms: number) {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        wake = undefined;
        resolve();
      }
      wake = done;
      if (signal.aborted || changed) done();
    });
  }
}

/**
 * Take back a voice prompt queued under `requestId`: remove it if it is
 * still waiting, or cancel it if it has started. Resolves once nothing of
 * it is left running; a prompt that never arrived or already finished
 * needs nothing. Rejects if that cannot be confirmed.
 */
export async function withdrawVoiceTurn(
  chatId: string,
  requestId: string,
): Promise<void> {
  const removed = await amarbotDaemon()
    .updatePromptQueue(chatId, "remove", requestId)
    .then(() => true)
    .catch(() => false);
  if (removed) return;
  const detail = (await amarbotDaemon().getChat(chatId, true, false, {
    messageLimit: 1,
  })) as ChatDetail;
  const { run_id: runId, turn } = detail.session_state;
  if (turn?.request_id !== requestId || turn.status !== "started" || !runId)
    return;
  const result = await amarbotDaemon().cancelTurn(
    chatId,
    runId,
    turn.user_message_id,
  );
  if (!result.cancelled)
    throw new Error("The earlier voice prompt could not be stopped.");
}

/** Assistant text after the voice prompt from the same run. */
function replyText(detail: ChatDetail, identity: Identity): string | undefined {
  let found = false;
  const replies: string[] = [];
  for (const { message } of detail.messages) {
    if (message.id === identity.userMessageId) {
      found = true;
      continue;
    }
    if (!found) continue;
    if (message.role === "user") break;
    if (
      message.role === "assistant" &&
      message.agent_run_id === identity.runId
    ) {
      const text = message.content.trim();
      if (text) replies.push(text);
    }
  }
  return found ? replies.join("\n\n") : undefined;
}

async function blobBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return (error as { message?: string })?.message ?? String(error);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
