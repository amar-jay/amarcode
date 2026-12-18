package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"

	"github.com/amar-jay/amarcode/crates/amarbot/pion"
	"github.com/amar-jay/amarcode/crates/amarbot/pion/voice"
)

// A two-minute turn of 16 kHz mono WAV is about 3.8 MiB.
const maxRecordingBytes = 4 << 20

func serveRecording(w http.ResponseWriter, r *http.Request, chat voice.Chat, mediaType string) {
	switch mediaType {
	case "audio/webm", "audio/ogg", "audio/mp4", "audio/wav":
	default:
		http.Error(w, "Unsupported recording format", http.StatusUnsupportedMediaType)
		return
	}
	source := r.URL.Query().Get("source")
	switch source {
	case "":
		source = "manual"
	case "manual", "voice_activity":
	default:
		http.Error(w, "Invalid turn source", http.StatusBadRequest)
		return
	}
	id := r.URL.Query().Get("turn_id")
	if id == "" || len(id) > 128 {
		http.Error(w, "Invalid turn ID", http.StatusBadRequest)
		return
	}
	audio, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxRecordingBytes))
	var oversized *http.MaxBytesError
	switch {
	case errors.As(err, &oversized):
		http.Error(w, "Recording exceeds 4 MiB", http.StatusRequestEntityTooLarge)
		return
	case err != nil || len(audio) == 0:
		http.Error(w, "Could not read recording", http.StatusBadRequest)
		return
	}

	controller := http.NewResponseController(w)
	// Agent replies may take longer than the signaling server's write timeout.
	if err := controller.SetWriteDeadline(time.Time{}); err != nil {
		http.Error(w, "Could not stream the voice reply", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/x-ndjson")
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	out := json.NewEncoder(w)
	interrupting := r.URL.Query().Get("interrupting") == "1"
	chat.RunRecording(ctx, id, source, interrupting, audio, mediaType, func(event pion.TurnEvent) {
		if ctx.Err() != nil {
			return
		}
		_ = controller.SetWriteDeadline(time.Now().Add(5 * time.Second))
		err := out.Encode(event)
		if err == nil {
			err = controller.Flush()
		}
		_ = controller.SetWriteDeadline(time.Time{})
		if err != nil {
			cancel()
		}
	})
}
