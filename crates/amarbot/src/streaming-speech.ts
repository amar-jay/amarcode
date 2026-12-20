import type { VoiceConversationOptions } from "./voice-conversation";
import { speechChunks } from "./speech-playback";

type Playback = Required<
  Omit<NonNullable<VoiceConversationOptions["playback"]>, "narrationContext">
>;

export interface StreamingSpeechOptions {
  /** OpenAI-compatible speech URL, such as `https://host/v1/audio/speech`. */
  endpoint: string;
  /** Provider voice ID. The gateway applies its default when omitted. */
  voice?: string;
  /** Used for a turn's remaining text whenever the streaming service fails. */
  fallback?: Playback;
  onStart?: (turnId: string) => void;
  onPlayingChange?: (playing: boolean) => void;
  /** Reports a streaming failure. Speech continues on the fallback, if any. */
  onError?: (message: string, turnId: string) => void;
  /** How long to skip the service after it fails. */
  retryAfterMs?: number;
  /** How long a request may take to return its first audio. */
  firstByteTimeoutMs?: number;
  /** Play in this context; the caller owns and closes it. */
  audioContext?: AudioContext;
  /** Where audio goes, such as a shared output node. Defaults to the speakers. */
  output?: AudioNode;
  fetch?: typeof fetch;
}

/** Qwen TTS streams raw 16-bit little-endian mono PCM at 24 kHz. */
const sampleRate = 24_000;
/** Schedule at least this much audio at once to avoid audible seams. */
const minimumScheduleSamples = sampleRate / 20;
/** Headroom between decoding and playback so the first buffer is not clipped. */
const scheduleLeadSeconds = 0.05;

type Item = {
  text: string;
  onStarted?: () => void;
  onEnded?: () => void;
  lastSource?: AudioBufferSourceNode;
};

/**
 * Speak reply chunks with a streaming TTS service. Audio plays as it arrives,
 * and the next chunk is requested while the current one plays. If the service
 * fails, the turn's remaining text is handed to `fallback` in order.
 */
export function createStreamingSpeechPlayback(
  options: StreamingSpeechOptions,
): Playback & { resume(): Promise<void>; close(): void } {
  const owned = !options.audioContext;
  const context = options.audioContext ?? new AudioContext();
  const output = options.output ?? context.destination;
  const request = options.fetch ?? globalThis.fetch.bind(globalThis);
  const retryAfterMs = options.retryAfterMs ?? 60_000;
  const firstByteTimeoutMs = options.firstByteTimeoutMs ?? 8_000;
  const fallback = options.fallback;

  let turn: string | undefined;
  let generation = 0;
  let abort = new AbortController();
  const queue: Item[] = [];
  let running = false;
  let usingFallback = false;
  let unavailableUntil = 0;
  let reportedStart = false;
  const sources = new Map<
    AudioBufferSourceNode,
    { start: number; end: number }
  >();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let nextTime = 0;
  let playing = false;

  function streamingPlaying() {
    if (context.state !== "running") return false;
    const now = context.currentTime;
    return [...sources.values()].some(
      ({ start, end }) => start <= now && now < end,
    );
  }

  function isPlaying() {
    return streamingPlaying() || (fallback?.isPlaying() ?? false);
  }

  function reportPlaying() {
    const next = isPlaying();
    if (next === playing) return;
    playing = next;
    options.onPlayingChange?.(next);
  }

  function stop() {
    generation++;
    abort.abort();
    abort = new AbortController();
    turn = undefined;
    queue.length = 0;
    running = false;
    usingFallback = false;
    reportedStart = false;
    timers.forEach(clearTimeout);
    timers.clear();
    for (const source of sources.keys()) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // The node may not have started yet.
      }
      source.disconnect();
    }
    sources.clear();
    nextTime = 0;
    fallback?.stop();
    reportPlaying();
  }

  function at(seconds: number, callback: () => void) {
    const timer = setTimeout(
      () => {
        timers.delete(timer);
        callback();
      },
      Math.max(0, (seconds - context.currentTime) * 1000),
    );
    timers.add(timer);
  }

  function schedule(
    samples: Float32Array,
    current: number,
    item: Item,
    id: string,
  ) {
    const buffer = context.createBuffer(1, samples.length, sampleRate);
    buffer.getChannelData(0).set(samples);
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(output);
    const startAt = Math.max(
      nextTime,
      context.currentTime + scheduleLeadSeconds,
    );
    nextTime = startAt + buffer.duration;
    source.onended = () => {
      if (current !== generation) return;
      source.disconnect();
      sources.delete(source);
      reportPlaying();
    };
    source.start(startAt);
    sources.set(source, { start: startAt, end: nextTime });
    at(startAt, reportPlaying);
    item.lastSource = source;
    const onStarted = item.onStarted;
    item.onStarted = undefined;
    const announce = !reportedStart;
    reportedStart = true;
    if (announce || onStarted) {
      at(startAt, () => {
        if (current !== generation) return;
        if (announce) options.onStart?.(id);
        onStarted?.();
      });
    }
    reportPlaying();
  }

  /** Fetch one chunk and schedule its audio as bytes arrive. */
  async function stream(
    item: Item,
    response: Promise<Response>,
    current: number,
    id: string,
  ) {
    if (context.state !== "running") {
      await context.resume();
      if ((context.state as AudioContextState) !== "running") {
        throw new Error("audio output is suspended");
      }
    }
    const reply = await response;
    if (!reply.ok || !reply.body) {
      let message = `speech service returned HTTP ${reply.status}`;
      try {
        const body = (await reply.json()) as { error?: { message?: string } };
        if (body.error?.message) message = body.error.message;
      } catch {
        // Keep the status message.
      }
      throw new Error(message);
    }
    const reader = reply.body.getReader();
    let pending = new Float32Array(0);
    let odd: number | undefined;
    for (;;) {
      const { done, value } = await reader.read();
      if (current !== generation) {
        void reader.cancel().catch(() => {});
        return;
      }
      if (value?.length) {
        let bytes = value;
        if (odd !== undefined) {
          const joined = new Uint8Array(bytes.length + 1);
          joined[0] = odd;
          joined.set(bytes, 1);
          bytes = joined;
          odd = undefined;
        }
        const count = bytes.length >> 1;
        if (bytes.length & 1) odd = bytes[bytes.length - 1];
        const view = new DataView(bytes.buffer, bytes.byteOffset, count * 2);
        const merged = new Float32Array(pending.length + count);
        merged.set(pending);
        for (let index = 0; index < count; index++) {
          merged[pending.length + index] =
            view.getInt16(index * 2, true) / 32768;
        }
        pending = merged;
        if (pending.length >= minimumScheduleSamples) {
          schedule(pending, current, item, id);
          pending = new Float32Array(0);
        }
      }
      if (done) break;
    }
    if (pending.length) schedule(pending, current, item, id);
  }

  function requestSpeech(text: string, signal: AbortSignal): Promise<Response> {
    const timeout = new AbortController();
    const timer = setTimeout(
      () =>
        timeout.abort(new DOMException("speech did not start", "TimeoutError")),
      firstByteTimeoutMs,
    );
    signal.addEventListener("abort", () => timeout.abort(signal.reason), {
      once: true,
    });
    return request(options.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        input: text,
        response_format: "pcm",
        ...(options.voice ? { voice: options.voice } : {}),
      }),
      signal: timeout.signal,
    }).finally(() => clearTimeout(timer));
  }

  function handOff(current: number, id: string, items: Item[]) {
    // Let streamed audio finish so the fallback does not talk over it.
    at(nextTime, () => {
      if (current !== generation || !fallback) return;
      for (const item of items)
        fallback.enqueue(item.text, id, item.onStarted, item.onEnded);
    });
  }

  async function run() {
    if (running || !turn) return;
    running = true;
    const current = generation;
    const id = turn;
    const signal = abort.signal;
    let prefetched: { item: Item; response: Promise<Response> } | undefined;
    try {
      while (current === generation) {
        const item = prefetched?.item ?? queue.shift();
        if (!item) break;
        const response =
          prefetched?.response ?? requestSpeech(item.text, signal);
        prefetched = undefined;
        // Avoid an unhandled rejection when the handoff path skips awaiting it.
        response.catch(() => {});
        try {
          await stream(item, response, current, id);
        } catch (error) {
          if (current !== generation) return;
          unavailableUntil = Date.now() + retryAfterMs;
          options.onError?.(
            error instanceof Error ? error.message : String(error),
            id,
          );
          if (fallback) {
            usingFallback = true;
            handOff(current, id, [item, ...queue.splice(0)]);
          } else {
            stop();
          }
          return;
        }
        if (current !== generation) return;
        const lastSource = item.lastSource;
        if (item.onEnded && lastSource) {
          if (!sources.has(lastSource)) item.onEnded();
          else {
            const previous = lastSource.onended;
            lastSource.onended = (event) => {
              previous?.call(lastSource, event);
              if (current === generation) item.onEnded?.();
            };
          }
        }
        const next = queue.shift();
        if (next)
          prefetched = {
            item: next,
            response: requestSpeech(next.text, signal),
          };
      }
    } finally {
      if (current === generation) running = false;
    }
  }

  function enqueue(
    text: string,
    id: string,
    onStarted?: () => void,
    onEnded?: () => void,
  ) {
    if (!text.trim()) return;
    if (turn !== id) {
      stop();
      turn = id;
      usingFallback = Boolean(fallback) && Date.now() < unavailableUntil;
    }
    const items = speechChunks(text).map((chunk, index, chunks) => ({
      text: chunk,
      onStarted: index ? undefined : onStarted,
      onEnded: index === chunks.length - 1 ? onEnded : undefined,
    }));
    if (usingFallback) {
      handOff(generation, id, items);
      return;
    }
    queue.push(...items);
    void run();
  }

  return {
    play(text, id, onStarted, onEnded) {
      stop();
      enqueue(text, id, onStarted, onEnded);
    },
    enqueue,
    stop,
    isPlaying,
    resume: () => context.resume(),
    close() {
      stop();
      if (owned && context.state !== "closed")
        void context.close().catch(() => {});
    },
  };
}
