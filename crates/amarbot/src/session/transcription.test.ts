import { expect, it, vi } from "vitest";

import { TRANSCRIPTION_ENDPOINT, createTranscriber } from "./transcription";

const wav = new Blob([new Uint8Array([1, 2])], { type: "audio/wav" });
const signal = () => new AbortController().signal;
const ok = (text: string) =>
  new Response(JSON.stringify({ text }), { status: 200 });

it("posts the audio and the daemon's hints straight to the gateway", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    ok(" Fix the build. "),
  );
  const transcriber = createTranscriber("chat-1", {
    hints: async () => "Technical vocabulary: Amarbot",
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

it("transcribes without hints when there are none", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => ok("hi"));
  for (const transcriber of [
    createTranscriber(undefined, { fetch }),
    createTranscriber("chat-1", {
      hints: async () => {
        throw new Error("workspace unavailable");
      },
      fetch,
    }),
  ]) {
    expect(await transcriber.transcribe(wav, signal())).toBe("hi");
    const init = fetch.mock.lastCall![1] as unknown as RequestInit;
    expect((init.body as FormData).get("prompt")).toBeNull();
  }
});

it("reports the service's error, empty answers, and unusable recordings", async () => {
  const failing = (response: Response) =>
    createTranscriber(undefined, { fetch: async () => response });
  await expect(
    failing(
      Response.json(
        { error: { message: "model overloaded" } },
        { status: 503 },
      ),
    ).transcribe(wav, signal()),
  ).rejects.toThrow("Transcription failed: model overloaded");
  await expect(
    failing(new Response("{}", { status: 502 })).transcribe(wav, signal()),
  ).rejects.toThrow("HTTP 502");
  await expect(failing(ok("  ")).transcribe(wav, signal())).rejects.toThrow(
    "came back empty",
  );
  const transcriber = createTranscriber(undefined, { fetch: vi.fn() });
  await expect(
    transcriber.transcribe(new Blob(["x"], { type: "video/avi" }), signal()),
  ).rejects.toThrow("Unsupported recording format");
  await expect(
    transcriber.transcribe(new Blob([], { type: "audio/webm" }), signal()),
  ).rejects.toThrow("No audio");
});

it("names uploads by recording type", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => ok("hi"));
  const transcriber = createTranscriber(undefined, { fetch });
  await transcriber.transcribe(
    new Blob(["x"], { type: "audio/mp4" }),
    signal(),
  );
  const init = fetch.mock.lastCall![1] as unknown as RequestInit;
  expect(((init.body as FormData).get("file") as File).name).toBe(
    "dictation.m4a",
  );
});

it("keeps working hints when a refresh fails", async () => {
  const hints = vi
    .fn()
    .mockResolvedValueOnce("first")
    .mockRejectedValueOnce(new Error("tunnel dropped"));
  const fetch = vi.fn<typeof globalThis.fetch>(async () => ok("hi"));
  const transcriber = createTranscriber("chat-1", { hints, fetch });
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
    const transcriber = createTranscriber("chat-1", {
      hints: async () => undefined,
      fetch,
      compress,
    });
    expect(await transcriber.transcribe(wav, signal())).toBe("hi");
    expect(uploaded().name).toBe(name);
  }
});
