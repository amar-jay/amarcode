import { speechFrameSamples, speechSampleRate } from "./ten-vad";

export interface VoiceActivityOptions {
  /** Silence after speech that ends a hands-free turn. */
  silenceMs?: number;
  /**
   * Let speech interrupt a reply while it plays. Without echo cancellation
   * the microphone hears the reply itself, so this defaults to whether the
   * microphone reports echo cancellation.
   */
  bargeIn?: boolean;
}

const frameMs = (speechFrameSamples / speechSampleRate) * 1000;
/** Hands-free waits this long after the last speech before ending a turn. */
export const defaultSilenceMs = 800;
/** Longest single voice turn; the Go peer's maxTurnDuration matches it. */
export const maxTurnMs = 120_000;
/** Shown when a turn reaches maxTurnMs while the user is still speaking. */
export const turnLimitMessage = `Amarbot sent the first ${maxTurnMs / 60_000} minutes of this turn and kept listening.`;
export const noSpeechMessage =
  "No speech detected. Hold Talk while you speak, then send.";
export const cannotHearMessage =
  "Amarbot could not hear the microphone. Check that it is connected and not muted, then try again.";
export const silentMicrophoneMessage =
  "The microphone is sending only silence. Check that it is connected and not muted.";
/** A turn needs this much detected speech to be worth transcribing. */
export const minimumSpeechMs = 160;
/** Audio kept before the first and after the last speech in a turn. */
export const speechMarginMs = 300;

/** Probability at which a frame counts as speech. */
export const speechThreshold = 0.5;
/** A started turn keeps going while frames stay above this. */
const sustainThreshold = 0.35;
/** While a reply plays, only confident speech can interrupt it. */
const playbackThreshold = 0.8;
/** Voiced frames needed to open a turn, and the window they must fall in. */
const attackFrames = 5;
const playbackAttackFrames = 12;
const attackSlack = 3;

export const msToSamples = (ms: number) =>
  Math.round((ms / 1000) * speechSampleRate);

/**
 * Turn boundaries from per-frame speech probabilities. Positions are sample
 * offsets in the 16 kHz stream, so callers can cut the turn's audio.
 */
export function createTurnDetector(options: VoiceActivityOptions = {}) {
  const silenceMs = options.silenceMs ?? defaultSilenceMs;
  if (!Number.isFinite(silenceMs) || silenceMs < 200 || silenceMs > 10_000)
    throw new RangeError("Invalid Amarbot voice activity settings");
  const silenceSamples = msToSamples(silenceMs);

  let active = false;
  let recent: { voiced: boolean; at: number }[] = [];
  let onset = 0;
  let lastVoiced = 0;

  return {
    get active() {
      return active;
    },
    /** Where the current or last turn's speech began. */
    get onset() {
      return onset;
    },
    /** End of the last frame that held speech. */
    get lastVoiced() {
      return lastVoiced;
    },
    reset() {
      active = false;
      recent = [];
    },
    /**
     * Observe the frame starting at sample `at`. `playbackActive` raises the
     * bar for opening a turn; `bargeIn` false ignores speech during playback.
     */
    observe(
      probability: number,
      at: number,
      playbackActive = false,
      bargeIn = true,
    ): "started" | "ended" | undefined {
      const end = at + speechFrameSamples;
      if (active) {
        if (probability >= sustainThreshold) lastVoiced = end;
        if (end - lastVoiced < silenceSamples) return;
        active = false;
        recent = [];
        return "ended";
      }
      if (playbackActive && !bargeIn) {
        recent = [];
        return;
      }
      const needed = playbackActive ? playbackAttackFrames : attackFrames;
      const threshold = playbackActive ? playbackThreshold : speechThreshold;
      recent.push({ voiced: probability >= threshold, at });
      if (recent.length > needed + attackSlack) recent.shift();
      const voiced = recent.filter((frame) => frame.voiced);
      if (voiced.length < needed) return;
      active = true;
      onset = voiced[0]!.at;
      lastVoiced = end;
      recent = [];
      return "started";
    },
  };
}

export { frameMs };
