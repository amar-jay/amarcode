import { expect, it, vi } from "vitest";

vi.mock("@/api", () => ({ daemonApi: {} }));

import {
  TRANSCRIPTION_ENDPOINT,
  createDirectTranscriber,
} from "./amarbot-direct-transcription";

const wav = new Blob([new Uint8Array([1, 2])], { type: "audio/wav" });
const signal = () => new AbortController().signal;
const ok = (text: string) =>
  new Response(JSON.stringify({ text }), { status: 200 });

it("posts the audio and the daemon's hints straight to the gateway", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    ok(" Fix the build. "),
  );
  const transcriber = createDirectTranscriber("chat-1", {
    hints: async () => ({ prompt: "Technical vocabulary: Amarbot" }),
    fetch,
  });
  expect(await transcriber.transcribe(wav, signal())).toBe("Fix the build.");
  const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe(TRANSCRIPTION_ENDPOINT);
  const form = init.body as FormData;
  expect((form.get("file") as File).name).toBe("dictation.wav");
  expect(form.get("model")).toBe("openai/whisper-large-v3-turbo");
  expect(form.get("prompt")).toBe("Technical vocabulary: Amarbot");
});

it("declines when the daemon cannot accept a client transcript", async () => {
  const fetch = vi.fn();
  const transcriber = createDirectTranscriber("chat-1", {
    hints: async () => {
      throw new Error("unknown method: transcription_hints");
    },
    fetch,
  });
  expect(await transcriber.transcribe(wav, signal())).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
});

it("rejects on a gateway error so the caller can fall back", async () => {
  const transcriber = createDirectTranscriber("chat-1", {
    hints: async () => ({}),
    fetch: async () => new Response("{}", { status: 502 }),
  });
  await expect(transcriber.transcribe(wav, signal())).rejects.toThrow("502");
});

it("keeps working hints when a refresh fails", async () => {
  const hints = vi
    .fn()
    .mockResolvedValueOnce({ prompt: "first" })
    .mockRejectedValueOnce(new Error("tunnel dropped"));
  const fetch = vi.fn<typeof globalThis.fetch>(async () => ok("hi"));
  const transcriber = createDirectTranscriber("chat-1", { hints, fetch });
  transcriber.refresh();
  await vi.waitFor(() => expect(hints).toHaveBeenCalledTimes(2));
  await transcriber.transcribe(wav, signal());
  const init = fetch.mock.calls[0]![1] as unknown as RequestInit;
  expect((init.body as FormData).get("prompt")).toBe("first");
});

it("uploads Opus when the recording compresses, and WAV when it cannot", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => ok("hi"));
  const opus = new Blob([new Uint8Array([9])], { type: "audio/ogg" });
  const uploaded = () =>
    (fetch.mock.lastCall![1]!.body as FormData).get("file") as File;
  for (const [compress, name] of [
    [async () => opus, "dictation.ogg"],
    [async () => undefined, "dictation.wav"],
    [
      async () => {
        throw new Error("encoder error");
      },
      "dictation.wav",
    ],
  ] as const) {
    const transcriber = createDirectTranscriber("chat-1", {
      hints: async () => ({}),
      fetch,
      compress,
    });
    expect(await transcriber.transcribe(wav, signal())).toBe("hi");
    expect(uploaded().name).toBe(name);
  }
});
