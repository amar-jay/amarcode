package daemon

import (
	"context"
	"encoding/json"
	"time"

	"github.com/amar-jay/amarcode/crates/amarbot/pion/daemon/protocol"
)

type (
	Prompt          = protocol.PromptParams
	PromptResult    = protocol.PromptResultDto
	PromptQueue     = protocol.PromptQueueState
	CancelResult    = protocol.CancelResult
	RequestResponse = protocol.RespondAgentResult
)

// Prompt waits for turn completion. If delivery is uncertain, recover the
// chat before retrying. Use EnqueuePrompt for a retryable request ID.
func (client *Client) Prompt(ctx context.Context, prompt Prompt) (PromptResult, error) {
	ctx, cancel := context.WithTimeout(ctx, 24*time.Hour)
	defer cancel()
	return call[PromptResult](ctx, client, protocol.MethodPrompt, prompt)
}

func (client *Client) EnqueuePrompt(ctx context.Context, requestID string, prompt Prompt) (PromptQueue, error) {
	params := protocol.EnqueuePromptParams{RequestID: requestID, Prompt: prompt}
	return call[PromptQueue](ctx, client, protocol.MethodEnqueuePrompt, params)
}

// CancelChat cancels the current chat turn and pauses waiting prompts.
func (client *Client) CancelChat(ctx context.Context, chatID string) (CancelResult, error) {
	params := protocol.CancelParams{ChatID: chatID}
	return call[CancelResult](ctx, client, protocol.MethodCancel, params)
}

func (client *Client) CancelTurn(ctx context.Context, turn PromptResult) (CancelResult, error) {
	params := protocol.CancelTurnParams{
		ChatID: turn.ChatID, RunID: turn.RunID, UserMessageID: turn.UserMessageID,
	}
	return call[CancelResult](ctx, client, protocol.MethodCancelTurn, params)
}

func (client *Client) ResumeQueue(ctx context.Context, chatID string) (PromptQueue, error) {
	params := protocol.UpdatePromptQueueParams{ChatID: chatID, Action: "resume"}
	return call[PromptQueue](ctx, client, protocol.MethodUpdatePromptQueue, params)
}

func (client *Client) RemoveQueuedPrompt(ctx context.Context, chatID, requestID string) error {
	params := protocol.UpdatePromptQueueParams{ChatID: chatID, Action: "remove", ID: &requestID}
	_, err := call[PromptQueue](ctx, client, protocol.MethodUpdatePromptQueue, params)
	return err
}

func (client *Client) RespondPermission(ctx context.Context, requestID string, result json.RawMessage) (RequestResponse, error) {
	return client.respond(ctx, protocol.MethodRespondPermission, requestID, result)
}

func (client *Client) RespondInput(ctx context.Context, requestID string, result json.RawMessage) (RequestResponse, error) {
	return client.respond(ctx, protocol.MethodRespondInput, requestID, result)
}

func (client *Client) respond(ctx context.Context, method, requestID string, result json.RawMessage) (RequestResponse, error) {
	params := protocol.RespondAgentParams{RequestID: requestID, Result: result}
	return call[RequestResponse](ctx, client, method, params)
}
