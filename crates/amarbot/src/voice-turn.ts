// Browser counterparts of the Go peer's turn rules (pion/voice/transcript.go
// and reply.go). Keep both in sync so every transport behaves the same.

/** Agent-only guidance sent with each voice prompt; the chat never stores it. */
export const voiceContext =
  "Amarbot voice: the user spoke this message and speech recognition transcribed it. " +
  "Expect misheard words, especially names, code identifiers, and technical terms; infer the intended meaning from the conversation and workspace. " +
  "If the message is garbled, cut off, or unrelated to the conversation, as from background noise, do not act on it. Briefly ask the user to repeat it. " +
  "Your reply is read aloud, so lead with a short spoken answer and leave code and long details to the chat.";

// Whisper invents these phrases for silent or near-silent audio.
const silenceTranscripts = new Set([
  "",
  "you",
  "thank you",
  "thank you very much",
  "thanks",
  "thanks for watching",
  "thank you for watching",
  "thank you so much for watching",
  "bye",
  "subtitles by the amaraorg community",
]);

/** Punctuation-only text or a stock filler phrase means the turn held no speech. */
export function isSilenceTranscript(text: string): boolean {
  const normalized = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ");
  return silenceTranscripts.has(normalized);
}

/**
 * Length of the complete sentences at the start of `text`. Incomplete text is
 * held until more arrives; newlines also end a unit for lists and snippets.
 */
export function sentenceBoundary(text: string): number {
  let end = 0;
  let previous = "";
  for (let index = 0; index < text.length; index++) {
    const char = text.charAt(index);
    const next = index + 1;
    if (char === "\n" || char === "。" || char === "！" || char === "？") {
      end = next;
    } else if (char === "." || char === "!" || char === "?") {
      if (next === text.length) {
        if (char !== "." || !/\d/.test(previous)) end = next;
      } else if (/\s/.test(text.charAt(next))) {
        end = next;
      }
    }
    previous = char;
  }
  return end;
}
