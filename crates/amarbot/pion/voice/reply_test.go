package voice

import "testing"

func TestSentenceBoundary(t *testing.T) {
	for _, tt := range []struct {
		text   string
		before string
	}{
		{"First sentence. Second", "First sentence."},
		{" Second sentence.", " Second sentence."},
		{"Still speaking", ""},
		{"Version 3.", ""},
		{"Version 3.14 is ready. The", "Version 3.14 is ready."},
		{"准备好了。继续", "准备好了。"},
		{"Done!\u2003Next", "Done!"},
	} {
		if got := tt.text[:sentenceBoundary(tt.text)]; got != tt.before {
			t.Errorf("sentenceBoundary(%q) = %q, want %q", tt.text, got, tt.before)
		}
	}
}
