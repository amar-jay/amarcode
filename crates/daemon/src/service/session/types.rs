//! Shared session types and live-run state.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex, Weak},
    time::Duration,
};

use serde_json::Value;
use tokio::sync::broadcast;

use crate::{
    acp::{AcpClient, RpcId},
    protocol::EditorEvent,
    store::Store,
};

use super::session_config::SessionConfiguration;
use super::terminal::TerminalManager;

pub(super) const ACP_REQUEST_TIMEOUT: Duration = Duration::from_secs(120);
// Prompt turns routinely outlive control RPCs. Only prolonged silence should
// stop one; the total bound protects against an endlessly noisy agent.
pub(super) const ACP_PROMPT_IDLE_TIMEOUT: Duration = Duration::from_secs(5 * 60);
pub(super) const ACP_PROMPT_TOTAL_TIMEOUT: Duration = Duration::from_secs(4 * 60 * 60);

/// Result of starting a run / sending a prompt.
#[derive(Debug, Clone)]
pub struct PromptResult {
    pub stop_reason: Option<String>,
    pub run_id: String,
    pub chat_id: String,
    pub agent_id: String,
    pub user_message_id: String,
    pub acp_session_id: Option<String>,
}

/// Pending agent-initiated JSON-RPC request (permission / input).
#[derive(Debug, Clone)]
pub struct PendingAgentRequest {
    /// Daemon-wide identifier exposed to editor clients. This is deliberately
    /// distinct from `acp_id`, whose scope is only one agent process.
    pub request_id: String,
    pub run_id: String,
    pub chat_id: String,
    pub acp_id: RpcId,
    pub method: String,
    pub params: Value,
}

#[derive(Debug, Clone, Default)]
pub(super) enum HistoryHydration {
    #[default]
    None,
    Full,
    /// Replay only chat messages recorded after this message. The resumed ACP
    /// session already owns everything through the watermark.
    AfterMessage(String),
}

pub(super) struct LiveRun {
    pub(super) run_id: String,
    pub(super) agent_id: String,
    pub(super) client: Arc<AcpClient>,
    pub(super) acp_session_id: Option<String>,
    /// Whether the agent advertised ACP image prompt support at initialize.
    pub(super) supports_images: bool,
    /// Configuration options advertised by this ACP session. Option ids and
    /// values are agent-defined, so mode changes must be planned from these
    /// capabilities rather than from the executable name.
    pub(super) session_configuration: SessionConfiguration,
    pub(super) commands: crate::protocol::SessionCommands,
    /// Persisted chat context to prepend to the first prompt for this run.
    pub(super) history_hydration: HistoryHydration,
    /// Assistant messages currently being streamed, keyed by the upstream ACP
    /// message id. A turn may contain distinct commentary and final-answer
    /// messages, so they must not be collapsed into one row.
    pub(super) streaming_message_ids: HashMap<String, String>,
    /// Most recent visible assistant message. Thought chunks do not always use
    /// the same ACP message id, so attach them here when possible.
    pub(super) last_streaming_message_id: Option<String>,
    /// User message id for the in-flight prompt turn, if any.
    pub(super) active_user_message_id: Option<String>,
    /// ACP subagent sessions announced on this run, by child session id.
    pub(super) subagents: HashMap<String, crate::protocol::SubagentSession>,
}

/// Shared pieces used by SessionManager methods and inbound worker threads.
pub(super) struct SessionInner {
    pub(super) store: Arc<Store>,
    pub(super) events: broadcast::Sender<EditorEvent>,
    /// Serializes complete prompt turns per chat. Weak entries allow locks for
    /// inactive chats to be reclaimed while preserving one lock for all
    /// current callers and waiters.
    pub(super) prompt_locks: Mutex<HashMap<String, Weak<Mutex<()>>>>,
    pub(super) state: Mutex<super::runtime::SessionState>,
    pub(super) voice_conversations: crate::service::voice_context::VoiceConversations,
    pub(super) terminals: TerminalManager,
}
