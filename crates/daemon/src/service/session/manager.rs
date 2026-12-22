//! `SessionManager` public API for runs, prompts, cancel, and agent replies.

mod agent_requests;
mod agent_setup;
mod lifecycle;
mod prompt;
mod transport;

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Arc,
};

use serde_json::{json, Value};
use tokio::sync::broadcast;
use tracing::{debug, warn};

use crate::{
    acp::AcpClient,
    protocol::{
        AgentEventMethod, AgentRpcMethod, EditorEvent, MessagePartKind, MessageRole, MessageStatus,
        RpcDirection, RpcEnvelope, RunStatus, TurnStatus,
    },
    service::agent_manager::AgentManager,
    service::attachments::AttachmentStore,
    store::{AgentRun, Message, MessagePart, Store},
    Error, Result,
};

use super::{
    classify_acp_failure, classify_message,
    inbound::spawn_inbound_worker,
    messages::{
        finalize_message, remove_pending_requests_for_run, take_streaming_messages_from_live,
    },
    session_config::{set_config_params, SessionConfiguration, SET_CONFIG_OPTION_METHOD},
    types::{
        HistoryHydration, LiveRun, PendingAgentRequest, PromptResult, SessionInner,
        ACP_PROMPT_IDLE_TIMEOUT, ACP_PROMPT_TOTAL_TIMEOUT, ACP_REQUEST_TIMEOUT,
    },
    util::{extract_session_id, extract_stop_reason, normalize_permission_result, timestamp},
    with_stderr_detail, ClassifiedFailure,
};

pub struct SessionManager {
    setup: agent_setup::SetupJobs,
    agents: AgentManager,
    attachments: AttachmentStore,
    inner: Arc<SessionInner>,
}

impl SessionManager {
    pub(crate) fn voice_conversations(&self) -> &crate::service::voice_context::VoiceConversations {
        &self.inner.voice_conversations
    }

    pub(crate) fn shutdown(&self) {
        self.agents.shutdown.cancel();
        self.shutdown_setup();
        let chats = self
            .inner
            .state
            .lock()
            .map(|state| state.keys().cloned().collect::<Vec<_>>())
            .unwrap_or_default();
        for chat in chats {
            let _ = self.cancel_if_running(&chat);
        }
    }
    pub fn new(
        store: Arc<Store>,
        agents: AgentManager,
        events: broadcast::Sender<EditorEvent>,
        attachments_dir: PathBuf,
    ) -> Self {
        Self {
            setup: Default::default(),
            agents,
            attachments: AttachmentStore::new(attachments_dir),
            inner: Arc::new(SessionInner {
                store,
                events,
                prompt_locks: std::sync::Mutex::new(HashMap::new()),
                state: std::sync::Mutex::new(HashMap::new().into()),

                voice_conversations: Default::default(),
                terminals: Default::default(),
            }),
        }
    }

    /// Establish a session for command discovery without submitting a user turn.
    pub fn discover_commands(
        &self,
        chat_id: &str,
        agent_id: &str,
    ) -> Result<crate::protocol::SessionCommands> {
        let prompt_lock = self.prompt_lock(chat_id)?;
        let _guard = prompt_lock
            .lock()
            .map_err(|_| Error::msg("prompt lock poisoned"))?;
        if !self
            .live_run_for_chat(chat_id)?
            .is_some_and(|(_, agent, session)| agent == agent_id && session.is_some())
        {
            self.start_run_locked(chat_id, agent_id)?;
        }
        self.session_commands(chat_id)?
            .ok_or_else(|| Error::msg("agent disconnected during command discovery"))
    }

    /// Return the latest advertised catalog only while its ACP process is live.
    pub fn session_commands(
        &self,
        chat_id: &str,
    ) -> Result<Option<crate::protocol::SessionCommands>> {
        let runs = self
            .inner
            .state
            .lock()
            .map_err(|_| Error::msg("session lock poisoned"))?;
        Ok(runs.get(chat_id).map(|live| live.commands.clone()))
    }

    pub fn get_attachment(&self, chat_id: &str, attachment_id: &str) -> Result<(String, String)> {
        self.inner
            .store
            .get_chat(chat_id)?
            .ok_or_else(|| Error::msg(format!("chat not found: {chat_id}")))?;
        self.attachments.read(chat_id, attachment_id)
    }

    /// Start a new agent run for a chat (spawns ACP, initialize + resume/new session).
    pub fn start_run(&self, chat_id: &str, agent_id: &str) -> Result<AgentRun> {
        let prompt_lock = self.prompt_lock(chat_id)?;
        let _prompt_guard = prompt_lock
            .lock()
            .map_err(|_| Error::msg("prompt lock poisoned"))?;
        self.start_run_locked(chat_id, agent_id)
    }

    /// Start a run while the caller holds this chat's prompt lock.
    fn start_run_locked(&self, chat_id: &str, agent_id: &str) -> Result<AgentRun> {
        self.agents.shutdown.check()?;
        let chat = self
            .inner
            .store
            .get_chat(chat_id)?
            .ok_or_else(|| Error::msg(format!("chat not found: {chat_id}")))?;

        self.detach_chat(chat_id);

        let resolved = self.agents.resolve(agent_id)?;
        let now = timestamp();
        let run = AgentRun {
            id: uuid::Uuid::new_v4().to_string(),
            chat_id: chat_id.to_owned(),
            agent_id: agent_id.to_owned(),
            acp_session_id: None,
            status: RunStatus::Starting,
            started_at: now,
            finished_at: None,
            error_message: None,
            context_usage: None,
        };
        self.inner.store.create_run(&run)?;
        self.emit(EditorEvent::RunUpdated {
            run_id: run.id.clone(),
            status: RunStatus::Starting,
            error_message: None,
            error_kind: None,
        });

        let has_persisted_history = self
            .inner
            .store
            .messages(chat_id)?
            .iter()
            .any(|message| !message.content.trim().is_empty());

        let cwd = Path::new(&chat.workspace_path);
        let command = resolved.command.to_string_lossy().into_owned();
        let (client, inbound) = match AcpClient::spawn(
            &command,
            &resolved.arguments,
            &resolved.environment,
            Some(cwd),
        ) {
            Ok(pair) => pair,
            Err(err) => {
                let failure = classify_acp_failure(&err);
                let _ = self.fail_run(&run.id, &failure);
                return Err(failure.into());
            }
        };

        let client = Arc::new(client);
        // Ownership begins as soon as the ACP process exists, not only after
        // initialization. This lets legitimate startup requests through while
        // still giving inbound workers an exact run-id ownership check.
        let mut state = self
            .inner
            .state
            .lock()
            .map_err(|_| Error::msg("session lock poisoned"))?;
        self.agents.shutdown.check()?;
        state.insert(
            chat_id.to_owned(),
            LiveRun {
                run_id: run.id.clone(),
                agent_id: agent_id.to_owned(),
                client: Arc::clone(&client),
                acp_session_id: None,
                supports_images: false,
                session_configuration: SessionConfiguration::default(),
                commands: crate::protocol::SessionCommands {
                    run_id: run.id.clone(),
                    agent_id: agent_id.to_owned(),
                    revision: 0,
                    commands: Vec::new(),
                },
                history_hydration: HistoryHydration::None,
                streaming_message_ids: HashMap::new(),
                last_streaming_message_id: None,
                active_user_message_id: None,
                subagents: Default::default(),
            },
        );
        drop(state);
        if let Some(catalog) = self.session_commands(chat_id)? {
            self.emit(EditorEvent::SessionCommandsUpdated {
                chat_id: chat_id.to_owned(),
                catalog,
            });
        }
        spawn_inbound_worker(
            Arc::clone(&self.inner),
            run.id.clone(),
            chat_id.to_owned(),
            inbound,
        );

        // Real ACP (Copilot, etc.): method names are `initialize` / `session/*`,
        // not a proprietary `agent.*` namespace.
        let initialize_response = match self.acp_request(
            &run.id,
            &client,
            AgentRpcMethod::Initialize,
            json!({
                "protocolVersion": 1,
                // Advertise only the elicitation mode the desktop client can
                // actually render and answer. Agents commonly disable their
                // ask-user flow when this is absent.
                "clientCapabilities": {
                    "session": {
                        "configOptions": {
                            "boolean": {}
                        }
                    },
                    "elicitation": {
                        "form": {}
                    },
                    "terminal": true,
                    // ACP subagents: the agent may expose delegated work as
                    // child sessions, routed in `subagents.rs`.
                    "subagents": {},
                    // Agents that run commands themselves (Claude, Codex) only
                    // send a display terminal through this `_meta` extension;
                    // without it Claude falls back to a markdown code block.
                    // Delta mode matches the UI: `terminal_output_delta`
                    // appends, `terminal_output` replaces.
                    "_meta": {
                        "terminal_output_delta": true
                    }
                },
                "clientInfo": {
                    "name": "amarcode-daemon",
                    "title": "Amarcode Daemon",
                    "version": env!("CARGO_PKG_VERSION"),
                }
            }),
        ) {
            Ok(value) => value,
            Err(failure) => {
                self.remove_live_run(chat_id, &run.id);
                let _ = client.kill();
                self.maybe_emit_auth_required(agent_id, Some(&run.id), &failure);
                let _ = self.fail_run(&run.id, &failure);
                return Err(failure.into());
            }
        };
        let supports_images = initialize_response
            .pointer("/agentCapabilities/promptCapabilities/image")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let advertised_auth_methods = initialize_response
            .get("authMethods")
            .or_else(|| initialize_response.get("auth_methods"))
            .filter(|methods| methods.as_array().is_some_and(|items| !items.is_empty()))
            .cloned();
        if let Some(live) = self
            .inner
            .state
            .lock()
            .map_err(|_| Error::msg("session lock poisoned"))?
            .get_mut(chat_id)
        {
            live.supports_images = supports_images;
        }

        let previous_run = self
            .inner
            .store
            .list_runs_for_chat(chat_id)?
            .into_iter()
            .filter(|previous| previous.id != run.id && previous.agent_id == agent_id)
            .find(|previous| previous.acp_session_id.is_some());
        let resumed_hydration = if !has_persisted_history {
            HistoryHydration::None
        } else if let Some(previous) = previous_run.as_ref() {
            self.inner
                .store
                .messages(chat_id)?
                .into_iter()
                .rev()
                .find(|message| message.agent_run_id.as_deref() == Some(previous.id.as_str()))
                .map(|message| HistoryHydration::AfterMessage(message.id))
                .unwrap_or(HistoryHydration::Full)
        } else {
            HistoryHydration::Full
        };
        let session_setup = (|| -> std::result::Result<
            (Option<String>, HistoryHydration, SessionConfiguration),
            ClassifiedFailure,
        > {
            if let Some(previous) = previous_run {
                let session_id = previous
                    .acp_session_id
                    .as_deref()
                    .expect("filtered previous run has an ACP session id");
                self.emit(EditorEvent::ContextRestoration {
                    chat_id: chat_id.to_owned(),
                    run_id: run.id.clone(),
                    source: "Resuming saved agent session".into(),
                });
                match self.acp_request(
                    &run.id,
                    &client,
                    AgentRpcMethod::ResumeSession,
                    json!({
                        "sessionId": session_id,
                        "cwd": chat.workspace_path,
                        "mcpServers": [],
                    }),
                ) {
                    Ok(value) => {
                        Ok((
                            Some(session_id.to_owned()),
                            resumed_hydration.clone(),
                            SessionConfiguration::from_response(&value),
                        ))
                    }
                    Err(error) => {
                        // Drain pre-response announcements before invalidating this attempt.
                        if let Err(drain_error) = client.sync_inbound(ACP_REQUEST_TIMEOUT) {
                            warn!(%chat_id, run_id = %run.id, %drain_error, "could not drain inbound updates after failed ACP resume");
                        }
                        let children: Vec<_> = self.inner.state.lock()
                            .map_err(|_| classify_message("session lock poisoned"))?
                            .get(chat_id).map(|live| live.subagents.keys().cloned().collect()).unwrap_or_default();
                        for child in children {
                            super::subagents::cancel_pending_requests(&self.inner, &run.id, chat_id, &child)
                                .map_err(|error| classify_message(&error.to_string()))?;
                        }
                        self.inner.state.lock().map_err(|_| classify_message("session lock poisoned"))?
                            .clear_subagents(chat_id, &self.inner.events);
                        debug!(%chat_id, %agent_id, %error, "ACP session resume unavailable; creating a hydrated session");
                        let value = self.acp_request(
                            &run.id,
                            &client,
                            AgentRpcMethod::CreateSession,
                            json!({
                                "cwd": chat.workspace_path,
                                "mcpServers": [],
                            }),
                        )?;
                        Ok((
                            extract_session_id(&value),
                            if has_persisted_history {
                                HistoryHydration::Full
                            } else {
                                HistoryHydration::None
                            },
                            SessionConfiguration::from_response(&value),
                        ))
                    }
                }
            } else {
                let value = self.acp_request(
                    &run.id,
                    &client,
                    AgentRpcMethod::CreateSession,
                    json!({
                        "cwd": chat.workspace_path,
                        "mcpServers": [],
                    }),
                )?;
                Ok((
                    extract_session_id(&value),
                    if has_persisted_history {
                        HistoryHydration::Full
                    } else {
                        HistoryHydration::None
                    },
                    SessionConfiguration::from_response(&value),
                ))
            }
        })();
        let (acp_session_id, history_hydration, session_configuration) = match session_setup {
            Ok(value) => value,
            Err(mut failure) => {
                if failure.kind == crate::protocol::AgentFailureKind::AuthRequired
                    && !failure.auth_methods.as_ref().is_some_and(|methods| {
                        methods.as_array().is_some_and(|items| !items.is_empty())
                    })
                {
                    failure.auth_methods = advertised_auth_methods;
                }
                self.remove_live_run(chat_id, &run.id);
                let _ = client.kill();
                self.maybe_emit_auth_required(agent_id, Some(&run.id), &failure);
                let _ = self.fail_run(&run.id, &failure);
                return Err(failure.into());
            }
        };

        self.inner.store.update_run(
            &run.id,
            RunStatus::Running,
            acp_session_id.as_deref(),
            None,
        )?;
        self.emit(EditorEvent::RunUpdated {
            run_id: run.id.clone(),
            status: RunStatus::Running,
            error_message: None,
            error_kind: None,
        });
        self.emit(EditorEvent::AgentConnectionChanged {
            agent_id: agent_id.to_owned(),
            connected: true,
            error_message: None,
            error_kind: None,
        });

        let mut live_runs = self
            .inner
            .state
            .lock()
            .map_err(|_| Error::msg("session lock poisoned"))?;
        let live = live_runs
            .get_mut(chat_id)
            .filter(|live| live.run_id == run.id)
            .ok_or_else(|| Error::msg("agent disconnected during session startup"))?;
        live.acp_session_id = acp_session_id.clone();
        live.session_configuration = session_configuration.clone();
        live.history_hydration = history_hydration;
        let children: Vec<_> = live.subagents.values().cloned().collect();
        for subagent in children {
            let event = EditorEvent::SubagentUpdated {
                chat_id: chat_id.to_owned(),
                run_id: run.id.clone(),
                subagent,
            };
            live_runs.transition(&event, None, &self.inner.events);
            let _ = self.inner.events.send(event);
        }
        drop(live_runs);
        self.publish_session_config(chat_id, &session_configuration)?;

        let mut run = run;
        run.status = RunStatus::Running;
        run.acp_session_id = acp_session_id;
        Ok(run)
    }

    pub fn session_snapshot(&self, chat_id: &str) -> Result<crate::protocol::ChatSessionSnapshot> {
        Ok(self
            .inner
            .state
            .lock()
            .map_err(|_| Error::msg("session lock poisoned"))?
            .snapshot(chat_id))
    }

    /// Current session snapshots, including prompts already running before this client connected.
    #[cfg(test)]
    pub fn record_running_turn_for_test(&self, chat_id: &str) {
        self.inner
            .state
            .lock()
            .expect("session lock")
            .record_running_turn(chat_id);
    }

    pub fn retained_session_snapshots(&self) -> Result<Vec<crate::protocol::ChatSessionSnapshot>> {
        Ok(self
            .inner
            .state
            .lock()
            .map_err(|_| Error::msg("session lock poisoned"))?
            .retained_snapshots())
    }

    fn emit(&self, event: EditorEvent) {
        super::runtime::emit(&self.inner, event);
    }
}

#[cfg(all(test, unix))]
mod tests;
