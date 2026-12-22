import { vocabularyPrompt } from "./vocabulary";
import { canEncodeOpus, encodeOggOpus } from "../engine";

/** Amarcode's keyless transcription service. */
export const TRANSCRIPTION_ENDPOINT =
  "https://free.amarcode.amarjay.com/api/v1/audio/transcriptions";
const TRANSCRIPTION_MODEL = "openai/whisper-large-v3-turbo";
/** The gateway gives primary and fallback models 15 seconds together. */
const TIMEOUT_MS = 20_000;
/** The service's upload limit. */
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

const extensions: Record<string, string> = {
  "audio/webm": "webm",
  "audio/mp4": "m4a",
  "audio/m4a": "m4a",
  "audio/x-m4a": "m4a",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/flac": "flac",
};

/**
 * Transcribe recordings with Amarcode's gateway, straight from the client:
 * audio never passes through the daemon. With a chat, recognition hints
 * (the chat's technical vocabulary) are built ahead of time, off the turn's
 * critical path; without them speech is transcribed plainly.
 *
 * `transcribe` rejects with a message fit to show when it fails.
 */
export function createTranscriber(
  chatId?: string,
  dependencies: {
    /** The recognition prompt for a chat; defaults to its vocabulary. */
    hints?: (chatId: string) => Promise<string | undefined>;
    fetch?: typeof fetch;
    /** Compress a WAV recording; defaults to WebCodecs Ogg/Opus. */
    compress?: (wav: Blob) => Promise<Blob | undefined>;
  } = {},
) {
  const loadHints = dependencies.hints ?? vocabularyPrompt;
  const post = dependencies.fetch ?? ((...args) => fetch(...args));
  const compress = dependencies.compress ?? compressWav;
  const load = () =>
    chatId
      ? Promise.resolve()
          .then(() => loadHints(chatId))
          .catch(() => undefined)
      : Promise.resolve(undefined);
  let hints: Promise<string | undefined> = load();

  return {
    /** Fetch fresh hints, keeping the previous ones if this attempt fails. */
    refresh() {
      void load().then((next) => {
        if (next) hints = Promise.resolve(next);
      });
    },
    async transcribe(audio: Blob, signal: AbortSignal): Promise<string> {
      const prompt = await hints;
      // Opus is about a tenth of WAV's size; keep WAV if it cannot be made.
      if (audio.type === "audio/wav")
        audio = (await compress(audio).catch(() => undefined)) ?? audio;
      signal.throwIfAborted();
      const type = audio.type.split(";")[0]!.trim().toLowerCase();
      const extension = extensions[type];
      if (!extension)
        throw new Error(`Unsupported recording format (${type || "unknown"}).`);
      if (audio.size === 0) throw new Error("No audio was recorded.");
      if (audio.size > MAX_AUDIO_BYTES)
        throw new Error(
          "Recording is too long to transcribe (25 MB limit). Try a shorter one.",
        );
      const form = new FormData();
      form.append("file", audio, `dictation.${extension}`);
      form.append("model", TRANSCRIPTION_MODEL);
      form.append("response_format", "json");
      if (prompt) form.append("prompt", prompt);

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
        if (!response.ok) throw new Error(providerError(response.status, body));
        let text: unknown;
        try {
          text = (JSON.parse(body) as { text?: unknown }).text;
        } catch {
          throw new Error(
            "The transcription service returned an unreadable answer.",
          );
        }
        if (typeof text !== "string" || !text.trim())
          throw new Error(
            "The transcription came back empty. Try speaking again.",
          );
        return text.trim();
      } catch (error) {
        if (controller.signal.aborted && !signal.aborted)
          throw new Error("Transcription timed out. Try again.");
        throw error;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
      }
    },
  };
}

/** The service's own error message when it gives one. */
function providerError(status: number, body: string): string {
  try {
    const message = (JSON.parse(body) as { error?: { message?: unknown } })
      .error?.message;
    if (typeof message === "string" && message.trim())
      return `Transcription failed: ${message}`;
  } catch {
    // Not JSON: fall through to the status.
  }
  return `Transcription failed (HTTP ${status}).`;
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

export type Transcriber = ReturnType<typeof createTranscriber>;
