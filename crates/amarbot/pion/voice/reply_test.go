package voice

import (
	"strings"
	"testing"
)

func TestLimitTextPreservesSpokenPrefix(t *testing.T) {
	prefix := strings.Repeat("語", 2000)
	if got := limitText(prefix, "…"); got != prefix {
		t.Fatal("a reply at the limit was shortened")
	}
	if got := limitText(prefix+"続き", "…\nThe rest of the reply is in the chat."); got != prefix+"…\nThe rest of the reply is in the chat." {
		t.Fatal("the limited reply changed the spoken prefix or omitted the continuation notice")
	}
}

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
