//! RPC method dispatch.
//!
//! Thin switchboard: parse params, call `service` managers, serialize results.
//! No SQL and no ACP framing here.
//!
//! Reads → `agents` / `chats`. Agent turns → `sessions` (store-first).

use serde::de::DeserializeOwned;
use serde_json::{json, Value};

use crate::{
    protocol::rpc::{
        methods, AuthenticateAgentParams, AuthenticateAgentResult, CancelParams, CancelResult,
        CreateChatParams, DeleteChatParams, DeleteChatResult, GetAttachmentParams,
        GetAttachmentResult, GetChatParams, HealthResult, InstallAgentParams,
        ListAcpEventsForChatParams, ListAcpEventsResult, ListAgentRunsForChatParams,
        ListAgentRunsResult, ListAgentsResult, ListChatsParams, ListChatsResult, PromptParams,
        PromptResultDto, RespondAgentParams, RespondAgentResult, SetAmarcodeAcpConfigParams,
        SetSessionConfigOptionParams, SetSessionConfigOptionResult, SubscribeEventsParams,
        VersionResult,
    },
    service::{ChatDetail, MessageDetail, PromptResult},
    App, Error, Result,
};

/// Outcome of dispatching a single request.
///
/// Most methods return a normal JSON result. `subscribe_events` is special:
/// the connection layer acks, then leaves the request loop and streams events.
#[derive(Debug)]
pub enum DispatchOutcome {
    /// Write `{ "result": ... }` and keep accepting requests.
    Result(Value),
    /// Write the subscribe ack, then switch this socket to event streaming.
    Subscribe(SubscribeEventsParams),
}

/// Dispatch one RPC method against shared app state.
pub async fn dispatch(app: &App, method: &str, params: Value) -> Result<DispatchOutcome> {
    match method {
        methods::CHECK_DAEMON_UPDATE => crate::update::check(&app.config)
            .await
            .map_err(Error::msg)
            .and_then(to_value)
            .map(DispatchOutcome::Result),
        methods::START_DAEMON_UPDATE => {
            let p: crate::protocol::rpc::StartDaemonUpdateParams = parse_params(params)?;
            crate::update::start(&app.config, p.version)
                .await
                .map_err(Error::msg)
                .and_then(to_value)
                .map(DispatchOutcome::Result)
        }
        methods::GET_DAEMON_UPDATE => {
            let p: crate::protocol::rpc::GetDaemonUpdateParams = parse_params(params)?;
            crate::update::get(p.job_id.as_deref())
                .map_err(Error::msg)
                .and_then(to_value)
                .map(DispatchOutcome::Result)
        }
        // Filesystem and Git operations share this path across TCP and WS.
        methods::SEARCH_WORKSPACE_CONTENT
        | methods::LIST_WORKSPACE_FILES
        | methods::GET_WORKSPACE_INFO
        | methods::LIST_WORKSPACE_CHANGES
        | methods::STAGE_WORKSPACE_FILE
        | methods::UNSTAGE_WORKSPACE_FILE
        | methods::STAGE_ALL_WORKSPACE_FILES
        | methods::COMMIT_WORKSPACE_CHANGES
        | methods::GET_WORKSPACE_FILE_DIFF
        | methods::READ_WORKSPACE_FILE
        | methods::SAVE_WORKSPACE_FILE => super::workspace::dispatch(method.to_owned(), params)
            .await
            .map(DispatchOutcome::Result),

        // meta
        methods::HEALTH => Ok(DispatchOutcome::Result(health(app)?)),
        methods::VERSION => Ok(DispatchOutcome::Result(version()?)),
        methods::SUBSCRIBE_EVENTS => Ok(DispatchOutcome::Subscribe(parse_params(params)?)),

        // agents (read / install)
        methods::LIST_AGENTS => {
            #[cfg(windows)]
            app.ensure_registry_ready().await?;
            Ok(DispatchOutcome::Result(list_agents(app)?))
        }
        methods::INSTALL_AGENT => Ok(DispatchOutcome::Result(install_agent(app, params).await?)),
        methods::AGENT_SETUP => {
            let p = parse_params(params)?;
            to_value(app.sessions.agent_setup(p)?).map(DispatchOutcome::Result)
        }
        methods::AUTHENTICATE_AGENT => Ok(DispatchOutcome::Result(
            authenticate_agent(app, params).await?,
        )),
        methods::GET_AMARCODE_ACP_CONFIG => Ok(DispatchOutcome::Result(to_value(
            app.agents.amarcode_acp_config()?,
        )?)),
        methods::SET_AMARCODE_ACP_CONFIG => Ok(DispatchOutcome::Result(set_amarcode_acp_config(
            app, params,
        )?)),

        // chats (read / CRUD)
        methods::CREATE_CHAT => Ok(DispatchOutcome::Result(tokio::task::block_in_place(
            || create_chat(app, params),
        )?)),
        methods::LIST_CHATS => Ok(DispatchOutcome::Result(tokio::task::block_in_place(
            || list_chats(app, params),
        )?)),
        methods::DISCOVER_COMMANDS => {
            let p: amarcode_protocol::rpc::DiscoverCommandsParams = parse_params(params)?;
            to_value(tokio::task::block_in_place(|| {
                app.sessions.discover_commands(&p.chat_id, &p.agent_id)
            })?)
            .map(DispatchOutcome::Result)
        }
        methods::GET_CHAT => Ok(DispatchOutcome::Result(tokio::task::block_in_place(
            || get_chat(app, params),
        )?)),
        methods::GET_MESSAGE_PARTS => Ok(DispatchOutcome::Result(tokio::task::block_in_place(
            || get_message_parts(app, params),
        )?)),
        methods::LIST_ACP_EVENTS_FOR_CHAT => Ok(DispatchOutcome::Result(
            tokio::task::block_in_place(|| list_acp_events_for_chat(app, params))?,
        )),
        methods::LIST_AGENT_RUNS_FOR_CHAT => Ok(DispatchOutcome::Result(
            tokio::task::block_in_place(|| list_agent_runs_for_chat(app, params))?,
        )),
        methods::GET_DAEMON_CONFIG => Ok(DispatchOutcome::Result(tokio::task::block_in_place(
            || to_value(app.store.daemon_config()),
        )?)),
        methods::SET_DAEMON_CONFIG => Ok(DispatchOutcome::Result(set_daemon_config(app, params)?)),
        methods::VACUUM_DATABASE => Ok(DispatchOutcome::Result(to_value(
            app.store.vacuum_database()?,
        )?)),
        methods::GET_ATTACHMENT => Ok(DispatchOutcome::Result(get_attachment(app, params)?)),
        methods::UPDATE_CHAT => {
            let p: crate::protocol::rpc::UpdateChatParams = parse_params(params)?;
            Ok(DispatchOutcome::Result(to_value(
                app.chats.update(&p.chat_id, &p.title)?,
            )?))
        }
        methods::DELETE_CHAT => Ok(DispatchOutcome::Result(delete_chat(app, params).await?)),

        // sessions (ACP may block; run off the async worker)
        methods::ENQUEUE_PROMPT => {
            let p: crate::protocol::rpc::EnqueuePromptParams = parse_params(params)?;
            Ok(DispatchOutcome::Result(to_value(
                tokio::task::block_in_place(|| app.prompt_queue.enqueue(&p.request_id, p.prompt))?,
            )?))
        }
        methods::UPDATE_PROMPT_QUEUE => {
            let p: crate::protocol::rpc::UpdatePromptQueueParams = parse_params(params)?;
            let state = tokio::task::block_in_place(|| {
                if p.action != "send_now" {
                    return app.prompt_queue.update(p);
                }
                let id =
                    p.id.as_deref()
                        .ok_or_else(|| Error::msg("Missing queued message ID"))?;
                app.prompt_queue.send_now(&p.chat_id, id, || {
                    app.sessions.cancel_if_running(&p.chat_id)
                })
            })?;
            Ok(DispatchOutcome::Result(to_value(state)?))
        }
        methods::PROMPT => Ok(DispatchOutcome::Result(prompt(app, params).await?)),
        methods::SET_SESSION_CONFIG_OPTION => Ok(DispatchOutcome::Result(
            set_session_config_option(app, params).await?,
        )),
        methods::CANCEL => Ok(DispatchOutcome::Result(cancel(app, params).await?)),
        methods::CANCEL_TURN => Ok(DispatchOutcome::Result(cancel_turn(app, params).await?)),
        methods::CANCEL_SUBAGENT => {
            Ok(DispatchOutcome::Result(cancel_subagent(app, params).await?))
        }
        methods::RESPOND_PERMISSION | methods::RESPOND_INPUT => {
            Ok(DispatchOutcome::Result(respond_agent(app, params).await?))
        }
        methods::TRANSCRIPTION_HINTS => {
            let p: crate::protocol::rpc::TranscriptionHintsParams = parse_params(params)?;
            let vocabulary =
                tokio::task::block_in_place(|| transcription_vocabulary(app, &p.chat_id));
            Ok(DispatchOutcome::Result(serde_json::to_value(
                crate::protocol::rpc::TranscriptionHints {
                    prompt: crate::service::transcription::vocabulary_prompt(&vocabulary),
                },
            )?))
        }
        methods::TRANSCRIBE_AUDIO => Ok(DispatchOutcome::Result(
            transcribe_audio_rpc(app, params).await?,
        )),
        methods::GET_VOICE_MEMORY => {
            let p: crate::protocol::rpc::GetVoiceMemoryParams = parse_params(params)?;
            Ok(DispatchOutcome::Result(serde_json::to_value(
                app.sessions.voice_conversations().memory(&p.chat_id),
            )?))
        }
        methods::RESTORE_VOICE_MEMORY => {
            let p: crate::protocol::rpc::RestoreVoiceMemoryParams = parse_params(params)?;
            Ok(DispatchOutcome::Result(serde_json::to_value(
                app.sessions
                    .voice_conversations()
                    .restore(&p.chat_id, p.memory),
            )?))
        }
        methods::CLIENT_LOG => {
            super::client_log::record(parse_params(params)?)?;
            Ok(DispatchOutcome::Result(json!({})))
        }

        _ => Err(Error::msg(format!("unknown method: {method}"))),
    }
}

// --- meta ------------------------------------------------------------------

fn health(app: &App) -> Result<Value> {
    let body = HealthResult {
        default_workspace_path: app
            .config
            .default_workspace_path
            .as_ref()
            .map(|path| path.to_string_lossy().into_owned()),
        remote_auth_required: app.config.transport == crate::config::DaemonTransport::WebSocket,
        status: "ok".into(),
        version: env!("CARGO_PKG_VERSION").into(),
        protocol_version: amarcode_protocol::PROTOCOL_VERSION,
        addr: app.config.daemon_addr.clone(),
    };
    to_value(body)
}

fn version() -> Result<Value> {
    to_value(VersionResult {
        version: env!("CARGO_PKG_VERSION").into(),
        protocol_version: amarcode_protocol::PROTOCOL_VERSION,
    })
}

// --- agents ----------------------------------------------------------------

fn list_agents(app: &App) -> Result<Value> {
    let agents = app.agents.list()?;
    to_value(ListAgentsResult { agents })
}

async fn install_agent(app: &App, params: Value) -> Result<Value> {
    let p: InstallAgentParams = parse_params(params)?;
    if p.agent_id.trim().is_empty() {
        return Err(Error::msg("agent_id must not be empty"));
    }
    #[cfg(windows)]
    if p.agent_id != crate::service::amarcode_acp::AGENT_ID {
        app.ensure_registry_ready().await?;
    }
    let agent_id = p.agent_id;
    let result = tokio::task::block_in_place(|| app.agents.install(&agent_id))?;
    to_value(result)
}

async fn authenticate_agent(app: &App, params: Value) -> Result<Value> {
    let p: AuthenticateAgentParams = parse_params(params)?;
    if p.agent_id.trim().is_empty() {
        return Err(Error::msg("agent_id must not be empty"));
    }
    let agent_id = p.agent_id;
    let method_id = p.method_id;
    tokio::task::block_in_place(|| {
        app.sessions
            .authenticate_agent(&agent_id, method_id.as_deref())
    })?;
    to_value(AuthenticateAgentResult { ok: true })
}

fn set_amarcode_acp_config(app: &App, params: Value) -> Result<Value> {
    let params: SetAmarcodeAcpConfigParams = parse_params(params)?;
    to_value(app.agents.update_amarcode_acp_config(params)?)
}

// --- chats -----------------------------------------------------------------

fn create_chat(app: &App, params: Value) -> Result<Value> {
    let p: CreateChatParams = parse_params(params)?;
    let workspace_path = if p.workspace_path.trim().is_empty() {
        app.config
            .default_workspace_path
            .as_ref()
            .map(|path| path.to_string_lossy().into_owned())
            .ok_or_else(|| Error::msg("workspace_path must not be empty"))?
    } else {
        p.workspace_path
    };
    let chat = app.chats.create(workspace_path, p.title)?;
    to_value(chat)
}

fn list_chats(app: &App, params: Value) -> Result<Value> {
    let p: ListChatsParams = parse_params_or_default(params)?;
    let chats = app.chats.list(p.workspace_path.as_deref())?;
    to_value(ListChatsResult { chats })
}

fn get_chat(app: &App, params: Value) -> Result<Value> {
    let p: GetChatParams = parse_params(params)?;
    if p.include_messages {
        let mut detail = if let Some(limit) = p.message_limit {
            app.chats
                .get_with_message_page(&p.chat_id, limit, p.before_message_id.as_deref())?
        } else {
            if p.before_message_id.is_some() {
                return Err(Error::msg("before_message_id requires message_limit"));
            }
            app.chats.get_with_messages(&p.chat_id)?
        };
        if !p.include_tool_content {
            compact_tool_parts(&mut detail);
        }
        let mut value = chat_detail_json(&detail)?;
        value["prompt_queue"] = serde_json::to_value(app.prompt_queue.state(&p.chat_id)?)?;
        let mut snapshot = app.sessions.session_snapshot(&p.chat_id)?;
        snapshot.voice_progress = app
            .sessions
            .voice_conversations()
            .progress(&snapshot)
            .map(str::to_owned);
        value["session_state"] = serde_json::to_value(snapshot)?;
        value["session_commands"] =
            serde_json::to_value(app.sessions.session_commands(&p.chat_id)?)?;
        to_value(value)
    } else {
        let chat = app.chats.get_required(&p.chat_id)?;
        to_value(chat)
    }
}

fn get_message_parts(app: &App, params: Value) -> Result<Value> {
    let p: amarcode_protocol::rpc::GetMessagePartsParams = parse_params(params)?;
    let mut parts = Vec::new();
    for message_id in p.message_ids {
        parts.extend(app.store.display_message_parts(&message_id)?);
    }
    to_value(parts)
}

fn list_acp_events_for_chat(app: &App, params: Value) -> Result<Value> {
    let p: ListAcpEventsForChatParams = parse_params(params)?;
    app.chats.get_required(&p.chat_id)?;
    let events = app
        .store
        .acp_events_for_chat(&p.chat_id)?
        .into_iter()
        .map(wire_acp_event)
        .collect::<Result<Vec<_>>>()?;
    to_value(ListAcpEventsResult { events })
}

fn list_agent_runs_for_chat(app: &App, params: Value) -> Result<Value> {
    let p: ListAgentRunsForChatParams = parse_params(params)?;
    app.chats.get_required(&p.chat_id)?;
    let runs = app.store.list_runs_for_chat(&p.chat_id)?;
    to_value(ListAgentRunsResult { runs })
}

fn wire_acp_event(event: crate::store::AcpEvent) -> Result<crate::protocol::AcpEvent> {
    let payload = event.payload_value()?;
    let direction =
        crate::protocol::AcpEventDirection::parse(event.direction.as_str()).map_err(Error::msg)?;
    Ok(crate::protocol::AcpEvent {
        id: event.id,
        agent_run_id: event.agent_run_id,
        direction,
        method: event.method,
        payload,
        created_at: event.created_at,
    })
}

fn set_daemon_config(app: &App, params: Value) -> Result<Value> {
    let p: amarcode_protocol::rpc::SetDaemonConfigParams = parse_params(params)?;
    to_value(
        app.store
            .set_daemon_config(p.store_acp_events, p.acp_event_retention_days)?,
    )
}

fn compact_tool_parts(detail: &mut ChatDetail) {
    for message in &mut detail.messages {
        if message.message.status == crate::protocol::MessageStatus::Streaming {
            continue;
        }
        let mut latest =
            std::collections::HashMap::<String, (usize, serde_json::Map<String, Value>)>::new();
        for (index, part) in message.parts.iter().enumerate() {
            if part.kind != crate::protocol::MessagePartKind::ToolCall {
                continue;
            }
            if let Ok(Value::Object(value)) = serde_json::from_str::<Value>(&part.content_json) {
                if let Some(id) = value
                    .get("toolCallId")
                    .or_else(|| value.get("tool_call_id"))
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                {
                    let merged = latest
                        .entry(id)
                        .or_insert_with(|| (index, serde_json::Map::new()));
                    merged.0 = index;
                    for (key, value) in value {
                        if key == "_meta" {
                            // Agent metadata must not erase client-owned
                            // terminal state needed to restore the chat.
                            if let Value::Object(metadata) = value {
                                let target = merged.1.entry(key).or_insert_with(|| json!({}));
                                if let Value::Object(target) = target {
                                    target.extend(metadata);
                                }
                            }
                        } else {
                            merged.1.insert(key, value);
                        }
                    }
                }
            }
        }

        message.parts = message
            .parts
            .drain(..)
            .enumerate()
            .filter_map(|(index, mut part)| {
                if part.kind != crate::protocol::MessagePartKind::ToolCall {
                    return Some(part);
                }
                let value = serde_json::from_str::<Value>(&part.content_json).ok()?;
                let id = value
                    .get("toolCallId")
                    .or_else(|| value.get("tool_call_id"))
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let mut value = if let Some(id) = id {
                    let (latest_index, merged) = latest.get(&id)?;
                    if *latest_index != index {
                        return None;
                    }
                    Value::Object(merged.clone())
                } else {
                    value
                };
                compact_tool_value(&mut value);
                part.content_json = value.to_string();
                Some(part)
            })
            .collect();
    }
}

fn compact_tool_value(value: &mut Value) {
    let Some(object) = value.as_object_mut() else {
        return;
    };
    object.remove("rawOutput");
    object.remove("raw_output");
    // ACP terminal deltas duplicate command output under `_meta`; the full
    // payload remains available through get_message_parts on expansion.
    if let Some(Value::Object(mut metadata)) = object.remove("_meta") {
        metadata.retain(|key, _| {
            matches!(
                key.as_str(),
                "terminal_info" | "terminal_exit" | "terminal_output"
            )
        });
        if let Some(Value::Object(output)) = metadata.get_mut("terminal_output") {
            output.remove("data");
        }
        if !metadata.is_empty() {
            object.insert("_meta".into(), Value::Object(metadata));
        }
    }
    object.insert("_deferred".into(), Value::Bool(true));
    for key in ["rawInput", "raw_input"] {
        if let Some(Value::Object(input)) = object.get_mut(key) {
            input.retain(|field, _| matches!(field.as_str(), "command" | "args" | "cwd"));
        }
    }
    if let Some(Value::Array(content)) = object.get_mut("content") {
        content.retain_mut(|item| {
            let Some(diff) = item.as_object_mut() else {
                return false;
            };
            if diff.get("type").and_then(Value::as_str) == Some("terminal") {
                return true;
            }
            if diff.get("type").and_then(Value::as_str) != Some("diff") {
                return false;
            }
            if !diff.contains_key("changes") {
                if let Some(path) = diff.get("path").and_then(Value::as_str).map(str::to_owned) {
                    let operation = match (
                        diff.get("oldText").and_then(Value::as_str),
                        diff.get("newText").and_then(Value::as_str),
                    ) {
                        (None | Some(""), _) => "create",
                        (_, Some("")) => "delete",
                        _ => "modify",
                    };
                    diff.insert(
                        "changes".into(),
                        json!([{"path": path, "operation": operation}]),
                    );
                }
            }
            diff.remove("oldText");
            diff.remove("newText");
            diff.remove("patch");
            true
        });
    }
}

fn get_attachment(app: &App, params: Value) -> Result<Value> {
    let p: GetAttachmentParams = parse_params(params)?;
    let (media_type, data) = app.sessions.get_attachment(&p.chat_id, &p.attachment_id)?;
    to_value(GetAttachmentResult { media_type, data })
}

async fn delete_chat(app: &App, params: Value) -> Result<Value> {
    let p: DeleteChatParams = parse_params(params)?;
    app.prompt_queue
        .pause(&p.chat_id, "Chat is being deleted.")?;
    let chat_id = p.chat_id;
    tokio::task::block_in_place(|| app.sessions.delete_chat(&chat_id))?;
    to_value(DeleteChatResult { deleted: true })
}

fn chat_detail_json(detail: &ChatDetail) -> Result<Value> {
    // Explicit shape so clients get stable field names.
    let messages: Vec<Value> = detail
        .messages
        .iter()
        .map(message_detail_json)
        .collect::<Result<Vec<_>>>()?;
    Ok(json!({
        "chat": detail.chat,
        "messages": messages,
        "has_older_messages": detail.has_older_messages,
        "session_config": detail.session_config,
        "context_usage": detail.context_usage,
    }))
}

fn message_detail_json(detail: &MessageDetail) -> Result<Value> {
    Ok(json!({
        "message": detail.message,
        "parts": detail.parts,
        "agent_id": detail.agent_id,
        "model": detail.model,
    }))
}

// --- sessions --------------------------------------------------------------

async fn prompt(app: &App, params: Value) -> Result<Value> {
    let p: PromptParams = parse_params(params)?;
    if p.chat_id.trim().is_empty() {
        return Err(Error::msg("chat_id must not be empty"));
    }
    if p.agent_id.trim().is_empty() {
        return Err(Error::msg("agent_id must not be empty"));
    }

    let chat_id = p.chat_id.clone();
    let result = tokio::task::block_in_place(|| app.prompt_queue.prompt(p));
    let result = match result {
        Ok(result) => result,
        Err(error) => {
            if let Err(cleanup_error) =
                tokio::task::block_in_place(|| app.sessions.delete_chat_if_empty(&chat_id))
            {
                tracing::warn!(%chat_id, %cleanup_error, "failed cleaning up empty chat after prompt error");
            }
            return Err(error);
        }
    };
    to_value(prompt_dto(result))
}

async fn set_session_config_option(app: &App, params: Value) -> Result<Value> {
    let p: SetSessionConfigOptionParams = parse_params(params)?;
    let chat_id = p.chat_id.clone();
    let options = tokio::task::block_in_place(|| {
        app.sessions.set_session_config_option(
            &p.chat_id,
            crate::protocol::SessionConfigAssignment {
                config_id: p.config_id,
                value: p.value,
            },
        )
    })?;
    to_value(SetSessionConfigOptionResult { chat_id, options })
}

async fn cancel(app: &App, params: Value) -> Result<Value> {
    let p: CancelParams = parse_params(params)?;
    if p.chat_id.trim().is_empty() {
        return Err(Error::msg("chat_id must not be empty"));
    }
    let chat_id = p.chat_id.clone();
    tokio::task::block_in_place(|| {
        let active = app
            .prompt_queue
            .pause(&chat_id, "Stopped by you. Resume to send waiting messages.")?;
        if active {
            app.sessions.cancel_if_running(&chat_id)
        } else {
            app.sessions.cancel(&chat_id)
        }
    })?;
    to_value(CancelResult {
        cancelled: true,
        chat_id: p.chat_id,
    })
}

async fn cancel_turn(app: &App, params: Value) -> Result<Value> {
    let p: crate::protocol::rpc::CancelTurnParams = parse_params(params)?;
    if [
        p.chat_id.as_str(),
        p.run_id.as_str(),
        p.user_message_id.as_str(),
    ]
    .iter()
    .any(|id| id.trim().is_empty())
    {
        return Err(Error::msg(
            "chat, run, and user message IDs must not be empty",
        ));
    }
    let cancelled = tokio::task::block_in_place(|| {
        app.prompt_queue.interrupt_turn(&p.chat_id, || {
            app.sessions
                .cancel_turn(&p.chat_id, &p.run_id, &p.user_message_id)
        })
    })?;
    to_value(CancelResult {
        cancelled,
        chat_id: p.chat_id,
    })
}

async fn cancel_subagent(app: &App, params: Value) -> Result<Value> {
    let p: crate::protocol::rpc::CancelSubagentParams = parse_params(params)?;
    if p.chat_id.trim().is_empty() || p.session_id.trim().is_empty() {
        return Err(Error::msg("chat_id and session_id must not be empty"));
    }
    tokio::task::block_in_place(|| app.sessions.cancel_subagent(&p.chat_id, &p.session_id))?;
    to_value(CancelResult {
        cancelled: true,
        chat_id: p.chat_id,
    })
}

/// Whisper output for a long utterance is a few kilobytes; this only
/// rejects abuse of the text path.
const MAX_CLIENT_TRANSCRIPT_BYTES: usize = 16 * 1024;

/// Recognition hints from the chat's workspace and its recent messages.
fn transcription_vocabulary(app: &App, chat_id: &str) -> String {
    app.chats
        .get_with_message_page(chat_id, 6, None)
        .ok()
        .map(|detail| {
            let recent: Vec<String> = detail
                .messages
                .into_iter()
                .map(|m| m.message.content)
                .collect();
            crate::service::transcription_vocabulary::vocabulary(
                std::path::Path::new(&detail.chat.workspace_path),
                &recent,
            )
        })
        .unwrap_or_default()
}

async fn transcribe_audio_rpc(app: &App, params: Value) -> Result<Value> {
    let mut p: crate::protocol::rpc::TranscribeAudioParams = parse_params(params)?;
    let intent_chat_id = p.intent_chat_id.clone();
    // The client reports whether a voice reply is playing, held, or paused;
    // whether the agent is busy is read from the chat itself.
    let playback_context = p.playback_context.clone();
    let speaking = playback_context
        .as_ref()
        .map_or(p.interrupting, |playback| playback.speaking);
    let screen = intent_chat_id.is_some();
    let state_chat_id = intent_chat_id.clone().or_else(|| p.context_chat_id.clone());
    let agent = state_chat_id
        .as_deref()
        .map(|chat_id| tokio::task::block_in_place(|| voice_agent_state(app, chat_id)))
        .unwrap_or(crate::service::AgentState::Idle);
    let context = crate::service::SpeechContext {
        agent,
        speaking,
        screen,
    };
    let judged_chat_id = state_chat_id;
    let approval = judged_chat_id
        .as_deref()
        .zip(p.approval_request_id.as_deref())
        .and_then(|(chat_id, id)| voice_approval(app, chat_id, id));
    let approval_requested = p.approval_request_id.is_some();
    let voice_turn_id = p
        .voice_turn_id
        .clone()
        .filter(|id| !id.is_empty() && id.len() <= 128);
    // A remote client transcribes with the gateway directly so audio never
    // crosses the tunnel; it then sends only the text.
    let text = match p.transcript.take().map(|text| text.trim().to_owned()) {
        Some(text) if text.is_empty() => return Err(Error::msg("No speech was transcribed.")),
        Some(text) if text.len() > MAX_CLIENT_TRANSCRIPT_BYTES => {
            return Err(Error::msg("Transcript is too long."))
        }
        Some(text) => text,
        None => tokio::task::block_in_place(|| {
            let context = p
                .context_chat_id
                .clone()
                .or_else(|| p.intent_chat_id.clone());
            let vocabulary = context
                .map(|id| transcription_vocabulary(app, &id))
                .unwrap_or_default();
            crate::service::transcription::transcribe_audio_with_vocabulary(p, &vocabulary)
        })?,
    };
    // Judge intent here, beside transcription, so a remote client makes one
    // round trip. Without readable chat history, judge the speech alone.
    let mut intent = judged_chat_id.as_ref().map(|chat_id| {
        tokio::task::block_in_place(|| {
            let detail = app
                .chats
                .get_with_message_page(
                    &chat_id,
                    crate::service::voice_intent::VOICE_INTENT_CONTEXT_MESSAGES,
                    None,
                )
                .ok();
            // What Amarbot can answer from without asking the agent.
            let workspace = detail.as_ref().and_then(|detail| {
                crate::service::workspace::voice_snapshot(&detail.chat.workspace_path)
            });
            let recent: Vec<crate::protocol::Message> = detail
                .map(|detail| {
                    detail
                        .messages
                        .into_iter()
                        .map(|item| item.message)
                        .collect()
                })
                .unwrap_or_default();
            let run_id = app
                .sessions
                .session_snapshot(&chat_id)
                .ok()
                .and_then(|snapshot| snapshot.run_id);
            let mut speech = |text: &str| {
                if let Some(turn_id) = &voice_turn_id {
                    let _ = app
                        .events
                        .send(crate::protocol::EditorEvent::VoiceReplyUpdated {
                            chat_id: chat_id.clone(),
                            turn_id: turn_id.clone(),
                            text: text.to_owned(),
                        });
                }
            };
            app.sessions.voice_conversations().judge(
                &chat_id,
                run_id.as_deref(),
                &recent,
                &text,
                context,
                approval.as_ref().map(|(_, _, notice)| notice.as_str()),
                playback_context.as_ref(),
                workspace.as_ref(),
                (voice_turn_id.is_some() && !approval_requested)
                    .then_some(&mut speech as &mut dyn FnMut(&str)),
            )
        })
    });
    if let Some(decision) = intent.as_mut() {
        if decision.approve_once || (approval_requested && approval.is_none()) {
            let approved = decision.approve_once
                && approval.as_ref().is_some_and(|(id, option, _)| {
                    judged_chat_id.as_deref().is_some_and(|chat_id| {
                        voice_approval(app, chat_id, id)
                            .is_some_and(|(_, current_option, _)| current_option == *option)
                    }) && tokio::task::block_in_place(|| {
                        app.sessions.respond_to_agent(
                            id,
                            json!({
                                "outcome": {"outcome": "selected", "optionId": option}
                            }),
                        )
                    })
                    .is_ok()
                });
            decision.approve_once = false;
            decision.prompt = None;
            decision.action = None;
            decision.reply = Some(if approved {
                "Approved for this request.".into()
            } else {
                "I couldn't confirm that approval. Check the pending request in the chat.".into()
            });
        }
    }
    if intent.as_ref().is_some_and(|i| !i.addressed) {
        tracing::info!("hands-free transcript withheld by intent check");
    }
    if let Some(action) = intent.as_ref().and_then(|i| i.action) {
        tracing::info!(?action, ?agent, speaking, "voice interruption classified");
    }
    if intent.as_ref().is_some_and(|i| i.reply.is_some()) {
        tracing::info!("voice speech answered by Amarbot");
    }
    to_value(crate::protocol::rpc::TranscribeAudioResult { text, intent })
}

fn voice_approval(app: &App, chat_id: &str, request_id: &str) -> Option<(String, String, String)> {
    let snapshot = app.sessions.session_snapshot(chat_id).ok()?;
    let mut approvals = snapshot
        .pending_requests
        .iter()
        .filter(|request| matches!(request.kind, crate::protocol::SessionRequestKind::Approval));
    let request = approvals.next()?;
    if approvals.next().is_some() || request.request_id != request_id {
        return None;
    }
    let pending = app
        .sessions
        .pending_requests()
        .ok()?
        .into_iter()
        .find(|pending| {
            pending.request_id == request_id
                && pending.chat_id == chat_id
                && Some(pending.run_id.as_str()) == snapshot.run_id.as_deref()
        })?;
    let mut options = pending.params["options"]
        .as_array()?
        .iter()
        .filter(|option| option["kind"] == "allow_once");
    let option = options.next()?["optionId"].as_str()?.to_owned();
    if options.next().is_some() || option.is_empty() {
        return None;
    }
    Some((
        request.request_id.clone(),
        option,
        request.spoken_notice.clone()?,
    ))
}

/// What the chat's agent is doing, for judging speech. Unreadable state is idle.
fn voice_agent_state(app: &App, chat_id: &str) -> crate::service::AgentState {
    use crate::protocol::TurnStatus;
    use crate::service::AgentState;
    let snapshot = app.sessions.session_snapshot(chat_id).ok();
    let queued = app
        .prompt_queue
        .state(chat_id)
        .is_ok_and(|queue| !queue.paused && !queue.items.is_empty());
    let turn = snapshot
        .as_ref()
        .and_then(|s| s.turn.as_ref())
        .map(|t| t.status);
    if snapshot
        .as_ref()
        .is_some_and(|s| !s.pending_requests.is_empty())
    {
        AgentState::Waiting
    } else if queued || turn == Some(TurnStatus::Started) {
        AgentState::Working
    } else if turn == Some(TurnStatus::Completed) {
        AgentState::Finished
    } else {
        AgentState::Idle
    }
}

async fn respond_agent(app: &App, params: Value) -> Result<Value> {
    let p: RespondAgentParams = parse_params(params)?;
    if p.request_id.trim().is_empty() {
        return Err(Error::msg("request_id must not be empty"));
    }

    let request_id = p.request_id.clone();

    if let Some(err) = p.error {
        let message = err.message;
        let code = err.code;
        let data = err.data;
        let rid = request_id.clone();
        tokio::task::block_in_place(|| {
            app.sessions
                .respond_error_to_agent(&rid, code, &message, data)
        })?;
    } else {
        let result = p.result.unwrap_or(Value::Null);
        let rid = request_id.clone();
        tokio::task::block_in_place(|| app.sessions.respond_to_agent(&rid, result))?;
    }

    to_value(RespondAgentResult {
        ok: true,
        request_id,
    })
}

fn prompt_dto(result: PromptResult) -> PromptResultDto {
    PromptResultDto {
        run_id: result.run_id,
        chat_id: result.chat_id,
        agent_id: result.agent_id,
        user_message_id: result.user_message_id,
        acp_session_id: result.acp_session_id,
    }
}

// --- helpers ---------------------------------------------------------------

fn parse_params<T: DeserializeOwned>(params: Value) -> Result<T> {
    if params.is_null() {
        return Err(Error::msg("missing params object"));
    }
    serde_json::from_value(params).map_err(|err| Error::msg(format!("invalid params: {err}")))
}

fn parse_params_or_default<T: DeserializeOwned + Default>(params: Value) -> Result<T> {
    if params.is_null() {
        return Ok(T::default());
    }
    serde_json::from_value(params).map_err(|err| Error::msg(format!("invalid params: {err}")))
}

fn to_value<T: serde::Serialize>(value: T) -> Result<Value> {
    serde_json::to_value(value).map_err(Error::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn test_app() -> (tempfile::TempDir, App) {
        let directory = tempfile::tempdir().unwrap();
        let app = App::new(crate::Config {
            app_dir: directory.path().to_owned(),
            db_path: directory.path().join("store.sqlite3"),
            default_workspace_path: None,
            transport: crate::config::DaemonTransport::Tcp,
            daemon_addr: "127.0.0.1:0".into(),
            acp_registry_source: None,
            ws_token_file: None,
            ws_tls_cert: None,
            ws_tls_key: None,
            ws_client_ca: None,
            ws_client_crl: None,
            e2ee: None,
            ws_allowed_origins: vec![],
        })
        .await
        .unwrap();
        (directory, app)
    }

    fn result(outcome: DispatchOutcome) -> Value {
        match outcome {
            DispatchOutcome::Result(value) => value,
            _ => panic!("expected an RPC result"),
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_client_transcript_skips_transcription_and_needs_no_audio() {
        let (_directory, app) = test_app().await;
        let reply = dispatch(
            &app,
            methods::TRANSCRIBE_AUDIO,
            json!({ "audio_base64": "", "mime_type": "audio/wav", "transcript": "  Fix the build  " }),
        )
        .await
        .unwrap();
        assert_eq!(result(reply)["text"], "Fix the build");
        for transcript in [" ".to_owned(), "x".repeat(MAX_CLIENT_TRANSCRIPT_BYTES + 1)] {
            assert!(dispatch(
                &app,
                methods::TRANSCRIBE_AUDIO,
                json!({ "audio_base64": "", "mime_type": "audio/wav", "transcript": transcript }),
            )
            .await
            .is_err());
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn voice_memory_is_restored_once_and_read_back() {
        let (_directory, app) = test_app().await;
        let empty = dispatch(&app, methods::GET_VOICE_MEMORY, json!({ "chat_id": "c" }))
            .await
            .unwrap();
        assert_eq!(result(empty), json!({ "exchanges": [], "constraints": [] }));
        let saved = json!({
            "chat_id": "c",
            "memory": {
                "exchanges": [{ "user": "fix the build", "reply": "Asked the agent to fix the build." }],
                "summary": "Earlier: renamed the crate.",
                "constraints": ["no new dependencies"]
            }
        });
        let restored = result(
            dispatch(&app, methods::RESTORE_VOICE_MEMORY, saved.clone())
                .await
                .unwrap(),
        );
        assert_eq!(restored, saved["memory"]);
        // A second restore must not replace memory the daemon already has.
        let mut other = saved.clone();
        other["memory"]["exchanges"][0]["user"] = json!("something else");
        let kept = result(
            dispatch(&app, methods::RESTORE_VOICE_MEMORY, other)
                .await
                .unwrap(),
        );
        assert_eq!(kept, saved["memory"]);
        let read = result(
            dispatch(&app, methods::GET_VOICE_MEMORY, json!({ "chat_id": "c" }))
                .await
                .unwrap(),
        );
        assert_eq!(read, saved["memory"]);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn client_log_records_client_warnings() {
        let (_directory, app) = test_app().await;
        let reply = dispatch(
            &app,
            methods::CLIENT_LOG,
            json!({ "level": "warn", "source": "amarbot", "message": "The microphone is sending only silence." }),
        )
        .await
        .unwrap();
        assert_eq!(result(reply), json!({}));
        assert!(dispatch(
            &app,
            methods::CLIENT_LOG,
            json!({ "level": "fatal", "source": "amarbot", "message": "x" }),
        )
        .await
        .is_err());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn transcription_hints_answer_even_without_a_readable_chat() {
        let (_directory, app) = test_app().await;
        let reply = dispatch(
            &app,
            methods::TRANSCRIPTION_HINTS,
            json!({ "chat_id": "missing" }),
        )
        .await
        .unwrap();
        assert_eq!(result(reply), json!({}));
    }
}
