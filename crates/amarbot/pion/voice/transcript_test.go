package voice

import "testing"

func TestSilenceTranscripts(t *testing.T) {
	for _, text := range []string{"", ".", "...", "Thanks for watching!", "Thank you for listening.", "Subtitles by the Amara.org community", "Obrigado por assistir."} {
		if !isSilenceTranscript(text) {
			t.Errorf("%q should be treated as silence", text)
		}
	}
	for _, text := range []string{"Thank you.", "Thanks", "Bye.", "Thank you, now run the tests.", "Fix the build", "Why?", "7"} {
		if isSilenceTranscript(text) {
			t.Errorf("%q is real speech", text)
		}
	}
}
