package daemon

import (
	"context"
	"encoding/base64"

	"github.com/amar-jay/amarcode/crates/amarbot/pion/daemon/protocol"
)

type Transcription = protocol.TranscribeAudioResult

// TranscribeAudio transcribes audio. With intentChatID set, the daemon also
// judges whether the speech is meant for the agent in that chat; an older
// daemon leaves Intent nil. With interrupting set, the daemon also reports
// what the speech asks for the work under way as Intent.Action.
func (client *Client) TranscribeAudio(ctx context.Context, audio []byte, mimeType, intentChatID, contextChatID string, interrupting bool) (Transcription, error) {
	params := protocol.TranscribeAudioParams{
		AudioBase64:   base64.StdEncoding.EncodeToString(audio),
		MimeType:      mimeType,
		IntentChatID:  optionalString(intentChatID),
		ContextChatID: optionalString(contextChatID),
	}
	if interrupting {
		params.Interrupting = &interrupting
	}
	return call[Transcription](ctx, client, protocol.MethodTranscribeAudio, params)
}
