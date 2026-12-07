package pion

import (
	"context"
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"sync"
	"time"

	"github.com/pion/webrtc/v4"
)

// Session supplies the media and turn handlers for one peer. Media and control
// callbacks run concurrently. An interrupt acknowledgement reports acceptance.
type Session struct {
	OnAudio     func(*webrtc.TrackRemote)
	OnSpeech    func(SpeechEvent)
	OnInterrupt func(InterruptEvent) bool
	OnControl   func(emit func(TurnEvent))
	// OnAgentInterrupt can acknowledge an agent stop after the control callback returns.
	OnAgentInterrupt func(InterruptEvent, func(bool))
}

type OfferHandler struct {
	Configuration webrtc.Configuration
	// NewSession receives a context canceled when the peer closes and a track for
	// sending Opus RTP. The audio handler owns reads from the incoming track.
	NewSession func(context.Context, *webrtc.TrackLocalStaticRTP) Session
}

func (handler OfferHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		http.Error(w, "Expected POST", http.StatusMethodNotAllowed)
		return
	}
	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "application/json" {
		http.Error(w, "Expected application/json", http.StatusUnsupportedMediaType)
		return
	}
	var offer webrtc.SessionDescription
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
	if err := decoder.Decode(&offer); err != nil || offer.Type != webrtc.SDPTypeOffer || offer.SDP == "" {
		http.Error(w, "Invalid SDP offer", http.StatusBadRequest)
		return
	}
	if decoder.Decode(new(any)) != io.EOF {
		http.Error(w, "Invalid SDP offer body", http.StatusBadRequest)
		return
	}

	peer, err := webrtc.NewPeerConnection(handler.Configuration)
	if err != nil {
		http.Error(w, "Could not create peer", http.StatusInternalServerError)
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	closePeer := sync.OnceFunc(func() {
		cancel()
		_ = peer.Close()
	})
	keepPeer := false
	defer func() {
		if !keepPeer {
			closePeer()
		}
	}()

	out, err := webrtc.NewTrackLocalStaticRTP(webrtc.RTPCodecCapability{
		MimeType:  webrtc.MimeTypeOpus,
		ClockRate: 48000,
		Channels:  2,
	}, "amarbot-audio", "amarbot")
	if err != nil {
		http.Error(w, "Could not create audio track", http.StatusInternalServerError)
		return
	}
	sender, err := peer.AddTrack(out)
	if err != nil {
		http.Error(w, "Could not attach audio track", http.StatusInternalServerError)
		return
	}
	go func() {
		for {
			if _, _, err := sender.ReadRTCP(); err != nil {
				return
			}
		}
	}()

	var session Session
	if handler.NewSession != nil {
		session = handler.NewSession(ctx, out)
	}
	peer.OnTrack(func(track *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		if track.Kind() == webrtc.RTPCodecTypeAudio && session.OnAudio != nil {
			session.OnAudio(track)
			return
		}
		for {
			if _, _, err := track.ReadRTP(); err != nil {
				return
			}
		}
	})
	var control sync.Once
	peer.OnDataChannel(func(channel *webrtc.DataChannel) {
		bound := false
		if channel.Label() == controlChannel {
			control.Do(func() {
				bindControl(channel, session)
				channel.OnClose(closePeer)
				bound = true
			})
		}
		if !bound {
			_ = channel.Close()
		}
	})

	connectTimer := time.AfterFunc(20*time.Second, closePeer)
	defer func() {
		if !keepPeer {
			connectTimer.Stop()
		}
	}()
	peer.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		switch state {
		case webrtc.PeerConnectionStateConnected:
			connectTimer.Stop()
		case webrtc.PeerConnectionStateFailed:
			connectTimer.Stop()
			closePeer()
		case webrtc.PeerConnectionStateClosed:
			connectTimer.Stop()
			cancel()
		}
	})

	if err := peer.SetRemoteDescription(offer); err != nil {
		http.Error(w, "Could not apply SDP offer", http.StatusBadRequest)
		return
	}
	answer, err := peer.CreateAnswer(nil)
	if err != nil {
		http.Error(w, "Could not create SDP answer", http.StatusBadRequest)
		return
	}
	gathered := webrtc.GatheringCompletePromise(peer)
	if err := peer.SetLocalDescription(answer); err != nil {
		http.Error(w, "Could not apply SDP answer", http.StatusInternalServerError)
		return
	}
	gatherCtx, stopGathering := context.WithTimeout(r.Context(), 10*time.Second)
	defer stopGathering()
	select {
	case <-gathered:
	case <-gatherCtx.Done():
		http.Error(w, "ICE gathering timed out", http.StatusGatewayTimeout)
		return
	}
	local := peer.LocalDescription()
	if local == nil {
		http.Error(w, "Missing SDP answer", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	keepPeer = json.NewEncoder(w).Encode(local) == nil
}
