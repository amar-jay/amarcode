package main

import (
	"log"
	"net/http"
	"time"

	"github.com/amar-jay/amarcode/crates/amarbot/pion"
)

func main() {
	mux := http.NewServeMux()
	mux.Handle("/offer", pion.OfferHandler{})
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})

	server := &http.Server{
		Addr:              "127.0.0.1:8788",
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      15 * time.Second,
	}
	log.Printf("Amarbot signaling listening on http://%s", server.Addr)
	log.Fatal(server.ListenAndServe())
}
