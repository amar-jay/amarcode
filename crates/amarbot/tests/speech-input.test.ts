import { beforeAll, expect, test } from "bun:test";
import { createSpeechTrack, encodeWav } from "../src/speech-input";
import {
  createTurnDetector,
  minimumSpeechMs,
  msToSamples,
} from "../src/speech-turns";
import {
  loadTenVad,
  speechFrameSamples,
  type SpeechModel,
} from "../src/ten-vad";

// The real TEN VAD model on synthesized speech, silence, and noise.
let model: SpeechModel;
let speech: Int16Array;

beforeAll(async () => {
  model = await loadTenVad();
  const bytes = await Bun.file(
    new URL("./fixtures/speech.s16le", import.meta.url),
  ).arrayBuffer();
  speech = new Int16Array(bytes);
});

const silence = (ms: number) => new Int16Array(msToSamples(ms));

function noise(ms: number, amplitude: number, seed = 7) {
  const samples = new Int16Array(msToSamples(ms));
  let state = seed;
  for (let index = 0; index < samples.length; index++) {
    state = (state * 1_103_515_245 + 12_345) & 0x7fffffff;
    samples[index] = ((state / 0x7fffffff) * 2 - 1) * amplitude * 32767;
  }
  return samples;
}

function tone(ms: number, frequency = 440) {
  const samples = new Int16Array(msToSamples(ms));
  for (let index = 0; index < samples.length; index++)
    samples[index] =
      Math.sin((2 * Math.PI * frequency * index) / 16_000) * 8000;
  return samples;
}

function concat(...parts: Int16Array[]) {
  const result = new Int16Array(
    parts.reduce((sum, part) => sum + part.length, 0),
  );
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

/** Feed audio to a fresh track in 16 ms frames, listening hands-free. */
function listenTo(audio: Int16Array, playbackActive = false, bargeIn = true) {
  const track = createSpeechTrack(model);
  const boundaries: { phase: string; at: number }[] = [];
  let turn: ReturnType<typeof track.beginTurn> | undefined;
  const turns: ReturnType<ReturnType<typeof track.beginTurn>["stop"]>[] = [];
  track.listen(
    (phase) => {
      boundaries.push({ phase, at: track.position });
      if (phase === "started") turn = track.beginTurn("voice_activity");
      else if (turn) {
        turns.push(turn.stop());
        turn = undefined;
      }
    },
    () => playbackActive,
    bargeIn,
  );
  for (
    let at = 0;
    at + speechFrameSamples <= audio.length;
    at += speechFrameSamples
  )
    track.push(audio.slice(at, at + speechFrameSamples));
  return { boundaries, turns, track };
}

test("TEN VAD scores speech high and silence, noise, and tones low", () => {
  const score = (audio: Int16Array) => {
    const fresh = createSpeechTrack(model);
    let voiced = 0;
    let frames = 0;
    for (
      let at = 0;
      at + speechFrameSamples <= audio.length;
      at += speechFrameSamples
    ) {
      if (model.probability(audio.slice(at, at + speechFrameSamples)) >= 0.5)
        voiced++;
      frames++;
    }
    void fresh;
    return voiced / frames;
  };
  expect(score(speech)).toBeGreaterThan(0.6);
  expect(score(silence(2000))).toBe(0);
  expect(score(noise(2000, 0.05))).toBeLessThan(0.05);
  expect(score(tone(2000))).toBeLessThan(0.05);
});

test("silence, noise, and tones never open a hands-free turn", () => {
  for (const audio of [
    silence(3000),
    noise(3000, 0.05),
    noise(3000, 0.3, 3),
    tone(3000),
  ])
    expect(listenTo(audio).boundaries).toEqual([]);
});

test("speech opens a turn that ends after the silence window", () => {
  const { boundaries, turns } = listenTo(
    concat(silence(500), speech, silence(1500)),
  );
  expect(boundaries.map((boundary) => boundary.phase)).toEqual([
    "started",
    "ended",
  ]);
  const speechEnd = msToSamples(500) + speech.length;
  const endedAt = boundaries[1]!.at;
  // Ends roughly 800 ms after the speech, not 1.2 s or more.
  expect(endedAt - speechEnd).toBeGreaterThan(msToSamples(600));
  expect(endedAt - speechEnd).toBeLessThan(msToSamples(1000));

  const [turn] = turns;
  expect(turn!.heard).toBe(true);
  expect(turn!.voicedMs).toBeGreaterThan(1000);
  // The uploaded audio is the speech plus short margins, not the trailing silence.
  expect(turn!.audio.length).toBeLessThan(speech.length + msToSamples(800));
  expect(turn!.audio.length).toBeGreaterThan(speech.length - msToSamples(300));
});

test("the turn keeps the start of speech the detector confirmed late", () => {
  const { turns } = listenTo(concat(silence(500), speech, silence(1500)));
  const audio = turns[0]!.audio;
  // The opening margin is near-silent and the speech begins inside the turn.
  const head = audio.subarray(0, msToSamples(100));
  expect(Math.max(...head.map(Math.abs))).toBeLessThan(500);
  expect(Math.max(...audio.map(Math.abs))).toBeGreaterThan(5000);
});

test("a push-to-talk turn over silence is heard but has no speech", () => {
  const track = createSpeechTrack(model);
  const turn = track.beginTurn("manual");
  for (let index = 0; index < 60; index++) track.push(silence(16));
  const result = turn.stop();
  expect(result.heard).toBe(true);
  expect(result.voicedMs).toBeLessThan(minimumSpeechMs);
});

test("a push-to-talk turn trims leading silence and preserves quiet audio before release", () => {
  const track = createSpeechTrack(model);
  const turn = track.beginTurn("manual");
  const tail = silence(1500);
  tail.fill(1);
  const audio = concat(silence(1500), speech, tail);
  for (
    let at = 0;
    at + speechFrameSamples <= audio.length;
    at += speechFrameSamples
  )
    track.push(audio.slice(at, at + speechFrameSamples));
  const result = turn.stop();
  expect(result.voicedMs).toBeGreaterThan(1000);
  expect(result.audio.length).toBeLessThan(audio.length - msToSamples(500));
  expect(result.audio.at(-1)).toBe(1);
});

test("a turn that received no audio cannot be judged", () => {
  const track = createSpeechTrack(model);
  expect(track.beginTurn("manual").stop()).toMatchObject({
    heard: false,
    voicedMs: 0,
  });
});

test("speech during playback is ignored without barge-in", () => {
  const audio = concat(silence(300), speech, silence(1500));
  expect(listenTo(audio, true, false).boundaries).toEqual([]);
  expect(listenTo(audio, true, true).boundaries.map((b) => b.phase)).toEqual([
    "started",
    "ended",
  ]);
});

test("reports a microphone sending only digital silence", () => {
  let reports = 0;
  const track = createSpeechTrack(model, { onSilentInput: () => reports++ });
  track.listen(
    () => {},
    () => false,
    true,
  );
  for (let index = 0; index < 200; index++) track.push(silence(16));
  expect(reports).toBe(1);
  track.push(noise(16, 0.01));
  for (let index = 0; index < 200; index++) track.push(silence(16));
  expect(reports).toBe(2);
});

test("the detector rejects invalid settings", () => {
  expect(() => createTurnDetector({ silenceMs: 50 })).toThrow(RangeError);
  expect(() => createTurnDetector({ silenceMs: Number.NaN })).toThrow(
    RangeError,
  );
});

test("encodes 16 kHz mono WAV", async () => {
  const wav = encodeWav(new Int16Array([0, 1000, -1000]));
  expect(wav.type).toBe("audio/wav");
  const bytes = new DataView(await wav.arrayBuffer());
  expect(bytes.byteLength).toBe(44 + 6);
  expect(bytes.getUint32(24, true)).toBe(16_000);
  expect(bytes.getUint16(22, true)).toBe(1);
  expect(bytes.getInt16(46, true)).toBe(1000);
});

test("a hands-free continuation does not re-include the earlier turn's audio", () => {
  const track = createSpeechTrack(model);
  let firstTurn: ReturnType<typeof track.beginTurn> | undefined;
  let secondTurn: ReturnType<typeof track.beginTurn> | undefined;
  track.listen(
    (phase) => {
      if (phase === "started" && !firstTurn) {
        firstTurn = track.beginTurn("voice_activity");
      }
    },
    () => false,
    true,
  );
  const feed = (audio: Int16Array) => {
    for (
      let at = 0;
      at + speechFrameSamples <= audio.length;
      at += speechFrameSamples
    )
      track.push(audio.slice(at, at + speechFrameSamples));
  };
  feed(concat(silence(300), speech));
  expect(firstTurn).toBeDefined();
  // Simulate hitting maxTurnMs mid-speech: start part 2 before part 1 stops.
  secondTurn = track.beginTurn("voice_activity");
  const part1 = firstTurn!.stop();
  feed(concat(speech, silence(1200)));
  const part2 = secondTurn.stop();

  expect(part1.voicedMs).toBeGreaterThan(1000);
  expect(part2.voicedMs).toBeGreaterThan(1000);
  // Part 2 starts near the split, not back at part 1's onset.
  expect(part2.audio.length).toBeLessThan(speech.length + msToSamples(800));
});

test("reset preserves a turn still flushing while blocking pre-mute audio from future turns", () => {
  const track = createSpeechTrack(model);
  const first = track.beginTurn("manual");
  for (
    let at = 0;
    at + speechFrameSamples <= speech.length;
    at += speechFrameSamples
  )
    track.push(speech.slice(at, at + speechFrameSamples));

  // Mute happens while the finished turn is waiting to flush.
  track.reset();
  const captured = first.stop();
  expect(captured.heard).toBe(true);
  expect(captured.voicedMs).toBeGreaterThan(1000);

  // Calling stop a second time is safe and empty.
  expect(first.stop()).toMatchObject({ heard: false, voicedMs: 0 });

  // A new turn opened after unmute does not inherit pre-mute speech.
  const second = track.beginTurn("manual");
  for (let i = 0; i < 10; i++) track.push(silence(16));
  const afterMute = second.stop();
  expect(afterMute.heard).toBe(true);
  expect(afterMute.voicedMs).toBe(0);
});

test("turn detector hysteresis keeps a turn open above sustainThreshold", () => {
  const detector = createTurnDetector({ silenceMs: 400 });
  let at = 0;
  const step = (probability: number, playback = false, bargeIn = true) => {
    const result = detector.observe(probability, at, playback, bargeIn);
    at += speechFrameSamples;
    return result;
  };
  // 5 voiced frames with 1 gap inside attack slack open a turn.
  expect(step(0.7)).toBeUndefined();
  expect(step(0.7)).toBeUndefined();
  expect(step(0.1)).toBeUndefined();
  expect(step(0.7)).toBeUndefined();
  expect(step(0.7)).toBeUndefined();
  expect(step(0.7)).toBe("started");
  expect(detector.onset).toBe(0);

  // Frames at 0.4 stay above sustainThreshold (0.35), keeping the turn open.
  for (let i = 0; i < 40; i++) expect(step(0.4)).toBeUndefined();
  expect(detector.active).toBe(true);

  // Silence for 400 ms (25 frames of 16 ms) ends it.
  for (let i = 0; i < 24; i++) expect(step(0.1)).toBeUndefined();
  expect(step(0.1)).toBe("ended");
});

test("playback keeps counting through its echo tail", () => {
  const frames = (ms: number) => Math.round(ms / 16);
  const run = (gapMs: number, bargeIn: boolean) => {
    const detector = createTurnDetector();
    let at = 0;
    const boundaries: string[] = [];
    const step = (probability: number, playback: boolean) => {
      const result = detector.observe(probability, at, playback, bargeIn);
      at += speechFrameSamples;
      if (result) boundaries.push(result);
    };
    for (let i = 0; i < frames(500); i++) step(0.6, true);
    for (let i = 0; i < frames(gapMs); i++) step(0.1, false);
    // Echo-like speech right after playback stops, at normal confidence.
    for (let i = 0; i < frames(160); i++) step(0.7, false);
    return boundaries;
  };
  // Without barge-in, speech inside the hangover cannot open a turn.
  expect(run(0, false)).toEqual([]);
  expect(run(200, false)).toEqual([]);
  // Once the hangover has passed, it opens a turn as usual.
  expect(run(500, false)).toEqual(["started"]);
  // With barge-in, the stricter playback bar still applies in the tail.
  expect(run(0, true)).toEqual([]);
});

test("TEN VAD instance closes cleanly and returns 0 afterward", async () => {
  const temporary = await loadTenVad();
  expect(temporary.probability(speech.slice(0, speechFrameSamples))).toBeGreaterThanOrEqual(0);
  temporary.close();
  temporary.close(); // idempotent
  expect(temporary.probability(speech.slice(0, speechFrameSamples))).toBe(0);
});
