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
        methods::TRANSCRIBE_AUDIO => Ok(DispatchOutcome::Result(
            transcribe_audio_rpc(app, params).await?,
        )),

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
        value["session_state"] = serde_json::to_value(app.sessions.session_snapshot(&p.chat_id)?)?;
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

async fn transcribe_audio_rpc(app: &App, params: Value) -> Result<Value> {
    let p: crate::protocol::rpc::TranscribeAudioParams = parse_params(params)?;
    let intent_chat_id = p.intent_chat_id.clone();
    // The client reports whether a voice reply is playing, held, or paused;
    // whether the agent is busy is read from the chat itself.
    let speaking = p.interrupting;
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
    // Hands-free speech is always judged; push-to-talk only over work or a reply.
    let judged_chat_id = state_chat_id.filter(|_| screen || context.interrupting());
    let text = tokio::task::block_in_place(|| {
        let context = p.context_chat_id.as_ref().or(p.intent_chat_id.as_ref());
        let detail = context.and_then(|id| app.chats.get_with_message_page(id, 6, None).ok());
        let vocabulary = detail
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
            .unwrap_or_default();
        crate::service::transcription::transcribe_audio_with_vocabulary(p, &vocabulary)
    })?;
    // Judge intent here, beside transcription, so a remote client makes one
    // round trip. Without readable chat history, judge the speech alone.
    let intent = judged_chat_id.map(|chat_id| {
        tokio::task::block_in_place(|| {
            let recent: Vec<crate::protocol::Message> = app
                .chats
                .get_with_message_page(
                    &chat_id,
                    crate::service::voice_intent::VOICE_INTENT_CONTEXT_MESSAGES,
                    None,
                )
                .map(|detail| {
                    detail
                        .messages
                        .into_iter()
                        .map(|item| item.message)
                        .collect()
                })
                .unwrap_or_default();
            crate::service::judge_speech(&recent, &text, context)
        })
    });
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
