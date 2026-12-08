package voice

import (
	"strings"
	"unicode"
)

// voiceContext travels with each voice prompt. The agent sees it ahead of
// the transcript, but the chat stores only what the user said.
const voiceContext = "Amarbot voice: the user spoke this message and speech recognition transcribed it. " +
	"Expect misheard words, especially names, code identifiers, and technical terms; infer the intended meaning from the conversation and workspace. " +
	"If the message is garbled, cut off, or unrelated to the conversation, as from background noise, do not act on it. Briefly ask the user to repeat it. " +
	"Your reply is read aloud, so lead with a short spoken answer and leave code and long details to the chat."

// Whisper invents these phrases for silent or near-silent audio.
var silenceTranscripts = map[string]bool{
	"":                                    true,
	"you":                                 true,
	"thank you":                           true,
	"thank you very much":                 true,
	"thanks":                              true,
	"thanks for watching":                 true,
	"thank you for watching":              true,
	"thank you so much for watching":      true,
	"bye":                                 true,
	"subtitles by the amaraorg community": true,
}

// isSilenceTranscript reports whether text is what Whisper produces when a
// turn holds no speech: punctuation only, or a stock filler phrase.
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
