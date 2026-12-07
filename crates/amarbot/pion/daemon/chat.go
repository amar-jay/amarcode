package daemon

import (
	"context"

	"github.com/amar-jay/amarcode/crates/amarbot/pion/daemon/protocol"
)

type (
	Health          = protocol.HealthResult
	Agent           = protocol.AgentInfo
	Chat            = protocol.Chat
	ChatDetail      = protocol.ChatDetail
	MessagePart     = protocol.MessagePart
	SessionSnapshot = protocol.ChatSessionSnapshot
)

// ChatQuery requests chat history and the current session snapshot.
// A zero MessageLimit omits the limit. Tool content is opt-in.
type ChatQuery struct {
	ChatID             string
	IncludeToolContent bool
	MessageLimit       uint32
	BeforeMessageID    string
}

func (client *Client) Health(ctx context.Context) (Health, error) {
	return call[Health](ctx, client, protocol.MethodHealth, struct{}{})
}

func (client *Client) ListAgents(ctx context.Context) ([]Agent, error) {
	result, err := call[protocol.ListAgentsResult](ctx, client, protocol.MethodListAgents, struct{}{})
	return result.Agents, err
}

func (client *Client) ListChats(ctx context.Context, workspacePath string) ([]Chat, error) {
	params := protocol.ListChatsParams{WorkspacePath: optionalString(workspacePath)}
	result, err := call[protocol.ListChatsResult](ctx, client, protocol.MethodListChats, params)
	return result.Chats, err
}

func (client *Client) CreateChat(ctx context.Context, workspacePath, title string) (Chat, error) {
	params := protocol.CreateChatParams{WorkspacePath: workspacePath, Title: optionalString(title)}
	return call[Chat](ctx, client, protocol.MethodCreateChat, params)
}

func (client *Client) GetChat(ctx context.Context, query ChatQuery) (ChatDetail, error) {
	// The daemon only includes the session snapshot in its detail response.
	includeMessages := true
	params := protocol.GetChatParams{
		ChatID: query.ChatID, IncludeMessages: &includeMessages,
		IncludeToolContent: &query.IncludeToolContent,
		BeforeMessageID:    optionalString(query.BeforeMessageID),
	}
	if query.MessageLimit != 0 {
		params.MessageLimit = &query.MessageLimit
	}
	return call[ChatDetail](ctx, client, protocol.MethodGetChat, params)
}

func (client *Client) GetMessageParts(ctx context.Context, messageIDs []string) ([]MessagePart, error) {
	if len(messageIDs) == 0 {
		return []MessagePart{}, nil
	}
	params := protocol.GetMessagePartsParams{MessageIDs: messageIDs}
	return call[[]MessagePart](ctx, client, protocol.MethodGetMessageParts, params)
}

func optionalString(value string) *string {
	if value == "" {
		return nil
	}
	return &value
}
