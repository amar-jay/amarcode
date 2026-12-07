package daemon

import (
	"context"
	"encoding/base64"

	"github.com/amar-jay/amarcode/crates/amarbot/pion/daemon/protocol"
)

func (client *Client) TranscribeAudio(ctx context.Context, audio []byte, mimeType string) (string, error) {
	result, err := call[protocol.TranscribeAudioResult](ctx, client, protocol.MethodTranscribeAudio,
		protocol.TranscribeAudioParams{
			AudioBase64: base64.StdEncoding.EncodeToString(audio),
			MimeType:    mimeType,
		})
	return result.Text, err
}
