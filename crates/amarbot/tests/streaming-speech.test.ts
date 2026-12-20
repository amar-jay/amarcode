import { expect, test } from "bun:test";
import { createStreamingSpeechPlayback } from "../src/streaming-speech";

class FakeSource {
  buffer?: { samples: Float32Array; duration: number };
  onended: (() => void) | null = null;
  startedAt?: number;
  stopped = false;
  connectedTo?: unknown;
  constructor(private readonly played: FakeSource[]) {}
  connect(node: unknown) {
    this.connectedTo = node;
  }
  disconnect() {}
  start(when: number) {
    this.startedAt = when;
    this.played.push(this);
  }
  stop() {
    this.stopped = true;
  }
}

function fakeContext() {
  const played: FakeSource[] = [];
  const context = {
    currentTime: 0,
    state: "running",
    destination: {},
    resume: async () => {},
    close: async () => {},
    createBuffer: (_channels: number, length: number, rate: number) => {
      const samples = new Float32Array(length);
      return {
        samples,
        duration: length / rate,
        getChannelData: () => samples,
      };
    },
    createBufferSource: () => new FakeSource(played),
  };
  return { context: context as unknown as AudioContext, played };
}

function pcm(...values: number[]) {
  const bytes = new Uint8Array(values.length * 2);
  const view = new DataView(bytes.buffer);
  values.forEach((value, index) => view.setInt16(index * 2, value, true));
  return bytes;
}

function streamed(...chunks: Uint8Array[]) {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        chunks.forEach((chunk) => controller.enqueue(chunk));
        controller.close();
      },
    }),
  );
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

function fakeFallback() {
  const spoken: string[] = [];
  let stops = 0;
  return {
    spoken,
    stops: () => stops,
    playback: {
      play: (text: string) => spoken.push(text),
      enqueue: (text: string) => spoken.push(text),
      stop: () => void stops++,
      isPlaying: () => false,
    },
  };
}

test("decodes streamed PCM split on odd byte boundaries", async () => {
  const { context, played } = fakeContext();
  const bodies: unknown[] = [];
  const bytes = pcm(16384, -16384, 32767);
  const started: string[] = [];
  const playback = createStreamingSpeechPlayback({
    endpoint: "https://gateway.test/v1/audio/speech",
    voice: "Emily_v3.1",
    audioContext: context,
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return streamed(bytes.slice(0, 3), bytes.slice(3));
    },
    onStart: (turn) => started.push(turn),
  });
  playback.enqueue("Hello there.", "turn-1", () => started.push("first chunk"));
  await tick();
  expect(bodies).toEqual([
    { input: "Hello there.", response_format: "pcm", voice: "Emily_v3.1" },
  ]);
  const samples = played.flatMap((source) => [...source.buffer!.samples]);
  expect(samples).toEqual([0.5, -0.5, 32767 / 32768]);
  expect(playback.isPlaying()).toBe(false); // Audio is scheduled but has not started.
  Object.assign(context, { currentTime: played[0]!.startedAt });
  expect(playback.isPlaying()).toBe(true);
  // Start callbacks fire when the scheduled audio actually begins.
  expect(started).toEqual([]);
  await new Promise((resolve) => setTimeout(resolve, 70));
  expect(started).toEqual(["turn-1", "first chunk"]);
  played.forEach((source) => source.onended?.());
  expect(playback.isPlaying()).toBe(false);
});

test("plays chunks back to back in order", async () => {
  const { context, played } = fakeContext();
  const requested: string[] = [];
  const playback = createStreamingSpeechPlayback({
    endpoint: "https://gateway.test/v1/audio/speech",
    audioContext: context,
    fetch: async (_url, init) => {
      requested.push(JSON.parse(String(init?.body)).input);
      return streamed(pcm(...new Array(2400).fill(1000)));
    },
  });
  playback.enqueue("First sentence.", "turn-1");
  playback.enqueue("Second sentence.", "turn-1");
  await tick();
  expect(requested).toEqual(["First sentence.", "Second sentence."]);
  expect(played).toHaveLength(2);
  expect(played[1].startedAt).toBeCloseTo(
    played[0].startedAt! + played[0].buffer!.duration,
  );
});

test("hands the rest of the turn to the fallback when the service fails", async () => {
  const { context } = fakeContext();
  const fallback = fakeFallback();
  const errors: string[] = [];
  let calls = 0;
  const playback = createStreamingSpeechPlayback({
    endpoint: "https://gateway.test/v1/audio/speech",
    audioContext: context,
    fallback: fallback.playback,
    onError: (message) => errors.push(message),
    fetch: async () => {
      calls++;
      return Response.json(
        { error: { message: "No endpoints available" } },
        { status: 503 },
      );
    },
  });
  playback.enqueue("One. Two.", "turn-1");
  playback.enqueue("Three.", "turn-1");
  await tick();
  expect(errors).toEqual(["No endpoints available"]);
  expect(fallback.spoken).toEqual(["One. Two.", "Three."]);

  // While the service is cooling down, new turns go straight to the fallback.
  playback.enqueue("Next turn.", "turn-2");
  await tick();
  expect(calls).toBe(1);
  expect(fallback.spoken.at(-1)).toBe("Next turn.");
});

test("stop aborts in-flight speech and silences scheduled audio", async () => {
  const { context, played } = fakeContext();
  const fallback = fakeFallback();
  let aborted = false;
  const playback = createStreamingSpeechPlayback({
    endpoint: "https://gateway.test/v1/audio/speech",
    audioContext: context,
    fallback: fallback.playback,
    fetch: async (_url, init) => {
      init?.signal?.addEventListener("abort", () => (aborted = true));
      return streamed(pcm(...new Array(2400).fill(1)));
    },
  });
  playback.enqueue("Long reply.", "turn-1");
  await tick();
  playback.stop();
  expect(aborted).toBe(true);
  expect(played.every((source) => source.stopped)).toBe(true);
  expect(playback.isPlaying()).toBe(false);
  expect(fallback.stops()).toBeGreaterThan(0);
});

test("plays into a shared output node and leaves a shared context open", async () => {
  const { context, played } = fakeContext();
  let closes = 0;
  Object.assign(context, { close: async () => void closes++ });
  const output = { name: "Amarbot output" } as unknown as AudioNode;
  const playback = createStreamingSpeechPlayback({
    endpoint: "https://gateway.test/v1/audio/speech",
    audioContext: context,
    output,
    fetch: async () => streamed(pcm(1000, 2000)),
  });
  playback.enqueue("Hello.", "turn-1");
  await tick();
  expect(played.length).toBeGreaterThan(0);
  expect(played.every((source) => source.connectedTo === output)).toBe(true);
  playback.close();
  expect(closes).toBe(0);
});
