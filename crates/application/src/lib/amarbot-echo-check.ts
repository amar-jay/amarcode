import {
  createBrowserSpeechPlayback,
  createStreamingSpeechPlayback,
  createVoiceAudio,
  runEchoPass,
  type EchoCheckPlayback,
  type EchoPassResult,
  type VoiceAudio,
} from "@amarcode/amarbot";
import { isTauri } from "@tauri-apps/api/core";

/**
 * The voice panel's streaming speech endpoint. Kept in step with
 * `SPEECH_ENDPOINT` in `amarbot-voice-panel.tsx`.
 */
const SPEECH_ENDPOINT = "https://free.amarcode.amarjay.com/v1/audio/speech";
// About nine seconds: the echo canceller needs a few to decide.
const PHRASE =
  "This is Amarbot checking for echo. Please stay quiet until the check finishes. " +
  "I am reading a few more sentences so the echo canceller has time to learn " +
  "how your speakers and your room sound.";

export type EchoEngine = "streamed" | "local";

export interface EchoCheckResult {
  engine: EchoEngine;
  label: string;
  /** Plays through Amarbot's shared audio, so capture has a reference. */
  referenced: boolean;
  /** Echo cancellation on, then off. A pass that failed is missing. */
  passes: EchoPassResult[];
  error?: string;
}

export interface EchoCheckReport {
  at: string;
  userAgent: string;
  desktop: boolean;
  results: EchoCheckResult[];
}

type Engine = {
  engine: EchoEngine;
  label: string;
  referenced: boolean;
  playback: EchoCheckPlayback;
  close(): void;
  /** Set by the engine's error callback; fails the pass under way. */
  failed?: (message: string) => void;
};

/**
 * Create the engines the voice panel speaks with. Call this directly from a
 * click, before any await, so their audio can start without another gesture.
 */
function createEngines(audio: VoiceAudio | undefined): Engine[] {
  const engines: Engine[] = [];
  if (audio) {
    const speech = createStreamingSpeechPlayback({
      audioContext: audio.context,
      output: audio.output,
      endpoint: SPEECH_ENDPOINT,
      onError: (text) => engine.failed?.(text),
    });
    const engine: Engine = {
      engine: "streamed",
      label: "Streamed speech (Amarcode gateway)",
      referenced: true,
      playback: speech,
      close: () => speech.close(),
    };
    engines.push(engine);
  }

  const hasBrowserSpeech =
    globalThis.speechSynthesis && typeof SpeechSynthesisUtterance === "function";
  if (hasBrowserSpeech) {
    const speech = createBrowserSpeechPlayback({
      onError: (text) => engine.failed?.(text),
    });
    const engine: Engine = {
      engine: "local",
      label: "Browser speech synthesis",
      referenced: false,
      playback: speech,
      close: () => speech.stop(),
    };
    engines.push(engine);
  }
  return engines;
}

function message(error: unknown): string {
  if (error instanceof DOMException && error.name === "NotAllowedError")
    return "Microphone access was denied.";
  return error instanceof Error ? error.message : String(error);
}

/**
 * Play a phrase through each speech engine while recording the microphone,
 * with echo cancellation requested on and then off. Uses the voice panel's
 * microphone settings otherwise. Must start from a user gesture.
 */
export async function runEchoCheck(options: {
  signal: AbortSignal;
  onProgress?: (text: string) => void;
}): Promise<EchoCheckReport> {
  const { signal } = options;
  // The voice panel's audio path: one context for capture and playback.
  const audio =
    typeof AudioContext === "function" ? createVoiceAudio() : undefined;
  const engines = createEngines(audio);
  const results: EchoCheckResult[] = [];
  try {
    if (!navigator.mediaDevices?.getUserMedia)
      throw new Error("This window cannot access a microphone.");
    for (const engine of engines) {
      const result: EchoCheckResult = {
        engine: engine.engine,
        label: engine.label,
        referenced: engine.referenced,
        passes: [],
      };
      results.push(result);
      for (const echoCancellation of [true, false]) {
        signal.throwIfAborted();
        options.onProgress?.(
          `${engine.label}, echo cancellation ${echoCancellation ? "on" : "off"}…`,
        );
        const pass = new AbortController();
        const abort = () => pass.abort(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        engine.failed = (text) => pass.abort(new Error(text));
        let stream: MediaStream | undefined;
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: {
              echoCancellation,
              noiseSuppression: true,
              autoGainControl: false,
            },
          });
          const microphone = stream.getAudioTracks()[0];
          if (!microphone)
            throw new Error("The microphone provided no audio track.");
          result.passes.push(
            await runEchoPass({
              microphone,
              audio: audio?.capture,
              playback: engine.playback,
              text: PHRASE,
              requestedEchoCancellation: echoCancellation,
              signal: pass.signal,
            }),
          );
        } catch (error) {
          if (signal.aborted) throw signal.reason;
          result.error = message(error);
          break;
        } finally {
          engine.failed = undefined;
          signal.removeEventListener("abort", abort);
          stream?.getTracks().forEach((track) => track.stop());
        }
      }
    }
  } finally {
    engines.forEach((engine) => engine.close());
    audio?.close();
  }
  return {
    at: new Date().toISOString(),
    userAgent: navigator.userAgent,
    desktop: isTauri(),
    results,
  };
}

// Judgement thresholds for the summary. Rough, chosen for readability:
// 3 dB is about the smallest level change worth calling echo, and 100 ms
// of detected speech is a few frames, short of the 160 ms a turn needs.
const noEchoDb = 3;
const voicedLimitMs = 100;
// Below this, the canceller had nothing to remove: with no echo it still
// trims a few dB of background noise during playback.
const quietReductionDb = 6;

/** Plain-language findings for one engine's passes. */
export function describeEchoResult(result: EchoCheckResult): string[] {
  // "On" and "off" are the browser's own echo cancellation. Amarbot's
  // canceller runs in both passes whenever the engine is referenced.
  const on = result.passes.find((pass) => pass.requestedEchoCancellation);
  const off = result.passes.find((pass) => !pass.requestedEchoCancellation);
  if (!on)
    return [`The check could not run: ${result.error ?? "no measurement."}`];
  if (on.playbackMs === 0)
    return ["Playback did not start, so nothing was measured."];

  const lines: string[] = [];
  if (!result.referenced)
    lines.push(
      "This engine plays outside Amarbot's audio path, so Amarbot's echo canceller has no copy of what it says.",
    );
  else if (on.referenceDb === undefined || on.referenceDb <= -100)
    lines.push(
      "Capture received no copy of the playback: Amarbot's shared audio path is not working here.",
    );
  if (on.reportedEchoCancellation === false)
    lines.push("This window did not apply its echo cancellation when asked.");

  // Nothing reached the microphone: nothing heard, nothing to remove.
  const silent = (pass: EchoPassResult) =>
    pass.playbackMs > 0 &&
    pass.echoAboveNoiseDb < noEchoDb &&
    pass.falseTurns.normal === 0 &&
    (pass.cancellation?.reductionDb ?? 0) < quietReductionDb;
  if (off && silent(off)) {
    lines.push(
      "No echo reached the microphone. Headphones or a low volume would explain it; run the check on speakers.",
    );
  } else if (on.falseTurns.normal === 0 && on.voicedPlaybackMs < voicedLimitMs) {
    lines.push("After cancellation, the speech detector did not hear the playback.");
  } else if (on.falseTurns.playback === 0) {
    lines.push(
      "After cancellation, some echo got through. It would start a hands-free turn at normal sensitivity, but not with the stricter thresholds used while a reply plays.",
    );
  } else {
    lines.push("After cancellation, the echo still starts hands-free turns.");
  }

  const cancellation = on.cancellation;
  if (cancellation) {
    const delay =
      cancellation.delayMs === undefined
        ? "did not find the echo delay"
        : `${cancellation.delayMeasured ? "measured" : "assumed"} a ${Math.round(cancellation.delayMs)} ms echo delay`;
    lines.push(
      `Amarbot's echo canceller ${delay} and removed ${cancellation.reductionDb.toFixed(1)} dB of echo.`,
    );
    lines.push(
      cancellation.controlled
        ? "It judged the echo under control, so you can talk over replies from this engine."
        : "It did not get the echo under control, so speech is ignored while this engine plays.",
    );
  }
  // What hands-free listening does by default.
  const turns = on.falseTurns.auto;
  lines.push(
    turns === 0
      ? "With Amarbot's barge-in rules, the echo started no turns."
      : `With Amarbot's barge-in rules, the echo still started ${turns === 1 ? "a turn" : `${turns} turns`}.`,
  );

  if (off) {
    if (off.reportedEchoCancellation === true)
      lines.push(
        "This window kept its echo cancellation on when asked to turn it off, so the second pass is not a true comparison.",
      );
    else if (off.playbackMs > 0)
      lines.push(
        `The browser's echo cancellation lowered the level during playback by ${(off.playbackDb - on.playbackDb).toFixed(1)} dB.`,
      );
  } else if (result.error) {
    lines.push(
      `The pass without the browser's echo cancellation failed: ${result.error}`,
    );
  }
  return lines;
}
