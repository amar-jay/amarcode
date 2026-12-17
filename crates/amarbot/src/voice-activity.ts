export interface VoiceActivityOptions {
  /** Lowest RMS level that can open a turn, in normalized audio samples. */
  minimumRms?: number;
  attackMs?: number;
  silenceMs?: number;
}

const frameMs = 20;
const leadInMs = 160;
/** Hands-free waits this long in silence before ending a turn, so a pause to think does not split it. */
export const defaultSilenceMs = 1_200;
/** Longest single voice turn; the Go peer's maxTurnDuration matches it. */
export const maxTurnMs = 120_000;
/** Shown when a turn reaches maxTurnMs while the user is still speaking. */
export const turnLimitMessage = `Amarbot sent the first ${maxTurnMs / 60_000} minutes of this turn and kept listening.`;
export const noSpeechMessage =
  "No speech detected. Hold Talk while you speak, then send.";
/** A turn needs this much audio at speech level to be worth transcribing. */
export const minimumSpeechMs = 120;

/**
 * Whether a metered turn held speech. `undefined` means the meter could not
 * observe the microphone, so callers must not treat the turn as silent.
 */
export function turnHasSpeech(meter: {
  frames: number;
  voicedMs: number;
}): boolean | undefined {
  if (meter.frames === 0) return undefined;
  return meter.voicedMs >= minimumSpeechMs;
}

export function createVoiceActivityDetector(
  options: VoiceActivityOptions = {},
) {
  const minimumRms = options.minimumRms ?? 0.015;
  const attackMs = options.attackMs ?? 60;
  const silenceMs = options.silenceMs ?? defaultSilenceMs;
  if (
    !Number.isFinite(minimumRms) ||
    minimumRms <= 0 ||
    minimumRms > 1 ||
    !Number.isFinite(attackMs) ||
    attackMs < frameMs ||
    attackMs > leadInMs - frameMs ||
    !Number.isFinite(silenceMs) ||
    silenceMs < leadInMs ||
    silenceMs > 10_000
  ) {
    throw new RangeError("Invalid Amarbot voice activity settings");
  }

  let noise = 0;
  let active = false;
  let pendingMs = 0;
  let calibrationFrames = 0;
  let calibrationSamples: number[] = [];
  return {
    calibrate() {
      calibrationFrames = leadInMs / frameMs;
      calibrationSamples = [];
    },
    reset() {
      active = false;
      pendingMs = 0;
    },
    observe(
      rms: number,
      elapsedMs: number,
      playbackActive: boolean,
      inputAvailable = true,
    ) {
      if (calibrationFrames && !active) {
        if (!inputAvailable || playbackActive) return;
        calibrationSamples.push(rms);
        if (--calibrationFrames === 0) {
          const nonZero = calibrationSamples
            .filter((sample) => sample > 0)
            .sort((a, b) => a - b);
          noise = nonZero[Math.floor(nonZero.length / 3)] ?? 0;
          calibrationSamples = [];
        }
        return;
      }
      // Frames separated by more than the audio buffer cannot confirm one boundary.
      if (elapsedMs > leadInMs) pendingMs = 0;
      const duration = Math.min(frameMs, elapsedMs);
      const opening = Math.max(minimumRms, noise * 2.5);
      const threshold = active
        ? opening * 0.65
        : opening * (playbackActive ? 1.6 : 1);
      const audible = rms >= threshold;
      if (
        !active &&
        !audible &&
        !playbackActive &&
        inputAvailable &&
        rms <= Math.max(minimumRms, noise * 1.5)
      ) {
        noise += (rms - noise) * 0.03;
      }
      pendingMs = audible === active ? 0 : pendingMs + duration;
      if (pendingMs < (active ? silenceMs : attackMs)) return;
      pendingMs = 0;
      active = !active;
      return active ? "started" : "ended";
    },
  };
}

export function createVoiceActivityInput(
  microphone: MediaStreamTrack,
  options: VoiceActivityOptions,
) {
  const detector = createVoiceActivityDetector(options);
  const speechRms = options.minimumRms ?? 0.015;
  const context = new AudioContext();
  try {
    const source = context.createMediaStreamSource(
      new MediaStream([microphone]),
    );
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    const samples = new Float32Array(analyser.fftSize);
    const destination = context.createMediaStreamDestination();
    const input = context.createGain();
    source.connect(input).connect(analyser);
    function connectDelay() {
      const delay = context.createDelay();
      delay.delayTime.value = leadInMs / 1000;
      // Keep the analyser in the rendered path so WebKit pulls its samples.
      analyser.connect(delay).connect(destination);
      return delay;
    }
    let delay = connectDelay();
    let muted = false;
    const outgoing = destination.stream.getAudioTracks()[0];
    if (!outgoing)
      throw new Error("Voice activity input returned no audio track");

    let timer: ReturnType<typeof setInterval> | undefined;
    let generation = 0;
    function stop() {
      generation++;
      clearInterval(timer);
      timer = undefined;
      detector.reset();
    }
    function rms() {
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const sample of samples) sum += sample * sample;
      return Math.sqrt(sum / samples.length);
    }
    return {
      outgoing,
      delayMs: leadInMs,
      /**
       * Measure speech for one push-to-talk turn. The analyser sees live
       * input, ahead of the delay line that feeds the outgoing track.
       */
      meter() {
        const result = { frames: 0, voicedMs: 0 };
        const timer = setInterval(() => {
          if (
            muted ||
            context.state !== "running" ||
            !microphone.enabled ||
            microphone.readyState !== "live"
          )
            return;
          result.frames++;
          if (rms() >= speechRms) result.voicedMs += frameMs;
        }, frameMs);
        return {
          stop() {
            clearInterval(timer);
            return result;
          },
        };
      },
      resume: () => context.resume(),
      setMuted(next: boolean) {
        if (muted === next) return;
        muted = next;
        input.gain.setValueAtTime(muted ? 0 : 1, context.currentTime);
        detector.reset();
        if (muted) {
          // Discard pre-mute audio so a quick unmute cannot send an old tail.
          analyser.disconnect(delay);
          delay.disconnect();
          delay = connectDelay();
        }
      },
      async start(
        onBoundary: (phase: "started" | "ended") => void,
        playbackActive: () => boolean,
      ) {
        stop();
        const attempt = generation;
        await context.resume();
        if (attempt !== generation) return;
        if (context.state !== "running") {
          throw new Error("Start hands-free voice from a user interaction");
        }
        detector.calibrate();
        let lastFrameAt = performance.now();
        timer = setInterval(() => {
          const now = performance.now();
          if (muted) {
            lastFrameAt = now;
            return;
          }
          if (
            context.state !== "running" ||
            microphone.muted ||
            !microphone.enabled ||
            microphone.readyState !== "live"
          ) {
            if (
              detector.observe(0, now - lastFrameAt, false, false) === "ended"
            )
              onBoundary("ended");
            lastFrameAt = now;
            return;
          }
          const boundary = detector.observe(
            rms(),
            now - lastFrameAt,
            playbackActive(),
          );
          lastFrameAt = now;
          if (boundary) onBoundary(boundary);
        }, frameMs);
      },
      stop,
      close() {
        stop();
        outgoing.stop();
        void context.close().catch(() => {});
      },
    };
  } catch (error) {
    void context.close().catch(() => {});
    throw error;
  }
}
