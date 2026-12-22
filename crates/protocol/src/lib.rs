//! Versioned wire contract shared by the daemon and every Rust client.

pub mod events;
pub mod rpc;
pub mod types;

pub use events::{EditorEvent, EventLine};
pub use types::{
    AcpEvent, AcpEventDirection, AgentDefinition, AgentFailureKind, AgentInfo, AgentRun,
    AgentRuntimeStatus, AvailableCommand, AvailableCommandInput, Chat, ChatDetail,
    ChatSessionSnapshot, ContextCost, ContextUsage, GetChatResult, Message, MessageDetail,
    MessagePart, MessagePartKind, MessageRole, MessageStatus, RunStatus, SessionCommands,
    SessionConfigAssignment, SessionConfigOption, SessionConfigSelectChoice, SessionConfigValue,
    SessionPendingRequest, SessionRequestKind, SessionTurnSnapshot, SubagentSession, TurnStatus,
    WorkspaceChange, WorkspaceDiff, WorkspaceInfo,
};

/// Increment when a wire change is not backward compatible.
pub const PROTOCOL_VERSION: u32 = 13;

/// Fits four 10 MiB images after base64 encoding, plus prompt text and metadata.
/// Shared by remote clients and the daemon to keep transport limits aligned.
pub const MAX_RPC_MESSAGE_BYTES: usize = 64 * 1024 * 1024;

/// Deterministic checked-in TypeScript contract consumed by the React app.
pub fn typescript_bindings() -> String {
    use ts_rs::TS;

    let config = ts_rs::Config::default();
    let declarations = [
        WorkspaceInfo::decl(&config),
        WorkspaceChange::decl(&config),
        WorkspaceDiff::decl(&config),
        rpc::ListWorkspaceFilesParams::decl(&config),
        rpc::SearchWorkspaceContentParams::decl(&config),
        rpc::WorkspaceSearchMatch::decl(&config),
        rpc::WorkspaceSearchResult::decl(&config),
        rpc::WorkspaceParams::decl(&config),
        rpc::WorkspaceFileParams::decl(&config),
        rpc::CommitWorkspaceChangesParams::decl(&config),
        rpc::GetWorkspaceFileDiffParams::decl(&config),
        rpc::SaveWorkspaceFileParams::decl(&config),
        RunStatus::decl(&config),
        TurnStatus::decl(&config),
        MessageRole::decl(&config),
        MessageStatus::decl(&config),
        MessagePartKind::decl(&config),
        AgentFailureKind::decl(&config),
        AgentRuntimeStatus::decl(&config),
        AcpEventDirection::decl(&config),
        AcpEvent::decl(&config),
        AgentRun::decl(&config),
        ContextCost::decl(&config),
        ContextUsage::decl(&config),
        AgentDefinition::decl(&config),
        AgentInfo::decl(&config),
        AvailableCommand::decl(&config),
        AvailableCommandInput::decl(&config),
        SessionCommands::decl(&config),
        SessionConfigSelectChoice::decl(&config),
        SessionConfigOption::decl(&config),
        SessionConfigValue::decl(&config),
        SessionConfigAssignment::decl(&config),
        Chat::decl(&config),
        Message::decl(&config),
        MessagePart::decl(&config),
        MessageDetail::decl(&config),
        ChatSessionSnapshot::decl(&config),
        SessionTurnSnapshot::decl(&config),
        SessionPendingRequest::decl(&config),
        SubagentSession::decl(&config),
        SessionRequestKind::decl(&config),
        ChatDetail::decl(&config),
        GetChatResult::decl(&config),
        rpc::DiscoverCommandsParams::decl(&config),
        rpc::DaemonBootstrapStatus::decl(&config),
        rpc::DaemonBootstrapEvent::decl(&config),
        rpc::DaemonUpdateCheck::decl(&config),
        rpc::DaemonUpdateStatus::decl(&config),
        rpc::DaemonUpdateJob::decl(&config),
        rpc::StartDaemonUpdateParams::decl(&config),
        rpc::GetDaemonUpdateParams::decl(&config),
        rpc::HealthResult::decl(&config),
        rpc::VersionResult::decl(&config),
        rpc::SubscribeEventsParams::decl(&config),
        rpc::InstallAgentParams::decl(&config),
        rpc::AgentSetupAction::decl(&config),
        rpc::AgentSetupParams::decl(&config),
        rpc::AgentAuthMethod::decl(&config),
        rpc::AgentSetupStatus::decl(&config),
        rpc::AgentSetupResult::decl(&config),
        rpc::AuthenticateAgentParams::decl(&config),
        rpc::AuthenticateAgentResult::decl(&config),
        rpc::AmarcodeAcpProfile::decl(&config),
        rpc::AcpProfileAction::decl(&config),
        rpc::AmarcodeAcpConfigResult::decl(&config),
        rpc::SetAmarcodeAcpConfigParams::decl(&config),
        rpc::CreateChatParams::decl(&config),
        rpc::ListChatsParams::decl(&config),
        rpc::QueuedPrompt::decl(&config),
        rpc::PromptQueueState::decl(&config),
        rpc::GetChatParams::decl(&config),
        rpc::GetMessagePartsParams::decl(&config),
        rpc::DaemonConfigResult::decl(&config),
        rpc::SetDaemonConfigParams::decl(&config),
        rpc::VacuumDatabaseResult::decl(&config),
        rpc::ListAcpEventsForRunParams::decl(&config),
        rpc::ListAcpEventsForChatParams::decl(&config),
        rpc::ListAgentRunsForChatParams::decl(&config),
        rpc::UpdateChatParams::decl(&config),
        rpc::DeleteChatParams::decl(&config),
        rpc::DeleteChatResult::decl(&config),
        rpc::GetAttachmentParams::decl(&config),
        rpc::GetAttachmentResult::decl(&config),
        rpc::PromptAttachment::decl(&config),
        rpc::PromptParams::decl(&config),
        rpc::SetSessionConfigOptionParams::decl(&config),
        rpc::SetSessionConfigOptionResult::decl(&config),
        rpc::PromptResultDto::decl(&config),
        rpc::CancelTurnParams::decl(&config),
        rpc::CancelSubagentParams::decl(&config),
        rpc::CancelResult::decl(&config),
        rpc::RespondAgentError::decl(&config),
        rpc::RespondAgentParams::decl(&config),
        rpc::RespondAgentResult::decl(&config),
        rpc::TranscribeAudioParams::decl(&config),
        rpc::TranscribeAudioResult::decl(&config),
        rpc::TranscriptionHintsParams::decl(&config),
        rpc::TranscriptionHints::decl(&config),
        rpc::ClientLogLevel::decl(&config),
        rpc::ClientLogParams::decl(&config),
        rpc::VoiceExchange::decl(&config),
        rpc::VoiceMemorySnapshot::decl(&config),
        rpc::GetVoiceMemoryParams::decl(&config),
        rpc::RestoreVoiceMemoryParams::decl(&config),
        rpc::VoiceAgentState::decl(&config),
        rpc::VoiceContextParams::decl(&config),
        rpc::VoiceContextMessage::decl(&config),
        rpc::VoiceApproval::decl(&config),
        rpc::VoiceWorkingMemory::decl(&config),
        rpc::VoiceContext::decl(&config),
        rpc::RecordVoiceExchangeParams::decl(&config),
        rpc::ApproveVoiceRequestParams::decl(&config),
        rpc::ApproveVoiceRequestResult::decl(&config),
        EditorEvent::decl(&config),
    ];

    format!(
        "// @generated by `cargo run -p amarcode-protocol --bin generate-protocol-types`\n\
         // Do not edit by hand.\n\n\
         export const PROTOCOL_VERSION = {PROTOCOL_VERSION} as const;\n\
         export const MAX_RPC_MESSAGE_BYTES = {MAX_RPC_MESSAGE_BYTES} as const;\n\n\
         export type JsonValue = null | boolean | number | string | JsonValue[] | {{ [key: string]: JsonValue }};\n\n{}\n",
        declarations
            .into_iter()
            .map(|declaration| format!("export {}", declaration.lines().map(str::trim_end).collect::<Vec<_>>().join("\n")))
            .collect::<Vec<_>>()
            .join("\n\n")
    )
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    #[test]
    fn checked_in_typescript_bindings_are_current() {
        let checked_in = include_str!("../ts/protocol.ts");
        let generated = super::typescript_bindings();

        assert_eq!(
            checked_in.replace("\r\n", "\n"),
            generated.replace("\r\n", "\n")
        );
    }

    #[test]
    fn serde_wire_shape_matches_the_generated_event_contract() {
        let event = super::EditorEvent::TurnUpdated {
            chat_id: "chat-1".into(),
            run_id: "run-1".into(),
            user_message_id: "message-1".into(),
            request_id: None,
            status: super::TurnStatus::Completed,
            stop_reason: Some("end_turn".into()),
            error_message: None,
            error_kind: None,
        };

        assert_eq!(
            serde_json::to_value(event).expect("event must serialize"),
            json!({
                "type": "turnUpdated",
                "payload": {
                    "chat_id": "chat-1",
                    "run_id": "run-1",
                    "user_message_id": "message-1",
                    "status": "completed",
                    "stop_reason": "end_turn",
                    "error_message": null,
                    "error_kind": null
                }
            })
        );
    }
}
