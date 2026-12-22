import { amarbotDaemon } from "./host";
import { canEncodeOpus, encodeOggOpus } from "../engine";
import type { TranscriptionHints } from "@amarcode/protocol";

/** Amarcode's keyless gateway, the same service the daemon transcribes with. */
export const TRANSCRIPTION_ENDPOINT =
  "https://free.amarcode.amarjay.com/api/v1/audio/transcriptions";
const TRANSCRIPTION_MODEL = "openai/whisper-large-v3-turbo";
/** The gateway gives primary and fallback models 15 seconds together. */
const TIMEOUT_MS = 20_000;

const extensions: Record<string, string> = {
  "audio/wav": "wav",
  "audio/webm": "webm",
  "audio/ogg": "ogg",
};

/**
 * Transcribe a remote voice turn on the client, so the audio goes straight to
 * the gateway instead of through the daemon's tunnel; only text reaches the
 * daemon. Recognition hints come from the daemon ahead of time, off the turn's
 * critical path.
 *
 * `transcribe` resolves `undefined` when the daemon cannot accept a client
 * transcript (it predates `transcription_hints`), and rejects when the gateway
 * fails. Either way the caller sends the audio to the daemon instead.
 */
export function createDirectTranscriber(
  chatId: string,
  dependencies: {
    hints?: (chatId: string) => Promise<TranscriptionHints>;
    fetch?: typeof fetch;
    /** Compress a WAV recording; defaults to WebCodecs Ogg/Opus. */
    compress?: (wav: Blob) => Promise<Blob | undefined>;
  } = {},
) {
  const loadHints =
    dependencies.hints ??
    ((id: string) => amarbotDaemon().transcriptionHints({ chat_id: id }));
  const post = dependencies.fetch ?? ((...args) => fetch(...args));
  const compress = dependencies.compress ?? compressWav;
  const load = () => loadHints(chatId).catch(() => undefined);
  let hints: Promise<TranscriptionHints | undefined> = load();

  return {
    /** Fetch fresh hints, keeping the previous ones if this attempt fails. */
    refresh() {
      void load().then((next) => {
        if (next) hints = Promise.resolve(next);
      });
    },
    async transcribe(
      audio: Blob,
      signal: AbortSignal,
    ): Promise<string | undefined> {
      const current = await hints;
      if (!current) return undefined;
      // Opus is about a tenth of WAV's size; keep WAV if it cannot be made.
      if (audio.type === "audio/wav")
        audio = (await compress(audio).catch(() => undefined)) ?? audio;
      signal.throwIfAborted();
      const type = audio.type.split(";")[0]!.trim().toLowerCase();
      const extension = extensions[type];
      if (!extension) return undefined;
      const form = new FormData();
      form.append("file", audio, `dictation.${extension}`);
      form.append("model", TRANSCRIPTION_MODEL);
      form.append("response_format", "json");
      if (current.prompt) form.append("prompt", current.prompt);

      const controller = new AbortController();
      const abort = () => controller.abort();
      signal.addEventListener("abort", abort, { once: true });
      const timer = setTimeout(abort, TIMEOUT_MS);
      try {
        const response = await post(TRANSCRIPTION_ENDPOINT, {
          method: "POST",
          body: form,
          credentials: "omit",
          cache: "no-store",
          signal: controller.signal,
        });
        const body = await response.text();
        if (!response.ok)
          throw new Error(`Transcription failed (HTTP ${response.status})`);
        const text = (JSON.parse(body) as { text?: unknown }).text;
        if (typeof text !== "string")
          throw new Error("Transcription response has no text");
        return text.trim();
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
      }
    },
  };
}

/**
 * Re-encode a 16-bit mono PCM WAV, as `encodeWav` writes, to Ogg/Opus.
 * Resolves `undefined` for other WAV layouts or without an Opus encoder.
 */
async function compressWav(wav: Blob): Promise<Blob | undefined> {
  const bytes = await wav.arrayBuffer();
  if (bytes.byteLength <= 44) return undefined;
  const view = new DataView(bytes);
  const tag = (offset: number) =>
    String.fromCharCode(...new Uint8Array(bytes, offset, 4));
  if (
    tag(0) !== "RIFF" ||
    tag(8) !== "WAVE" ||
    tag(36) !== "data" ||
    view.getUint16(20, true) !== 1 || // PCM
    view.getUint16(22, true) !== 1 || // mono
    view.getUint16(34, true) !== 16
  )
    return undefined;
  const sampleRate = view.getUint32(24, true);
  if (!(await canEncodeOpus(sampleRate))) return undefined;
  const samples = new Int16Array(
    bytes.slice(44, 44 + ((bytes.byteLength - 44) & ~1)),
  );
  return encodeOggOpus(samples, sampleRate);
}

export type DirectTranscriber = ReturnType<typeof createDirectTranscriber>;
