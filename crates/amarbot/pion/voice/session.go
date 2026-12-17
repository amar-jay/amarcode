// Package voice connects a WebRTC peer to a specific Amarcode chat.
package voice

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"sync"
	"time"

	"github.com/amar-jay/amarcode/crates/amarbot/pion"
	"github.com/amar-jay/amarcode/crates/amarbot/pion/daemon"
	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media/oggwriter"
)

const (
	// Matches maxTurnMs in the TypeScript client.
	maxTurnDuration = 2 * time.Minute
	audioTail       = 150 * time.Millisecond
	maxAudioBytes   = 2 << 20
)

type Chat struct {
	Daemon  *daemon.Client
	ChatID  string
	AgentID string
}

func (chat Chat) NewSession(ctx context.Context, _ *webrtc.TrackLocalStaticRTP) pion.Session {
	session := &session{ctx: ctx, chat: chat}
	context.AfterFunc(ctx, session.close)
	return pion.Session{
		OnAudio:          session.readAudio,
		OnSpeech:         session.speech,
		OnInterrupt:      session.interrupt,
		OnAgentInterrupt: session.stopAgent,
		OnControl: func(emit func(pion.TurnEvent)) {
			session.mu.Lock()
			defer session.mu.Unlock()
			session.emit = emit
		},
	}
}

type session struct {
	ctx  context.Context
	chat Chat

	mu   sync.Mutex
	turn *turn
	// Detached turns still delivering their prompt or speaking their reply.
	background    map[*turn]struct{}
	emit          func(pion.TurnEvent)
	receivingOpus bool
	stoppingAgent bool
}

type turn struct {
	id string
	// "manual" or "voice_activity"; hands-free speech is checked for intent.
	source          string
	ctx             context.Context
	cancel          context.CancelFunc
	timer           *time.Timer
	endedAt         time.Time
	audio           bytes.Buffer
	writer          *oggwriter.Writer
	ogg             *oggwriter.Track
	captured        bool
	agentTurn       daemon.PromptResult
	queuedRequestID string

	// Newer speech replaced this turn before its prompt reached the daemon.
	// It still delivers the prompt and publishes its reply, which the client
	// speaks after the newer speech is captured.
	detached bool
	// Closed once the prompt reaches the daemon or the turn ends.
	delivered     chan struct{}
	deliveredOnce sync.Once
	// The previous turn's delivered channel, to keep prompts in spoken order.
	after <-chan struct{}
}

func newTurn(ctx context.Context, cancel context.CancelFunc, id string) *turn {
	return &turn{id: id, ctx: ctx, cancel: cancel, delivered: make(chan struct{})}
}

func (t *turn) markDelivered() {
	t.deliveredOnce.Do(func() { close(t.delivered) })
}

func (t *turn) isDelivered() bool {
	select {
	case <-t.delivered:
		return true
	default:
		return false
	}
}

func (s *session) speech(event pion.SpeechEvent) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ctx.Err() != nil {
		return
	}
	if event.Phase == "started" {
		if s.turn != nil && s.turn.id == event.TurnID {
			return
		}
		s.releaseDeliveredBackground()
		after := s.detachUndeliveredTurn()
		if after == nil {
			s.discardTurn("interrupted")
		}
		ctx, cancel := context.WithCancel(s.ctx)
		current := newTurn(ctx, cancel, event.TurnID)
		current.source = event.Source
		current.after = after
		s.turn = current
		current.timer = time.AfterFunc(maxTurnDuration, func() { s.finishCapture(current, true) })
		s.publish(current, "listening", "")
		return
	}
	if current := s.turn; current != nil && current.id == event.TurnID && current.endedAt.IsZero() {
		current.endedAt = time.Now()
		current.timer.Stop()
		// Media and data use different transports. Accept a bounded audio tail.
		current.timer = time.AfterFunc(audioTail, func() { s.finishCapture(current, false) })
	}
}

func (s *session) readAudio(track *webrtc.TrackRemote) {
	s.mu.Lock()
	codec := track.Codec().RTPCodecCapability
	accept := !s.receivingOpus && strings.EqualFold(codec.MimeType, webrtc.MimeTypeOpus)
	if accept {
		s.receivingOpus = true
	}
	s.mu.Unlock()
	defer func() {
		if accept {
			s.mu.Lock()
			s.receivingOpus = false
			s.mu.Unlock()
		}
	}()
	for {
		packet, _, err := track.ReadRTP()
		if err != nil {
			return
		}
		if !accept {
			continue
		}
		s.mu.Lock()
		current := s.turn
		if current != nil && !current.captured {
			if current.writer == nil {
				current.writer, err = oggwriter.NewWriter(&current.audio,
					oggwriter.WithSampleRate(codec.ClockRate),
					oggwriter.WithChannelCount(codec.Channels),
				)
				if err == nil {
					current.ogg, err = current.writer.NewTrack(packet.SSRC)
				}
			}
			if err == nil {
				err = current.ogg.WriteRTP(packet)
			}
			if err != nil || current.audio.Len() > maxAudioBytes {
				s.publish(current, "error", "Could not capture this voice turn.")
				s.discardTurn("")
			}
		}
		s.mu.Unlock()
	}
}

// detachUndeliveredTurn lets a turn whose speech has ended keep going when
// new speech starts, so the daemon still receives what the user said. It
// returns the detached turn's delivery signal, or nil if there was none.
// Called while mu is held.
func (s *session) detachUndeliveredTurn() <-chan struct{} {
	previous := s.turn
	if previous == nil || previous.endedAt.IsZero() || previous.isDelivered() {
		return nil
	}
	s.turn = nil
	previous.detached = true
	if s.background == nil {
		s.background = map[*turn]struct{}{}
	}
	s.background[previous] = struct{}{}
	return previous.delivered
}

// releaseDeliveredBackground stops detached turns whose prompt already reached
// the daemon: new speech interrupts their replies, as it does the current
// turn's. Undelivered turns continue so what the user said is not lost.
// Called while mu is held.
func (s *session) releaseDeliveredBackground() {
	for current := range s.background {
		if current.isDelivered() {
			s.publish(current, "interrupted", "")
			s.endTurn(current)
		}
	}
}

// endTurn releases current, which may already be detached. Called while mu is held.
func (s *session) endTurn(current *turn) {
	if s.turn == current {
		s.discardTurn("")
		return
	}
	delete(s.background, current)
	current.cancel()
	current.markDelivered()
	if current.writer != nil {
		_ = current.writer.Close()
	}
}

func (s *session) finishCapture(current *turn, reachedLimit bool) {
	s.mu.Lock()
	if (s.turn != current && !current.detached) || current.captured || current.ctx.Err() != nil {
		s.mu.Unlock()
		return
	}
	// The duration callback may already be waiting for the lock when speech ends.
	if reachedLimit && !current.endedAt.IsZero() {
		s.mu.Unlock()
		return
	}
	current.captured = true
	current.timer.Stop()
	if current.endedAt.IsZero() {
		current.endedAt = time.Now()
	}
	if current.writer == nil || current.writer.Close() != nil {
		if s.turn == current {
			s.publish(current, "error", "No usable speech audio was captured.")
		}
		s.endTurn(current)
		s.mu.Unlock()
		return
	}
	current.writer = nil
	audio := current.audio.Bytes()
	if s.turn == current {
		s.publish(current, "transcribing", "")
	}
	s.mu.Unlock()
	s.processAudio(current, audio, "audio/ogg")
}

// RunRecording processes one completed recording and emits its turn events.
// Canceling ctx stops delivery and any RPCs still in flight.
func (chat Chat) RunRecording(ctx context.Context, id, source string, audio []byte, mimeType string, emit func(pion.TurnEvent)) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	current := newTurn(ctx, cancel, id)
	current.source = source
	current.endedAt = time.Now()
	s := &session{ctx: ctx, chat: chat, turn: current, emit: emit}
	s.publish(current, "transcribing", "")
	s.processAudio(current, audio, mimeType)
}

func (s *session) processAudio(current *turn, audio []byte, mimeType string) {
	defer current.markDelivered()
	// Hands-free speech is judged for intent beside transcription.
	var intentChat string
	if current.source == "voice_activity" {
		intentChat = s.chat.ChatID
	}
	transcription, err := s.chat.Daemon.TranscribeAudio(current.ctx, audio, mimeType, intentChat, s.chat.ChatID)
	text := transcription.Text
	if err != nil {
		var rpcError *daemon.RPCError
		message := "Could not contact the Amarcode daemon to transcribe this turn."
		switch {
		case errors.Is(err, context.DeadlineExceeded):
			message = "Transcription took too long. Try speaking again."
		case errors.As(err, &rpcError):
			switch rpcError.Message {
			case "unknown method: transcribe_audio":
				message = "This Amarcode daemon does not support transcription. Update the daemon to use voice."
			case "The transcription came back empty. Try speaking again.":
				message = "No speech was recognized. Try speaking again."
			default:
				message = "The transcription service could not process the recording. Try speaking again."
			}
		}
		s.finish(current, "error", message)
		return
	}
	text = strings.TrimSpace(text)
	if isSilenceTranscript(text) {
		s.finish(current, "error", "No speech was recognized.")
		return
	}
	s.mu.Lock()
	if (s.turn != current && !current.detached) || current.ctx.Err() != nil {
		s.mu.Unlock()
		return
	}
	if s.turn == current {
		s.publish(current, "transcript", limitText(text, "…"))
	}
	s.mu.Unlock()
	// A daemon without the check leaves Intent nil, and the speech goes through.
	if intent := transcription.Intent; intentChat != "" && intent != nil && !intent.Addressed {
		s.finish(current, "ignored", limitText(text, "…"))
		return
	}
	if current.after != nil {
		select {
		case <-current.after:
		case <-current.ctx.Done():
			return
		}
	}

	reply, err := s.agentReply(current, text)
	if errors.Is(err, errAgentStopped) {
		s.finish(current, "interrupted", "")
		return
	}
	if err != nil {
		s.finish(current, "error", err.Error())
		return
	}
	s.finish(current, "reply", reply)
}

func replyText(detail daemon.ChatDetail, result daemon.PromptResult) (string, bool) {
	var found bool
	var replies []string
	for _, item := range detail.Messages {
		message := item.Message
		if message.ID == result.UserMessageID {
			found = true
			continue
		}
		if !found {
			continue
		}
		if message.Role == "user" {
			break
		}
		if message.Role == "assistant" && message.AgentRunID != nil && *message.AgentRunID == result.RunID {
			if text := strings.TrimSpace(message.Content); text != "" {
				replies = append(replies, text)
			}
		}
	}
	return strings.Join(replies, "\n\n"), found
}

func (s *session) interrupt(event pion.InterruptEvent) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if event.Scope != "response" || s.turn == nil || s.turn.id != event.TargetID {
		return false
	}
	s.discardTurn("interrupted")
	return true
}

func (s *session) stopAgent(event pion.InterruptEvent, acknowledge func(bool)) {
	s.mu.Lock()
	current := s.turn
	if event.Reason != "user_stop" || current == nil || current.id != event.TargetID || s.stoppingAgent {
		s.mu.Unlock()
		acknowledge(false)
		return
	}
	target := current.agentTurn
	requestID := current.queuedRequestID
	s.stoppingAgent = true
	s.mu.Unlock()
	go func() {
		accepted := s.cancelAgent(current, target, requestID)
		s.mu.Lock()
		s.stoppingAgent = false
		s.mu.Unlock()
		acknowledge(accepted)
	}()
}

func (s *session) cancelAgent(current *turn, target daemon.PromptResult, requestID string) bool {
	ctx, cancel := context.WithTimeout(s.ctx, 4*time.Second)
	defer cancel()
	if target.UserMessageID == "" {
		if requestID == "" {
			return false
		}
		if err := s.chat.Daemon.RemoveQueuedPrompt(ctx, s.chat.ChatID, requestID); err != nil {
			// The daemon may have started this request while removal was in flight.
			s.mu.Lock()
			target = current.agentTurn
			s.mu.Unlock()
			if target.UserMessageID == "" {
				detail, err := s.chat.Daemon.GetChat(ctx, daemon.ChatQuery{ChatID: s.chat.ChatID, MessageLimit: 1})
				if err != nil {
					return false
				}
				var found bool
				target, found = voiceTurnForRequest(detail.SessionState, s.chat.ChatID, requestID)
				if !found {
					return false
				}
			}
		}
	}
	if target.UserMessageID != "" {
		result, err := s.chat.Daemon.CancelTurn(ctx, target)
		if err != nil || !result.Cancelled {
			return false
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.turn == current {
		s.discardTurn("interrupted")
	}
	return true
}

func (s *session) close() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.discardTurn("")
}

func (s *session) finish(current *turn, phase, text string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if (s.turn == current || current.detached) && current.ctx.Err() == nil {
		s.publish(current, phase, text)
		s.endTurn(current)
	}
}

// These helpers are called while mu is held.
func (s *session) discardTurn(phase string) {
	current := s.turn
	if current == nil {
		return
	}
	s.turn = nil
	current.cancel()
	current.markDelivered()
	if current.timer != nil {
		current.timer.Stop()
	}
	if current.writer != nil {
		_ = current.writer.Close()
	}
	if phase != "" {
		s.publish(current, phase, "")
	}
}

func (s *session) publish(current *turn, phase, text string) {
	if s.emit == nil {
		return
	}
	var elapsed int64
	if !current.endedAt.IsZero() {
		elapsed = time.Since(current.endedAt).Milliseconds()
	}
	s.emit(pion.TurnEvent{Phase: phase, TurnID: current.id, Text: text, ElapsedMS: elapsed})
}

func limitText(text, continuation string) string {
	const maxRunes = 2000
	runes := []rune(text)
	if len(runes) > maxRunes {
		return string(runes[:maxRunes]) + continuation
	}
	return text
}
