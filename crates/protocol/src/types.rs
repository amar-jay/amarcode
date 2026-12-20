use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

macro_rules! string_enum {
    ($name:ident { $($variant:ident => $value:literal),+ $(,)? }) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS, schemars::JsonSchema)]
        #[serde(rename_all = "snake_case")]
        #[ts(rename_all = "snake_case")]
        pub enum $name { $($variant),+ }

        impl $name {
            pub const fn as_str(self) -> &'static str {
                match self { $(Self::$variant => $value),+ }
            }

            pub fn parse(value: &str) -> Result<Self, String> {
                match value {
                    $($value => Ok(Self::$variant),)+
                    other => Err(format!("unknown {}: {other}", stringify!($name))),
                }
            }
        }

        impl std::fmt::Display for $name {
            fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str(self.as_str())
            }
        }
    };
}

string_enum!(RunStatus {
    Starting => "starting",
    Running => "running",
    Completed => "completed",
    Stopped => "stopped",
    Failed => "failed",
});

impl RunStatus {
    pub const fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Stopped | Self::Failed)
    }
}

string_enum!(TurnStatus {
    Started => "started",
    Completed => "completed",
    Cancelled => "cancelled",
    Failed => "failed",
});

impl TurnStatus {
    pub const fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Cancelled | Self::Failed)
    }
}

string_enum!(MessageRole {
    System => "system",
    User => "user",
    Assistant => "assistant",
    Tool => "tool",
});

string_enum!(MessageStatus {
    Streaming => "streaming",
    Complete => "complete",
    Interrupted => "interrupted",
    Failed => "failed",
});

string_enum!(MessagePartKind {
    Text => "text",
    ToolCall => "tool_call",
    ToolResult => "tool_result",
    Thinking => "thinking",
    File => "file",
    Image => "image",
});

string_enum!(AgentFailureKind {
    AuthRequired => "auth_required",
    AdapterExited => "adapter_exited",
    Timeout => "timeout",
    Unavailable => "unavailable",
    Error => "error",
});

string_enum!(AgentRuntimeStatus {
    Ready => "ready",
    AuthRequired => "auth_required",
    Unavailable => "unavailable",
    Error => "error",
});

string_enum!(AcpEventDirection {
    Sent => "sent",
    Received => "received",
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct AcpEvent {
    #[ts(type = "number")]
    pub id: i64,
    pub agent_run_id: String,
    pub direction: AcpEventDirection,
    pub method: String,
    #[ts(type = "Record<string, unknown>")]
    pub payload: Value,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AgentRun {
    pub id: String,
    pub chat_id: String,
    pub agent_id: String,
    pub acp_session_id: Option<String>,
    pub status: RunStatus,
    pub started_at: String,
    pub finished_at: Option<String>,
    pub error_message: Option<String>,
    #[serde(default)]
    pub context_usage: Option<ContextUsage>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct ContextCost {
    pub amount: f64,
    pub currency: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct ContextUsage {
    #[ts(type = "number")]
    pub used: u64,
    #[ts(type = "number")]
    pub size: u64,
    #[serde(default)]
    pub cost: Option<ContextCost>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AgentDefinition {
    pub id: String,
    pub name: String,
    pub command: String,
    pub arguments: Vec<String>,
    pub environment: Vec<(String, String)>,
    /// Whether the launch command currently resolves on this host.
    pub available: bool,
    pub created_at: String,
    pub updated_at: String,
}

/// An agent definition annotated with live resolution details for the UI.
///
/// `available` mirrors the persisted agents.available column after the daemon
/// refreshes host resolution. `resolved_command` / `unavailable_reason` are
/// computed at list time for diagnostics.
#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct AgentInfo {
    // Catalog ownership loaded from the daemon database.
    #[serde(default)]
    pub is_builtin: bool,
    pub id: String,
    pub name: String,
    pub icon: Option<String>,
    pub command: String,
    pub arguments: Vec<String>,
    pub environment: Vec<(String, String)>,
    pub created_at: String,
    pub updated_at: String,
    pub available: bool,
    pub resolved_command: Option<String>,
    pub unavailable_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct Chat {
    pub id: String,
    pub workspace_path: String,
    pub title: String,
    pub created_at: String,
    pub updated_at: String,
    pub archived_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct Message {
    pub id: String,
    pub chat_id: String,
    pub agent_run_id: Option<String>,
    pub role: MessageRole,
    pub content: String,
    pub status: MessageStatus,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct MessagePart {
    pub message_id: String,
    #[ts(type = "number")]
    pub ordinal: i64,
    pub kind: MessagePartKind,
    pub content_json: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct MessageDetail {
    pub message: Message,
    pub parts: Vec<MessagePart>,
    pub agent_id: Option<String>,
    /// The model that wrote an assistant message, when the agent reported one.
    #[serde(default)]
    #[ts(optional = nullable)]
    pub model: Option<String>,
}

/// Authoritative runtime state. Revisions are comparable only within one daemon instance.
#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct ChatSessionSnapshot {
    /// Recent scoped ACP activity suitable for a spoken progress update.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub voice_progress: Option<String>,
    pub daemon_instance_id: String,
    pub chat_id: String,
    #[ts(type = "number")]
    pub revision: u64,
    pub run_id: Option<String>,
    pub agent_id: Option<String>,
    pub run_status: Option<RunStatus>,
    pub turn: Option<SessionTurnSnapshot>,
    pub pending_requests: Vec<SessionPendingRequest>,
    pub error_message: Option<String>,
    pub error_kind: Option<AgentFailureKind>,
    pub context_restoration: Option<String>,
    /// ACP subagent (child) sessions announced during the live run.
    #[serde(default)]
    pub subagents: Vec<SubagentSession>,
}

/// An ACP subagent: a child session the agent created and owns. Clients only
/// observe it, answer its requests, and cancel it when `can_cancel` is set.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct SubagentSession {
    pub session_id: String,
    /// The session that announced it: the chat's session, or another
    /// subagent for nested delegation.
    pub parent_session_id: Option<String>,
    pub title: Option<String>,
    pub description: Option<String>,
    /// `running`, `requires_action`, `idle` or `unknown`; other values are
    /// agent-specific. `None` means the state is not confirmed, for example
    /// after the agent connection ended. It never means idle.
    pub state: Option<String>,
    /// Why foreground work last stopped when `state` is `idle`.
    pub stop_reason: Option<String>,
    pub error: Option<Value>,
    pub can_cancel: bool,
    pub cwd: Option<String>,
    /// Omitted or cleared inherits the immediate parent; an empty list overrides it.
    #[serde(default)]
    pub additional_directories: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct SessionTurnSnapshot {
    pub user_message_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub request_id: Option<String>,
    pub status: TurnStatus,
    pub stop_reason: Option<String>,
    pub error_message: Option<String>,
    pub error_kind: Option<AgentFailureKind>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct SessionPendingRequest {
    /// Short description of the action suitable for a spoken notice.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub spoken_notice: Option<String>,
    pub request_id: String,
    pub kind: SessionRequestKind,
    pub details: Value,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, TS, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SessionRequestKind {
    Approval,
    Input,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct ChatDetail {
    #[serde(default)]
    #[ts(optional)]
    pub prompt_queue: Option<crate::rpc::PromptQueueState>,
    pub session_state: ChatSessionSnapshot,
    pub chat: Chat,
    pub messages: Vec<MessageDetail>,
    #[serde(default)]
    #[ts(optional)]
    pub has_older_messages: Option<bool>,
    #[serde(default)]
    pub session_config: Vec<SessionConfigOption>,
    #[serde(default)]
    pub session_commands: Option<SessionCommands>,
    #[serde(default)]
    pub context_usage: Option<ContextUsage>,
}

/// Agent-advertised slash command. Names and hints are session-owned.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct AvailableCommand {
    pub name: String,
    pub description: String,
    #[serde(default)]
    pub input: Option<AvailableCommandInput>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct AvailableCommandInput {
    pub hint: String,
}

/// Ephemeral catalog for one live ACP run; never restored from a previous process.
#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct SessionCommands {
    pub run_id: String,
    pub agent_id: String,
    pub revision: u32,
    pub commands: Vec<AvailableCommand>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct SessionConfigSelectChoice {
    pub value: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct SessionConfigOption {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(rename = "type")]
    pub option_type: String,
    #[ts(type = "JsonValue")]
    pub current_value: Value,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<SessionConfigSelectChoice>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
#[serde(tag = "type")]
pub enum SessionConfigValue {
    #[serde(rename = "id")]
    Id { value: String },
    #[serde(rename = "boolean")]
    Boolean { value: bool },
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct SessionConfigAssignment {
    pub config_id: String,
    pub value: SessionConfigValue,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(untagged)]
#[ts(untagged)]
pub enum GetChatResult {
    Detail(Box<ChatDetail>),
    Chat(Chat),
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceInfo {
    pub display_name: String,
    pub is_git_repository: bool,
    pub branch_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceChange {
    pub path: String,
    pub status: String,
    pub staged: bool,
    pub unstaged: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDiff {
    pub path: String,
    pub status: String,
    pub before: String,
    pub after: String,
    pub comparison: String,
}
