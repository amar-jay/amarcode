package daemon

import (
	"context"
	"encoding/base64"

	"github.com/amar-jay/amarcode/crates/amarbot/pion/daemon/protocol"
)

type Transcription = protocol.TranscribeAudioResult

// TranscribeAudio transcribes audio. With intentChatID set, the daemon also
// judges whether the speech is meant for the agent in that chat; an older
// daemon leaves Intent nil.
func (client *Client) TranscribeAudio(ctx context.Context, audio []byte, mimeType, intentChatID, contextChatID string) (Transcription, error) {
	return call[Transcription](ctx, client, protocol.MethodTranscribeAudio,
		protocol.TranscribeAudioParams{
			AudioBase64:   base64.StdEncoding.EncodeToString(audio),
			MimeType:      mimeType,
			IntentChatID:  optionalString(intentChatID),
			ContextChatID: optionalString(contextChatID),
		})
}
