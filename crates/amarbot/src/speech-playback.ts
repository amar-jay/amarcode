import type { VoiceConversationOptions } from "./voice-conversation";

export interface SpeechPlaybackOptions {
  voice?: SpeechSynthesisVoice;
  onStart?: (turnId: string) => void;
  onPlayingChange?: (playing: boolean) => void;
  onError?: (message: string, turnId: string) => void;
  /** How long an utterance may take to start before it is abandoned. */
  startTimeoutMs?: number;
  /** Extra time allowed per character once an utterance has started. */
  speakingMsPerCharacter?: number;
}

// Some engines (notably Chromium) silently stop long utterances without
// firing end or error events, so speak replies in short chunks.
const maxChunkLength = 180;
const speakingGraceMs = 4_000;

export function speechChunks(text: string, limit = maxChunkLength): string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    const window = rest.slice(0, limit + 1);
    let cut = -1;
    for (const boundary of [/[.!?;:]\s/g, /,\s/g, /\s/g]) {
      for (const match of window.matchAll(boundary)) cut = match.index + 1;
      if (cut > limit / 3) break;
      cut = -1;
    }
    if (cut <= 0) cut = limit;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

type Playback = Required<
  Omit<NonNullable<VoiceConversationOptions["playback"]>, "narrationContext">
>;

export function createBrowserSpeechPlayback(
  options: SpeechPlaybackOptions = {},
): Playback {
  const synthesis = globalThis.speechSynthesis;
  if (!synthesis || typeof SpeechSynthesisUtterance !== "function") {
    throw new Error("Browser speech playback is unavailable");
  }
  let currentTurn: string | undefined;
  let active: SpeechSynthesisUtterance | undefined;
  const pending: {
    text: string;
    onStarted?: () => void;
    onEnded?: () => void;
  }[] = [];
  let reportedStart = false;
  let playing = false;
  let afterCancel: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const startTimeoutMs = options.startTimeoutMs ?? 5_000;
  const speakingMsPerCharacter = options.speakingMsPerCharacter ?? 150;

  function clearWatchdog() {
    if (watchdog !== undefined) clearTimeout(watchdog);
    watchdog = undefined;
  }

  function setPlaying(next: boolean) {
    if (playing === next) return;
    playing = next;
    options.onPlayingChange?.(next);
  }

  function stop() {
    currentTurn = undefined;
    pending.length = 0;
    reportedStart = false;
    clearWatchdog();
    const shouldCancel = active !== undefined;
    active = undefined;
    if (shouldCancel) {
      // Give the browser a task to process cancellation before speaking again.
      afterCancel = setTimeout(() => {
        afterCancel = undefined;
        speakNext();
      }, 0);
      synthesis.cancel();
    }
    setPlaying(false);
  }

  function speakNext() {
    const turnId = currentTurn;
    if (active || afterCancel !== undefined || !turnId) return;
    const item = pending.shift();
    if (!item) return;
    const utterance = new SpeechSynthesisUtterance(item.text);
    if (options.voice) {
      utterance.voice = options.voice;
      utterance.lang = options.voice.lang;
    }
    active = utterance;
    const fail = (message: string) => {
      if (active !== utterance) return;
      // Cancel the engine too, in case it is still holding this utterance.
      stop();
      options.onError?.(message, turnId);
    };
    // Engines without voices, or stuck engines, may never fire any event.
    clearWatchdog();
    watchdog = setTimeout(() => fail("speech did not start"), startTimeoutMs);
    utterance.onstart = () => {
      if (active !== utterance) return;
      clearWatchdog();
      watchdog = setTimeout(
        () => fail("speech stopped responding"),
        speakingGraceMs + item.text.length * speakingMsPerCharacter,
      );
      setPlaying(true);
      if (active !== utterance) return;
      if (!reportedStart) {
        reportedStart = true;
        options.onStart?.(turnId);
      }
      if (active === utterance) item.onStarted?.();
    };
    utterance.onend = () => {
      if (active !== utterance) return;
      clearWatchdog();
      active = undefined;
      item.onEnded?.();
      if (pending.length) speakNext();
      else setPlaying(false);
    };

    utterance.onerror = (event) => fail(event.error);
    try {
      synthesis.speak(utterance);
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  }

  function enqueue(
    text: string,
    turnId: string,
    onStarted?: () => void,
    onEnded?: () => void,
  ) {
    if (!text.trim()) return;
    if (currentTurn !== turnId) {
      stop();
      currentTurn = turnId;
    }
    speechChunks(text).forEach((chunk, index, chunks) =>
      pending.push({
        text: chunk,
        onStarted: index ? undefined : onStarted,
        onEnded: index === chunks.length - 1 ? onEnded : undefined,
      }),
    );
    speakNext();
  }

  return {
    play(text, turnId, onStarted, onEnded) {
      stop();
      enqueue(text, turnId, onStarted, onEnded);
    },
    enqueue,
    stop,
    // Only audible playback counts; a queued utterance that never starts
    // must not hold voice detection in its playback mode.
    isPlaying: () => playing,
  };
}
