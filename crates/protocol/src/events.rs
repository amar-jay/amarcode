use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

use crate::{
    AgentFailureKind, ContextUsage, MessagePartKind, MessageStatus, RunStatus, SessionConfigOption,
    TurnStatus,
};

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct EventLine {
    pub event: EditorEvent,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
#[serde(tag = "type", content = "payload", rename_all = "camelCase")]
#[ts(tag = "type", content = "payload", rename_all = "camelCase")]
pub enum EditorEvent {
    VoiceReplyUpdated {
        chat_id: String,
        turn_id: String,
        /// Cumulative complete sentences so dropped events can be recovered.
        text: String,
    },
    VoiceProgressUpdated {
        chat_id: String,
        run_id: String,
        user_message_id: String,
        text: Option<String>,
    },
    SessionStateUpdated {
        snapshot: crate::ChatSessionSnapshot,
    },
    ChatUpdated {
        chat_id: String,
    },
    RunUpdated {
        run_id: String,
        status: RunStatus,
        error_message: Option<String>,
        #[serde(default)]
        error_kind: Option<AgentFailureKind>,
    },
    TurnUpdated {
        chat_id: String,
        run_id: String,
        user_message_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        request_id: Option<String>,
        status: TurnStatus,
        #[serde(default)]
        stop_reason: Option<String>,
        #[serde(default)]
        error_message: Option<String>,
        #[serde(default)]
        error_kind: Option<AgentFailureKind>,
    },
    ContextRestoration {
        chat_id: String,
        run_id: String,
        source: String,
    },
    ContextUsageUpdated {
        chat_id: String,
        run_id: String,
        usage: ContextUsage,
    },
    MessageUpdated {
        message_id: String,
        status: MessageStatus,
    },
    MessagePartAdded {
        message_id: String,
        #[ts(type = "number")]
        ordinal: i64,
        kind: MessagePartKind,
    },
    ApprovalRequired {
        run_id: String,
        request_id: String,
        details: Value,
    },
    QuestionRequired {
        run_id: String,
        request_id: String,
        details: Value,
    },
    WorkspaceFilesChanged {
        workspace_path: String,
        paths: Vec<String>,
    },
    AgentConnectionChanged {
        agent_id: String,
        connected: bool,
        error_message: Option<String>,
        #[serde(default)]
        error_kind: Option<AgentFailureKind>,
    },
    AgentAuthRequired {
        agent_id: String,
        #[serde(default)]
        run_id: Option<String>,
        methods: Value,
    },
    SessionCommandsUpdated {
        chat_id: String,
        catalog: crate::SessionCommands,
    },
    SessionConfigUpdated {
        chat_id: String,
        options: Vec<SessionConfigOption>,
    },
    /// A subagent was announced or changed. Also reflected in the session snapshot.
    SubagentUpdated {
        chat_id: String,
        run_id: String,
        subagent: crate::SubagentSession,
    },
    /// Live traffic from a subagent's own session: its ACP `session/update`
    /// `update` object (messages, tool calls, plan, ...), unchanged.
    SubagentSessionUpdate {
        chat_id: String,
        run_id: String,
        session_id: String,
        update: Value,
    },
}
