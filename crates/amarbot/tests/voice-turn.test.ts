import { expect, test } from "bun:test";
import {
  isSilenceTranscript,
  sentenceBoundary,
  voiceContext,
} from "../src/voice-turn";

test("sentence boundaries", () => {
  for (const [text, before] of [
    ["First sentence. Second", "First sentence."],
    [" Second sentence.", " Second sentence."],
    ["Still speaking", ""],
    ["Version 3.", ""],
    ["Version 3.14 is ready. The", "Version 3.14 is ready."],
    ["准备好了。继续", "准备好了。"],
    ["Done! Next", "Done!"],
  ]) {
    expect(text.slice(0, sentenceBoundary(text))).toBe(before);
  }
});

test("silence transcripts", () => {
  for (const text of [
    "",
    ".",
    "...",
    "Thanks for watching!",
    "Thank you for listening.",
    "Subtitles by the Amara.org community",
    "Obrigado por assistir.",
  ])
    expect(isSilenceTranscript(text)).toBe(true);
  for (const text of [
    "Thank you.",
    "Thanks",
    "Bye.",
    "Thank you, now run the tests.",
    "Fix the build",
    "Why?",
    "7",
  ])
    expect(isSilenceTranscript(text)).toBe(false);

});

test("voice context fits the daemon's prompt context limit", () => {
  // The daemon rejects prompt context over 8 KiB.
  expect(new TextEncoder().encode(voiceContext).length).toBeLessThan(8 * 1024);
});
