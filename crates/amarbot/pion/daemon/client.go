// Package daemon connects Amarbot to Amarcode's local JSON-line RPC listener.
package daemon

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"time"

	"github.com/amar-jay/amarcode/crates/amarbot/pion/daemon/protocol"
)

const (
	DefaultAddress   = "127.0.0.1:43821"
	requestTimeout   = 30 * time.Second
	subscribeTimeout = 5 * time.Second
)

type Client struct {
	address string
}

// NewLocal accepts an explicit loopback IP and port, or an empty address for
// the standard daemon listener. The TCP protocol has no authentication.
func NewLocal(address string) (*Client, error) {
	if address == "" {
		address = DefaultAddress
	}
	endpoint, err := netip.ParseAddrPort(address)
	if err != nil || !endpoint.Addr().IsLoopback() || endpoint.Port() == 0 {
		return nil, errors.New("daemon TCP RPC requires a loopback IP and nonzero port")
	}
	return &Client{address: endpoint.String()}, nil
}

type RPCError struct {
	Method  string
	Message string
}

func (err *RPCError) Error() string {
	return fmt.Sprintf("daemon %s: %s", err.Method, err.Message)
}

type connection struct {
	net.Conn
	in   *bufio.Scanner
	stop func() bool
}

func (client *Client) dial(ctx context.Context, timeout time.Duration) (*connection, error) {
	dialer := net.Dialer{Timeout: timeout}
	conn, err := dialer.DialContext(ctx, "tcp", client.address)
	if err != nil {
		return nil, err
	}
	in := bufio.NewScanner(conn)
	in.Buffer(make([]byte, 4096), protocol.MaxRPCMessageBytes+1)
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	return &connection{Conn: conn, in: in, stop: stop}, nil
}

func (conn *connection) Close() error {
	conn.stop()
	return conn.Conn.Close()
}

type envelope struct {
	protocol.RpcResponse
	protocol.EventLine
}

func (conn *connection) read() (envelope, error) {
	for conn.in.Scan() {
		line := bytes.TrimSpace(conn.in.Bytes())
		if len(line) == 0 {
			continue
		}
		var reply envelope
		err := json.Unmarshal(line, &reply)
		return reply, err
	}
	if err := conn.in.Err(); err != nil {
		return envelope{}, err
	}
	return envelope{}, io.EOF
}

func (conn *connection) exchange(method string, params, result any) error {
	rawParams, err := json.Marshal(params)
	if err != nil {
		return err
	}
	request := protocol.RpcRequest{Method: method, Params: rawParams}
	if err := json.NewEncoder(conn).Encode(request); err != nil {
		return err
	}
	reply, err := conn.read()
	if err != nil {
		return err
	}
	if reply.Error != nil {
		return &RPCError{Method: method, Message: *reply.Error}
	}
	if len(reply.Result) == 0 || bytes.Equal(reply.Result, []byte("null")) {
		return errors.New("missing daemon RPC result")
	}
	return json.Unmarshal(reply.Result, result)
}

func call[T any](ctx context.Context, client *Client, method string, params any) (T, error) {
	if _, ok := ctx.Deadline(); !ok {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, requestTimeout)
		defer cancel()
	}
	var result T
	conn, err := client.dial(ctx, requestTimeout)
	if err != nil {
		return result, requestError(ctx, method, err)
	}
	defer conn.Close()
	if err := conn.exchange(method, params, &result); err != nil {
		var zero T
		return zero, requestError(ctx, method, err)
	}
	return result, nil
}

func requestError(ctx context.Context, method string, err error) error {
	var rpcError *RPCError
	if errors.As(err, &rpcError) {
		return err
	}
	if ctx.Err() != nil {
		err = ctx.Err()
	}
	return fmt.Errorf("daemon %s: %w", method, err)
}

type EventFilter struct {
	ChatID    string
	RunID     string
	SessionID string
}

type Event = protocol.EditorEvent

// EventStream receives daemon events until closed or its context is canceled.
// Call Next from one goroutine. Close can interrupt a pending read.
type EventStream struct {
	conn             *connection
	ctx              context.Context
	promptRequestIDs bool
}

func (client *Client) Subscribe(ctx context.Context, filter EventFilter) (*EventStream, error) {
	const method = protocol.MethodSubscribeEvents
	conn, err := client.dial(ctx, subscribeTimeout)
	if err != nil {
		return nil, requestError(ctx, method, err)
	}
	var ack protocol.SubscribeEventsResult
	if err = conn.SetDeadline(time.Now().Add(subscribeTimeout)); err == nil {
		err = conn.exchange(method, protocol.SubscribeEventsParams{
			ChatID: optionalString(filter.ChatID), RunID: optionalString(filter.RunID),
			SessionID: optionalString(filter.SessionID),
		}, &ack)
	}
	if err == nil && !ack.Subscribed {
		err = errors.New("subscription was not acknowledged")
	}
	if err == nil {
		err = conn.SetDeadline(time.Time{})
	}
	if err != nil {
		_ = conn.Close()
		return nil, requestError(ctx, method, err)
	}
	return &EventStream{conn: conn, ctx: ctx, promptRequestIDs: ack.PromptRequestIDs}, nil
}

// SupportsPromptRequestIDs reports whether turn-start events identify their queue request.
func (stream *EventStream) SupportsPromptRequestIDs() bool { return stream.promptRequestIDs }

func (stream *EventStream) Next() (Event, error) {
	const method = protocol.MethodSubscribeEvents
	var event Event
	reply, err := stream.conn.read()
	if err != nil {
		return event, requestError(stream.ctx, method, err)
	}
	if reply.Error != nil {
		return event, &RPCError{Method: method, Message: *reply.Error}
	}
	if reply.Event.Type == "" {
		return event, errors.New("daemon event has no type")
	}
	return reply.Event, nil
}

func (stream *EventStream) Close() error { return stream.conn.Close() }
