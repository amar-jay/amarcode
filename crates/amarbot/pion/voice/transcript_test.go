package voice

import "testing"

func TestSilenceTranscripts(t *testing.T) {
	for _, text := range []string{"", ".", "...", " Thank you. ", "you", "Thanks for watching!", "Bye."} {
		if !isSilenceTranscript(text) {
			t.Errorf("%q should be treated as silence", text)
		}
	}
	for _, text := range []string{"Thank you, now run the tests.", "Fix the build", "Why?", "7"} {
		if isSilenceTranscript(text) {
			t.Errorf("%q is real speech", text)
		}
	}
}
