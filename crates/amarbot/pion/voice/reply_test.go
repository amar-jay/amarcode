package voice

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/amar-jay/amarcode/crates/amarbot/pion/daemon"
	"github.com/amar-jay/amarcode/crates/amarbot/pion/daemon/protocol"
)

func TestVoiceTurnRecoveryRequiresExactRequest(t *testing.T) {
	run, request := "run-1", "voice-request"
	snapshot := daemon.SessionSnapshot{
		ChatID: "chat-1",
		RunID:  &run,
		Turn:   &protocol.SessionTurnSnapshot{UserMessageID: "user-1", RequestID: &request, Status: "completed"},
	}
	result, ok := voiceTurnForRequest(snapshot, "chat-1", request)
	if !ok || result.ChatID != "chat-1" || result.RunID != run || result.UserMessageID != "user-1" {
		t.Fatalf("unexpected recovered turn: %+v, found=%t", result, ok)
	}
	if _, ok := voiceTurnForRequest(snapshot, "chat-1", "another-request"); ok {
		t.Fatal("recovered an unrelated turn")
	}
}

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

func TestReadReplyStopsAtPageLimit(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = listener.Close() }()

	var requests atomic.Int32
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			page := requests.Add(1)
			var req map[string]any
			if json.NewDecoder(conn).Decode(&req) == nil {
				_ = json.NewEncoder(conn).Encode(map[string]any{
					"result": map[string]any{
						"messages": []map[string]any{{
							"message": map[string]string{
								"id":   fmt.Sprintf("msg-%d", page),
								"role": "assistant",
							},
						}},
						"has_older_messages": true,
					},
				})
			}
			_ = conn.Close()
		}
	}()

	client, err := daemon.NewLocal(listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	s := &session{chat: Chat{Daemon: client, ChatID: "chat-1", AgentID: "agent-1"}}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, err = s.readReply(ctx, daemon.PromptResult{
		ChatID:        "chat-1",
		RunID:         "run-1",
		UserMessageID: "missing-user",
	})
	_ = listener.Close()
	<-done

	if !errors.Is(err, errReadReply) {
		t.Fatalf("readReply error = %v, want %v", err, errReadReply)
	}
	if got := int(requests.Load()); got != maxReplyPages {
		t.Fatalf("readReply fetched %d pages, want %d", got, maxReplyPages)
	}
}
