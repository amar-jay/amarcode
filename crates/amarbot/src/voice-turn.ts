// Browser counterparts of the Go peer's turn rules (pion/voice/transcript.go
// and reply.go). Keep both in sync so every transport behaves the same.

/** Agent-only guidance sent with each voice prompt; the chat never stores it. */
export const voiceContext =
  "Amarbot voice: the user spoke this message aloud and speech recognition transcribed it. Treat it as speech, not typed text.\n" +
  "- Do not take spellings literally. Names, file paths, code identifiers, commands, and technical terms are often misheard or written out phonetically, such as 'get hub' for GitHub or 'use state' for useState. Match them to what exists in the conversation and workspace.\n" +
  "- Punctuation, capitalization, and filler words come from the recognizer, not the user.\n" +
  "- If you are not sure what the user said, or a word that changes what you would do is unclear, do not guess. Say what you heard and ask the user to repeat or confirm it before acting, especially before editing files, running commands, or doing anything hard to undo.\n" +
  "- If the message is garbled, cut off, or seems unrelated to the conversation, as from background noise, do not act on it. Briefly ask the user to repeat it.\n" +
  "- Your reply is read aloud. Lead with a short, conversational answer in plain sentences, and leave code, long lists, and details to the chat.";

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
