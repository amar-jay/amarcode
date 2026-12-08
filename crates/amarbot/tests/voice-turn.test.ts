import { expect, test } from "bun:test";
import { isSilenceTranscript, sentenceBoundary } from "../src/voice-turn";

// Same cases as pion/voice/reply_test.go and transcript_test.go.
test("sentence boundaries match the Go peer", () => {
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

test("silence transcripts match the Go peer", () => {
  for (const text of [
    "",
    ".",
    "...",
    " Thank you. ",
    "you",
    "Thanks for watching!",
    "Bye.",
  ])
    expect(isSilenceTranscript(text)).toBe(true);
  for (const text of [
    "Thank you, now run the tests.",
    "Fix the build",
    "Why?",
    "7",
  ])
    expect(isSilenceTranscript(text)).toBe(false);
});
