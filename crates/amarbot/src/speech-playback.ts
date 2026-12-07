import type { VoiceConversationOptions } from "./conversation";

export interface SpeechPlaybackOptions {
  voice?: SpeechSynthesisVoice;
  onStart?: (turnId: string) => void;
  onPlayingChange?: (playing: boolean) => void;
  onError?: (message: string, turnId: string) => void;
}

type Playback = Required<NonNullable<VoiceConversationOptions["playback"]>>;

export function createBrowserSpeechPlayback(
  options: SpeechPlaybackOptions = {},
): Playback {
  const synthesis = globalThis.speechSynthesis;
  if (!synthesis || typeof SpeechSynthesisUtterance !== "function") {
    throw new Error("Browser speech playback is unavailable");
  }
  let currentTurn: string | undefined;
  let active: SpeechSynthesisUtterance | undefined;
  const pending: { text: string; onStarted?: () => void }[] = [];
  let reportedStart = false;
  let playing = false;
  let afterCancel: ReturnType<typeof setTimeout> | undefined;

  function setPlaying(next: boolean) {
    if (playing === next) return;
    playing = next;
    options.onPlayingChange?.(next);
  }

  function stop() {
    currentTurn = undefined;
    pending.length = 0;
    reportedStart = false;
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
    utterance.onstart = () => {
      if (active !== utterance) return;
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
      active = undefined;
      if (pending.length) speakNext();
      else setPlaying(false);
    };
    const fail = (message: string) => {
      if (active !== utterance) return;
      active = undefined;
      stop();
      options.onError?.(message, turnId);
    };

    utterance.onerror = (event) => fail(event.error);
    try {
      synthesis.speak(utterance);
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  }

  function enqueue(text: string, turnId: string, onStarted?: () => void) {
    if (!text.trim()) return;
    if (currentTurn !== turnId) {
      stop();
      currentTurn = turnId;
    }
    pending.push({ text, onStarted });
    speakNext();
  }

  return {
    play(text, turnId, onStarted) {
      stop();
      enqueue(text, turnId, onStarted);
    },
    enqueue,
    stop,
    isPlaying: () => active !== undefined,
  };
}
