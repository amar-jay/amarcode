use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

use crate::{
    AcpEvent, AgentInfo, AgentRun, AgentRuntimeStatus, Chat, SessionConfigAssignment,
    SessionConfigOption, SessionConfigValue,
};

pub mod methods {
    pub const SEARCH_WORKSPACE_CONTENT: &str = "search_workspace_content";
    pub const LIST_WORKSPACE_FILES: &str = "list_workspace_files";
    pub const GET_WORKSPACE_INFO: &str = "get_workspace_info";
    pub const LIST_WORKSPACE_CHANGES: &str = "list_workspace_changes";
    pub const STAGE_WORKSPACE_FILE: &str = "stage_workspace_file";
    pub const UNSTAGE_WORKSPACE_FILE: &str = "unstage_workspace_file";
    pub const STAGE_ALL_WORKSPACE_FILES: &str = "stage_all_workspace_files";
    pub const COMMIT_WORKSPACE_CHANGES: &str = "commit_workspace_changes";
    pub const GET_WORKSPACE_FILE_DIFF: &str = "get_workspace_file_diff";
    pub const READ_WORKSPACE_FILE: &str = "read_workspace_file";
    pub const SAVE_WORKSPACE_FILE: &str = "save_workspace_file";
    pub const HEALTH: &str = "health";
    pub const VERSION: &str = "version";
    pub const CHECK_DAEMON_UPDATE: &str = "check_daemon_update";
    pub const START_DAEMON_UPDATE: &str = "start_daemon_update";
    pub const GET_DAEMON_UPDATE: &str = "get_daemon_update";
    pub const SUBSCRIBE_EVENTS: &str = "subscribe_events";
    pub const LIST_AGENTS: &str = "list_agents";
    pub const INSTALL_AGENT: &str = "install_agent";
    pub const AGENT_SETUP: &str = "agent_setup";
    pub const AUTHENTICATE_AGENT: &str = "authenticate_agent";
    pub const GET_AMARCODE_ACP_CONFIG: &str = "get_amarcode_acp_config";
    pub const SET_AMARCODE_ACP_CONFIG: &str = "set_amarcode_acp_config";
    pub const CREATE_CHAT: &str = "create_chat";
    pub const LIST_CHATS: &str = "list_chats";
    pub const GET_CHAT: &str = "get_chat";
    pub const GET_MESSAGE_PARTS: &str = "get_message_parts";
    pub const LIST_ACP_EVENTS_FOR_CHAT: &str = "list_acp_events_for_chat";
    pub const LIST_AGENT_RUNS_FOR_CHAT: &str = "list_agent_runs_for_chat";
    pub const GET_DAEMON_CONFIG: &str = "get_daemon_config";
    pub const SET_DAEMON_CONFIG: &str = "set_daemon_config";
    pub const VACUUM_DATABASE: &str = "vacuum_database";
    pub const GET_ATTACHMENT: &str = "get_attachment";
    pub const UPDATE_CHAT: &str = "update_chat";
    pub const DELETE_CHAT: &str = "delete_chat";
    pub const DISCOVER_COMMANDS: &str = "discover_commands";
    pub const ENQUEUE_PROMPT: &str = "enqueue_prompt";
    pub const UPDATE_PROMPT_QUEUE: &str = "update_prompt_queue";
    pub const PROMPT: &str = "prompt";
    pub const SET_SESSION_CONFIG_OPTION: &str = "set_session_config_option";
    pub const CANCEL: &str = "cancel";
    pub const CANCEL_TURN: &str = "cancel_turn";
    pub const CANCEL_SUBAGENT: &str = "cancel_subagent";
    pub const RESPOND_PERMISSION: &str = "respond_permission";
    pub const RESPOND_INPUT: &str = "respond_input";
    pub const TRANSCRIBE_AUDIO: &str = "transcribe_audio";
    pub const TRANSCRIPTION_HINTS: &str = "transcription_hints";
    pub const CLIENT_LOG: &str = "client_log";
    pub const GET_VOICE_MEMORY: &str = "get_voice_memory";
    pub const RESTORE_VOICE_MEMORY: &str = "restore_voice_memory";
}

#[derive(Debug, Clone, Deserialize, schemars::JsonSchema)]
pub struct RpcRequest {
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct RpcResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl RpcResponse {
    pub fn ok(result: impl Into<Value>) -> Self {
        Self {
            result: Some(result.into()),
            error: None,
        }
    }

    pub fn err(message: impl Into<String>) -> Self {
        Self {
            result: None,
            error: Some(message.into()),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct HealthResult {
    /// Suggested project folder for new chats, if supplied when launching the daemon.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub default_workspace_path: Option<String>,
    /// True only when WebSocket handshakes require the configured bearer token.
    #[serde(default)]
    pub remote_auth_required: bool,
    pub status: String,
    pub version: String,
    pub protocol_version: u32,
    pub addr: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct VersionResult {
    pub version: String,
    pub protocol_version: u32,
}

/// Progress emitted by the bundled daemon's bootstrap CLI.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum DaemonBootstrapStatus {
    Checking,
    InstallRequired {
        reason: String,
    },
    Downloading {
        #[ts(type = "number")]
        received: u64,
        #[ts(type = "number")]
        total: u64,
    },
    Verifying,
    Installing,
    Starting,
    Ready {
        version: String,
    },
    Failed {
        error: String,
    },
}

/// Newline-delimited stdout contract of `bootstrap ensure` and `bootstrap install`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "event", rename_all = "camelCase")]
pub enum DaemonBootstrapEvent {
    Progress { status: DaemonBootstrapStatus },
    Complete { health: Option<HealthResult> },
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum DaemonUpdateCheck {
    UpToDate {
        current_version: String,
    },
    Available {
        current_version: String,
        version: String,
    },
    Unavailable {
        reason: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum DaemonUpdateStatus {
    Downloading {
        #[ts(type = "number")]
        received: u64,
        #[ts(type = "number")]
        total: u64,
    },
    Verifying,
    Installing,
    Restarting,
    RollingBack,
    Ready {
        version: String,
    },
    Failed {
        error: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct DaemonUpdateJob {
    pub id: String,
    pub version: String,
    pub previous_version: String,
    pub status: DaemonUpdateStatus,
    /// True only after activation commits or failure/rollback has settled.
    pub finished: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct StartDaemonUpdateParams {
    /// The version explicitly approved by the user; never silently update to a different release.
    pub version: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
pub struct GetDaemonUpdateParams {
    /// Omit to inspect the latest job, including after a desktop restart.
    #[serde(default)]
    pub job_id: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct SubscribeEventsParams {
    /// Limit this subscription to reply deltas for one voice turn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub voice_turn_id: Option<String>,
    #[serde(default)]
    pub chat_id: Option<String>,
    #[serde(default)]
    pub run_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SubscribeEventsResult {
    pub subscribed: bool,
    #[serde(default)]
    pub prompt_request_ids: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct ListAgentsResult {
    pub agents: Vec<AgentInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct InstallAgentParams {
    pub agent_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InstallAgentResult {
    pub agent: AgentInfo,
    pub runtime_status: AgentRuntimeStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AuthenticateAgentParams {
    pub agent_id: String,
    #[serde(default)]
    pub method_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AuthenticateAgentResult {
    pub ok: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AmarcodeAcpProfile {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub model: String,
    pub has_api_key: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AmarcodeAcpConfigResult {
    pub base_url: String,
    pub model: String,
    pub has_api_key: bool,
    pub configured: bool,
    #[serde(default)]
    pub active_profile_id: String,
    #[serde(default)]
    pub profiles: Vec<AmarcodeAcpProfile>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum AcpProfileAction {
    #[default]
    Save,
    Create,
    Activate,
    Delete,
    Reset,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
pub struct SetAmarcodeAcpConfigParams {
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub clear_api_key: bool,
    #[serde(default)]
    pub action: AcpProfileAction,
    #[serde(default)]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct CreateChatParams {
    pub workspace_path: String,
    #[serde(default)]
    pub title: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct ListChatsParams {
    #[serde(default)]
    pub workspace_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct ListChatsResult {
    pub chats: Vec<Chat>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct GetChatParams {
    pub chat_id: String,
    #[serde(default = "default_true")]
    pub include_messages: bool,
    #[serde(default = "default_true")]
    pub include_tool_content: bool,
    #[serde(default)]
    #[ts(optional)]
    pub message_limit: Option<u32>,
    #[serde(default)]
    #[ts(optional)]
    pub before_message_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct GetMessagePartsParams {
    pub message_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct DaemonConfigResult {
    pub store_acp_events: bool,
    #[ts(type = "number")]
    pub acp_event_retention_days: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct SetDaemonConfigParams {
    pub store_acp_events: bool,
    #[ts(type = "number")]
    pub acp_event_retention_days: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct VacuumDatabaseResult {
    #[ts(type = "number")]
    pub before_bytes: u64,
    #[ts(type = "number")]
    pub after_bytes: u64,
    #[ts(type = "number")]
    pub reclaimed_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ListAcpEventsForRunParams {
    pub run_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ListAcpEventsForChatParams {
    pub chat_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ListAcpEventsResult {
    pub events: Vec<AcpEvent>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ListAgentRunsForChatParams {
    pub chat_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ListAgentRunsResult {
    pub runs: Vec<AgentRun>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct UpdateChatParams {
    pub chat_id: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct DeleteChatParams {
    pub chat_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct DeleteChatResult {
    pub deleted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct GetAttachmentParams {
    pub chat_id: String,
    pub attachment_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct GetAttachmentResult {
    pub media_type: String,
    pub data: String,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct PromptAttachment {
    pub filename: Option<String>,
    pub mime_type: String,
    pub data: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct PromptParams {
    pub chat_id: String,
    pub agent_id: String,
    pub text: String,
    #[serde(default)]
    pub attachments: Vec<PromptAttachment>,
    #[serde(default)]
    pub config_values: Vec<SessionConfigAssignment>,
    /// Instructions for the agent about this prompt, such as how it was
    /// captured. Sent ahead of the text but not stored in the chat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub context: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct QueuedPrompt {
    pub id: String,
    pub chat_id: String,
    pub agent_id: String,
    pub text: String,
    pub attachment_count: u32,
    pub status: String,
    pub created_at: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct PromptQueueState {
    pub paused: bool,
    pub reason: Option<String>,
    pub items: Vec<QueuedPrompt>,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct EnqueuePromptParams {
    pub request_id: String,
    pub prompt: PromptParams,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
/// `action` is `pause`, `resume`, `remove` (needs `id`), `edit` (needs `id` and
/// `text`) or `send_now` (needs `id`): move that waiting message to the front and
/// stop the running turn, if any, so it is sent next.
pub struct UpdatePromptQueueParams {
    pub chat_id: String,
    pub action: String,
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct SetSessionConfigOptionParams {
    pub chat_id: String,
    pub config_id: String,
    pub value: SessionConfigValue,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct SetSessionConfigOptionResult {
    pub chat_id: String,
    pub options: Vec<SessionConfigOption>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct PromptResultDto {
    pub run_id: String,
    pub chat_id: String,
    pub agent_id: String,
    pub user_message_id: String,
    pub acp_session_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct CancelParams {
    pub chat_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct CancelTurnParams {
    pub chat_id: String,
    pub run_id: String,
    pub user_message_id: String,
}

/// Stop one subagent's current work. Its session stays open and the chat's
/// own turn continues.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct CancelSubagentParams {
    pub chat_id: String,
    pub session_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct CancelResult {
    pub cancelled: bool,
    pub chat_id: String,
}

/// What the client observed just before the user began speaking.
#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct VoicePlaybackContext {
    pub speaking: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub completed: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub interrupted: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub queued: Option<String>,
}

/// Audio is sent base64-encoded so it can travel over the JSON-line RPC.
/// The daemon never persists it; it is forwarded to the configured
/// OpenAI-compatible provider and dropped.
#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct TranscribeAudioParams {
    /// Speech the client already transcribed. The daemon skips
    /// transcription and ignores `audio_base64` and `mime_type`. Older
    /// daemons ignore this field, so send it only after `transcription_hints`
    /// succeeds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub transcript: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub playback_context: Option<VoicePlaybackContext>,
    /// Correlates optional streamed Amarbot speech with the current capture.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub voice_turn_id: Option<String>,
    /// Exact approval request announced before the user began speaking.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub approval_request_id: Option<String>,
    /// Chat whose workspace and recent technical terms guide recognition.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub context_chat_id: Option<String>,
    pub audio_base64: String,
    pub mime_type: String,
    #[serde(default)]
    pub language: Option<String>,
    /// Also judge whether the speech is meant for the agent in this chat,
    /// using its recent messages, and report it as `intent`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub intent_chat_id: Option<String>,
    /// The speech began while the agent was working or a voice reply was
    /// playing. The daemon then also classifies what the user wants done
    /// with that work and reports it as `intent.action`; `context_chat_id`
    /// (or `intent_chat_id`) names the chat.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(as = "Option<bool>", optional)]
    pub interrupting: bool,
}

/// Lets a remote client transcribe speech itself, with the same recognition
/// hints the daemon would use, instead of sending audio through the tunnel.
#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct TranscriptionHintsParams {
    pub chat_id: String,
}

/// One exchange in Amarbot's conversation: what the user said and what
/// Amarbot answered or handed to the agent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct VoiceExchange {
    pub user: String,
    pub reply: String,
}

/// Amarbot's working memory for one chat. The daemon keeps it in memory
/// only, so it is empty after a daemon restart until a client restores it.
#[derive(
    Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS, schemars::JsonSchema,
)]
pub struct VoiceMemorySnapshot {
    /// Exchanges in order, oldest first.
    pub exchanges: Vec<VoiceExchange>,
    /// Rolling summary of exchanges too old to keep verbatim.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub summary: Option<String>,
    /// Standing user constraints Amarbot applies to handoffs.
    #[serde(default)]
    pub constraints: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct GetVoiceMemoryParams {
    pub chat_id: String,
}

/// Seed Amarbot's memory for a chat from a client's saved history. The
/// daemon applies it only when it has no memory for the chat, so a client
/// cannot overwrite a conversation already under way, and answers with the
/// memory it ends up with.
#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct RestoreVoiceMemoryParams {
    pub chat_id: String,
    pub memory: VoiceMemorySnapshot,
}

/// Severity of a client-side event written to the daemon log.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ClientLogLevel {
    Info,
    Warn,
    Error,
}

/// A warning or error raised in a client (such as Amarbot in the app or the
/// remote web client), recorded in the daemon log so it survives the window.
/// The daemon answers `{}`; daemons that predate this method reject it, so
/// clients send it without waiting on the result.
#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct ClientLogParams {
    pub level: ClientLogLevel,
    /// Which part of the client raised it, e.g. `amarbot`.
    pub source: String,
    pub message: String,
    /// Error details: a cause, stack, or state worth keeping.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub chat_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct TranscriptionHints {
    /// Whisper `prompt` built from the chat's workspace and recent messages.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub prompt: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct TranscribeAudioResult {
    pub text: String,
    /// Present when `intent_chat_id` was given. Older daemons omit it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub intent: Option<VoiceIntent>,
}

/// Whether transcribed speech is meant for the agent.
#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct VoiceIntent {
    /// The model recognized explicit consent for the offered one-time approval.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(as = "Option<bool>", optional)]
    pub approve_once: bool,
    /// False only when the speech was judged not meant for the agent.
    pub addressed: bool,
    /// False when the check failed or timed out.
    pub checked: bool,
    /// Present when the speech interrupted work or a reply, whether the
    /// client said so or the daemon saw the agent busy. Older daemons omit it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub action: Option<VoiceAction>,
    /// Amarbot's own short spoken answer, for small talk and questions it
    /// can answer from the conversation and the agent's state. When present,
    /// speak it and send nothing to the agent. Older daemons omit it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reply: Option<String>,
    /// Technical prompt written by Amarbot for the agent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub prompt: Option<String>,
    /// What Amarbot says as it hands work off, such as "On it: I'll fix the
    /// import and rerun the tests." Speak it, then send `prompt` as usual.
    /// Older daemons omit it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub acknowledgement: Option<String>,
}

/// What speech that interrupted the agent or its spoken reply asks for.
/// Anything unclear is `prompt`, which never cancels work.
///
/// - `prompt`: a request or question, queued after the current work.
/// - `backchannel`: "mm-hmm" or "okay"; keep talking.
/// - `pause`: "wait" or "hold on"; pause the reply and keep it for later.
/// - `resume`: "go on" or "continue"; resume a paused reply.
/// - `stop_speaking`: "stop talking"; drop the spoken reply, keep working.
/// - `stop_work`: "cancel that"; cancel the agent's current work.
/// - `replace`: "forget that, do this instead"; cancel, then send this.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum VoiceAction {
    Status,
    Prompt,
    Backchannel,
    Pause,
    Resume,
    StopSpeaking,
    StopWork,
    Replace,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct RespondAgentParams {
    pub request_id: String,
    #[serde(default)]
    pub result: Option<Value>,
    #[serde(default)]
    pub error: Option<RespondAgentError>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct RespondAgentError {
    #[ts(type = "number")]
    pub code: i64,
    pub message: String,
    #[serde(default)]
    pub data: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct RespondAgentResult {
    pub ok: bool,
    pub request_id: String,
}

/// Start or reuse a session to discover commands without sending a prompt.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct DiscoverCommandsParams {
    pub chat_id: String,
    pub agent_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ListWorkspaceFilesParams {
    pub workspace_path: String,
    #[serde(default)]
    pub query: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct WorkspaceParams {
    pub workspace_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct WorkspaceFileParams {
    pub workspace_path: String,
    pub relative_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct CommitWorkspaceChangesParams {
    pub workspace_path: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct GetWorkspaceFileDiffParams {
    pub workspace_path: String,
    pub relative_path: String,
    #[serde(default)]
    pub staged: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct SaveWorkspaceFileParams {
    pub workspace_path: String,
    pub relative_path: String,
    pub expected_content: String,
    pub content: String,
}

/// Additive workspace content search; line numbers are one-based.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct SearchWorkspaceContentParams {
    pub workspace_path: String,
    pub query: String,
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub regex: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct WorkspaceSearchMatch {
    pub path: String,
    pub line: u32,
    pub preview: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
pub struct WorkspaceSearchResult {
    pub matches: Vec<WorkspaceSearchMatch>,
    pub truncated: bool,
    pub skipped_files: u32,
}

/// Setup is a polled job so human login can outlive an RPC connection.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum AgentSetupAction {
    Check,
    SignIn,
    Status,
    Cancel,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AgentSetupParams {
    pub agent_id: String,
    pub action: AgentSetupAction,
    #[serde(default)]
    pub method_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AgentAuthMethod {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub supported: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum AgentSetupStatus {
    Checking,
    SigningIn,
    Ready,
    AuthRequired,
    Error,
    Cancelled,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AgentSetupResult {
    /// Bounded, ephemeral agent output for login links and device codes.
    pub output: Option<String>,
    pub status: AgentSetupStatus,
    pub methods: Vec<AgentAuthMethod>,
    pub message: Option<String>,
}
