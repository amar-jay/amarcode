import {
  createSpeechInput,
  type SpeechInput,
  type SpeechInputOptions,
} from "./speech-input";
import { createTurnDetector, speechThreshold } from "./speech-turns";
import { speechFrameSamples, speechSampleRate } from "./ten-vad";

/**
 * Echo check: play a phrase through a speech engine while recording the
 * microphone, and measure how much of the playback the speech detector
 * hears. Run it once with echo cancellation on and once off to see what
 * the platform's echo cancellation removes. Measurement only; nothing here
 * changes how voice turns behave.
 */

/** One captured 16 ms frame and whether playback was audible during it. */
export interface EchoFrame {
  samples: Int16Array;
  probability: number;
  playing: boolean;
  /** What capture saw Amarbot playing in this frame, when connected. */
  reference?: Int16Array;
  /** Barge-in was allowed for this frame by the echo canceller. */
  echoControlled?: boolean;
  /** The delayed playback reference was still carrying audio in this frame. */
  referencePlaying?: boolean;
}

export interface EchoAnalysis {
  /** Level of the quiet lead-in before playback, in dBFS. */
  noiseDb: number;
  /** Level while playback was audible, in dBFS. */
  playbackDb: number;
  /**
   * Level of the playback reference capture received while playback was
   * audible, in dBFS. Absent without a reference; −120 means it never
   * arrived, so the shared audio path is not wired up.
   */
  referenceDb?: number;
  /** How far the playback rose above the quiet lead-in. Near 0 means no echo. */
  echoAboveNoiseDb: number;
  /** How long playback was audible. 0 means it never started. */
  playbackMs: number;
  /** Playback frames the speech detector scored as speech. */
  voicedPlaybackMs: number;
  /** Highest speech probability during playback. */
  maxProbability: number;
  /**
   * Turns the echo alone would have started in hands-free listening:
   * `auto` with barge-in allowed only while the echo canceller has echo
   * under control (the default), `bargeInOff` with speech always ignored
   * during playback, `playback` with barge-in always allowed at the stricter
   * thresholds used while a reply plays, `normal` with the thresholds used
   * when nothing plays. All are judged on the cancelled signal.
   */
  falseTurns: {
    auto: number;
    bargeInOff: number;
    playback: number;
    normal: number;
  };
}

/** What Amarbot's echo canceller reported at the end of a pass. */
export interface EchoCancellation {
  controlled: boolean;
  delayMs?: number;
  delayMeasured: boolean;
  reductionDb: number;
  residualAboveNoiseDb: number;
}

export interface EchoPassResult extends EchoAnalysis {
  /** Present when capture had a playback reference to cancel against. */
  cancellation?: EchoCancellation;
  /** The echo cancellation this pass asked the browser for. */
  requestedEchoCancellation: boolean;
  /** What the microphone track reports it applied, when it says. */
  reportedEchoCancellation?: boolean;
}

/** Playback as the voice panel's speech engines provide it. */
export interface EchoCheckPlayback {
  play(
    text: string,
    turnId: string,
    onStarted?: () => void,
    onEnded?: () => void,
  ): void;
  stop(): void;
  isPlaying(): boolean;
}

const frameMs = (speechFrameSamples / speechSampleRate) * 1000;

function levelDb(
  frames: EchoFrame[],
  pick: (frame: EchoFrame) => Int16Array | undefined = (frame) => frame.samples,
): number {
  let sum = 0;
  let count = 0;
  for (const frame of frames) {
    const samples = pick(frame);
    if (!samples) continue;
    for (const sample of samples) sum += sample * sample;
    count += samples.length;
  }
  if (!count || !sum) return -120;
  return Math.max(-120, 10 * Math.log10(sum / count / (32768 * 32768)));
}

/** Measure echo in frames recorded around one playback. */
export function analyzeEchoFrames(frames: EchoFrame[]): EchoAnalysis {
  const first = frames.findIndex((frame) => frame.playing);
  const lead = first < 0 ? frames : frames.slice(0, first);
  const playing = frames.filter((frame) => frame.playing);
  const noiseDb = levelDb(lead);
  const playbackDb = playing.length ? levelDb(playing) : noiseDb;

  // Replay the hands-free detector over everything from playback onwards,
  // including the tail, where echo and reverb can still open a turn.
  const falseTurns = { auto: 0, bargeInOff: 0, playback: 0, normal: 0 };
  if (first >= 0) {
    const automatic = createTurnDetector();
    const ignoring = createTurnDetector();
    const strict = createTurnDetector();
    const normal = createTurnDetector();
    frames.slice(first).forEach((frame, index) => {
      const at = index * speechFrameSamples;
      const active = frame.playing || Boolean(frame.referencePlaying);
      if (
        automatic.observe(
          frame.probability,
          at,
          active,
          frame.echoControlled ?? false,
        ) === "started"
      )
        falseTurns.auto++;
      if (ignoring.observe(frame.probability, at, active, false) === "started")
        falseTurns.bargeInOff++;
      if (strict.observe(frame.probability, at, active) === "started")
        falseTurns.playback++;
      if (normal.observe(frame.probability, at, false) === "started")
        falseTurns.normal++;
    });
  }

  const referenced = playing.some((frame) => frame.reference);
  return {
    noiseDb,
    playbackDb,
    ...(referenced
      ? { referenceDb: levelDb(playing, (frame) => frame.reference) }
      : {}),
    echoAboveNoiseDb: playing.length ? playbackDb - noiseDb : 0,
    playbackMs: playing.length * frameMs,
    voicedPlaybackMs:
      playing.filter((frame) => frame.probability >= speechThreshold).length *
      frameMs,
    maxProbability: playing.reduce(
      (max, frame) => Math.max(max, frame.probability),
      0,
    ),
    falseTurns,
  };
}

const wait = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(done, ms);
    function done() {
      signal?.removeEventListener("abort", abort);
      resolve();
    }
    function abort() {
      clearTimeout(timer);
      reject(signal?.reason);
    }
    signal?.addEventListener("abort", abort, { once: true });
  });

/**
 * Record the microphone through Amarbot's speech capture while `playback`
 * speaks `text`: a quiet lead-in for the noise floor, the playback, then a
 * tail for reverb. The caller owns the track and its constraints.
 */
export async function runEchoPass(options: {
  microphone: MediaStreamTrack;
  playback: EchoCheckPlayback;
  text: string;
  requestedEchoCancellation: boolean;
  signal?: AbortSignal;
  quietMs?: number;
  tailMs?: number;
  /** Give up on playback that has not ended by then. */
  maxPlaybackMs?: number;
  /** Capture in a shared context with a playback reference. */
  audio?: SpeechInputOptions["audio"];
  /** Creates the speech input; tests replace the Web Audio capture. */
  speechInput?: (
    microphone: MediaStreamTrack,
    options: SpeechInputOptions,
  ) => Promise<SpeechInput>;
}): Promise<EchoPassResult> {
  const { microphone, playback, signal } = options;
  signal?.throwIfAborted();
  const frames: EchoFrame[] = [];
  let cancellation: EchoCancellation | undefined;
  const input = await (options.speechInput ?? createSpeechInput)(microphone, {
    audio: options.audio,
    onFrame(samples, probability, reference, echoControlled, referencePlaying) {
      frames.push({
        samples,
        probability,
        playing: playback.isPlaying(),
        ...(reference ? { reference, echoControlled, referencePlaying } : {}),
      });
    },
  });
  try {
    await input.resume();
    await wait(options.quietMs ?? 1_500, signal);
    if (!frames.length)
      throw new Error("The microphone sent no audio. Check that it is connected.");

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(finish, options.maxPlaybackMs ?? 20_000);
      function finish() {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        resolve();
      }
      function abort() {
        clearTimeout(timer);
        playback.stop();
        reject(signal?.reason);
      }
      signal?.addEventListener("abort", abort, { once: true });
      playback.play(options.text, `echo-check-${crypto.randomUUID()}`, undefined, finish);
    });
    await wait(options.tailMs ?? 1_000, signal);
    const echo = input.echo;
    if (echo)
      cancellation = {
        controlled: echo.controlled,
        ...(echo.delayMs !== undefined ? { delayMs: echo.delayMs } : {}),
        delayMeasured: echo.stats.delayMeasured,
        reductionDb: echo.stats.reductionDb,
        residualAboveNoiseDb: echo.stats.residualAboveNoiseDb,
      };
  } finally {
    playback.stop();
    input.close();
  }
  const reported = microphone.getSettings?.().echoCancellation;
  return {
    ...analyzeEchoFrames(frames),
    ...(cancellation ? { cancellation } : {}),
    requestedEchoCancellation: options.requestedEchoCancellation,
    ...(typeof reported === "boolean"
      ? { reportedEchoCancellation: reported }
      : {}),
  };
}
