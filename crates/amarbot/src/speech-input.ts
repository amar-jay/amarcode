import type { SpeechSource } from "./protocol";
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
  /** 16 kHz mono audio from shortly before the first speech to shortly after the last. */
  audio: Int16Array;
}

export interface SpeechTurn {
  stop(): SpeechTurnResult;
}

export interface SpeechInput {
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
}

/** Streaming transports send audio this far behind the microphone. */
const outgoingDelayMs = 160;
/** Audio kept while no turn is open, for the start of the next one. */
const idleRetentionMs = 1_000;
/** Digital silence for this long while listening means a dead microphone. */
const silentInputMs = 1_500;

const captureProcessor = `
class AmarbotSpeechCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const { targetRate, frameSamples } = options.processorOptions;
    this.ratio = sampleRate / targetRate;
    this.frameSamples = frameSamples;
    this.pending = new Float32Array(0);
    this.position = 0;
    this.frame = new Int16Array(frameSamples);
    this.filled = 0;
  }
  process(inputs) {
    const channels = inputs[0];
    if (!channels || channels.length === 0) return true;
    const length = channels[0].length;
    const offset = this.pending.length;
    const mixed = new Float32Array(offset + length);
    mixed.set(this.pending);
    for (const data of channels)
      for (let i = 0; i < length; i++) mixed[offset + i] += data[i] / channels.length;
    const ratio = this.ratio;
    let position = this.position;
    // Average each output sample's span of input: a box filter that keeps
    // speech intelligible without aliasing from the downsampling.
    while (position + ratio <= mixed.length) {
      const from = Math.floor(position);
      const to = Math.max(from + 1, Math.floor(position + ratio));
      let sum = 0;
      for (let i = from; i < to; i++) sum += mixed[i];
      const value = Math.max(-1, Math.min(1, sum / (to - from)));
      this.frame[this.filled++] = value < 0 ? value * 32768 : value * 32767;
      if (this.filled === this.frameSamples) {
        this.port.postMessage(this.frame.buffer, [this.frame.buffer]);
        this.frame = new Int16Array(this.frameSamples);
        this.filled = 0;
      }
      position += ratio;
    }
    const consumed = Math.floor(position);
    this.pending = mixed.slice(consumed);
    this.position = position - consumed;
    return true;
  }
}
registerProcessor("amarbot-speech-capture", AmarbotSpeechCapture);
`;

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
  options: VoiceActivityOptions & { onSilentInput?: () => void } = {},
) {
  const detector = createTurnDetector(options);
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
        bargeIn: boolean;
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
    push(samples: Int16Array) {
      const at = position;
      position += samples.length;
      const probability = model.probability(samples);
      frames.push({ at, samples, probability });
      prune();

      const silent = samples.every((sample) => sample === 0);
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
        listening.playbackActive(),
        listening.bargeIn,
      );
      if (boundary === "started") pendingOnset = detector.onset;
      else if (boundary === "ended") pendingOnset = undefined;
      if (boundary) listening.onBoundary(boundary);
    },
    listen(
      onBoundary: (phase: "started" | "ended") => void,
      playbackActive: () => boolean,
      bargeIn: boolean,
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
          const to = last === undefined ? end : Math.min(end, last + margin);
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
  const context = new AudioContext();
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

    const moduleUrl = URL.createObjectURL(
      new Blob([captureProcessor], { type: "text/javascript" }),
    );
    try {
      await context.audioWorklet.addModule(moduleUrl);
    } finally {
      URL.revokeObjectURL(moduleUrl);
    }
    model = await modelLoading;
    const capture = new AudioWorkletNode(context, "amarbot-speech-capture", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      processorOptions: {
        targetRate: model.sampleRate,
        frameSamples: model.frameSamples,
      },
    });
    // Render the capture node so engines keep pulling microphone samples.
    const sink = context.createGain();
    sink.gain.value = 0;
    input.connect(capture).connect(sink).connect(context.destination);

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
    capture.port.onmessage = ({ data }: MessageEvent<ArrayBuffer>) => {
      if (!muted) track.push(new Int16Array(data));
    };
    const bargeIn =
      options.bargeIn ?? microphone.getSettings?.().echoCancellation === true;

    return {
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
        capture.disconnect();
        outgoing?.stop();
        loaded.close();
        void context.close().catch(() => {});
      },
    };
  } catch (error) {
    void modelLoading.then((loaded) => loaded.close()).catch(() => {});
    void context.close().catch(() => {});
    throw error;
  }
}
