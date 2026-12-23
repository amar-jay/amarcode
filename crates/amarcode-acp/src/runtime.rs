use std::{
    collections::HashMap,
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant},
};

use agent_client_protocol::{
    schema::ProtocolVersion,
    v1::schema::{
        AgentCapabilities, AvailableCommand, AvailableCommandsUpdate, CancelNotification,
        CloseSessionRequest, CloseSessionResponse, ContentBlock, ContentChunk, Cost,
        DeleteSessionRequest, DeleteSessionResponse, Implementation, InitializeRequest,
        InitializeResponse, ListSessionsRequest, ListSessionsResponse, LoadSessionRequest,
        LoadSessionResponse, MessageId, NewSessionRequest, NewSessionResponse, PromptCapabilities,
        PromptRequest, PromptResponse, ResumeSessionRequest, ResumeSessionResponse,
        SessionCapabilities, SessionCloseCapabilities, SessionConfigOption,
        SessionConfigOptionCategory, SessionConfigOptionValue, SessionDeleteCapabilities,
        SessionId, SessionInfo, SessionListCapabilities, SessionNotification,
        SessionResumeCapabilities, SessionUpdate, SetSessionConfigOptionRequest,
        SetSessionConfigOptionResponse, StopReason, TextContent, UsageUpdate,
    },
    v1::{ConnectionTo, Responder},
    Agent, Client, ConnectTo, Error, Stdio,
};
use reqwest::Client as HttpClient;
use tokio::sync::{watch, Mutex};
use uuid::Uuid;

use crate::{
    config::Config,
    persistence::{PersistedSession, SessionStore},
    provider::{self, Completion, ModelLimits, ModelTurn},
};

// Fixed per-turn limits; configuration cannot override these.
const MAX_TOOL_ROUNDS: usize = 1_000;
const MAX_TOOL_CALLS: usize = 1_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SlashCommand {
    Help,
    Compact,
}

fn slash_command(prompt: &[ContentBlock]) -> agent_client_protocol::Result<Option<SlashCommand>> {
    let Some(ContentBlock::Text(first)) = prompt.first() else {
        return Ok(None);
    };
    let text = first.text.trim();
    let Some(name) = text
        .split_whitespace()
        .next()
        .filter(|name| name.starts_with('/'))
    else {
        return Ok(None);
    };
    let command = match name {
        "/help" => SlashCommand::Help,
        "/compact" => SlashCommand::Compact,
        _ => {
            return Err(Error::invalid_params()
                .data("Unknown command. Use /help to list available commands."))
        }
    };
    if text != name
        || prompt
            .iter()
            .any(|block| !matches!(block, ContentBlock::Text(_)))
    {
        return Err(Error::invalid_params().data("This command takes no arguments or attachments."));
    }
    Ok(Some(command))
}

fn advertise_commands(
    connection: &ConnectionTo<Client>,
    session_id: &SessionId,
) -> agent_client_protocol::Result<()> {
    connection.send_notification(SessionNotification::new(
        session_id.clone(),
        SessionUpdate::AvailableCommandsUpdate(AvailableCommandsUpdate::new(vec![
            AvailableCommand::new("help", "List available slash commands"),
            AvailableCommand::new(
                "compact",
                "Summarize conversation context while preserving the original task",
            ),
        ])),
    ))
}

fn command_reply(
    history: Vec<serde_json::Value>,
    text: &str,
    connection: &ConnectionTo<Client>,
    session_id: &SessionId,
) -> Result<Completion<TurnOutcome>, String> {
    connection
        .send_notification(SessionNotification::new(
            session_id.clone(),
            SessionUpdate::AgentMessageChunk(
                ContentChunk::new(ContentBlock::Text(TextContent::new(text)))
                    .message_id(MessageId::new(Uuid::new_v4().to_string())),
            ),
        ))
        .map_err(|error| format!("ACP write failed: {error}"))?;
    // Command output is UI feedback, not conversation context for the model.
    Ok(Completion::Completed(TurnOutcome {
        history,
        stop_reason: StopReason::EndTurn,
    }))
}

#[derive(Clone)]
struct Runtime {
    config: Arc<Config>,
    http: HttpClient,
    sessions: Arc<Mutex<HashMap<SessionId, Session>>>,
    store: Option<Arc<SessionStore>>,
    models: Arc<Mutex<ModelCache>>,
    /// Delegated child sessions running now; ephemeral, never in `sessions`.
    children: crate::subagents::Children,
    /// The client advertised `clientCapabilities.subagents`, which ACP
    /// requires before an agent announces child sessions.
    subagents_supported: Arc<std::sync::atomic::AtomicBool>,
}

#[derive(Default)]
struct ModelCache {
    fetched_at: Option<Instant>,
    ids: Vec<String>,
    context_lengths: HashMap<String, u64>,
    max_completion_tokens: HashMap<String, u64>,
    /// Concrete model backing the configured "default" alias, when known.
    default_model: Option<String>,
}

struct Session {
    cwd: PathBuf,
    history: Vec<serde_json::Value>,
    model: String,
    active_turn: Option<ActiveTurn>,
    permissions: Arc<crate::tools::PermissionState>,
    cost_usd: f64,
}

impl Session {
    fn from_persisted(saved: PersistedSession, default_model: &str) -> Self {
        let model = if saved.model.trim().is_empty() {
            default_model.to_owned()
        } else {
            saved.model
        };
        Self {
            cwd: saved.cwd,
            history: saved.history,
            model,
            active_turn: None,
            permissions: Arc::new(crate::tools::PermissionState::default()),
            cost_usd: saved.cost_usd,
        }
    }

    fn persisted(&self, session_id: &SessionId) -> PersistedSession {
        PersistedSession {
            session_id: session_id.to_string(),
            cwd: self.cwd.clone(),
            history: self.history.clone(),
            model: self.model.clone(),
            updated_at: crate::persistence::now_seconds(),
            cost_usd: self.cost_usd,
        }
    }
}

struct ActiveTurn {
    id: Uuid,
    cancel: watch::Sender<bool>,
}

pub async fn serve(config: Config) -> agent_client_protocol::Result<()> {
    build_agent(Runtime::new(config).map_err(|error| Error::internal_error().data(error))?)
        .connect_to(Stdio::new())
        .await
}

impl Runtime {
    fn new(config: Config) -> Result<Self, String> {
        let http = HttpClient::builder()
            .connect_timeout(Duration::from_secs(
                config.reliability.connect_timeout_seconds,
            ))
            .timeout(Duration::from_secs(
                config.reliability.request_timeout_seconds,
            ))
            .retry(reqwest::retry::never())
            .build()
            .map_err(|error| format!("failed to build provider HTTP client: {error}"))?;
        let store = config.persistence.enabled.then(|| {
            Arc::new(SessionStore::new(
                config.session_store_path(),
                config.persistence.ttl_seconds,
            ))
        });
        let saved = store
            .as_ref()
            .and_then(|store| match store.load() {
                Ok(sessions) => Some(sessions),
                Err(error) => {
                    eprintln!("amarcode-acp: persistence error: {error}");
                    None
                }
            })
            .unwrap_or_default();
        let sessions = saved
            .into_iter()
            .map(|(id, saved)| {
                let session = Session::from_persisted(saved, &config.provider.model);
                (id, session)
            })
            .collect();
        Ok(Self {
            config: Arc::new(config),
            http,
            sessions: Arc::new(Mutex::new(sessions)),
            store,
            models: Arc::new(Mutex::new(ModelCache::default())),
            children: crate::subagents::Children::default(),
            subagents_supported: Arc::default(),
        })
    }

    async fn initialize(&self, request: InitializeRequest) -> InitializeResponse {
        self.subagents_supported.store(
            request.client_capabilities.subagents.is_some(),
            std::sync::atomic::Ordering::Relaxed,
        );
        let protocol_version = match request.protocol_version {
            ProtocolVersion::V1 => ProtocolVersion::V1,
            _ => ProtocolVersion::V1,
        };
        let mut session_capabilities =
            SessionCapabilities::new().close(SessionCloseCapabilities::new());
        if self.store.is_some() {
            session_capabilities = session_capabilities
                .list(SessionListCapabilities::new())
                .delete(SessionDeleteCapabilities::new())
                .resume(SessionResumeCapabilities::new());
        }
        InitializeResponse::new(protocol_version)
            .agent_capabilities(
                AgentCapabilities::new()
                    .load_session(self.store.is_some())
                    .prompt_capabilities(PromptCapabilities::new().image(true))
                    .session_capabilities(session_capabilities),
            )
            .agent_info(
                Implementation::new(self.config.name.clone(), env!("CARGO_PKG_VERSION"))
                    .title(self.config.title()),
            )
    }

    async fn new_session(&self, request: NewSessionRequest) -> NewSessionResponse {
        let session_id = SessionId::new(Uuid::new_v4().to_string());
        let session = Session {
            cwd: request.cwd,
            history: Vec::new(),
            model: self.config.provider.model.clone(),
            active_turn: None,
            permissions: Arc::new(crate::tools::PermissionState::default()),
            cost_usd: 0.0,
        };
        self.persist(&session_id, &session);
        self.sessions
            .lock()
            .await
            .insert(session_id.clone(), session);
        let models = self.available_models().await;
        NewSessionResponse::new(session_id)
            .config_options(self.config_options(&self.config.provider.model, &models))
    }

    async fn cancel(&self, session_id: &SessionId) {
        // A delegated child: cancel it and its descendants, not its parent.
        if self.children.cancel(session_id) {
            return;
        }
        let sessions = self.sessions.lock().await;
        if let Some(turn) = sessions
            .get(session_id)
            .and_then(|session| session.active_turn.as_ref())
        {
            let _ = turn.cancel.send(true);
        }
    }

    async fn close(&self, session_id: &SessionId) -> agent_client_protocol::Result<()> {
        let mut sessions = self.sessions.lock().await;
        let session = sessions
            .remove(session_id)
            .ok_or_else(|| Error::invalid_params().data("unknown session"))?;
        if let Some(turn) = session.active_turn {
            let _ = turn.cancel.send(true);
        }
        Ok(())
    }

    async fn restore(
        &self,
        session_id: &SessionId,
        cwd: &std::path::Path,
    ) -> agent_client_protocol::Result<String> {
        let store = self
            .store
            .as_ref()
            .ok_or_else(|| Error::invalid_request().data("session persistence is disabled"))?;
        let saved = store
            .load()
            .map_err(|error| Error::internal_error().data(error))?
            .remove(session_id)
            .ok_or_else(|| Error::invalid_params().data("unknown or expired session"))?;
        if saved.cwd != cwd {
            return Err(Error::invalid_params().data("session working directory does not match"));
        }
        let model = if saved.model.trim().is_empty() {
            self.config.provider.model.clone()
        } else {
            saved.model.clone()
        };
        self.sessions.lock().await.insert(
            session_id.clone(),
            Session::from_persisted(saved, &self.config.provider.model),
        );
        Ok(model)
    }

    async fn list_sessions(
        &self,
        request: &ListSessionsRequest,
    ) -> agent_client_protocol::Result<ListSessionsResponse> {
        let store = self
            .store
            .as_ref()
            .ok_or_else(|| Error::invalid_request().data("session persistence is disabled"))?;
        if request.cursor.is_some() {
            return Err(Error::invalid_params().data("session list cursor is not supported"));
        }
        let mut sessions = store
            .load()
            .map_err(|error| Error::internal_error().data(error))?
            .into_values()
            .filter(|session| request.cwd.as_ref().is_none_or(|cwd| cwd == &session.cwd))
            .collect::<Vec<_>>();
        sessions.sort_by(|left, right| right.updated_at.cmp(&left.updated_at));
        Ok(ListSessionsResponse::new(
            sessions
                .into_iter()
                .map(|session| {
                    let title = session_title(&session.history);
                    SessionInfo::new(session.session_id, session.cwd).title(title)
                })
                .collect(),
        ))
    }

    async fn delete_session(&self, session_id: &SessionId) -> agent_client_protocol::Result<()> {
        if let Some(session) = self.sessions.lock().await.remove(session_id) {
            if let Some(turn) = session.active_turn {
                let _ = turn.cancel.send(true);
            }
        }
        let deleted = self
            .store
            .as_ref()
            .ok_or_else(|| Error::invalid_request().data("session persistence is disabled"))?
            .delete(session_id)
            .map_err(|error| Error::internal_error().data(error))?;
        if !deleted {
            return Err(Error::invalid_params().data("unknown or expired session"));
        }
        Ok(())
    }

    fn persist(&self, session_id: &SessionId, session: &Session) {
        let Some(store) = &self.store else { return };
        if let Err(error) = store.upsert(session.persisted(session_id)) {
            eprintln!("amarcode-acp: persistence error: {error}");
        }
    }

    fn config_options(&self, model: &str, models: &[String]) -> Vec<SessionConfigOption> {
        vec![
            SessionConfigOption::select(
                "model",
                "Model",
                model.to_owned(),
                models
                    .iter()
                    .map(|id| {
                        agent_client_protocol::v1::schema::SessionConfigSelectOption::new(
                            id.clone(),
                            id.clone(),
                        )
                    })
                    .collect::<Vec<_>>(),
            )
            .category(SessionConfigOptionCategory::Model),
            permission_option(false),
        ]
    }

    async fn available_models(&self) -> Vec<String> {
        self.refresh_models().await;
        self.models.lock().await.ids.clone()
    }

    async fn model_limits(&self, model: &str) -> ModelLimits {
        self.refresh_models().await;
        let cache = self.models.lock().await;
        // Limits are advertised per concrete model, not per alias.
        let model = if model == provider::DEFAULT_MODEL_ALIAS {
            cache.default_model.as_deref().unwrap_or(model)
        } else {
            model
        };
        ModelLimits {
            context_length: self
                .config
                .context
                .context_length
                .or_else(|| cache.context_lengths.get(model).copied())
                .unwrap_or(provider::DEFAULT_CONTEXT_LENGTH),
            max_completion_tokens: cache.max_completion_tokens.get(model).copied(),
        }
    }

    /// Resolve the configured "default" alias to a concrete advertised model.
    ///
    /// Sessions keep storing the alias so they follow the service default, but
    /// requests need a real ID: some gateways reject or mis-handle "default".
    /// The resolved ID is cached alongside the model catalog.
    async fn effective_model(&self, model: &str) -> String {
        if model != provider::DEFAULT_MODEL_ALIAS {
            return model.to_owned();
        }
        self.refresh_models().await;
        self.models
            .lock()
            .await
            .default_model
            .clone()
            .unwrap_or_else(|| model.to_owned())
    }

    async fn refresh_models(&self) {
        const MODEL_CACHE_TTL: Duration = Duration::from_secs(60 * 60);
        let cache = self.models.lock().await;
        if cache
            .fetched_at
            .is_some_and(|at| at.elapsed() < MODEL_CACHE_TTL)
            && !cache.ids.is_empty()
        {
            return;
        }
        let configured = self.config.provider.model.clone();
        // Network I/O must not hold the shared cache lock across sessions.
        drop(cache);
        let mut ids = vec![configured.clone()];
        let mut context_lengths = HashMap::new();
        let mut max_completion_tokens = HashMap::new();
        let mut default_model = None;
        match provider::fetch_models(&self.http, &self.config).await {
            Ok(models) => {
                default_model = provider::resolve_default_model(&models);
                ids = models.iter().map(|model| model.id.clone()).collect();
                for model in models {
                    if let Some(context_length) = model.context_length {
                        context_lengths.insert(model.id.clone(), context_length);
                    }
                    if let Some(max_completion) = model.max_completion_tokens {
                        max_completion_tokens.insert(model.id.clone(), max_completion);
                    }
                }
            }
            Err(error) => {
                eprintln!("amarcode-acp: {error}; using configured model");
            }
        }
        if !ids.iter().any(|id| id == &configured) {
            ids.insert(0, configured);
        }
        let mut cache = self.models.lock().await;
        cache.fetched_at = Some(Instant::now());
        cache.ids = ids;
        cache.context_lengths = context_lengths;
        cache.max_completion_tokens = max_completion_tokens;
        cache.default_model = default_model;
    }

    async fn set_model(
        &self,
        session_id: &SessionId,
        model: &str,
    ) -> agent_client_protocol::Result<()> {
        if model.trim().is_empty() {
            return Err(Error::invalid_params().data("model must not be empty"));
        }
        let models = self.available_models().await;
        if !models.iter().any(|available| available == model) {
            return Err(Error::invalid_params().data("unknown model"));
        }
        let mut sessions = self.sessions.lock().await;
        let session = sessions
            .get_mut(session_id)
            .ok_or_else(|| Error::invalid_params().data("unknown session"))?;
        session.model = model.to_owned();
        self.persist(session_id, session);
        Ok(())
    }

    async fn session_config_options(
        &self,
        session_id: &SessionId,
    ) -> agent_client_protocol::Result<Vec<SessionConfigOption>> {
        let model = {
            let sessions = self.sessions.lock().await;
            let session = sessions
                .get(session_id)
                .ok_or_else(|| Error::invalid_params().data("unknown session"))?;
            session.model.clone()
        };
        let models = self.available_models().await;
        let mut options = self.config_options(&model, &models);
        let sessions = self.sessions.lock().await;
        let session = sessions
            .get(session_id)
            .ok_or_else(|| Error::invalid_params().data("unknown session"))?;
        options[1] = permission_option(session.permissions.has_full_access());
        Ok(options)
    }

    async fn begin_turn(
        &self,
        request: &PromptRequest,
    ) -> agent_client_protocol::Result<(
        Uuid,
        PathBuf,
        String,
        Vec<serde_json::Value>,
        Arc<crate::tools::PermissionState>,
        watch::Receiver<bool>,
    )> {
        let command = slash_command(&request.prompt)?;
        let (user_blocks, guidance): (Vec<_>, Vec<_>) = request
            .prompt
            .iter()
            .cloned()
            .partition(|block| !is_assistant_guidance(block));
        let prompt = provider_prompt_content(&user_blocks)?;
        let mut sessions = self.sessions.lock().await;
        let session = sessions
            .get_mut(&request.session_id)
            .ok_or_else(|| Error::invalid_params().data("unknown session"))?;
        if session.active_turn.is_some() {
            return Err(Error::invalid_request().data("session already has an active turn"));
        }
        if command.is_none() {
            for block in &guidance {
                if let ContentBlock::Text(text) = block {
                    session.history.push(serde_json::json!({
                        "role": "system", "content": text.text
                    }));
                }
            }
            session
                .history
                .push(serde_json::json!({ "role": "user", "content": prompt }));
        }
        let history = session.history.clone();
        let turn_id = Uuid::new_v4();
        let (cancel, cancellation) = watch::channel(false);
        session.active_turn = Some(ActiveTurn {
            id: turn_id,
            cancel,
        });
        Ok((
            turn_id,
            session.cwd.clone(),
            session.model.clone(),
            history,
            Arc::clone(&session.permissions),
            cancellation,
        ))
    }

    async fn finish_turn(
        &self,
        session_id: &SessionId,
        turn_id: Uuid,
        history: Option<Vec<serde_json::Value>>,
    ) {
        let mut sessions = self.sessions.lock().await;
        let Some(session) = sessions.get_mut(session_id) else {
            return;
        };
        if session
            .active_turn
            .as_ref()
            .is_none_or(|active| active.id != turn_id)
        {
            return;
        }
        let active = session.active_turn.take().expect("checked active turn");
        if let Some(history) = history {
            session.history = history;
            self.persist(session_id, session);
        } else {
            // Retain the last balanced checkpoint, including completed tool effects.
            let _ = active;
            self.persist(session_id, session);
        }
    }

    async fn publish_usage(
        &self,
        session_id: &SessionId,
        connection: &ConnectionTo<Client>,
        usage: &provider::ProviderUsage,
        limits: ModelLimits,
        turn_tokens: u64,
    ) {
        let cost = {
            let mut sessions = self.sessions.lock().await;
            let Some(session) = sessions.get_mut(session_id) else {
                return;
            };
            if let Some(cost) = usage.cost_usd {
                session.cost_usd += cost;
            }
            session.cost_usd
        };
        let mut update = UsageUpdate::new(usage.input_tokens, limits.context_length).meta(serde_json::from_value::<serde_json::Map<String, serde_json::Value>>(serde_json::json!({
            "amarcode": { "input_tokens": usage.input_tokens, "output_tokens": usage.output_tokens,
                "turn_tokens": turn_tokens, "estimated": !usage.reported }
        })).expect("usage metadata is an object"));
        if cost > 0.0 || usage.cost_usd.is_some() {
            update = update.cost(Cost::new(cost, "USD"));
        }
        let _ = connection.send_notification(SessionNotification::new(
            session_id.clone(),
            SessionUpdate::UsageUpdate(update),
        ));
    }
}

fn permission_option(full_access: bool) -> SessionConfigOption {
    use agent_client_protocol::v1::schema::SessionConfigSelectOption;
    SessionConfigOption::select(
        "permission",
        "Permissions",
        if full_access {
            "full-access"
        } else {
            "auto-approve"
        },
        vec![
            SessionConfigSelectOption::new("auto-approve", "Auto approve"),
            SessionConfigSelectOption::new("full-access", "Full access"),
        ],
    )
}

fn build_agent(runtime: Runtime) -> impl agent_client_protocol::ConnectTo<Client> {
    let initialize_runtime = runtime.clone();
    let new_session_runtime = runtime.clone();
    let load_session_runtime = runtime.clone();
    let resume_session_runtime = runtime.clone();
    let list_sessions_runtime = runtime.clone();
    let delete_session_runtime = runtime.clone();
    let set_config_runtime = runtime.clone();
    let prompt_runtime = runtime.clone();
    let cancel_runtime = runtime.clone();
    let close_runtime = runtime;

    Agent
        .v1()
        .name("amarcode-acp")
        .on_receive_request(
            async move |request: InitializeRequest, responder, _connection| {
                responder.respond(initialize_runtime.initialize(request).await)
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: NewSessionRequest, responder, connection: ConnectionTo<Client>| {
                let response = new_session_runtime.new_session(request).await;
                advertise_commands(&connection, &response.session_id)?;
                responder.respond(response)
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: LoadSessionRequest,
                        responder,
                        connection: ConnectionTo<Client>| {
                let result = async {
                    load_session_runtime
                        .restore(&request.session_id, &request.cwd)
                        .await?;
                    let history = {
                        let sessions = load_session_runtime.sessions.lock().await;
                        sessions
                            .get(&request.session_id)
                            .ok_or_else(|| {
                                Error::internal_error().data("restored session disappeared")
                            })?
                            .history
                            .clone()
                    };
                    replay_history(&connection, &request.session_id, &history)?;
                    advertise_commands(&connection, &request.session_id)?;
                    let options = load_session_runtime
                        .session_config_options(&request.session_id)
                        .await?;
                    Ok(LoadSessionResponse::new().config_options(options))
                }
                .await;
                responder.respond_with_result(result)
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: ResumeSessionRequest,
                        responder,
                        connection: ConnectionTo<Client>| {
                let result = async {
                    resume_session_runtime
                        .restore(&request.session_id, &request.cwd)
                        .await?;
                    let options = resume_session_runtime
                        .session_config_options(&request.session_id)
                        .await?;
                    advertise_commands(&connection, &request.session_id)?;
                    Ok(ResumeSessionResponse::new().config_options(options))
                }
                .await;
                responder.respond_with_result(result)
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: ListSessionsRequest, responder, _connection| {
                responder.respond_with_result(list_sessions_runtime.list_sessions(&request).await)
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: DeleteSessionRequest, responder, _connection| {
                let result = delete_session_runtime
                    .delete_session(&request.session_id)
                    .await
                    .map(|()| DeleteSessionResponse::new());
                responder.respond_with_result(result)
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: SetSessionConfigOptionRequest, responder, _connection| {
                let result = match (request.config_id.to_string().as_str(), request.value) {
                    ("model", SessionConfigOptionValue::ValueId { value }) => {
                        let model = value.to_string();
                        async {
                            set_config_runtime
                                .set_model(&request.session_id, &model)
                                .await?;
                            let options = set_config_runtime
                                .session_config_options(&request.session_id)
                                .await?;
                            Ok(SetSessionConfigOptionResponse::new(options))
                        }
                        .await
                    }
                    ("permission", SessionConfigOptionValue::ValueId { value }) => {
                        async {
                            let value = value.to_string();
                            if value != "full-access" && value != "auto-approve" {
                                return Err(Error::invalid_params().data("unknown permission mode"));
                            }
                            {
                                let sessions = set_config_runtime.sessions.lock().await;
                                let session =
                                    sessions.get(&request.session_id).ok_or_else(|| {
                                        Error::invalid_params().data("unknown session")
                                    })?;
                                session.permissions.set_full_access(value == "full-access");
                            }
                            Ok(SetSessionConfigOptionResponse::new(
                                set_config_runtime
                                    .session_config_options(&request.session_id)
                                    .await?,
                            ))
                        }
                        .await
                    }
                    _ => Err(Error::invalid_params().data("unknown configuration option")),
                };
                responder.respond_with_result(result)
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: PromptRequest,
                        responder: Responder<PromptResponse>,
                        connection: ConnectionTo<Client>| {
                let command = match slash_command(&request.prompt) {
                    Ok(command) => command,
                    Err(error) => return responder.respond_with_error(error),
                };
                let (turn_id, cwd, model, history, permissions, cancellation) =
                    match prompt_runtime.begin_turn(&request).await {
                        Ok(turn) => turn,
                        Err(error) => return responder.respond_with_error(error),
                    };
                let runtime = prompt_runtime.clone();
                let session_id = request.session_id;
                let request_cancellation = responder.cancellation();
                let message_id =
                    agent_client_protocol::v1::schema::MessageId::new(Uuid::new_v4().to_string());
                connection.clone().spawn(async move {
                    let turn = run_agent_turn(
                        &runtime,
                        command,
                        history,
                        cwd,
                        model,
                        permissions,
                        session_id.clone(),
                        message_id,
                        connection,
                        cancellation,
                        crate::subagents::UsageMeter::default(),
                    );
                    tokio::pin!(turn);
                    let outcome = tokio::select! {
                        outcome = &mut turn => outcome,
                        _ = request_cancellation.cancelled() => {
                            runtime.cancel(&session_id).await;
                            // Keep polling the executor so terminal kill/release can finish.
                            turn.await
                        }
                    };
                    match outcome {
                        Ok(Completion::Completed(outcome)) => {
                            runtime
                                .finish_turn(&session_id, turn_id, Some(outcome.history))
                                .await;
                            responder.respond(PromptResponse::new(outcome.stop_reason))
                        }
                        Ok(Completion::Cancelled) => {
                            runtime.finish_turn(&session_id, turn_id, None).await;
                            responder.respond(PromptResponse::new(StopReason::Cancelled))
                        }
                        Err(error) => {
                            runtime.finish_turn(&session_id, turn_id, None).await;
                            responder.respond_with_error(Error::internal_error().data(error))
                        }
                    }
                })?;
                Ok(())
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_notification(
            async move |notification: CancelNotification, _connection| {
                cancel_runtime.cancel(&notification.session_id).await;
                Ok(())
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .on_receive_request(
            async move |request: CloseSessionRequest, responder, _connection| {
                let result = close_runtime
                    .close(&request.session_id)
                    .await
                    .map(|()| CloseSessionResponse::new());
                responder.respond_with_result(result)
            },
            agent_client_protocol::on_receive_request!(),
        )
}

#[expect(
    clippy::too_many_arguments,
    reason = "turn execution requires explicit protocol, workspace, model-history, and cancellation state"
)]
async fn run_agent_turn(
    runtime: &Runtime,
    command: Option<SlashCommand>,
    mut history: Vec<serde_json::Value>,
    cwd: PathBuf,
    model: String,
    permissions: Arc<crate::tools::PermissionState>,
    session_id: SessionId,
    mut message_id: agent_client_protocol::v1::schema::MessageId,
    connection: ConnectionTo<Client>,
    cancellation: watch::Receiver<bool>,
    usage_meter: crate::subagents::UsageMeter,
) -> Result<Completion<TurnOutcome>, String> {
    if command == Some(SlashCommand::Help) {
        return command_reply(history, "Available commands:\n\n/help — Show this help.\n/compact — Summarize conversation context, preserving the original task. Uses the selected model; no tools are run.\n\nThese commands take no arguments.", &connection, &session_id);
    }
    if command == Some(SlashCommand::Compact) && history.len() < 2 {
        return command_reply(
            history,
            "Not enough conversation history to compact yet.",
            &connection,
            &session_id,
        );
    }
    let settings = &runtime.config.agent;
    let deadline = tokio::time::Instant::now()
        .checked_add(Duration::from_secs(settings.max_turn_seconds))
        .ok_or("agent.max_turn_seconds exceeds the supported clock range")?;
    let expired = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let (cancel, mut execution_cancellation) = watch::channel(false);
    let relay_cancel = cancel.clone();
    let relay_expired = expired.clone();
    let cancellation_observer = cancellation.clone();
    let mut external_cancellation = cancellation;
    let _relay = CancellationRelay(tokio::spawn(async move {
        if !*external_cancellation.borrow() {
            tokio::select! {
                biased;
                _ = external_cancellation.changed() => {},
                _ = tokio::time::sleep_until(deadline) => { relay_expired.store(true, std::sync::atomic::Ordering::Relaxed); },
            }
        }
        let _ = relay_cancel.send(true);
    }));
    // Sessions store the configured alias; requests need the concrete model.
    let model = tokio::select! {
        model = runtime.effective_model(&model) => model,
        _ = execution_cancellation.changed() => {
            return cancelled_or_limited(history, &expired, &cancellation_observer, &connection, &session_id);
        }
    };
    let limits = tokio::select! {
        limits = runtime.model_limits(&model) => limits,
        _ = execution_cancellation.changed() => {
            return cancelled_or_limited(history, &expired, &cancellation_observer, &connection, &session_id);
        }
    };
    let context_cwd = cwd.clone();
    let workspace_bytes = runtime
        .config
        .context
        .max_workspace_bytes
        .min((limits.history_token_budget() / 4).saturating_mul(4));
    let workspace = tokio::select! {
        context = tokio::task::spawn_blocking(move || crate::context::workspace_context(&context_cwd, workspace_bytes)) => context.map_err(|error| format!("workspace context failed: {error}"))?,
        _ = execution_cancellation.changed() => { return cancelled_or_limited(history, &expired, &cancellation_observer, &connection, &session_id); }
    };
    let history_budget = limits
        .history_token_budget()
        .saturating_sub(provider::estimate_tokens(&workspace));
    let mut tool_calls = 0;
    let mut progress = ProgressTracker::default();
    for round in 0..=MAX_TOOL_ROUNDS {
        if *execution_cancellation.borrow() {
            return cancelled_or_limited(
                history,
                &expired,
                &cancellation_observer,
                &connection,
                &session_id,
            );
        }
        if round == MAX_TOOL_ROUNDS {
            return limited_turn(
                history,
                StopReason::MaxTurnRequests,
                "tool-round limit reached",
                &connection,
                &session_id,
            );
        }
        if settings
            .max_cost_usd
            .is_some_and(|limit| usage_meter.exceeds(limit))
        {
            return limited_turn(
                history,
                StopReason::MaxTurnRequests,
                "reported provider cost budget reached",
                &connection,
                &session_id,
            );
        }
        let pruned = crate::context::prune_tool_results(
            &history,
            runtime.config.context.max_tool_result_bytes,
        );
        let plan = if command == Some(SlashCommand::Compact) {
            crate::context::manual_compaction_plan(
                &pruned,
                history_budget,
                runtime.config.context.summary_tokens,
            )?
        } else {
            crate::context::compaction_plan(
                &pruned,
                history_budget,
                runtime.config.context.summary_tokens,
            )?
        };
        if let Some(plan) = plan {
            let mut summary = String::new();
            let summary_batches = provider::summary_batches(
                &plan.older,
                history_budget
                    .saturating_sub(plan.summary_budget)
                    .saturating_sub(512),
            );
            for batch in summary_batches {
                let completion = match provider::summarize_batch(
                    &runtime.http,
                    &runtime.config,
                    &model,
                    &batch,
                    &summary,
                    plan.summary_budget as u64,
                    &mut execution_cancellation,
                )
                .await
                {
                    Ok(completion) => completion,
                    Err(error) => {
                        if *execution_cancellation.borrow() {
                            return cancelled_or_limited(
                                history,
                                &expired,
                                &cancellation_observer,
                                &connection,
                                &session_id,
                            );
                        }
                        return Err(error);
                    }
                };
                let Completion::Completed((next_summary, summary_usage)) = completion else {
                    return cancelled_or_limited(
                        history,
                        &expired,
                        &cancellation_observer,
                        &connection,
                        &session_id,
                    );
                };
                summary = next_summary;
                let used_tokens = usage_meter.add(
                    summary_usage.total_tokens(),
                    summary_usage.cost_usd.unwrap_or(0.0),
                );
                runtime
                    .publish_usage(
                        &session_id,
                        &connection,
                        &summary_usage,
                        limits,
                        used_tokens,
                    )
                    .await;
                if settings
                    .max_cost_usd
                    .is_some_and(|limit| usage_meter.exceeds(limit))
                {
                    return limited_turn(
                        history,
                        StopReason::MaxTurnRequests,
                        "reported provider cost budget reached",
                        &connection,
                        &session_id,
                    );
                }
            }
            history = plan.finish(&summary);
        }
        {
            let mut sessions = runtime.sessions.lock().await;
            if let Some(session) = sessions.get_mut(&session_id) {
                session.history = history.clone();
                runtime.persist(&session_id, session);
            }
        }
        if command == Some(SlashCommand::Compact) {
            return command_reply(
                history,
                "Conversation context compacted. The original task and a summary are retained.",
                &connection,
                &session_id,
            );
        }
        let request_history = crate::context::prune_tool_results(
            &history,
            runtime.config.context.max_tool_result_bytes,
        );
        // Context size is bounded above by compaction. Cumulative provider usage
        // includes the same input on every tool round; it is telemetry, not a
        // context limit or a reason to abandon an unfinished task.
        let max_output = provider::DEFAULT_OUTPUT_RESERVE
            .min(limits.context_length / 4)
            .max(1)
            .min(limits.max_completion_tokens.unwrap_or(u64::MAX));
        let completion = match provider::stream_completion(
            &runtime.http,
            &runtime.config,
            &model,
            &request_history,
            &workspace,
            max_output,
            provider::StreamContext {
                session_id: session_id.clone(),
                message_id,
                connection: connection.clone(),
                cancellation: execution_cancellation.clone(),
            },
        )
        .await
        {
            Ok(completion) => completion,
            Err(error) => {
                if *execution_cancellation.borrow() {
                    return cancelled_or_limited(
                        history,
                        &expired,
                        &cancellation_observer,
                        &connection,
                        &session_id,
                    );
                }
                return Err(error);
            }
        };
        let Completion::Completed(mut turn) = completion else {
            return cancelled_or_limited(
                history,
                &expired,
                &cancellation_observer,
                &connection,
                &session_id,
            );
        };
        let used_tokens = usage_meter.add(
            turn.usage.total_tokens(),
            turn.usage.cost_usd.unwrap_or(0.0),
        );
        runtime
            .publish_usage(&session_id, &connection, &turn.usage, limits, used_tokens)
            .await;
        normalize_tool_ids(&mut turn);
        history.push(provider::assistant_message(&turn));
        let token_stop = turn.finish_reason.as_deref() == Some("length");
        if token_stop {
            for call in &turn.tool_calls {
                history.push(provider::tool_message(
                    call,
                    "Error: tool not executed because the model token limit was reached",
                ));
            }
            return limited_turn(
                history,
                StopReason::MaxTokens,
                "model output token limit reached",
                &connection,
                &session_id,
            );
        }
        if turn.tool_calls.is_empty() {
            return Ok(Completion::Completed(TurnOutcome {
                history,
                stop_reason: StopReason::EndTurn,
            }));
        }
        let mut round_results = Vec::new();
        let mut call_limit_reached = false;
        // Delegated tasks in this response run concurrently, before its
        // other tools, which stay sequential.
        let mut delegated = run_delegated_tasks(
            runtime,
            &turn.tool_calls,
            &cwd,
            &model,
            &permissions,
            &session_id,
            &connection,
            &execution_cancellation,
            &usage_meter,
            &mut tool_calls,
        )
        .await;
        for call in &turn.tool_calls {
            if let Some(output) = delegated.remove(&call.id) {
                history.push(provider::tool_message(call, &output));
                round_results.push(tool_fingerprint(call, &output));
                continue;
            }
            // Fill every result, even on a budget stop, to avoid leaving orphan
            // tool calls in the history saved for the next user turn.
            if tool_calls >= MAX_TOOL_CALLS || *execution_cancellation.borrow() {
                call_limit_reached |= tool_calls >= MAX_TOOL_CALLS;
                history.push(provider::tool_message(
                    call,
                    "Error: tool not executed because the turn was stopped",
                ));
                continue;
            }
            tool_calls += 1;
            let output = tokio::time::timeout_at(
                deadline + Duration::from_secs(5),
                crate::tools::execute(
                    call,
                    &cwd,
                    &permissions,
                    &session_id,
                    &connection,
                    execution_cancellation.clone(),
                ),
            )
            .await
            .unwrap_or_else(|_| "Error: turn deadline reached; terminal cleanup timed out".into());
            history.push(provider::tool_message(call, &output));
            round_results.push(tool_fingerprint(call, &output));
            {
                let mut checkpoint = history.clone();
                for pending in turn.tool_calls.iter().skip(round_results.len()) {
                    checkpoint.push(provider::tool_message(
                        pending,
                        "Error: tool not executed before interruption",
                    ));
                }
                let mut sessions = runtime.sessions.lock().await;
                if let Some(session) = sessions.get_mut(&session_id) {
                    session.history = checkpoint;
                    runtime.persist(&session_id, session);
                }
            }
        }
        if *execution_cancellation.borrow() {
            return cancelled_or_limited(
                history,
                &expired,
                &cancellation_observer,
                &connection,
                &session_id,
            );
        }
        if call_limit_reached {
            return limited_turn(
                history,
                StopReason::MaxTurnRequests,
                "tool-call limit reached",
                &connection,
                &session_id,
            );
        }
        if progress.record(round_results, settings.repeated_tool_limit) {
            return limited_turn(
                history,
                StopReason::MaxTurnRequests,
                "repeated tool calls produced no new results",
                &connection,
                &session_id,
            );
        }
        message_id = agent_client_protocol::v1::schema::MessageId::new(Uuid::new_v4().to_string());
    }
    unreachable!("bounded agent loop always stops")
}

/// Run this round's `spawn_task` calls as concurrent child sessions and
/// return each result by tool call ID. Calls past the per-round, total call,
/// or nesting limits, and every call when the client cannot show children,
/// get an error result instead.
#[expect(
    clippy::too_many_arguments,
    reason = "children inherit the parent turn's workspace, model, permissions, and cancellation"
)]
async fn run_delegated_tasks(
    runtime: &Runtime,
    calls: &[provider::ModelToolCall],
    cwd: &std::path::Path,
    model: &str,
    permissions: &Arc<crate::tools::PermissionState>,
    session_id: &SessionId,
    connection: &ConnectionTo<Client>,
    cancellation: &watch::Receiver<bool>,
    usage_meter: &crate::subagents::UsageMeter,
    tool_calls: &mut usize,
) -> HashMap<String, String> {
    use crate::subagents::{self, ChildResult};
    let mut results = HashMap::new();
    let mut tasks = Vec::new();
    for call in calls
        .iter()
        .filter(|call| call.name == subagents::SPAWN_TOOL)
    {
        let refusal = if !runtime
            .subagents_supported
            .load(std::sync::atomic::Ordering::Relaxed)
        {
            Some("this client cannot show sub-agents; do the work yourself".to_owned())
        } else if *tool_calls >= MAX_TOOL_CALLS || *cancellation.borrow() {
            Some("tool not executed because the turn was stopped".to_owned())
        } else if tasks.len() >= subagents::MAX_TASKS_PER_ROUND {
            Some(format!(
                "at most {} sub-agent tasks can start in one response",
                subagents::MAX_TASKS_PER_ROUND
            ))
        } else {
            match subagents::parse_task(&call.arguments) {
                Ok(request) => {
                    *tool_calls += 1;
                    tasks.push((call, request));
                    None
                }
                Err(error) => Some(error),
            }
        };
        if let Some(error) = refusal {
            results.insert(call.id.clone(), format!("Error: {error}"));
        }
    }
    let runs = tasks.into_iter().map(|(call, request)| {
        let task = request.task.clone();
        async move {
            let output = subagents::run_child(
                &runtime.children,
                connection,
                session_id,
                &call.id,
                request,
                cancellation.clone(),
                usage_meter,
                |child_id, child_cancellation, child_usage| {
                    let turn = child_turn(
                        runtime,
                        subagents::child_history(&task),
                        cwd.to_path_buf(),
                        model.to_owned(),
                        Arc::clone(permissions),
                        child_id,
                        connection.clone(),
                        child_cancellation,
                        child_usage,
                    );
                    async move {
                        match turn.await {
                            Ok(Completion::Completed(outcome))
                                if outcome.stop_reason == StopReason::Cancelled =>
                            {
                                ChildResult::Cancelled
                            }
                            Ok(Completion::Completed(outcome)) => ChildResult::Completed {
                                stop_reason: outcome.stop_reason,
                                report: subagents::child_report(&outcome.history),
                            },
                            Ok(Completion::Cancelled) => ChildResult::Cancelled,
                            Err(error) => ChildResult::Failed(error),
                        }
                    }
                },
            )
            .await;
            (call.id.clone(), output)
        }
    });
    results.extend(futures_util::future::join_all(runs).await);
    results
}

type TurnFuture<'a> = std::pin::Pin<
    Box<dyn std::future::Future<Output = Result<Completion<TurnOutcome>, String>> + Send + 'a>,
>;

/// A child's turn, boxed: turns and the children they spawn are recursive.
#[expect(
    clippy::too_many_arguments,
    reason = "a child turn takes the same explicit state as a user turn"
)]
fn child_turn<'a>(
    runtime: &'a Runtime,
    history: Vec<serde_json::Value>,
    cwd: PathBuf,
    model: String,
    permissions: Arc<crate::tools::PermissionState>,
    session_id: SessionId,
    connection: ConnectionTo<Client>,
    cancellation: watch::Receiver<bool>,
    usage_meter: crate::subagents::UsageMeter,
) -> TurnFuture<'a> {
    Box::pin(run_agent_turn(
        runtime,
        None,
        history,
        cwd,
        model,
        permissions,
        session_id,
        MessageId::new(Uuid::new_v4().to_string()),
        connection,
        cancellation,
        usage_meter,
    ))
}

struct TurnOutcome {
    history: Vec<serde_json::Value>,
    stop_reason: StopReason,
}

struct CancellationRelay(tokio::task::JoinHandle<()>);
impl Drop for CancellationRelay {
    fn drop(&mut self) {
        self.0.abort();
    }
}

fn cancelled_or_limited(
    history: Vec<serde_json::Value>,
    expired: &std::sync::atomic::AtomicBool,
    external_cancellation: &watch::Receiver<bool>,
    connection: &ConnectionTo<Client>,
    session_id: &SessionId,
) -> Result<Completion<TurnOutcome>, String> {
    if *external_cancellation.borrow() {
        return Ok(Completion::Completed(TurnOutcome {
            history,
            stop_reason: StopReason::Cancelled,
        }));
    }
    if expired.load(std::sync::atomic::Ordering::Relaxed) {
        limited_turn(
            history,
            StopReason::MaxTurnRequests,
            "turn time budget reached",
            connection,
            session_id,
        )
    } else {
        Ok(Completion::Cancelled)
    }
}

fn limited_turn(
    mut history: Vec<serde_json::Value>,
    reason: StopReason,
    message: &str,
    connection: &ConnectionTo<Client>,
    session_id: &SessionId,
) -> Result<Completion<TurnOutcome>, String> {
    let text = format!("Stopped: {message}. Completed tool results are retained; review any changes before continuing.");
    connection
        .send_notification(SessionNotification::new(
            session_id.clone(),
            SessionUpdate::AgentMessageChunk(
                ContentChunk::new(ContentBlock::Text(TextContent::new(&text)))
                    .message_id(MessageId::new(Uuid::new_v4().to_string())),
            ),
        ))
        .map_err(|error| format!("ACP write failed: {error}"))?;
    history.push(serde_json::json!({"role":"assistant", "content":text}));
    Ok(Completion::Completed(TurnOutcome {
        history,
        stop_reason: reason,
    }))
}

fn tool_fingerprint(call: &provider::ModelToolCall, output: &str) -> String {
    let arguments = serde_json::from_str::<serde_json::Value>(&call.arguments)
        .map(|mut value| {
            value.sort_all_objects();
            value.to_string()
        })
        .unwrap_or_else(|_| call.arguments.clone());
    // Hash results to keep loop-detection memory independent of tool output size.
    use std::hash::{Hash, Hasher};
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    (call.name.as_str(), arguments.as_str(), output).hash(&mut hash);
    format!("{:x}", hash.finish())
}

#[derive(Default)]
struct ProgressTracker {
    recent: std::collections::VecDeque<Vec<String>>,
}
impl ProgressTracker {
    fn record(&mut self, round: Vec<String>, limit: usize) -> bool {
        self.recent.push_back(round);
        while self.recent.len() > limit.saturating_mul(2) {
            self.recent.pop_front();
        }
        // Detect both identical rounds and alternating A/B rounds, ignoring
        // provider-generated call IDs and JSON argument formatting.
        (1..=2).any(|period| {
            self.recent.len() >= limit.saturating_mul(period)
                && (1..limit.saturating_mul(period)).all(|offset| {
                    self.recent[self.recent.len() - 1 - offset]
                        == self.recent[self.recent.len() - 1 - offset % period]
                })
        })
    }
}

fn normalize_tool_ids(turn: &mut ModelTurn) {
    for call in &mut turn.tool_calls {
        if call.id.is_empty() {
            call.id = Uuid::new_v4().to_string();
        }
    }
}

fn replay_history(
    connection: &ConnectionTo<Client>,
    session_id: &SessionId,
    history: &[serde_json::Value],
) -> agent_client_protocol::Result<()> {
    for message in history {
        let Some(text) = message.get("content").and_then(serde_json::Value::as_str) else {
            continue;
        };
        let chunk = ContentChunk::new(ContentBlock::Text(TextContent::new(text)))
            .message_id(MessageId::new(Uuid::new_v4().to_string()));
        let update = match message.get("role").and_then(serde_json::Value::as_str) {
            Some("user") => SessionUpdate::UserMessageChunk(chunk),
            Some("assistant") => SessionUpdate::AgentMessageChunk(chunk),
            _ => continue,
        };
        connection.send_notification(SessionNotification::new(session_id.clone(), update))?;
    }
    Ok(())
}

fn session_title(history: &[serde_json::Value]) -> Option<String> {
    let prompt = history.iter().find_map(|message| {
        (message.get("role").and_then(serde_json::Value::as_str) == Some("user"))
            .then(|| message.get("content").and_then(serde_json::Value::as_str))
            .flatten()
    })?;
    let mut title = prompt.chars().take(80).collect::<String>();
    if prompt.chars().count() > 80 {
        title.push('…');
    }
    Some(title)
}

// ACP audience annotations identify agent-only guidance independently of its wording.
fn is_assistant_guidance(block: &ContentBlock) -> bool {
    match block {
        ContentBlock::Text(text) => text
            .annotations
            .as_ref()
            .and_then(|annotations| annotations.audience.as_ref())
            .is_some_and(|audience| {
                audience.len() == 1
                    && serde_json::to_value(&audience[0]).ok().as_ref()
                        == Some(&serde_json::json!("assistant"))
            }),
        _ => false,
    }
}

fn extract_prompt_text(prompt: &[ContentBlock]) -> String {
    prompt
        .iter()
        .filter_map(|block| match block {
            ContentBlock::Text(text) => Some(text.text.as_str()),
            _ => None,
        })
        .collect()
}

fn provider_prompt_content(
    prompt: &[ContentBlock],
) -> agent_client_protocol::Result<serde_json::Value> {
    let has_image = prompt
        .iter()
        .any(|block| matches!(block, ContentBlock::Image(_)));
    if !has_image {
        let text = extract_prompt_text(prompt);
        if text.is_empty() {
            return Err(Error::invalid_params().data("prompt must contain text or an image"));
        }
        return Ok(serde_json::Value::String(text));
    }
    let mut content = Vec::new();
    for block in prompt {
        match block {
            ContentBlock::Text(text) if !text.text.is_empty() => {
                content.push(serde_json::json!({ "type": "text", "text": text.text }));
            }
            ContentBlock::Image(image) => {
                if !matches!(
                    image.mime_type.as_str(),
                    "image/png" | "image/jpeg" | "image/webp" | "image/gif"
                ) {
                    return Err(Error::invalid_params()
                        .data(format!("unsupported image MIME type: {}", image.mime_type)));
                }
                if image.data.trim().is_empty() {
                    return Err(Error::invalid_params().data("image data must not be empty"));
                }
                content.push(serde_json::json!({
                    "type": "image_url",
                    "image_url": {
                        "url": format!("data:{};base64,{}", image.mime_type, image.data),
                    },
                }));
            }
            _ => {}
        }
    }
    if content.is_empty() {
        return Err(Error::invalid_params().data("prompt must contain text or an image"));
    }
    Ok(serde_json::Value::Array(content))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_identical_and_alternating_tool_loops_but_allows_progress() {
        let mut tracker = ProgressTracker::default();
        assert!(!tracker.record(vec!["a".into()], 3));
        assert!(!tracker.record(vec!["a".into()], 3));
        assert!(tracker.record(vec!["a".into()], 3));
        let mut tracker = ProgressTracker::default();
        for signature in ["a", "b", "a", "b", "a"] {
            assert!(!tracker.record(vec![signature.into()], 3));
        }
        assert!(tracker.record(vec!["b".into()], 3));
        let mut tracker = ProgressTracker::default();
        for index in 0..20 {
            assert!(!tracker.record(vec![index.to_string()], 3));
        }
    }

    #[test]
    fn progress_detection_ignores_call_ids_and_argument_key_order() {
        let a = provider::ModelToolCall {
            id: "a".into(),
            name: "run_command".into(),
            arguments: r#"{"command":"cat","args":["x"]}"#.into(),
        };
        let b = provider::ModelToolCall {
            id: "b".into(),
            arguments: r#"{ "args": ["x"], "command": "cat" }"#.into(),
            ..a.clone()
        };
        assert_eq!(tool_fingerprint(&a, "same"), tool_fingerprint(&b, "same"));
        assert_ne!(
            tool_fingerprint(&a, "same"),
            tool_fingerprint(&b, "new result")
        );
    }

    fn config(persistence: crate::config::PersistenceConfig, source_path: PathBuf) -> Config {
        Config {
            name: "test-agent".into(),
            provider: crate::config::ProviderConfig {
                base_url: "https://example.test/v1".into(),
                api_key: "secret".into(),
                model: "test-model".into(),
                reasoning: None,
            },
            persistence,
            agent: Default::default(),
            reliability: Default::default(),
            context: Default::default(),
            source_path,
        }
    }

    fn runtime() -> Runtime {
        Runtime::new(config(
            crate::config::PersistenceConfig {
                enabled: false,
                ..Default::default()
            },
            PathBuf::from("test-config.json"),
        ))
        .expect("runtime")
    }

    #[tokio::test]
    async fn failure_retains_completed_checkpoint_and_clears_active_turn() {
        let runtime = runtime();
        let session = runtime
            .new_session(NewSessionRequest::new("/workspace"))
            .await;
        let (turn, _, _, _, _, _) = runtime
            .begin_turn(&PromptRequest::new(
                session.session_id.clone(),
                vec!["edit".into()],
            ))
            .await
            .unwrap();
        let checkpoint = vec![
            serde_json::json!({"role":"user","content":"edit"}),
            serde_json::json!({"role":"assistant","content":"completed edit"}),
        ];
        runtime
            .sessions
            .lock()
            .await
            .get_mut(&session.session_id)
            .unwrap()
            .history = checkpoint.clone();
        runtime.finish_turn(&session.session_id, turn, None).await;
        let sessions = runtime.sessions.lock().await;
        assert_eq!(sessions[&session.session_id].history, checkpoint);
        assert!(sessions[&session.session_id].active_turn.is_none());
    }

    #[tokio::test]
    async fn sessions_have_unique_ids_and_workspaces() {
        let runtime = runtime();
        let first = runtime
            .new_session(NewSessionRequest::new("/workspace"))
            .await;
        let second = runtime
            .new_session(NewSessionRequest::new("/workspace"))
            .await;
        assert_ne!(first.session_id, second.session_id);

        let sessions = runtime.sessions.lock().await;
        assert_eq!(sessions[&first.session_id].cwd, PathBuf::from("/workspace"));
    }

    #[tokio::test]
    async fn cancel_targets_only_the_requested_session() {
        let runtime = runtime();
        let first = runtime.new_session(NewSessionRequest::new("/one")).await;
        let second = runtime.new_session(NewSessionRequest::new("/two")).await;
        let (_, _, _, _, _, first_cancel) = runtime
            .begin_turn(&PromptRequest::new(
                first.session_id.clone(),
                vec!["one".into()],
            ))
            .await
            .expect("begin first turn");
        let (_, _, _, _, _, second_cancel) = runtime
            .begin_turn(&PromptRequest::new(
                second.session_id.clone(),
                vec!["two".into()],
            ))
            .await
            .expect("begin second turn");

        runtime.cancel(&first.session_id).await;
        assert!(*first_cancel.borrow());
        assert!(!*second_cancel.borrow());
    }

    #[tokio::test]
    async fn model_selection_is_kept_per_session() {
        let runtime = runtime();
        let first = runtime.new_session(NewSessionRequest::new("/one")).await;
        let second = runtime.new_session(NewSessionRequest::new("/two")).await;
        {
            let mut cache = runtime.models.lock().await;
            cache.fetched_at = Some(Instant::now());
            cache.ids = vec!["test-model".into(), "other-model".into()];
        }

        runtime
            .set_model(&first.session_id, "other-model")
            .await
            .expect("select model");

        let sessions = runtime.sessions.lock().await;
        assert_eq!(sessions[&first.session_id].model, "other-model");
        assert_eq!(sessions[&second.session_id].model, "test-model");
    }

    #[tokio::test]
    async fn capabilities_only_advertise_close() {
        let runtime = runtime();
        let response = runtime
            .initialize(InitializeRequest::new(ProtocolVersion::V1))
            .await;
        assert!(!response.agent_capabilities.load_session);
        assert!(response.agent_capabilities.prompt_capabilities.image);
        let capabilities = response.agent_capabilities.session_capabilities;
        assert!(capabilities.close.is_some());
        assert!(capabilities.list.is_none());
        assert!(capabilities.resume.is_none());
        assert!(capabilities.delete.is_none());
        assert!(response.auth_methods.is_empty());
    }

    #[tokio::test]
    async fn guidance_is_separate_from_user_history_and_session_title() {
        let runtime = runtime();
        let created = runtime
            .new_session(NewSessionRequest::new("/workspace"))
            .await;
        let blocks: Vec<ContentBlock> = serde_json::from_value(serde_json::json!([
            {"type":"text", "text":"Hey, you there?"},
            {"type":"text", "text":"Arbitrary agent guidance", "annotations":{"audience":["assistant"]}}
        ])).unwrap();
        let request = PromptRequest::new(created.session_id.clone(), blocks);
        let (_, _, _, history, _, _) = runtime.begin_turn(&request).await.unwrap();
        assert_eq!(history[0]["role"], "system");
        assert_eq!(history[0]["content"], "Arbitrary agent guidance");
        assert_eq!(history[1]["content"], "Hey, you there?");
        assert_eq!(session_title(&history).as_deref(), Some("Hey, you there?"));
    }

    #[tokio::test]
    async fn sessions_survive_runtime_restart() {
        let path = std::env::temp_dir().join(format!(
            "amarcode-acp-runtime-persistence-{}.json",
            Uuid::new_v4()
        ));
        let persistence = crate::config::PersistenceConfig {
            enabled: true,
            ttl_seconds: 24 * 60 * 60,
            path: Some(path.clone()),
        };
        let config = config(persistence, PathBuf::from("test-config.json"));
        let runtime = Runtime::new(config.clone()).expect("runtime");
        let created = runtime
            .new_session(NewSessionRequest::new("/workspace"))
            .await;
        {
            let mut sessions = runtime.sessions.lock().await;
            let session = sessions.get_mut(&created.session_id).expect("live session");
            session
                .history
                .push(serde_json::json!({ "role": "user", "content": "remember me" }));
            runtime.persist(&created.session_id, session);
        }
        drop(runtime);

        let restored = Runtime::new(config).expect("runtime");
        let sessions = restored.sessions.lock().await;
        let session = sessions.get(&created.session_id).expect("restored session");
        assert_eq!(session.model, "test-model");
        assert_eq!(session.history[0]["content"], "remember me");
        assert!(session.active_turn.is_none());
        drop(sessions);
        let capabilities = restored
            .initialize(InitializeRequest::new(ProtocolVersion::V1))
            .await
            .agent_capabilities;
        assert!(capabilities.load_session);
        assert!(capabilities.session_capabilities.list.is_some());
        assert!(capabilities.session_capabilities.resume.is_some());
        assert!(capabilities.session_capabilities.delete.is_some());
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn extracts_text_from_typed_content_blocks() {
        let prompt = vec!["hello ".into(), "world".into()];
        assert_eq!(extract_prompt_text(&prompt), "hello world");
    }

    #[test]
    fn converts_acp_images_to_openai_image_urls() {
        let prompt = vec![
            ContentBlock::Text(TextContent::new("describe this")),
            ContentBlock::Image(agent_client_protocol::v1::schema::ImageContent::new(
                "AQID",
                "image/png",
            )),
        ];
        let content = provider_prompt_content(&prompt).expect("multimodal prompt");
        assert_eq!(
            content[0],
            serde_json::json!({
                "type": "text",
                "text": "describe this",
            })
        );
        assert_eq!(
            content[1],
            serde_json::json!({
                "type": "image_url",
                "image_url": { "url": "data:image/png;base64,AQID" },
            })
        );
    }

    #[test]
    fn rejects_unsupported_image_mime_types() {
        let prompt = vec![ContentBlock::Image(
            agent_client_protocol::v1::schema::ImageContent::new("AQID", "image/svg+xml"),
        )];
        assert!(provider_prompt_content(&prompt).is_err());
    }
}
