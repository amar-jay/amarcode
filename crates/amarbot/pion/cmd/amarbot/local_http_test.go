package main

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestLocalSignalingRequests(t *testing.T) {
	for _, test := range []struct {
		name    string
		host    string
		origins []string
		status  int
	}{
		{"native loopback", "127.0.0.1:8788", nil, http.StatusNoContent},
		{"developer proxy", "localhost:1420", []string{"http://localhost:1420"}, http.StatusNoContent},
		{"IPv6 loopback", "[::1]:8788", []string{"http://[::1]:8788"}, http.StatusNoContent},
		{"cross-port", "localhost:1420", []string{"http://localhost:3000"}, http.StatusForbidden},
		{"cross-origin", "localhost:1420", []string{"https://example.test"}, http.StatusForbidden},
		{"opaque origin", "localhost:1420", []string{"null"}, http.StatusForbidden},
		{"rebound host", "example.test:8788", []string{"http://example.test:8788"}, http.StatusForbidden},
		{"LAN host", "192.168.1.20:8788", nil, http.StatusForbidden},
		{"duplicate origin", "localhost:1420", []string{"http://localhost:1420", "https://example.test"}, http.StatusForbidden},
	} {
		t.Run(test.name, func(t *testing.T) {
			request := httptest.NewRequest(http.MethodPost, "/offer", nil)
			request.Host = test.host
			for _, origin := range test.origins {
				request.Header.Add("Origin", origin)
			}
			response := httptest.NewRecorder()
			localRequests(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(http.StatusNoContent)
			})).ServeHTTP(response, request)
			if response.Code != test.status {
				t.Errorf("got %d, want %d", response.Code, test.status)
			}
		})
	}
}

func TestHostToken(t *testing.T) {
	handler := requireToken("secret", http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	for _, test := range []struct {
		header string
		status int
	}{
		{"Bearer secret", http.StatusNoContent},
		{"", http.StatusUnauthorized},
		{"Bearer wrong", http.StatusUnauthorized},
		{"secret", http.StatusUnauthorized},
	} {
		request := httptest.NewRequest(http.MethodPost, "/offer", nil)
		if test.header != "" {
			request.Header.Set("Authorization", test.header)
		}
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		if response.Code != test.status {
			t.Errorf("%q: got %d, want %d", test.header, response.Code, test.status)
		}
	}
}

func TestLoopbackListener(t *testing.T) {
	listener, err := loopbackListener("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	listener.Close()
	for _, addr := range []string{"0.0.0.0:0", "localhost:0", "192.168.1.20:0", "nonsense"} {
		if listener, err := loopbackListener(addr); err == nil {
			listener.Close()
			t.Errorf("%s: expected refusal", addr)
		}
	}
}
