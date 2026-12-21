import type { VoiceTurnEvent } from "./protocol";

export const terminalPhases = new Set<VoiceTurnEvent["phase"]>([
  "reply",
  "error",
  "interrupted",
  "ignored",
]);
/** Phases that let the next voice turn proceed, including terminal outcomes. */
export const deliveredPhases = new Set<VoiceTurnEvent["phase"]>([
  "agent_queued",
  "agent_queue_paused",
  "agent_started",
  "reply_delta",
  "approval_required",
  "input_required",
  ...terminalPhases,
]);

/** Agent-only guidance sent with each voice prompt; the chat never stores it. */
export const voiceContext =
  "Amarbot voice: the user spoke this message aloud and speech recognition transcribed it. Treat it as speech, not typed text.\n" +
  "- Do not take spellings literally. Names, file paths, code identifiers, commands, and technical terms are often misheard or written out phonetically, such as 'get hub' for GitHub or 'use state' for useState. Match them to what exists in the conversation and workspace.\n" +
  "- Punctuation, capitalization, and filler words come from the recognizer, not the user.\n" +
  "- If you are not sure what the user said, or a word that changes what you would do is unclear, do not guess. Say what you heard and ask the user to repeat or confirm it before acting, especially before editing files, running commands, or doing anything hard to undo.\n" +
  "- If the message is garbled, cut off, or seems unrelated to the conversation, as from background noise, do not act on it. Briefly ask the user to repeat it.\n" +
  "- Your reply is read aloud. Give a short, conversational answer that stands on its own. State what you found or changed, the outcome, and any important blocker or uncertainty in plain sentences.";

// Whisper invents these subtitle/outro credits when audio has no speech.
// Common conversational words such as "thank you" and "bye" are intentionally
// allowed now that turns are gated by speech detection before upload.
const silenceTranscripts = new Set([
  "",
  "thanks for watching",
  "thank you for watching",
  "thank you so much for watching",
  "thanks for listening",
  "thank you for listening",
  "subtitles by the amaraorg community",
  "amaraorg",
  "gracias por ver",
  "merci davoir regardé",
  "danke fürs zuschauen",
  "obrigado por assistir",
  "ご視聴ありがとうございました",
  "시청해주셔서 감사합니다",
  "谢谢观看",
  "感谢观看",
  "спасибо за просмотр",
]);

/** Punctuation-only text or a stock subtitle/outro hallucination means no speech. */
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
