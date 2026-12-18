import type { VoiceAction } from "./protocol";

export interface HoldPlayback {
  play(text: string, turnId: string, onStarted?: () => void): void;
  enqueue?(text: string, turnId: string, onStarted?: () => void): void;
  stop(): void;
  isPlaying?(): boolean;
}

type Item = {
  text: string;
  id: string;
  onStarted?: () => void;
  started: boolean;
};

export interface SpeechHold {
  /** Speak now, or hold while `holding()` is true or the reply is paused. */
  say(text: string, turnId: string, onStarted?: () => void): void;
  /** Speak the foreground turn's own words now; only barge-in holds them. */
  speak(text: string, turnId: string, onStarted?: () => void): void;
  /**
   * Barge-in: stop the voice but keep the sentence that was cut and those
   * still to come, so the reply can resume once the user's speech is known.
   */
  suspend(): void;
  /** Speak held sentences unless still holding. */
  flush(): void;
  /** Apply what interrupting speech asked for. Returns true if it silenced replies. */
  apply(action: VoiceAction | undefined): boolean;
  /** Drop spoken and held sentences. */
  clear(): void;
  /** Sentences are held or a reply is paused. */
  pending(): boolean;
}

/**
 * Spoken replies shared by every turn of a conversation. Rather than
 * discarding a reply when the user starts talking, it is held until their
 * speech is understood: a cough, "mm-hmm", or a new question resumes it from
 * the cut sentence; "wait" keeps it paused until "go on", and a new request
 * after "wait" drops it; "stop talking" drops it.
 */
export function createSpeechHold(
  playback: HoldPlayback | undefined,
  holding: () => boolean,
): SpeechHold {
  /** Sentences handed to playback that may not have finished. */
  let ledger: Item[] = [];
  let held: Item[] = [];
  let paused = false;
  /** Without start reports, what was already said is unknown: nothing resumes. */
  let reportsStarts = false;

  function play(item: Item) {
    if (!playback) return;
    const started = () => {
      reportsStarts = true;
      // Playback is sequential: earlier sentences have finished.
      const index = ledger.indexOf(item);
      if (index >= 0) {
        ledger = ledger.slice(index);
        item.started = true;
      }
      item.onStarted?.();
    };
    if (playback.enqueue) {
      ledger.push(item);
      playback.enqueue(item.text, item.id, started);
    } else {
      ledger = [item];
      playback.play(item.text, item.id, started);
    }
  }

  function flush() {
    if (paused || holding()) return;
    const items = held;
    held = [];
    for (const item of items) play(item);
  }

  function clear() {
    paused = false;
    held = [];
    ledger = [];
    playback?.stop();
  }

  return {
    say(text, id, onStarted) {
      const item = { text, id, onStarted, started: false };
      if (paused || holding()) held.push(item);
      else play(item);
    },
    speak(text, id, onStarted) {
      play({ text, id, onStarted, started: false });
    },
    suspend() {
      if (reportsStarts && ledger.length) {
        const playing = playback?.isPlaying?.() ?? false;
        let from = 0;
        for (let index = ledger.length - 1; index >= 0; index--) {
          if (ledger[index]!.started) {
            // A sentence that already finished is not repeated.
            from = playing ? index : index + 1;
            break;
          }
        }
        const unfinished = ledger
          .slice(from)
          .map(({ text, id, onStarted }) => ({
            text,
            id,
            onStarted,
            started: false,
          }));
        held = [...unfinished, ...held];
      }
      ledger = [];
      playback?.stop();
    },
    flush,
    apply(action) {
      switch (action) {
        case "pause":
          paused = true;
          return false;
        case "stop_speaking":
        case "stop_work":
        case "replace":
          clear();
          return true;
        case "resume":
          paused = false;
          flush();
          return false;
        case "status":
          // Amarbot answers first; the turn's end flushes what was cut,
          // and a paused reply stays paused.
          return false;
        case "prompt":
          // After "wait", a new request means the user moved on.
          if (!paused) break;
          clear();
          return true;
        default:
          // "Mm-hmm" leaves a paused reply paused.
          if (paused && action) return false;
      }
      // A cough, "mm-hmm", a new question, or an older daemon resumes
      // a reply cut by barge-in.
      paused = false;
      flush();
      return false;
    },
    clear,
    pending: () => paused || held.length > 0,
  };
}
