package main

import (
	"context"
	"fmt"
	"io"
	"log"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"os"
	"time"

	"github.com/amar-jay/amarcode/crates/amarbot/pion"
	"github.com/amar-jay/amarcode/crates/amarbot/pion/daemon"
	"github.com/amar-jay/amarcode/crates/amarbot/pion/voice"
)

func main() {
	mux := http.NewServeMux()
	voice := voiceOffer()
	mux.Handle("/offer", voice)
	mux.Handle("/recording", voice)
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})

	handler := localRequests(mux)
	if token := os.Getenv("AMARBOT_TOKEN"); token != "" {
		handler = requireToken(token, handler)
	}
	server := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      15 * time.Second,
	}
	listener, err := loopbackListener(os.Getenv("AMARBOT_ADDR"))
	if err != nil {
		log.Fatal(err)
	}
	// A host application reads this line to learn the bound port.
	fmt.Printf("AMARBOT_LISTENING %s\n", listener.Addr())
	if os.Getenv("AMARBOT_EXIT_WITH_STDIN") == "1" {
		// The host keeps stdin open for its lifetime, so the peer cannot
		// outlive it even if the host is killed without cleanup.
		go func() {
			_, _ = io.Copy(io.Discard, os.Stdin)
			os.Exit(0)
		}()
	}
	log.Printf("Amarbot signaling listening on http://%s", listener.Addr())
	log.Fatal(server.Serve(listener))
}

func loopbackListener(addr string) (net.Listener, error) {
	if addr == "" {
		addr = "127.0.0.1:8788"
	}
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, fmt.Errorf("invalid AMARBOT_ADDR %q: %w", addr, err)
	}
	if ip, err := netip.ParseAddr(host); err != nil || !ip.IsLoopback() {
		return nil, fmt.Errorf("AMARBOT_ADDR must be a loopback IP address, got %q", addr)
	}
	return net.Listen("tcp", addr)
}

// The standalone command can bind to a fixed chat or allow a trusted local
// development host to select an existing chat during signaling.
func voiceOffer() http.Handler {
	chatID, agentID := os.Getenv("AMARBOT_CHAT_ID"), os.Getenv("AMARBOT_AGENT_ID")
	selectChat := os.Getenv("AMARBOT_ALLOW_LOCAL_CHAT_SELECTION") == "1"
	if (chatID == "") != (agentID == "") {
		log.Fatal("Set both AMARBOT_CHAT_ID and AMARBOT_AGENT_ID to bind a fixed chat")
	}
	if selectChat && chatID != "" {
		log.Fatal("Choose either fixed chat binding or local chat selection")
	}
	var client *daemon.Client
	if selectChat || chatID != "" {
		var err error
		client, err = daemon.NewLocal(os.Getenv("AMARCODE_DAEMON_ADDR"))
		if err != nil {
			log.Fatal(err)
		}
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "Expected POST", http.StatusMethodNotAllowed)
			return
		}
		mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		recording := r.URL.Path == "/recording"
		if err != nil || (!recording && mediaType != "application/json") {
			http.Error(w, "Expected application/json", http.StatusUnsupportedMediaType)
			return
		}
		requestChat := r.URL.Query().Get("chat_id")
		requestAgent := r.URL.Query().Get("agent_id")
		targetChat, targetAgent := chatID, agentID
		if selectChat {
			targetChat, targetAgent = requestChat, requestAgent
		}
		if (selectChat || requestChat != "" || requestAgent != "") &&
			(targetChat == "" || targetAgent == "" || targetChat != requestChat || targetAgent != requestAgent) {
			http.Error(w, "This Amarbot peer is not configured for the selected chat and agent", http.StatusConflict)
			return
		}

		handler := pion.OfferHandler{}
		if targetChat != "" {
			ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
			defer cancel()
			if detail, err := client.GetChat(ctx, daemon.ChatQuery{ChatID: targetChat, MessageLimit: 1}); err != nil || detail.Chat.ID != targetChat {
				http.Error(w, "The selected chat is unavailable to the local daemon", http.StatusNotFound)
				return
			}
			chat := voice.Chat{Daemon: client, ChatID: targetChat, AgentID: targetAgent}
			if recording {
				serveRecording(w, r, chat, mediaType)
				return
			}
			handler.NewSession = chat.NewSession
		} else if recording {
			http.Error(w, "The Amarbot peer has no daemon chat configured", http.StatusConflict)
			return
		}
		handler.ServeHTTP(w, r)
	})
}
