package pion

import (
	"encoding/json"

	"github.com/pion/webrtc/v4"
)

const controlChannel = "amarbot.control.v1"

type SpeechEvent struct {
	TurnID string `json:"turnId"`
	Phase  string `json:"phase"`
	Source string `json:"source"`
	// The speech began over agent work or a reply that is still playing.
	Interrupting bool `json:"interrupting,omitempty"`
}

type InterruptEvent struct {
	ID       string `json:"id"`
	TargetID string `json:"targetId"`
	Scope    string `json:"scope"`
	Reason   string `json:"reason"`
}

type TurnEvent struct {
	Phase     string `json:"phase"`
	TurnID    string `json:"turnId"`
	Text      string `json:"text,omitempty"`
	ElapsedMS int64  `json:"elapsedMs"`
	// What interrupting speech asked for, once classified; see VoiceAction.
	Action string `json:"action,omitempty"`
}

func (event SpeechEvent) valid() bool {
	return validID(event.TurnID) &&
		(event.Phase == "started" || event.Phase == "ended") &&
		(event.Source == "manual" || event.Source == "voice_activity")
}

func (event InterruptEvent) valid() bool {
	return validID(event.ID) && validID(event.TargetID) &&
		(event.Scope == "playback" || event.Scope == "response" || event.Scope == "agent") &&
		(event.Reason == "barge_in" || event.Reason == "user_stop" || event.Reason == "superseded")
}

func validID(id string) bool {
	return len(id) > 0 && len(id) <= 128
}

func bindControl(channel *webrtc.DataChannel, session Session) {
	if session.OnControl != nil {
		session.OnControl(func(event TurnEvent) {
			sendControl(channel, struct {
				Type string `json:"type"`
				TurnEvent
			}{"turn", event})
		})
	}

	channel.OnMessage(func(message webrtc.DataChannelMessage) {
		if !message.IsString || len(message.Data) > 4096 {
			sendControlError(channel)
			return
		}
		var event struct {
			Type string `json:"type"`
			SpeechEvent
			InterruptEvent
		}
		if err := json.Unmarshal(message.Data, &event); err != nil {
			sendControlError(channel)
			return
		}
		switch {
		case event.Type == "ping" && validID(event.ID):
			sendControl(channel, struct {
				Type string `json:"type"`
				ID   string `json:"id"`
			}{"pong", event.ID})
		case event.Type == "speech" && event.SpeechEvent.valid():
			if session.OnSpeech != nil {
				session.OnSpeech(event.SpeechEvent)
			}
		case event.Type == "interrupt" && event.InterruptEvent.valid():
			acknowledge := func(accepted bool) {
				sendControl(channel, struct {
					Type     string `json:"type"`
					ID       string `json:"id"`
					Accepted bool   `json:"accepted"`
				}{"interrupt_ack", event.ID, accepted})
			}
			if event.Scope == "agent" && session.OnAgentInterrupt != nil {
				session.OnAgentInterrupt(event.InterruptEvent, acknowledge)
			} else {
				acknowledge(session.OnInterrupt != nil && session.OnInterrupt(event.InterruptEvent))
			}
		default:
			sendControlError(channel)
		}
	})
}

func sendControlError(channel *webrtc.DataChannel) {
	sendControl(channel, struct {
		Type    string `json:"type"`
		Message string `json:"message"`
	}{"error", "Invalid Amarbot control message"})
}

func sendControl(channel *webrtc.DataChannel, event any) {
	data, err := json.Marshal(event)
	if err == nil {
		// The channel may close between receiving the request and replying.
		_ = channel.SendText(string(data))
	}
}
