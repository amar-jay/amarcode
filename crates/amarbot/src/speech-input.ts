import type { SpeechSource } from "./protocol";
import {
  createEchoCanceller,
  type EchoCanceller,
  type EchoCancellerStats,
} from "./echo-canceller";
import {
  createTurnDetector,
  msToSamples,
  speechMarginMs,
  speechThreshold,
  type VoiceActivityOptions,
} from "./speech-turns";
import {
  loadTenVad,
  speechFrameSamples,
  speechSampleRate,
  type SpeechModel,
} from "./ten-vad";

/** What one turn captured. */
export interface SpeechTurnResult {
  /** False when no microphone audio arrived, so the turn cannot be judged. */
  heard: boolean;
  /** Detected speech in the turn. */
  voicedMs: number;
  /** 16 kHz mono audio for the captured turn. */
  audio: Int16Array;
}

export interface SpeechTurn {
  stop(): SpeechTurnResult;
}

/** What the echo canceller knows, while capture has a playback reference. */
export interface EchoStatus {
  /** Echo of what is playing is measured as under control. */
  readonly controlled: boolean;
  /** Barge-in is allowed now: controlled, and playback is referenced. */
  readonly bargeIn: boolean;
  /** Echo has remained uncontrolled long enough to advise lowering mic or speaker volume. */
  readonly echoWarning: boolean;
  readonly delayMs: number | undefined;
  readonly stats: EchoCancellerStats;
}

export interface SpeechInput {
  /** Present once capture has seen a playback reference. */
  readonly echo?: EchoStatus;
  /** The microphone delayed by `delayMs`, for streaming transports. */
  readonly outgoing?: MediaStreamTrack;
  readonly delayMs: number;
  resume(): Promise<void>;
  /** A muted input ignores the microphone and drops audio not yet sent. */
  setMuted(muted: boolean): void;
  /** Report hands-free turn boundaries until `stop`. */
  start(
    onBoundary: (phase: "started" | "ended") => void,
    playbackActive: () => boolean,
  ): Promise<void>;
  stop(): void;
  /**
   * Track a turn's speech and audio. A voice-activity turn begins where the
   * detector heard speech start; a manual turn begins slightly before now.
   */
  beginTurn(source: SpeechSource): SpeechTurn;
  close(): void;
}

export interface SpeechInputOptions extends VoiceActivityOptions {
  /** Provide a delayed microphone track for streaming transports. */
  outgoing?: boolean;
  /** Loads the speech model; defaults to the bundled TEN VAD. */
  model?: () => Promise<SpeechModel>;
  /** The microphone has sent only digital silence for a while. */
  onSilentInput?: () => void;
  /** Fires when sustained uncontrolled echo appears or clears. */
  onEchoWarning?: (active: boolean) => void;
  /**
   * Every captured frame and its speech probability, for diagnostics, with
   * the playback reference for the same frame when one is connected.
   */
  onFrame?: (
    samples: Int16Array,
    probability: number,
    reference?: Int16Array,
    /** Barge-in would be allowed for this frame (see `bargeIn: "auto"`). */
    echoControlled?: boolean,
    /** The delayed playback reference is still carrying audio in this frame. */
    referencePlaying?: boolean,
  ) => void;
  /**
   * Cancel the echo of playback seen on the `audio.reference` input before
   * speech detection and recording. On by default whenever there is a
   * reference; `initialDelayMs` starts from a delay learned earlier.
   */
  echoCancellation?: false | { initialDelayMs?: number };
  /**
   * Capture in this audio context instead of a new one; the caller owns and
   * closes it. `reference` is the node all of Amarbot's playback passes
   * through on its way to the speakers, so capture sees what is playing.
   */
  audio?: { context: AudioContext; reference?: AudioNode };
}

/** Streaming transports send audio this far behind the microphone. */
const outgoingDelayMs = 160;
/** Audio kept while no turn is open, for the start of the next one. */
const idleRetentionMs = 1_000;
/** Digital silence for this long while listening means a dead microphone. */
const silentInputMs = 1_500;

/**
 * The capture worklet, emitted by the bundler as a same-origin file. Loading
 * it from a URL rather than a blob keeps it within `script-src 'self'`.
 */
const captureModule = new URL("./speech-capture-worklet.js", import.meta.url);
/** Each context loads the worklet once; registering it twice would throw. */
const loadedModules = new WeakMap<AudioContext, Promise<void>>();

function loadCaptureModule(context: AudioContext): Promise<void> {
  let loading = loadedModules.get(context);
  if (!loading) {
    loading = context.audioWorklet.addModule(captureModule.href);
    loadedModules.set(context, loading);
    loading.catch(() => loadedModules.delete(context));
  }
  return loading;
}

/** Whether this window can run Amarbot's speech capture. */
export function speechCaptureSupported(): boolean {
  return (
    typeof AudioContext === "function" &&
    typeof AudioWorkletNode === "function" &&
    typeof WebAssembly === "object"
  );
}

/** A 16-bit PCM WAV file, which the transcription service accepts directly. */
export function encodeWav(
  samples: Int16Array,
  sampleRate = speechSampleRate,
): Blob {
  const header = new DataView(new ArrayBuffer(44));
  const text = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index++)
      header.setUint8(offset + index, value.charCodeAt(index));
  };
  const bytes = samples.length * 2;
  text(0, "RIFF");
  header.setUint32(4, 36 + bytes, true);
  text(8, "WAVE");
  text(12, "fmt ");
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true); // PCM
  header.setUint16(22, 1, true); // mono
  header.setUint32(24, sampleRate, true);
  header.setUint32(28, sampleRate * 2, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  text(36, "data");
  header.setUint32(40, bytes, true);
  const body = new Int16Array(samples.length);
  body.set(samples);
  return new Blob([header.buffer, body.buffer], { type: "audio/wav" });
}

type Frame = { at: number; samples: Int16Array; probability: number };
type TurnState = { start: number; open: boolean };

/**
 * Tracks frames and their speech probabilities, and cuts turns from them.
 * Kept apart from Web Audio so turn logic can be tested with plain frames.
 */
export function createSpeechTrack(
  model: Pick<SpeechModel, "probability">,
  options: VoiceActivityOptions &
    Pick<
      SpeechInputOptions,
      "onSilentInput" | "onEchoWarning" | "onFrame" | "echoCancellation"
    > = {},
) {
  const detector = createTurnDetector(options);
  let canceller: EchoCanceller | undefined;
  let lastEchoWarning = false;
  const echoBargeIn = () =>
    canceller !== undefined && canceller.controlled && canceller.referenceRecent;
  const margin = msToSamples(speechMarginMs);
  const frames: Frame[] = [];
  const turns = new Set<TurnState>();
  let position = 0;
  let floor = 0;
  let pendingOnset: number | undefined;
  let silentSamples = 0;
  let reportedSilence = false;
  let listening:
    | {
        onBoundary: (phase: "started" | "ended") => void;
        playbackActive: () => boolean;
        bargeIn: boolean | "auto";
      }
    | undefined;

  function prune() {
    let keepFrom = Math.max(floor, position - msToSamples(idleRetentionMs));
    for (const turn of turns) keepFrom = Math.min(keepFrom, turn.start);
    while (frames.length && frames[0]!.at + speechFrameSamples <= keepFrom)
      frames.shift();
  }

  return {
    get position() {
      return position;
    },
    get echo(): EchoStatus | undefined {
      const current = canceller;
      if (!current) return undefined;
      return {
        controlled: current.controlled,
        bargeIn: echoBargeIn(),
        echoWarning: current.echoWarning,
        delayMs: current.delayMs,
        stats: current.stats,
      };
    },
    push(microphone: Int16Array, reference?: Int16Array) {
      const at = position;
      position += microphone.length;
      if (reference && options.echoCancellation !== false)
        canceller ??= createEchoCanceller({
          frameSize: microphone.length,
          ...(options.echoCancellation?.initialDelayMs !== undefined
            ? { initialDelayMs: options.echoCancellation.initialDelayMs }
            : {}),
        });
      // Speech detection and recordings use the cancelled signal; the
      // dead-microphone check below uses what the microphone sent.
      // An open turn means the user is talking, not echo.
      const userSpeaking = turns.size > 0 || detector.active;
      const samples =
        reference && canceller
          ? canceller.process(microphone, reference, userSpeaking).slice()
          : microphone;
      if (canceller) {
        const warning = canceller.echoWarning;
        if (warning !== lastEchoWarning) {
          lastEchoWarning = warning;
          options.onEchoWarning?.(warning);
        }
      }
      const probability = model.probability(samples);
      frames.push({ at, samples, probability });
      prune();
      options.onFrame?.(
        samples,
        probability,
        reference,
        echoBargeIn(),
        canceller?.referencePlaying ?? false,
      );

      const silent = microphone.every((sample) => sample === 0);
      silentSamples = silent ? silentSamples + samples.length : 0;
      if (!silent) reportedSilence = false;
      if (
        !reportedSilence &&
        silentSamples >= msToSamples(silentInputMs) &&
        (listening || turns.size)
      ) {
        reportedSilence = true;
        options.onSilentInput?.();
      }

      if (!listening) return;
      const boundary = detector.observe(
        probability,
        at,
        listening.playbackActive() || Boolean(canceller?.referencePlaying),
        listening.bargeIn === "auto" ? echoBargeIn() : listening.bargeIn,
      );
      if (boundary === "started") pendingOnset = detector.onset;
      else if (boundary === "ended") pendingOnset = undefined;
      if (boundary) listening.onBoundary(boundary);
    },
    listen(
      onBoundary: (phase: "started" | "ended") => void,
      playbackActive: () => boolean,
      bargeIn: boolean | "auto",
    ) {
      detector.reset();
      pendingOnset = undefined;
      listening = { onBoundary, playbackActive, bargeIn };
    },
    stopListening() {
      listening = undefined;
      pendingOnset = undefined;
      detector.reset();
    },
    /**
     * Reset detection and prevent pre-mute audio from entering future turns,
     * while keeping frames still needed by a turn already being flushed.
     */
    reset() {
      detector.reset();
      pendingOnset = undefined;
      silentSamples = 0;
      floor = position;
      prune();
    },
    beginTurn(source: SpeechSource): SpeechTurn {
      const onset =
        source === "voice_activity" && pendingOnset !== undefined
          ? pendingOnset
          : position;
      if (source === "voice_activity") pendingOnset = undefined;
      const start = Math.max(floor, onset - margin);
      const turn: TurnState = { start, open: true };
      turns.add(turn);
      return {
        stop() {
          if (!turn.open) {
            return { heard: false, voicedMs: 0, audio: new Int16Array(0) };
          }
          turn.open = false;
          const end = position;
          turns.delete(turn);
          let count = 0;
          let voiced = 0;
          let first: number | undefined;
          let last: number | undefined;
          for (const frame of frames) {
            if (frame.at < turn.start || frame.at >= end) continue;
            count++;
            if (frame.probability < speechThreshold) continue;
            voiced++;
            first ??= frame.at;
            last = frame.at + speechFrameSamples;
          }
          const from =
            first === undefined
              ? turn.start
              : Math.max(turn.start, first - margin);
          // A manual release defines the end. Quiet consonants can fall below
          // the detector threshold even when the user is still speaking.
          const to =
            source === "manual" || last === undefined
              ? end
              : Math.min(end, last + margin);
          const audio = new Int16Array(Math.max(0, to - from));
          for (const frame of frames) {
            const begin = Math.max(frame.at, from);
            const finish = Math.min(frame.at + frame.samples.length, to);
            if (begin >= finish) continue;
            audio.set(
              frame.samples.subarray(begin - frame.at, finish - frame.at),
              begin - from,
            );
          }
          prune();
          return {
            heard: count > 0,
            voicedMs: (voiced * speechFrameSamples * 1000) / speechSampleRate,
            audio,
          };
        },
      };
    },
  };
}

export async function createSpeechInput(
  microphone: MediaStreamTrack,
  options: SpeechInputOptions = {},
): Promise<SpeechInput> {
  if (!speechCaptureSupported())
    throw new Error("This window cannot run Amarbot's speech detection.");
  const modelLoading = (options.model ?? loadTenVad)();
  const owned = !options.audio;
  const context = options.audio?.context ?? new AudioContext();
  const reference = options.audio?.reference;
  // Unlock audio while Start voice may still have user activation, without
  // blocking setup if the window policy defers resume until Talk or Hands-free.
  void context.resume().catch(() => {});
  let model: SpeechModel | undefined;
  try {
    const source = context.createMediaStreamSource(
      new MediaStream([microphone]),
    );
    const input = context.createGain();
    source.connect(input);

    await loadCaptureModule(context);
    model = await modelLoading;
    const capture = new AudioWorkletNode(context, "amarbot-speech-capture", {
      numberOfInputs: reference ? 2 : 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      processorOptions: {
        targetRate: model.sampleRate,
        frameSamples: model.frameSamples,
        reference: Boolean(reference),
      },
    });
    // Render the capture node so engines keep pulling microphone samples.
    const sink = context.createGain();
    sink.gain.value = 0;
    input.connect(capture).connect(sink).connect(context.destination);
    reference?.connect(capture, 0, 1);

    let outgoing: MediaStreamTrack | undefined;
    let destination: MediaStreamAudioDestinationNode | undefined;
    let delay: DelayNode | undefined;
    const connectDelay = () => {
      if (!destination) return;
      delay = context.createDelay();
      delay.delayTime.value = outgoingDelayMs / 1000;
      input.connect(delay).connect(destination);
    };
    if (options.outgoing) {
      destination = context.createMediaStreamDestination();
      connectDelay();
      outgoing = destination.stream.getAudioTracks()[0];
      if (!outgoing)
        throw new Error("Voice activity input returned no audio track");
    }

    const loaded = model;
    const track = createSpeechTrack(loaded, options);
    let muted = false;
    const frameSamples = loaded.frameSamples;
    capture.port.onmessage = ({ data }: MessageEvent<ArrayBuffer>) => {
      if (muted) return;
      const samples = new Int16Array(data);
      if (reference)
        track.push(
          samples.subarray(0, frameSamples),
          samples.subarray(frameSamples),
        );
      else track.push(samples);
    };
    const bargeIn = options.bargeIn ?? "auto";

    return {
      get echo() {
        return track.echo;
      },
      outgoing,
      delayMs: outgoingDelayMs,
      resume: () => context.resume(),
      setMuted(next) {
        if (muted === next) return;
        muted = next;
        input.gain.setValueAtTime(muted ? 0 : 1, context.currentTime);
        track.reset();
        if (muted && delay) {
          // Drop delayed audio so a quick unmute cannot send an old tail.
          input.disconnect(delay);
          delay.disconnect();
          connectDelay();
        }
      },
      async start(onBoundary, playbackActive) {
        track.stopListening();
        await context.resume();
        if (context.state !== "running")
          throw new Error("Start hands-free voice from a user interaction");
        track.listen(onBoundary, playbackActive, bargeIn);
      },
      stop: () => track.stopListening(),
      beginTurn: (source) => track.beginTurn(source),
      close() {
        track.stopListening();
        capture.port.onmessage = null;
        try {
          reference?.disconnect(capture);
        } catch {
          // Already disconnected.
        }
        capture.disconnect();
        source.disconnect();
        input.disconnect();
        sink.disconnect();
        outgoing?.stop();
        loaded.close();
        if (owned) void context.close().catch(() => {});
      },
    };
  } catch (error) {
    void modelLoading.then((loaded) => loaded.close()).catch(() => {});
    if (owned) void context.close().catch(() => {});
    throw error;
  }
}
