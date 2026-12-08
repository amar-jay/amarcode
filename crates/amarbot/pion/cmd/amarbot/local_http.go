package main

import (
	"crypto/subtle"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
)

// A loopback listener alone does not constrain the browser's Host and Origin.
// Keep developer conversations local, including when Vite proxies the offer.
func localRequests(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		if !localAuthority(request.Host) || !sameLocalOrigin(request) {
			http.Error(w, "Amarbot requires a same-origin loopback host", http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, request)
	})
}

func localAuthority(authority string) bool {
	parsed, err := url.Parse("http://" + authority)
	if err != nil || parsed.Host != authority {
		return false
	}
	host := parsed.Hostname()
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip, err := netip.ParseAddr(host)
	return err == nil && ip.IsLoopback()
}

func sameLocalOrigin(request *http.Request) bool {
	switch origins := request.Header.Values("Origin"); len(origins) {
	case 0:
		return true // Native local clients do not send an Origin.
	case 1:
		origin, err := url.Parse(origins[0])
		return err == nil && (origin.Scheme == "http" || origin.Scheme == "https") &&
			origin.User == nil && strings.EqualFold(origin.Host, request.Host) &&
			origin.Path == "" && origin.RawQuery == "" && !origin.ForceQuery && origin.Fragment == ""
	default:
		return false
	}
}

// A desktop host launches the peer with a per-launch token so other local
// processes cannot open voice sessions on its daemon connection.
func requireToken(token string, next http.Handler) http.Handler {
	expected := []byte("Bearer " + token)
	return http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		if subtle.ConstantTimeCompare([]byte(request.Header.Get("Authorization")), expected) != 1 {
			http.Error(w, "Amarbot requires the host token", http.StatusUnauthorized)
			return
		}
		next.ServeHTTP(w, request)
	})
}
