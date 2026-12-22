//! Tauri IPC adapters for sessions operations.
use crate::daemon::DaemonClient;
use amarcode_protocol::rpc::{
    CancelParams, CancelResult, CancelSubagentParams, DiscoverCommandsParams, PromptAttachment,
    PromptParams, PromptResultDto, RespondAgentParams, RespondAgentResult,
    SetSessionConfigOptionParams, SetSessionConfigOptionResult, TranscribeAudioParams,
    TranscribeAudioResult,
};
use amarcode_protocol::{SessionCommands, SessionConfigAssignment, SessionConfigValue};
use tauri::State;

#[tauri::command]
pub async fn discover_commands(
    client: State<'_, DaemonClient>,
    chat_id: String,
    agent_id: String,
) -> Result<SessionCommands, String> {
    client
        .discover_commands(DiscoverCommandsParams { chat_id, agent_id })
        .await
}

#[tauri::command]
pub async fn transcription_hints(
    client: State<'_, DaemonClient>,
    params: amarcode_protocol::rpc::TranscriptionHintsParams,
) -> Result<amarcode_protocol::rpc::TranscriptionHints, String> {
    client.transcription_hints(params).await
}

#[tauri::command]
pub async fn get_voice_memory(
    client: State<'_, DaemonClient>,
    params: amarcode_protocol::rpc::GetVoiceMemoryParams,
) -> Result<amarcode_protocol::rpc::VoiceMemorySnapshot, String> {
    client.get_voice_memory(params).await
}

#[tauri::command]
pub async fn restore_voice_memory(
    client: State<'_, DaemonClient>,
    params: amarcode_protocol::rpc::RestoreVoiceMemoryParams,
) -> Result<amarcode_protocol::rpc::VoiceMemorySnapshot, String> {
    client.restore_voice_memory(params).await
}

#[tauri::command]
pub async fn voice_context(
    client: State<'_, DaemonClient>,
    params: amarcode_protocol::rpc::VoiceContextParams,
) -> Result<amarcode_protocol::rpc::VoiceContext, String> {
    client.voice_context(params).await
}

#[tauri::command]
pub async fn record_voice_exchange(
    client: State<'_, DaemonClient>,
    params: amarcode_protocol::rpc::RecordVoiceExchangeParams,
) -> Result<(), String> {
    client.record_voice_exchange(params).await.map(|_| ())
}

#[tauri::command]
pub async fn approve_voice_request(
    client: State<'_, DaemonClient>,
    params: amarcode_protocol::rpc::ApproveVoiceRequestParams,
) -> Result<amarcode_protocol::rpc::ApproveVoiceRequestResult, String> {
    client.approve_voice_request(params).await
}

#[tauri::command]
pub async fn client_log(
    client: State<'_, DaemonClient>,
    params: amarcode_protocol::rpc::ClientLogParams,
) -> Result<(), String> {
    client.client_log(params).await.map(|_| ())
}

#[tauri::command]
pub async fn transcribe_audio(
    client: State<'_, DaemonClient>,
    params: TranscribeAudioParams,
) -> Result<TranscribeAudioResult, String> {
    client.transcribe_audio(params).await
}

#[tauri::command]
pub async fn enqueue_prompt(
    client: State<'_, DaemonClient>,
    params: amarcode_protocol::rpc::EnqueuePromptParams,
) -> Result<amarcode_protocol::rpc::PromptQueueState, String> {
    client.enqueue_prompt(params).await
}
#[tauri::command]
pub async fn update_prompt_queue(
    client: State<'_, DaemonClient>,
    params: amarcode_protocol::rpc::UpdatePromptQueueParams,
) -> Result<amarcode_protocol::rpc::PromptQueueState, String> {
    client.update_prompt_queue(params).await
}

#[tauri::command]
pub async fn prompt(
    client: State<'_, DaemonClient>,
    chat_id: String,
    agent_id: String,
    text: String,
    attachments: Vec<PromptAttachment>,
    config_values: Vec<SessionConfigAssignment>,
) -> Result<PromptResultDto, String> {
    client
        .prompt(PromptParams {
            chat_id,
            agent_id,
            text,
            attachments,
            config_values,
            context: None,
        })
        .await
}

#[tauri::command]
pub async fn set_session_config_option(
    client: State<'_, DaemonClient>,
    chat_id: String,
    config_id: String,
    value: SessionConfigValue,
) -> Result<SetSessionConfigOptionResult, String> {
    client
        .set_session_config_option(SetSessionConfigOptionParams {
            chat_id,
            config_id,
            value,
        })
        .await
}

#[tauri::command]
pub async fn cancel(
    client: State<'_, DaemonClient>,
    chat_id: String,
) -> Result<CancelResult, String> {
    client.cancel(CancelParams { chat_id }).await
}

/// Cancel one exact turn, leaving the prompt queue running.
#[tauri::command]
pub async fn cancel_turn(
    client: State<'_, DaemonClient>,
    params: amarcode_protocol::rpc::CancelTurnParams,
) -> Result<CancelResult, String> {
    client.cancel_turn(params).await
}

#[tauri::command]
pub async fn cancel_subagent(
    client: State<'_, DaemonClient>,
    chat_id: String,
    session_id: String,
) -> Result<CancelResult, String> {
    client
        .cancel_subagent(CancelSubagentParams {
            chat_id,
            session_id,
        })
        .await
}

#[tauri::command]
pub async fn respond_permission(
    client: State<'_, DaemonClient>,
    params: RespondAgentParams,
) -> Result<RespondAgentResult, String> {
    client.respond_permission(params).await
}

#[tauri::command]
pub async fn respond_input(
    client: State<'_, DaemonClient>,
    params: RespondAgentParams,
) -> Result<RespondAgentResult, String> {
    client.respond_input(params).await
}
