package main

import (
	"context"
	"log"
	"mime"
	"net/http"
	"os"
	"time"

	"github.com/amar-jay/amarcode/crates/amarbot/pion"
	"github.com/amar-jay/amarcode/crates/amarbot/pion/daemon"
	"github.com/amar-jay/amarcode/crates/amarbot/pion/voice"
)

func main() {
	mux := http.NewServeMux()
	mux.Handle("/offer", voiceOffer())
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})

	server := &http.Server{
		Addr:              "127.0.0.1:8788",
		Handler:           localRequests(mux),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      15 * time.Second,
	}
	log.Printf("Amarbot signaling listening on http://%s", server.Addr)
	log.Fatal(server.ListenAndServe())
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
		if err != nil || mediaType != "application/json" {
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
			handler.NewSession = (voice.Chat{Daemon: client, ChatID: targetChat, AgentID: targetAgent}).NewSession
		}
		handler.ServeHTTP(w, r)
	})
}
