package voice

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/amar-jay/amarcode/crates/amarbot/pion"
	"github.com/amar-jay/amarcode/crates/amarbot/pion/daemon"
	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

const (
	fixtureChat = "voice-chat"
	fixtureRun  = "voice-run"
	fixtureUser = "voice-user-message"
)

func TestCaptureLimitDoesNotCutOffAudioTail(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	current := newTurn(ctx, cancel, "")
	current.endedAt = time.Now()
	current.timer = time.NewTimer(time.Hour)
	defer current.timer.Stop()
	s := &session{turn: current}

	s.finishCapture(current, true)
	if s.turn != current || current.captured {
		t.Fatal("duration callback ended a capture while the audio tail was pending")
	}

	s.finishCapture(current, false)
	if s.turn != nil || !current.captured {
		t.Fatal("audio tail callback did not finish the capture")
	}
}

func TestRunRecordingStreamsReply(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	fixture := newVoiceFixture(t, ctx, "direct recording")
	chat := Chat{Daemon: fixture.client, ChatID: fixtureChat, AgentID: "test-agent"}
	var phases []string
	var reply string
	chat.RunRecording(ctx, "recording-1", "manual", false, []byte("webm fixture"), "audio/webm", func(event pion.TurnEvent) {
		phases = append(phases, event.Phase)
		if event.Phase == "reply_delta" {
			fixture.complete()
		}
		if event.Phase == "reply" {
			reply = event.Text
		}
	})
	if reply != "First sentence. Second sentence. Final sentence." || fixture.submissions.Load() != 1 {
		t.Fatalf("unexpected recording reply %q with events %v", reply, phases)
	}
}

func TestHandsFreeSpeechIsCheckedForIntent(t *testing.T) {
	for _, test := range []struct {
		name, source              string
		notAddressed, unsupported bool
		checks, submissions       int32
		last                      string
	}{
		{name: "addressed hands-free speech is sent", source: "voice_activity", checks: 1, submissions: 1, last: "reply"},
		{name: "speech for someone else is not sent", source: "voice_activity", notAddressed: true, checks: 1, last: "ignored"},
		{name: "an older daemon lets speech through", source: "voice_activity", unsupported: true, checks: 1, submissions: 1, last: "reply"},
		{name: "push-to-talk speech is not checked", source: "manual", notAddressed: true, submissions: 1, last: "reply"},
	} {
		t.Run(test.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			fixture := newVoiceFixture(t, ctx, "direct recording")
			fixture.notAddressed = test.notAddressed
			fixture.intentUnsupported = test.unsupported
			chat := Chat{Daemon: fixture.client, ChatID: fixtureChat, AgentID: "test-agent"}
			var last pion.TurnEvent
			chat.RunRecording(ctx, "recording-1", test.source, false, []byte("webm fixture"), "audio/webm", func(event pion.TurnEvent) {
				last = event
				if event.Phase == "reply_delta" {
					fixture.complete()
				}
			})
			if last.Phase != test.last || fixture.intentChecks.Load() != test.checks ||
				fixture.submissions.Load() != test.submissions {
				t.Fatalf("ended with %q after %d checks and %d submissions",
					last.Phase, fixture.intentChecks.Load(), fixture.submissions.Load())
			}
			if test.last == "ignored" && last.Text != "Describe the change." {
				t.Fatalf("ignored turn did not carry its transcript: %q", last.Text)
			}
		})
	}
}

func TestWebRTCVoiceTurn(t *testing.T) {
	for _, mode := range []string{"speak to completion", "read a reply spanning message pages", "interrupt streamed speech", "stop exact agent turn", "recover the same reply stream", "recover a completed reply", "recover after missing the start event", "cancel a paused prompt", "cancel a prompt starting during removal", "cancel from the turn snapshot"} {
		t.Run(mode, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
			defer cancel()
			fixture := newVoiceFixture(t, ctx, mode)
			chat := Chat{Daemon: fixture.client, ChatID: fixtureChat, AgentID: "test-agent"}
			offer := pion.OfferHandler{NewSession: chat.NewSession}
			mic, control, messages := openVoicePeer(t, ctx, offer)

			sendVoiceControl(t, control, map[string]string{
				"type": "speech", "turnId": "voice-1", "phase": "started", "source": "manual",
			})
			waitVoiceMessage(t, ctx, messages, "turn", "listening")
			for range 8 {
				// An Opus silence frame is enough to exercise RTP and Ogg. The
				// scripted daemon supplies a transcript independent of audio.
				if err := mic.WriteSample(media.Sample{
					Data: []byte{0xf8, 0xff, 0xfe}, Duration: 20 * time.Millisecond,
				}); err != nil {
					t.Fatal(err)
				}
				time.Sleep(20 * time.Millisecond)
			}
			sendVoiceControl(t, control, map[string]string{
				"type": "speech", "turnId": "voice-1", "phase": "ended", "source": "manual",
			})
			transcript := waitVoiceMessage(t, ctx, messages, "turn", "transcript")
			if transcript.Text != "Describe the change." {
				t.Fatalf("unexpected transcript %q", transcript.Text)
			}
			if mode == "recover after missing the start event" {
				waitVoiceMessage(t, ctx, messages, "turn", "reply_reconnecting")
				waitVoiceMessage(t, ctx, messages, "turn", "agent_started")
				waitVoiceMessage(t, ctx, messages, "turn", "reply_reconnected")
				delta := waitVoiceMessage(t, ctx, messages, "turn", "reply_delta")
				if delta.Text != "First sentence." {
					t.Fatalf("unexpected recovered reply delta %q", delta.Text)
				}
				fixture.complete()
				waitVoiceMessage(t, ctx, messages, "turn", "reply_delta")
				reply := waitVoiceMessage(t, ctx, messages, "turn", "reply")
				if reply.Text != "First sentence. Second sentence. Final sentence." || fixture.submissions.Load() != 1 {
					t.Fatalf("unexpected recovered reply %q after %d submissions", reply.Text, fixture.submissions.Load())
				}
				return
			}
			if mode == "cancel a prompt starting during removal" || mode == "cancel from the turn snapshot" {
				waitVoiceMessage(t, ctx, messages, "turn", "agent_queue_paused")
				sendVoiceControl(t, control, map[string]string{
					"type": "interrupt", "id": "cancel-starting", "targetId": "voice-1",
					"scope": "agent", "reason": "user_stop",
				})
				if fixture.failRemoval != nil {
					waitVoiceMessage(t, ctx, messages, "turn", "agent_started")
					close(fixture.failRemoval)
				}
				waitAgentStop(t, ctx, messages)
				return
			}
			if mode == "cancel a paused prompt" {
				waitVoiceMessage(t, ctx, messages, "turn", "agent_queue_paused")
				fixture.events <- nil
				waitVoiceMessage(t, ctx, messages, "turn", "reply_reconnecting")
				waitVoiceMessage(t, ctx, messages, "turn", "reply_reconnected")
				sendVoiceControl(t, control, map[string]string{
					"type": "interrupt", "id": "cancel-queued", "targetId": "voice-1",
					"scope": "agent", "reason": "user_stop",
				})
				waitAgentStop(t, ctx, messages)
				if got := fixture.submissions.Load(); got != 1 {
					t.Fatalf("expected one prompt submission after reconnect, got %d", got)
				}
				return
			}

			delta := waitVoiceMessage(t, ctx, messages, "turn", "reply_delta")
			if delta.TurnID != "voice-1" || delta.Text != "First sentence." {
				t.Fatalf("unexpected first reply delta %+v", delta)
			}
			if mode == "stop exact agent turn" {
				sendVoiceControl(t, control, map[string]string{
					"type": "interrupt", "id": "stop-agent", "targetId": "voice-1",
					"scope": "agent", "reason": "user_stop",
				})
				sendVoiceControl(t, control, map[string]string{"type": "ping", "id": "while-stopping"})
				waitVoiceMessage(t, ctx, messages, "pong", "")
				close(fixture.finishCancel)
				waitAgentStop(t, ctx, messages)
				return
			}

			fixture.pendingRequest("other-turn", "input")
			fixture.pendingRequest(fixtureUser, "approval")
			waitVoiceMessage(t, ctx, messages, "turn", "approval_required")
			fixture.pendingRequest(fixtureUser, "approval")
			fixture.pendingRequest(fixtureUser, "")
			waitVoiceMessage(t, ctx, messages, "turn", "agent_resumed")

			if mode == "recover a completed reply" {
				fixture.finished.Store(true)
				fixture.events <- nil
				waitVoiceMessage(t, ctx, messages, "turn", "reply_reconnecting")
				delta := waitVoiceMessage(t, ctx, messages, "turn", "reply_delta")
				if delta.Text != " Second sentence. Final sentence." {
					t.Fatalf("expected only the unread reply after reconnect, got %q", delta.Text)
				}
				reply := waitVoiceMessage(t, ctx, messages, "turn", "reply")
				if reply.Text != "First sentence. Second sentence. Final sentence." {
					t.Fatalf("unexpected recovered reply %q", reply.Text)
				}
				if got := fixture.submissions.Load(); got != 1 {
					t.Fatalf("expected one prompt submission, got %d", got)
				}
				return
			}

			if mode == "recover the same reply stream" {
				fixture.events <- nil
				waitVoiceMessage(t, ctx, messages, "turn", "reply_reconnecting")
				waitVoiceMessage(t, ctx, messages, "turn", "reply_reconnected")
			}

			if mode == "interrupt streamed speech" {
				sendVoiceControl(t, control, map[string]string{
					"type": "interrupt", "id": "interrupt-1", "targetId": "voice-1",
					"scope": "response", "reason": "barge_in",
				})
				waitVoiceMessage(t, ctx, messages, "turn", "interrupted")
				ack := waitVoiceMessage(t, ctx, messages, "interrupt_ack", "")
				if !ack.Accepted {
					t.Fatal("voice interrupt was declined")
				}
				fixture.complete()
				sendVoiceControl(t, control, map[string]string{"type": "ping", "id": "sync"})
				waitVoiceMessage(t, ctx, messages, "pong", "")
				return
			}

			fixture.nextSentence()
			// The next sentence must arrive without a daemon completion event
			// or a second message notification to trigger the refresh.
			delta = waitVoiceMessage(t, ctx, messages, "turn", "reply_delta")
			if delta.Text != " Second sentence." {
				t.Fatalf("unexpected second reply delta %+v", delta)
			}
			fixture.complete()
			delta = waitVoiceMessage(t, ctx, messages, "turn", "reply_delta")
			if delta.Text != " Final sentence." {
				t.Fatalf("unexpected final reply delta %+v", delta)
			}
			reply := waitVoiceMessage(t, ctx, messages, "turn", "reply")
			if reply.Text != "First sentence. Second sentence. Final sentence." {
				t.Fatalf("unexpected terminal reply %+v", reply)
			}
			if fixture.submissions.Load() != 1 {
				t.Fatalf("the voice prompt was submitted %d times", fixture.submissions.Load())
			}
		})
	}
}

func waitAgentStop(t *testing.T, ctx context.Context, messages <-chan voiceMessage) {
	t.Helper()
	acknowledged, interrupted := false, false
	for !acknowledged || !interrupted {
		select {
		case message := <-messages:
			if message.Type == "interrupt_ack" {
				if !message.Accepted {
					t.Fatal("targeted agent stop was declined")
				}
				acknowledged = true
			}
			if message.Phase == "interrupted" {
				interrupted = true
			}
			if message.Phase == "error" || message.Phase == "reply" {
				t.Fatalf("unexpected terminal event after stopping: %+v", message)
			}
		case <-ctx.Done():
			t.Fatalf("missing agent-stop acknowledgment or interrupted event: %v", ctx.Err())
		}
	}
}

type voiceMessage struct {
	pion.TurnEvent
	Type     string `json:"type"`
	Accepted bool   `json:"accepted"`
}

func waitVoiceMessage(t *testing.T, ctx context.Context, messages <-chan voiceMessage, kind, phase string) voiceMessage {
	t.Helper()
	for {
		select {
		case message := <-messages:
			if message.Type == kind && message.Phase == phase {
				return message
			}
			if message.Phase == "error" || message.Phase == "reply" || message.Phase == "reply_delta" ||
				message.Phase == "approval_required" || message.Phase == "input_required" {
				t.Fatalf("while waiting for %s/%s got %+v", kind, phase, message)
			}
		case <-ctx.Done():
			t.Fatalf("waiting for %s/%s: %v", kind, phase, ctx.Err())
		}
	}
}

func openVoicePeer(t *testing.T, ctx context.Context, handler pion.OfferHandler) (*webrtc.TrackLocalStaticSample, *webrtc.DataChannel, <-chan voiceMessage) {
	t.Helper()
	peer, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = peer.Close() })
	mic, err := webrtc.NewTrackLocalStaticSample(webrtc.RTPCodecCapability{
		MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2,
	}, "fixture-mic", "fixture")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := peer.AddTrack(mic); err != nil {
		t.Fatal(err)
	}
	control, err := peer.CreateDataChannel("amarbot.control.v1", nil)
	if err != nil {
		t.Fatal(err)
	}
	open := make(chan struct{})
	control.OnOpen(func() { close(open) })
	messages := make(chan voiceMessage, 32)
	control.OnMessage(func(raw webrtc.DataChannelMessage) {
		var event voiceMessage
		if err := json.Unmarshal(raw.Data, &event); err != nil {
			t.Errorf("bad voice message: %v", err)
			return
		}
		select {
		case messages <- event:
		case <-ctx.Done():
		}
	})
	offer, err := peer.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	gathered := webrtc.GatheringCompletePromise(peer)
	if err := peer.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	select {
	case <-gathered:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	payload, err := json.Marshal(peer.LocalDescription())
	if err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodPost, "/offer", bytes.NewReader(payload)).WithContext(ctx)
	request.Header.Set("Content-Type", "application/json")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("offer failed (%d): %s", response.Code, response.Body.String())
	}
	var answer webrtc.SessionDescription
	if err := json.Unmarshal(response.Body.Bytes(), &answer); err != nil {
		t.Fatal(err)
	}
	if err := peer.SetRemoteDescription(answer); err != nil {
		t.Fatal(err)
	}
	select {
	case <-open:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	return mic, control, messages
}

func sendVoiceControl(t *testing.T, control *webrtc.DataChannel, event map[string]string) {
	t.Helper()
	body, err := json.Marshal(event)
	if err != nil {
		t.Fatal(err)
	}
	if err := control.SendText(string(body)); err != nil {
		t.Fatal(err)
	}
}

type voiceFixture struct {
	client             *daemon.Client
	events             chan map[string]any
	secondReady        atomic.Bool
	finished           atomic.Bool
	submissions        atomic.Int32
	intentChecks       atomic.Int32
	notAddressed       bool
	intentUnsupported  bool
	paused             bool
	queued             atomic.Value
	failRemoval        chan struct{}
	finishCancel       chan struct{}
	dropStart          bool
	failFirstRead      atomic.Bool
	cancelFromSnapshot bool
	paginateReply      bool
	// Reported as intent.action for interrupting speech.
	action        string
	interruptions atomic.Int32
	cancels       atomic.Int32
	removals      atomic.Int32
	// Reported as intent.reply: Amarbot answers itself.
	reply string
	// Holds the first non-interrupting transcription until closed.
	holdTranscription chan struct{}
	heldOnce          atomic.Bool
}

func newVoiceFixture(t *testing.T, ctx context.Context, mode string) *voiceFixture {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	client, err := daemon.NewLocal(listener.Addr().String())
	if err != nil {
		_ = listener.Close()
		t.Fatal(err)
	}
	fixture := &voiceFixture{client: client, events: make(chan map[string]any, 16)}
	switch mode {
	case "speak to completion":
		fixture.failFirstRead.Store(true)
	case "read a reply spanning message pages":
		fixture.paginateReply = true
	case "cancel a paused prompt":
		fixture.paused = true
	case "cancel a prompt starting during removal":
		fixture.paused = true
		fixture.failRemoval = make(chan struct{})
	case "cancel from the turn snapshot":
		fixture.paused = true
		fixture.cancelFromSnapshot = true
	case "stop exact agent turn":
		fixture.finishCancel = make(chan struct{})
	case "recover after missing the start event":
		fixture.dropStart = true
	}
	var handlers sync.WaitGroup
	handlers.Add(1)
	go func() {
		defer handlers.Done()
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			handlers.Add(1)
			go func() {
				defer handlers.Done()
				defer conn.Close()
				stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
				defer stop()
				if err := fixture.serve(ctx, conn); err != nil && ctx.Err() == nil {
					t.Errorf("daemon fixture: %v", err)
				}
			}()
		}
	}()
	t.Cleanup(func() {
		_ = listener.Close()
		handlers.Wait()
	})
	return fixture
}

func (f *voiceFixture) serve(ctx context.Context, conn net.Conn) error {
	var request struct {
		Method string
		Params json.RawMessage
	}
	if err := json.NewDecoder(conn).Decode(&request); err != nil {
		return err
	}
	out := json.NewEncoder(conn)
	result := func(value any) error {
		return out.Encode(map[string]any{"result": value})
	}
	switch request.Method {
	case "transcribe_audio":
		var audio struct {
			AudioBase64  string `json:"audio_base64"`
			MimeType     string `json:"mime_type"`
			IntentChatID string `json:"intent_chat_id"`
			Interrupting bool   `json:"interrupting"`
		}
		if err := json.Unmarshal(request.Params, &audio); err != nil {
			return err
		}
		if f.holdTranscription != nil && !audio.Interrupting && !f.heldOnce.Swap(true) {
			select {
			case <-f.holdTranscription:
			case <-ctx.Done():
				return nil
			}
		}
		reply := map[string]any{"text": "Describe the change."}
		if audio.Interrupting {
			f.interruptions.Add(1)
			if f.action != "" {
				reply["intent"] = map[string]any{"addressed": true, "checked": true, "action": f.action}
			}
		}
		if audio.IntentChatID != "" {
			f.intentChecks.Add(1)
			if audio.IntentChatID != fixtureChat {
				return fmt.Errorf("intent judged for the wrong chat: %q", audio.IntentChatID)
			}
			if !f.intentUnsupported {
				reply["intent"] = map[string]bool{"addressed": !f.notAddressed, "checked": true}
			}
		}
		if f.reply != "" {
			reply["intent"] = map[string]any{"addressed": true, "checked": true, "reply": f.reply}
		}
		data, err := base64.StdEncoding.DecodeString(audio.AudioBase64)
		if err == nil && audio.MimeType == "audio/webm" && string(data) == "webm fixture" {
			return result(reply)
		}
		if err != nil || audio.MimeType != "audio/ogg" ||
			!bytes.HasPrefix(data, []byte("OggS")) || !bytes.Contains(data, []byte("OpusHead")) ||
			!bytes.Contains(data, []byte{0xf8, 0xff, 0xfe}) {
			return fmt.Errorf("not the expected Ogg/Opus audio")
		}
		return result(reply)
	case "subscribe_events":
		if err := result(map[string]bool{"subscribed": true, "prompt_request_ids": true}); err != nil {
			return err
		}
		for {
			select {
			case event := <-f.events:
				if event == nil {
					return nil
				}
				if err := out.Encode(map[string]any{"event": event}); err != nil {
					return nil
				}
			case <-ctx.Done():
				return nil
			}
		}
	case "enqueue_prompt":
		f.submissions.Add(1)
		var params struct {
			RequestID string        `json:"request_id"`
			Prompt    daemon.Prompt `json:"prompt"`
		}
		if err := json.Unmarshal(request.Params, &params); err != nil {
			return err
		}
		if params.RequestID == "" || params.Prompt.Text != "Describe the change." || params.Prompt.ChatID != fixtureChat {
			return fmt.Errorf("wrong queued prompt: %+v", params)
		}
		f.queued.Store(params.RequestID)
		if f.dropStart {
			f.events <- nil
			return result(daemon.PromptQueue{})
		}
		if f.paused {
			return result(map[string]any{
				"paused": true,
				"items":  []map[string]string{{"id": params.RequestID, "status": "queued"}},
			})
		}
		f.event("turnUpdated", map[string]string{
			"chat_id": fixtureChat, "run_id": fixtureRun, "user_message_id": "other-turn",
			"request_id": "unrelated-request", "status": "started",
		})
		f.event("turnUpdated", map[string]string{
			"chat_id": fixtureChat, "run_id": fixtureRun, "user_message_id": fixtureUser,
			"request_id": params.RequestID, "status": "started",
		})
		f.event("messageUpdated", map[string]string{"message_id": "voice-reply"})
		return result(daemon.PromptQueue{})
	case "update_prompt_queue":
		var params struct {
			ChatID string `json:"chat_id"`
			Action string `json:"action"`
			ID     string `json:"id"`
		}
		if err := json.Unmarshal(request.Params, &params); err != nil {
			return err
		}
		if params.ChatID != fixtureChat || params.Action != "remove" || f.queued.Load() != params.ID {
			return fmt.Errorf("wrong queued cancellation: %+v", params)
		}
		if f.cancelFromSnapshot {
			return out.Encode(map[string]string{"error": "This message has already started or was removed"})
		}
		if f.failRemoval != nil {
			f.event("turnUpdated", map[string]string{
				"chat_id": fixtureChat, "run_id": fixtureRun, "user_message_id": fixtureUser,
				"request_id": params.ID, "status": "started",
			})
			select {
			case <-f.failRemoval:
				return out.Encode(map[string]string{"error": "This message has already started or was removed"})
			case <-ctx.Done():
				return nil
			}
		}
		f.removals.Add(1)
		return result(daemon.PromptQueue{Paused: true})
	case "cancel_turn":
		var target struct {
			ChatID        string `json:"chat_id"`
			RunID         string `json:"run_id"`
			UserMessageID string `json:"user_message_id"`
		}
		if err := json.Unmarshal(request.Params, &target); err != nil {
			return err
		}
		if target.ChatID != fixtureChat || target.RunID != fixtureRun || target.UserMessageID != fixtureUser {
			return fmt.Errorf("wrong cancellation target: %+v", target)
		}
		f.cancels.Add(1)
		if f.action != "" {
			// Interruption tests watch only the new prompt's events.
			return result(daemon.CancelResult{ChatID: target.ChatID, Cancelled: true})
		}
		if f.finishCancel != nil {
			select {
			case <-f.finishCancel:
			case <-ctx.Done():
				return nil
			}
		}
		f.event("turnUpdated", map[string]string{
			"chat_id": target.ChatID, "run_id": target.RunID, "user_message_id": target.UserMessageID,
			"status": "cancelled",
		})
		return result(daemon.CancelResult{ChatID: target.ChatID, Cancelled: true})
	case "get_chat":
		if f.failFirstRead.Swap(false) {
			return out.Encode(map[string]string{"error": "Temporary reply read failure"})
		}
		if f.paused && !f.cancelFromSnapshot {
			return result(map[string]any{
				"prompt_queue": map[string]any{
					"paused": true,
					"items": []map[string]any{
						{"id": f.queued.Load(), "status": "queued"},
					},
				},
			})
		}
		reply := "First sentence. Second"
		if f.secondReady.Load() {
			reply = "First sentence. Second sentence."
		}
		if f.finished.Load() {
			reply = "First sentence. Second sentence. Final sentence."
		}
		messages := []map[string]any{
			{"message": map[string]string{
				"id": "other-turn", "role": "user", "content": "Previous prompt", "agent_run_id": fixtureRun,
			}},
			{"message": map[string]string{
				"id": "other-reply", "role": "assistant", "content": "Previous unrelated reply.", "agent_run_id": fixtureRun,
			}},
			{"message": map[string]string{
				"id": fixtureUser, "role": "user", "content": "Describe the change.", "agent_run_id": fixtureRun,
			}},
			{"message": map[string]string{
				"id": "voice-reply", "role": "assistant", "content": reply, "agent_run_id": fixtureRun,
			}},
		}
		if f.paginateReply {
			var query struct {
				BeforeMessageID string `json:"before_message_id"`
			}
			if err := json.Unmarshal(request.Params, &query); err != nil {
				return err
			}
			if query.BeforeMessageID == "assistant-0" {
				return result(map[string]any{"messages": messages[:3], "has_older_messages": false})
			}
			if query.BeforeMessageID != "" {
				return fmt.Errorf("unexpected message cursor %q", query.BeforeMessageID)
			}
			page := make([]map[string]any, 0, 64)
			for index := range 63 {
				page = append(page, map[string]any{"message": map[string]string{
					"id": fmt.Sprintf("assistant-%d", index), "role": "assistant", "agent_run_id": fixtureRun,
				}})
			}
			page = append(page, messages[3])
			return result(map[string]any{"messages": page, "has_older_messages": true})
		}
		status := "started"
		if f.finished.Load() {
			status = "completed"
		}
		return result(map[string]any{
			"chat":     map[string]string{"id": fixtureChat},
			"messages": messages,
			"session_state": map[string]any{
				"chat_id": fixtureChat, "run_id": fixtureRun,
				"turn": map[string]any{"user_message_id": fixtureUser, "status": status, "request_id": f.queued.Load()},
			},
		})
	default:
		return fmt.Errorf("unexpected RPC %q", request.Method)
	}
}

func (f *voiceFixture) nextSentence() {
	f.secondReady.Store(true)
	f.event("messageUpdated", map[string]string{"message_id": "voice-reply"})
}

func (f *voiceFixture) complete() {
	f.finished.Store(true)
	f.event("turnUpdated", map[string]string{
		"chat_id": fixtureChat, "run_id": fixtureRun, "user_message_id": fixtureUser, "status": "completed",
	})
}

func (f *voiceFixture) pendingRequest(userMessageID, kind string) {
	var pending []map[string]string
	if kind != "" {
		pending = append(pending, map[string]string{"kind": kind, "request_id": "fixture-request"})
	}
	f.events <- map[string]any{
		"type": "sessionStateUpdated",
		"payload": map[string]any{"snapshot": map[string]any{
			"chat_id": fixtureChat, "run_id": fixtureRun, "pending_requests": pending,
			"turn": map[string]string{"user_message_id": userMessageID, "status": "started"},
		}},
	}
}

func (f *voiceFixture) event(name string, payload map[string]string) {
	f.events <- map[string]any{"type": name, "payload": payload}
}

func TestNewSpeechDetachesAnUndeliveredTurn(t *testing.T) {
	var published []pion.TurnEvent
	s := &session{ctx: context.Background(), emit: func(event pion.TurnEvent) {
		published = append(published, event)
	}}
	ctx, cancel := context.WithCancel(s.ctx)
	previous := newTurn(ctx, cancel, "voice-1")
	previous.endedAt = time.Now()
	previous.captured = true
	s.turn = previous

	s.speech(pion.SpeechEvent{TurnID: "voice-2", Phase: "started"})
	next := s.turn
	if next == nil || next.id != "voice-2" || !previous.detached || next.after == nil {
		t.Fatal("new speech did not detach the transcribing turn")
	}
	defer next.timer.Stop()
	if previous.ctx.Err() != nil {
		t.Fatal("detaching canceled the turn before its prompt reached the daemon")
	}
	previous.markDelivered()
	select {
	case <-next.after:
	default:
		t.Fatal("the next turn is not ordered after the detached turn")
	}

	// The detached turn keeps publishing so the client can speak its reply.
	s.publishCurrent(previous, "reply_delta", "Earlier answer.")
	if previous.ctx.Err() != nil || len(published) == 0 || published[len(published)-1].TurnID != "voice-1" {
		t.Fatal("the detached turn stopped before its reply")
	}

	// Further speech keeps the delivered reply: whether to stop it waits
	// until that speech is understood.
	s.mu.Lock()
	s.discardTurn("")
	s.mu.Unlock()
	s.speech(pion.SpeechEvent{TurnID: "voice-3", Phase: "started"})
	defer s.turn.timer.Stop()
	for _, event := range published {
		if event.TurnID == "voice-1" && event.Phase == "interrupted" {
			t.Fatal("new speech interrupted the delivered detached turn")
		}
	}
	if previous.ctx.Err() != nil || len(s.background) != 1 || !s.turn.interrupting {
		t.Fatal("new speech released the delivered detached turn")
	}
}

func TestDetachedTurnPublishesItsReply(t *testing.T) {
	var published []pion.TurnEvent
	s := &session{ctx: context.Background(), emit: func(event pion.TurnEvent) {
		published = append(published, event)
	}}
	ctx, cancel := context.WithCancel(s.ctx)
	previous := newTurn(ctx, cancel, "voice-1")
	previous.endedAt = time.Now()
	previous.captured = true
	s.turn = previous
	s.speech(pion.SpeechEvent{TurnID: "voice-2", Phase: "started"})
	defer s.turn.timer.Stop()

	s.finish(previous, "reply", "Earlier answer.")
	last := published[len(published)-1]
	if last.TurnID != "voice-1" || last.Phase != "reply" || last.Text != "Earlier answer." {
		t.Fatalf("unexpected final event %+v", last)
	}
	if previous.ctx.Err() == nil || len(s.background) != 0 || s.turn.id != "voice-2" {
		t.Fatal("finishing the detached turn should release only it")
	}
}

func TestNewSpeechKeepsADeliveredTurnWorking(t *testing.T) {
	s := &session{ctx: context.Background()}
	ctx, cancel := context.WithCancel(s.ctx)
	previous := newTurn(ctx, cancel, "voice-1")
	previous.endedAt = time.Now()
	previous.markDelivered()
	s.turn = previous

	s.speech(pion.SpeechEvent{TurnID: "voice-2", Phase: "started"})
	defer s.turn.timer.Stop()
	if !previous.detached || previous.ctx.Err() != nil || s.turn.after != nil || !s.turn.interrupting {
		t.Fatal("new speech should leave the delivered turn working in the background")
	}
}

func TestNewSpeechDiscardsATurnStillCapturing(t *testing.T) {
	s := &session{ctx: context.Background()}
	ctx, cancel := context.WithCancel(s.ctx)
	previous := newTurn(ctx, cancel, "voice-1")
	s.turn = previous

	s.speech(pion.SpeechEvent{TurnID: "voice-2", Phase: "started"})
	defer s.turn.timer.Stop()
	if previous.detached || previous.ctx.Err() == nil || s.turn.after != nil {
		t.Fatal("new speech should discard a turn that never finished capturing")
	}
}

func TestSpeechStartedOverPlaybackIsInterrupting(t *testing.T) {
	s := &session{ctx: context.Background()}
	s.speech(pion.SpeechEvent{TurnID: "voice-1", Phase: "started", Interrupting: true})
	defer s.turn.timer.Stop()
	if !s.turn.interrupting {
		t.Fatal("the client's interrupting flag was lost")
	}
}

func TestInterruptingSpeechActions(t *testing.T) {
	for _, test := range []struct {
		action               string
		last                 string
		submissions, cancels int32
	}{
		{action: "status", last: "reply"},
		{action: "prompt", last: "reply", submissions: 1},
		{action: "backchannel", last: "ignored"},
		{action: "pause", last: "ignored"},
		{action: "resume", last: "ignored"},
		{action: "stop_speaking", last: "ignored"},
		{action: "stop_work", last: "ignored", cancels: 1},
		{action: "replace", last: "reply", submissions: 1, cancels: 1},
	} {
		t.Run(test.action, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			fixture := newVoiceFixture(t, ctx, "direct recording")
			fixture.action = test.action
			chat := Chat{Daemon: fixture.client, ChatID: fixtureChat, AgentID: "test-agent"}
			var last pion.TurnEvent
			chat.RunRecording(ctx, "recording-1", "manual", true, []byte("webm fixture"), "audio/webm", func(event pion.TurnEvent) {
				last = event
				if event.Phase == "reply_delta" {
					fixture.complete()
				}
			})
			if last.Phase != test.last || last.Action != test.action ||
				fixture.interruptions.Load() != 1 || fixture.submissions.Load() != test.submissions ||
				fixture.cancels.Load() != test.cancels {
				t.Fatalf("ended with %+v after %d submissions and %d cancellations",
					last, fixture.submissions.Load(), fixture.cancels.Load())
			}
		})
	}
}

func TestSpeechWithoutInterruptionCarriesNoAction(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	fixture := newVoiceFixture(t, ctx, "direct recording")
	fixture.action = "stop_work"
	chat := Chat{Daemon: fixture.client, ChatID: fixtureChat, AgentID: "test-agent"}
	var last pion.TurnEvent
	chat.RunRecording(ctx, "recording-1", "manual", false, []byte("webm fixture"), "audio/webm", func(event pion.TurnEvent) {
		last = event
		if event.Phase == "reply_delta" {
			fixture.complete()
		}
	})
	if last.Phase != "reply" || last.Action != "" || fixture.interruptions.Load() != 0 || fixture.cancels.Load() != 0 {
		t.Fatalf("unexpected interruption handling: %+v", last)
	}
}

func TestAmarbotAnswersItselfWithoutTheAgent(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	fixture := newVoiceFixture(t, ctx, "direct recording")
	fixture.reply = "Hey! The build is passing."
	chat := Chat{Daemon: fixture.client, ChatID: fixtureChat, AgentID: "test-agent"}
	var phases []string
	var last pion.TurnEvent
	chat.RunRecording(ctx, "recording-1", "voice_activity", false, []byte("webm fixture"), "audio/webm", func(event pion.TurnEvent) {
		phases = append(phases, event.Phase)
		last = event
	})
	if last.Phase != "reply" || last.Text != fixture.reply || fixture.submissions.Load() != 0 {
		t.Fatalf("ended with %+v after %v and %d submissions", last, phases, fixture.submissions.Load())
	}
}

// Speech spoken before "stop" or "do this instead" is part of what the user
// is stopping, even if it has not reached the agent yet.
func newDetachedPair(t *testing.T, ctx context.Context, fixture *voiceFixture) (*session, *turn, *turn, *eventLog) {
	t.Helper()
	log := &eventLog{}
	s := &session{ctx: ctx, chat: Chat{Daemon: fixture.client, ChatID: fixtureChat, AgentID: "test-agent"}, emit: log.add}
	s.speech(pion.SpeechEvent{TurnID: "voice-1", Phase: "started", Source: "manual"})
	previous := s.turn
	previous.timer.Stop()
	previous.endedAt = time.Now()
	previous.captured = true
	s.speech(pion.SpeechEvent{TurnID: "voice-2", Phase: "started", Source: "manual"})
	next := s.turn
	next.timer.Stop()
	next.endedAt = time.Now()
	next.captured = true
	return s, previous, next, log
}

type eventLog struct {
	mu     sync.Mutex
	events []pion.TurnEvent
}

func (l *eventLog) add(event pion.TurnEvent) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.events = append(l.events, event)
}

func (l *eventLog) has(turnID, phase string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, event := range l.events {
		if event.TurnID == turnID && event.Phase == phase {
			return true
		}
	}
	return false
}

func TestStopCancelsSpeechStillBeingTranscribed(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	fixture := newVoiceFixture(t, ctx, "direct recording")
	fixture.action = "stop_work"
	fixture.holdTranscription = make(chan struct{})
	s, previous, next, log := newDetachedPair(t, ctx, fixture)

	done := make(chan struct{})
	go func() {
		defer close(done)
		s.processAudio(previous, []byte("webm fixture"), "audio/webm")
	}()
	for !fixture.heldOnce.Load() {
		time.Sleep(time.Millisecond)
	}
	s.processAudio(next, []byte("webm fixture"), "audio/webm")
	<-done
	if fixture.submissions.Load() != 0 || !log.has("voice-1", "interrupted") || !log.has("voice-2", "ignored") {
		t.Fatalf("stop let earlier speech through: %d submissions, events %+v", fixture.submissions.Load(), log.events)
	}
	if len(s.background) != 0 {
		t.Fatal("the stopped turn stayed in the background")
	}
}

func TestReplaceRemovesAnEarlierQueuedPrompt(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	fixture := newVoiceFixture(t, ctx, "cancel a paused prompt")
	fixture.action = "replace"
	s, previous, next, log := newDetachedPair(t, ctx, fixture)

	go s.processAudio(previous, []byte("webm fixture"), "audio/webm")
	for !log.has("voice-1", "agent_queue_paused") {
		time.Sleep(time.Millisecond)
	}
	go s.processAudio(next, []byte("webm fixture"), "audio/webm")
	for !log.has("voice-2", "agent_queue_paused") {
		if ctx.Err() != nil {
			t.Fatalf("the replacement was not queued: %+v", log.events)
		}
		time.Sleep(time.Millisecond)
	}
	if fixture.removals.Load() != 1 || !log.has("voice-1", "interrupted") || fixture.submissions.Load() != 2 {
		t.Fatalf("replace kept the earlier prompt: %d removals, %d submissions, events %+v",
			fixture.removals.Load(), fixture.submissions.Load(), log.events)
	}
}
