package voice

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/amar-jay/amarcode/crates/amarbot/pion/daemon"
)

const (
	replyRefresh  = 150 * time.Millisecond
	maxReplyPages = 16
)

var errAgentStopped = errors.New("voice agent turn was cancelled")

func (s *session) agentReply(current *turn, text string) (string, error) {
	ctx, cancel := context.WithTimeout(current.ctx, 20*time.Minute)
	defer cancel()
	client := s.chat.Daemon
	instructions := voiceContext
	prompt := daemon.Prompt{ChatID: s.chat.ChatID, AgentID: s.chat.AgentID, Text: text, Context: &instructions}
	stream, err := client.Subscribe(ctx, daemon.EventFilter{ChatID: prompt.ChatID})
	if err != nil {
		return "", errors.New("Could not watch the daemon chat. The voice prompt was not submitted.")
	}
	defer func() { _ = stream.Close() }()
	if !stream.SupportsPromptRequestIDs() {
		_ = stream.Close()
		result, err := client.Prompt(ctx, prompt)
		current.markDelivered()
		if err != nil {
			return "", errors.New("The daemon could not complete this turn. Check the chat for details.")
		}
		return s.readReply(ctx, result)
	}

	s.mu.Lock()
	// A recording turn is queued under its turn ID, so the client can withdraw it.
	requestID := current.requestID
	if requestID == "" {
		requestID = rand.Text()
		current.requestID = requestID
	}
	s.mu.Unlock()
	queue, err := client.EnqueuePrompt(ctx, requestID, prompt)
	if err != nil {
		return "", errors.New("Could not confirm whether the daemon received the voice prompt. Check the chat.")
	}
	s.mu.Lock()
	if (s.turn == current || current.detached) && current.ctx.Err() == nil {
		current.queuedRequestID = requestID
	}
	s.mu.Unlock()
	// The daemon keeps a queued prompt even if this turn is cancelled.
	current.markDelivered()
	var queuePhase string
	observeQueue := func(queue *daemon.PromptQueue) error {
		phase, err := voiceQueuePhase(queue, requestID)
		if err == nil && phase != "" && phase != queuePhase {
			queuePhase = phase
			s.publishCurrent(current, phase, "")
		}
		return err
	}
	if err := observeQueue(&queue); err != nil {
		return "", err
	}

	var identity daemon.PromptResult
	adoptIdentity := func(result daemon.PromptResult) {
		identity = result
		s.mu.Lock()
		defer s.mu.Unlock()
		if (s.turn == current || current.detached) && current.ctx.Err() == nil {
			current.agentTurn = result
			current.queuedRequestID = ""
			s.publish(current, "agent_started", "")
		}
	}
	var daemonInstance string
	var prior string
	var nextRefresh time.Time
	var refresh <-chan time.Time
	timer := time.NewTimer(0)
	timer.Stop()
	defer timer.Stop()

	events := readVoiceEvents(ctx, stream)
	var waiting string
	var recoveries int
	var refreshRetried bool
	resumeReply := func() {
		if refresh == nil {
			timer.Reset(time.Until(nextRefresh))
			refresh = timer.C
		}
	}
	applyWaiting := func(snapshot daemon.SessionSnapshot) {
		phase, matches := voiceRequestPhase(snapshot, identity)
		if !matches || phase == waiting {
			return
		}
		waiting = phase
		if phase == "" {
			phase = "agent_resumed"
		}
		s.publishCurrent(current, phase, "")
	}
	finishReply := func() (string, error) {
		readCtx, stopRead := context.WithTimeout(ctx, 3*time.Second)
		defer stopRead()
		reply, err := s.readReply(readCtx, identity)
		if err == nil {
			s.sendReplyDelta(current, prior, reply)
		}
		return reply, err
	}
	for {
		var event daemon.Event
		select {
		case <-ctx.Done():
			return "", errors.New("Stopped waiting for the voice reply. Check the chat for the agent's reply.")
		case next, ok := <-events:
			if !ok {
				_ = stream.Close()
				if recoveries >= 2 {
					return "", errLostReply
				}
				recoveries++
				s.publishCurrent(current, "reply_reconnecting", "")
				reconnected, detail, err := s.reconnectReply(ctx, prompt.ChatID, identity, requestID, daemonInstance)
				if err != nil {
					return "", err
				}
				stream = reconnected
				snapshot := detail.SessionState
				if daemonInstance == "" {
					daemonInstance = snapshot.DaemonInstanceID
				}
				if identity.UserMessageID == "" {
					if recovered, ok := voiceTurnForRequest(snapshot, prompt.ChatID, requestID); ok {
						adoptIdentity(recovered)
					}
				}
				if identity.UserMessageID == "" {
					events = readVoiceEvents(ctx, stream)
					s.publishCurrent(current, "reply_reconnected", "")
					if err := observeQueue(detail.PromptQueue); err != nil {
						return "", err
					}
					continue
				}
				switch snapshot.Turn.Status {
				case "completed":
					return finishReply()
				case "cancelled":
					return "", errAgentStopped
				case "failed":
					return "", errAgentFailed
				}
				events = readVoiceEvents(ctx, stream)
				s.publishCurrent(current, "reply_reconnected", "")
				applyWaiting(snapshot)
				resumeReply()
				continue
			}
			event = next
		case <-refresh:
			refresh = nil
			nextRefresh = time.Now().Add(replyRefresh)
			readCtx, stopRead := context.WithTimeout(ctx, 2*time.Second)
			reply, err := s.readReply(readCtx, identity)
			stopRead()
			if errors.Is(err, errReadReply) && !refreshRetried {
				refreshRetried = true
				resumeReply()
				continue
			}
			if err != nil || !strings.HasPrefix(reply, prior) {
				continue
			}
			cut := sentenceBoundary(reply[len(prior):])
			if cut != 0 {
				next := reply[:len(prior)+cut]
				s.sendReplyDelta(current, prior, next)
				prior = next
			}
			continue
		}

		switch event.Type {
		case "sessionStateUpdated":
			var update struct {
				Snapshot daemon.SessionSnapshot `json:"snapshot"`
			}
			if json.Unmarshal(event.Payload, &update) != nil || update.Snapshot.ChatID != prompt.ChatID {
				continue
			}
			if daemonInstance == "" {
				daemonInstance = update.Snapshot.DaemonInstanceID
			}
			if identity.UserMessageID != "" {
				applyWaiting(update.Snapshot)
			}
		case "turnUpdated":
			var update struct {
				RequestID     string `json:"request_id"`
				UserMessageID string `json:"user_message_id"`
				RunID         string `json:"run_id"`
				ChatID        string `json:"chat_id"`
				Status        string `json:"status"`
			}
			if json.Unmarshal(event.Payload, &update) != nil || update.ChatID != prompt.ChatID {
				continue
			}
			if identity.UserMessageID == "" && update.Status == "started" && update.RequestID == requestID {
				adoptIdentity(daemon.PromptResult{
					ChatID: update.ChatID, RunID: update.RunID, UserMessageID: update.UserMessageID,
				})
				continue
			}
			if identity.UserMessageID == "" || update.UserMessageID != identity.UserMessageID ||
				update.RunID != identity.RunID {
				continue
			}
			switch update.Status {
			case "completed":
				return finishReply()
			case "cancelled":
				return "", errAgentStopped
			case "failed":
				return "", errAgentFailed
			}
		case "chatUpdated":
			if identity.UserMessageID != "" {
				continue
			}
			readCtx, stopRead := context.WithTimeout(ctx, 2*time.Second)
			detail, err := client.GetChat(readCtx, daemon.ChatQuery{ChatID: prompt.ChatID, MessageLimit: 1})
			stopRead()
			if err == nil {
				if err := observeQueue(detail.PromptQueue); err != nil {
					return "", err
				}
			}
		case "messageUpdated", "messagePartAdded":
			if identity.UserMessageID != "" {
				refreshRetried = false
				resumeReply()
			}
		}
	}
}

var (
	errLostReply   = errors.New("Lost the voice reply stream. Check the chat for the agent's reply.")
	errAgentFailed = errors.New("The agent stopped before completing this voice turn.")
	errReadReply   = errors.New("Could not read the agent reply.")
)

func (s *session) reconnectReply(ctx context.Context, chatID string, identity daemon.PromptResult, requestID, instance string) (*daemon.EventStream, daemon.ChatDetail, error) {
	client := s.chat.Daemon
	stream, err := client.Subscribe(ctx, daemon.EventFilter{ChatID: chatID})
	if err != nil {
		return nil, daemon.ChatDetail{}, errLostReply
	}
	// Subscribe first so changes made during the snapshot read can still be
	// observed. Never submit the prompt again to recover its event stream.
	readCtx, stopRead := context.WithTimeout(ctx, 3*time.Second)
	detail, err := client.GetChat(readCtx, daemon.ChatQuery{ChatID: chatID, MessageLimit: 1})
	stopRead()
	snapshot := detail.SessionState
	matches := matchesVoiceTurn(snapshot, identity)
	if identity.UserMessageID == "" {
		_, started := voiceTurnForRequest(snapshot, chatID, requestID)
		status := voiceQueueJobStatus(detail.PromptQueue, requestID)
		// A worker can claim the job before it publishes the turn identity.
		matches = started || status == "queued" || status == "running"
	}
	if err != nil || (instance != "" && snapshot.DaemonInstanceID != instance) || !matches {
		_ = stream.Close()
		return nil, daemon.ChatDetail{}, errLostReply
	}
	return stream, detail, nil
}

func readVoiceEvents(ctx context.Context, stream *daemon.EventStream) <-chan daemon.Event {
	events := make(chan daemon.Event, 16)
	go func() {
		defer close(events)
		for {
			event, err := stream.Next()
			if err != nil {
				return
			}
			select {
			case events <- event:
			case <-ctx.Done():
				return
			}
		}
	}()
	return events
}

func (s *session) readReply(ctx context.Context, identity daemon.PromptResult) (string, error) {
	query := daemon.ChatQuery{ChatID: identity.ChatID, MessageLimit: 64}
	detail, err := s.chat.Daemon.GetChat(ctx, query)
	if err != nil {
		return "", errReadReply
	}
	reply, found := replyText(detail, identity)
	for pages := 1; !found && pages < maxReplyPages && detail.HasOlderMessages != nil && *detail.HasOlderMessages && len(detail.Messages) > 0; pages++ {
		before := detail.Messages[0].Message.ID
		if before == "" || before == query.BeforeMessageID {
			break
		}
		query.BeforeMessageID = before
		older, err := s.chat.Daemon.GetChat(ctx, query)
		if err != nil {
			return "", errReadReply
		}
		if len(older.Messages) == 0 {
			break
		}
		detail.Messages = append(older.Messages, detail.Messages...)
		detail.HasOlderMessages = older.HasOlderMessages
		reply, found = replyText(detail, identity)
	}
	if !found {
		return "", errReadReply
	}
	if reply == "" {
		return "", errors.New("The agent did not return a spoken reply.")
	}
	return limitText(reply, "…\nThe rest of the reply is in the chat."), nil
}

func (s *session) sendReplyDelta(current *turn, prior, next string) {
	if !strings.HasPrefix(next, prior) {
		return
	}
	delta := next[len(prior):]
	if delta == "" {
		return
	}
	s.publishCurrent(current, "reply_delta", delta)
}

// publishCurrent reports progress for the current turn, or for a detached
// turn whose reply the client still speaks.
func (s *session) publishCurrent(current *turn, phase, text string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if (s.turn == current || current.detached) && current.ctx.Err() == nil {
		s.publish(current, phase, text)
	}
}

func voiceRequestPhase(snapshot daemon.SessionSnapshot, identity daemon.PromptResult) (string, bool) {
	if !matchesVoiceTurn(snapshot, identity) || snapshot.Turn.Status != "started" {
		return "", false
	}
	var phase string
	for _, request := range snapshot.PendingRequests {
		switch request.Kind {
		case "approval":
			return "approval_required", true
		case "input":
			phase = "input_required"
		}
	}
	return phase, true
}

func matchesVoiceTurn(snapshot daemon.SessionSnapshot, identity daemon.PromptResult) bool {
	return snapshot.ChatID == identity.ChatID && snapshot.RunID != nil &&
		*snapshot.RunID == identity.RunID && snapshot.Turn != nil &&
		snapshot.Turn.UserMessageID == identity.UserMessageID
}

func voiceTurnForRequest(snapshot daemon.SessionSnapshot, chatID, requestID string) (daemon.PromptResult, bool) {
	if snapshot.ChatID != chatID || snapshot.RunID == nil || *snapshot.RunID == "" ||
		snapshot.Turn == nil || snapshot.Turn.UserMessageID == "" || snapshot.Turn.RequestID == nil ||
		requestID == "" || *snapshot.Turn.RequestID != requestID {
		return daemon.PromptResult{}, false
	}
	return daemon.PromptResult{ChatID: chatID, RunID: *snapshot.RunID, UserMessageID: snapshot.Turn.UserMessageID}, true
}

// Hold incomplete sentences until more text arrives. Newline boundaries also
// work for lists and code snippets whose lines have no terminal punctuation.
func sentenceBoundary(text string) int {
	var end int
	var previous rune
	for i, char := range text {
		next := i + utf8.RuneLen(char)
		switch char {
		case '\n', '。', '！', '？':
			end = next
		case '.', '!', '?':
			if next == len(text) {
				if char != '.' || !unicode.IsDigit(previous) {
					end = next
				}
			} else if following, _ := utf8.DecodeRuneInString(text[next:]); unicode.IsSpace(following) {
				end = next
			}
		}
		previous = char
	}
	return end
}

func voiceQueuePhase(queue *daemon.PromptQueue, requestID string) (string, error) {
	switch voiceQueueJobStatus(queue, requestID) {
	case "failed", "interrupted":
		return "", errors.New("The daemon could not start the queued voice prompt. Check the chat.")
	case "queued":
		if queue.Paused {
			return "agent_queue_paused", nil
		}
		return "agent_queued", nil
	}
	return "", nil
}

func voiceQueueJobStatus(queue *daemon.PromptQueue, requestID string) string {
	if queue == nil || requestID == "" {
		return ""
	}
	for _, job := range queue.Items {
		if job.ID == requestID {
			return job.Status
		}
	}
	return ""
}
