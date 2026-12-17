package voice

import (
	"strings"
	"unicode"
)

// voiceContext travels with each voice prompt. The agent sees it ahead of
// the transcript, but the chat stores only what the user said.
// Keep it identical to voiceContext in src/voice-turn.ts; a test checks this.
const voiceContext = "Amarbot voice: the user spoke this message aloud and speech recognition transcribed it. Treat it as speech, not typed text.\n" +
	"- Do not take spellings literally. Names, file paths, code identifiers, commands, and technical terms are often misheard or written out phonetically, such as 'get hub' for GitHub or 'use state' for useState. Match them to what exists in the conversation and workspace.\n" +
	"- Punctuation, capitalization, and filler words come from the recognizer, not the user.\n" +
	"- If you are not sure what the user said, or a word that changes what you would do is unclear, do not guess. Say what you heard and ask the user to repeat or confirm it before acting, especially before editing files, running commands, or doing anything hard to undo.\n" +
	"- If the message is garbled, cut off, or seems unrelated to the conversation, as from background noise, do not act on it. Briefly ask the user to repeat it.\n" +
	"- Your reply is read aloud. Lead with a short, conversational answer in plain sentences, and leave code, long lists, and details to the chat."

// Whisper invents these subtitle/outro credits when audio has no speech.
// Keep identical to silenceTranscripts in src/voice-turn.ts; a test checks this.
var silenceTranscripts = map[string]bool{
	"":                                    true,
	"thanks for watching":                 true,
	"thank you for watching":              true,
	"thank you so much for watching":      true,
	"thanks for listening":                true,
	"thank you for listening":             true,
	"subtitles by the amaraorg community": true,
	"amaraorg":                            true,
	"gracias por ver":                     true,
	"merci davoir regardé":                true,
	"danke fürs zuschauen":                true,
	"obrigado por assistir":               true,
	"ご視聴ありがとうございました":                     true,
	"시청해주셔서 감사합니다":                       true,
	"谢谢观看":                                true,
	"感谢观看":                                true,
	"спасибо за просмотр":                 true,
}

// isSilenceTranscript reports whether text is punctuation-only or a stock
// subtitle/outro hallucination.
func isSilenceTranscript(text string) bool {
	normalized := strings.Map(func(r rune) rune {
		switch {
		case unicode.IsLetter(r) || unicode.IsDigit(r):
			return unicode.ToLower(r)
		case unicode.IsSpace(r):
			return ' '
		}
		return -1
	}, text)
	return silenceTranscripts[strings.Join(strings.Fields(normalized), " ")]
}
