package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"testing"
	"time"
)

func TestLocalAddress(t *testing.T) {
	for _, address := range []string{"", "127.0.0.1:43822", "[::1]:43821"} {
		if _, err := NewLocal(address); err != nil {
			t.Errorf("NewLocal(%q): %v", address, err)
		}
	}
	for _, address := range []string{"192.0.2.1:43821", "example.com:43821", "127.0.0.1:0"} {
		if _, err := NewLocal(address); err == nil {
			t.Errorf("NewLocal(%q) accepted an invalid local endpoint", address)
		}
	}
}

func TestSubscriptionAndCancelUseSeparateConnections(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()

	client, err := NewLocal(listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	subscription := expectRPC(t, listener, "subscribe_events", `{"chat_id":"chat-1"}`,
		"{\"result\":{\"subscribed\":true}}\n"+
			"{\"event\":{\"type\":\"sessionStateUpdated\",\"payload\":{\"snapshot\":{\"chat_id\":\"chat-1\",\"revision\":2}}}}\n")
	stream, err := client.Subscribe(ctx, EventFilter{ChatID: "chat-1"})
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Close()

	event, err := stream.Next()
	if err != nil || event.Type != "sessionStateUpdated" {
		t.Fatalf("initial event: %+v, %v", event, err)
	}
	var update struct{ Snapshot SessionSnapshot }
	if err := json.Unmarshal(event.Payload, &update); err != nil || update.Snapshot.Revision != 2 {
		t.Fatalf("snapshot: %+v, %v", update, err)
	}

	cancelRPC := expectRPC(t, listener, "cancel", `{"chat_id":"chat-1"}`,
		"{\"result\":{\"cancelled\":true,\"chat_id\":\"chat-1\"}}\n")
	result, err := client.CancelChat(ctx, "chat-1")
	if err != nil || !result.Cancelled {
		t.Fatalf("cancel chat: %+v, %v", result, err)
	}

	cancel()
	if _, err := stream.Next(); !errors.Is(err, context.Canceled) {
		t.Fatalf("read after context cancellation: %v", err)
	}
	for _, handled := range []<-chan error{subscription, cancelRPC} {
		if err := <-handled; err != nil {
			t.Fatal(err)
		}
	}
}

func expectRPC(t *testing.T, listener net.Listener, method, params, reply string) <-chan error {
	t.Helper()
	done := make(chan error, 1)
	go func() {
		conn, err := listener.Accept()
		if err != nil {
			done <- err
			return
		}
		defer conn.Close()
		if err := conn.SetDeadline(time.Now().Add(5 * time.Second)); err != nil {
			done <- err
			return
		}
		var request struct {
			Method string
			Params json.RawMessage
		}
		if err := json.NewDecoder(conn).Decode(&request); err != nil {
			done <- err
			return
		}
		if request.Method != method || string(request.Params) != params {
			done <- fmt.Errorf("unexpected %s RPC: %s", request.Method, request.Params)
			return
		}
		if _, err := io.WriteString(conn, reply); err != nil {
			done <- err
			return
		}
		_, err = io.Copy(io.Discard, conn)
		done <- err
	}()
	return done
}
