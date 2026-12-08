//! Application root: owns shared state and drives the process lifetime.
//!
//! `App` wires together:
//! - `Config` / app data directory
//! - `store` (SQLite)
//! - `service` managers (agents, chats, sessions)
//! - `rpc::server` (the selected TCP or WebSocket listener)
//!
//! `run` binds the listener, accepts connections, and shuts down cleanly on
//! signal. Business logic stays in `service` and `store`, not here.

use std::sync::Arc;

use tokio::{net::TcpListener, sync::broadcast};
use tracing::{info, warn};

use crate::{
    instance_lock::InstanceLock,
    protocol::EditorEvent,
    rpc,
    service::{AgentManager, ChatManager, SessionManager},
    store::Store,
    Config, Result,
};

/// Capacity of the in-process event fan-out bus.
const EVENT_BUS_CAPACITY: usize = 256;

/// Top-level daemon process state.
pub struct App {
    background: crate::shutdown::Background,
    stop: crate::shutdown::Shutdown,
    pub config: Config,
    pub store: Arc<Store>,
    pub events: broadcast::Sender<EditorEvent>,
    pub agents: AgentManager,
    pub chats: ChatManager,
    pub sessions: Arc<SessionManager>,
    pub prompt_queue: Arc<crate::service::prompt_queue::PromptQueue>,
    #[cfg(windows)]
    registry_ready: tokio::sync::OnceCell<()>,
    // Declared after the database-backed fields so they are dropped before
    // process ownership is released.
    _instance_lock: InstanceLock,
}

impl App {
    /// Open the store, refresh registry agents, and construct managers.
    pub async fn new(config: Config) -> Result<Self> {
        let background = crate::shutdown::Background::new();
        config.validate()?;
        info!(
            app_dir = %config.app_dir.display(),
            db_path = %config.db_path.display(),
            "initializing application"
        );

        // This must happen before opening SQLite or running crash recovery.
        // Otherwise a losing second process could mutate live run state before
        // it discovers the RPC port is already occupied.
        let instance_lock = InstanceLock::acquire(&config.db_path)?;
        let store = Arc::new(Store::open(&config.db_path)?);
        // Keep the working installations across registry sync so only agents
        // the user already has are considered for automatic updates.
        let installed_manager = AgentManager::new(Arc::clone(&store), &config.app_dir);
        installed_manager.sync_builtin_preset()?;

        #[cfg(not(windows))]
        let installed_agents = store
            .agents()?
            .into_iter()
            .filter(|agent| installed_manager.is_available(agent))
            .collect::<Vec<_>>();

        let pruned_events = store.prune_acp_events()?;
        if pruned_events > 0 {
            info!(count = pruned_events, "pruned expired ACP events");
        }
        let stopped = store.stop_interrupted_runs()?;
        if stopped > 0 {
            info!(count = stopped, "marked interrupted agent runs as stopped");
        }
        store.recover_prompt_queues()?;
        let deleted = store.delete_empty_chats()?;
        if deleted > 0 {
            info!(count = deleted, "removed chats with no messages");
        }

        let registry_path = crate::registry::checkout_path(&config.app_dir);
        // Load only local state before binding RPC. Registry network access must
        // never consume the update supervisor's health-check deadline.
        if registry_path.is_dir() {
            match crate::registry::load_agents(&registry_path) {
                Ok(agents) => {
                    store.sync_presets(&agents)?;
                    info!(count = agents.len(), "loaded ACP agents from registry");
                }
                Err(error) => {
                    warn!(%error, "failed loading ACP registry; retaining stored agent catalog")
                }
            }
        }

        let (events, _) = broadcast::channel(EVENT_BUS_CAPACITY);
        let tools_dir = config.app_dir.join("tools");
        std::fs::create_dir_all(&tools_dir).ok();

        let agents = AgentManager::new(Arc::clone(&store), &config.app_dir)
            .with_shutdown(background.shutdown.clone());
        if let Err(error) = agents.refresh_availability() {
            warn!(%error, "failed refreshing agent availability");
        }
        let builtin_update_manager = agents.clone();
        background.spawn("builtin-agent-update", move || {
            builtin_update_manager.update_amarcode_acp_if_installed();
        });
        #[cfg(not(windows))]
        {
            let update_manager = agents.clone();
            let registry_store = Arc::clone(&store);
            let registry_app_dir = config.app_dir.clone();
            let registry_source = config.acp_registry_source.clone();
            let registry_shutdown = background.shutdown.clone();
            background.spawn("registry-refresh", move || {
                if let Some(source) = registry_source {
                    let result = registry_shutdown.wait(async {
                        let path = crate::registry::synchronize(&registry_app_dir, &source).await?;
                        registry_shutdown.check()?;
                        let catalog = crate::registry::load_agents(&path)?;
                        registry_store.sync_presets(&catalog)?;
                        info!(count = catalog.len(), "ACP registry synchronized");
                        Ok(())
                    });
                    if let Err(error) = result {
                        if registry_shutdown.requested() {
                            return;
                        }
                        warn!(%error, "ACP registry synchronization failed; retaining cached catalog");
                    }
                }
                if !registry_shutdown.requested() && registry_path.is_dir() {
                    update_manager.update_installed(&installed_agents);
                }
            });
        }
        let chats = ChatManager::new(Arc::clone(&store), events.clone());
        let sessions = Arc::new(SessionManager::new(
            Arc::clone(&store),
            agents.clone(),
            events.clone(),
            config.app_dir.join("attachments"),
        ));
        let queue_sessions = Arc::clone(&sessions);
        let prompt_queue = crate::service::prompt_queue::PromptQueue::new(
            Arc::clone(&store),
            events.clone(),
            move |request_id, p, stopped| {
                queue_sessions.prompt_with_cancel_signal(
                    &p.chat_id,
                    &p.agent_id,
                    &p.text,
                    p.attachments,
                    p.config_values,
                    p.context.as_deref(),
                    Some((request_id, stopped)),
                )
            },
        );

        let update_config = config.clone();
        let update_shutdown = background.shutdown.clone();
        background.spawn("update-recovery", move || {
            if let Err(error) = crate::update::resume_cancellable(&update_config, &update_shutdown)
            {
                if !update_shutdown.requested() {
                    warn!(%error, "could not resume pending daemon update");
                }
            }
        });

        info!("application initialized");
        Ok(Self {
            background,
            stop: crate::shutdown::Shutdown::default(),
            config,
            store,
            events,
            agents,
            chats,
            sessions,
            prompt_queue,
            #[cfg(windows)]
            registry_ready: tokio::sync::OnceCell::new(),
            _instance_lock: instance_lock,
        })
    }

    #[cfg(windows)]
    pub(crate) async fn ensure_registry_ready(&self) -> Result<()> {
        self.registry_ready
            .get_or_try_init(|| async {
                let installed_agents = self
                    .store
                    .agents()?
                    .into_iter()
                    .filter(|agent| self.agents.is_available(agent))
                    .collect::<Vec<_>>();
                if let Some(source) = self.config.acp_registry_source.as_deref() {
                    if let Err(error) =
                        crate::registry::synchronize(&self.config.app_dir, source).await
                    {
                        // Preserve offline operation if a catalog already exists.
                        if self.store.agents()?.is_empty() {
                            return Err(error);
                        }
                        warn!(%error, "ACP registry synchronization failed; retaining stored catalog");
                        return Ok(());
                    }
                    let path = crate::registry::checkout_path(&self.config.app_dir);
                    self.store
                        .sync_presets(&crate::registry::load_agents(&path)?)?;
                    if !installed_agents.is_empty() {
                        let update_manager = self.agents.clone();
                        self.background.spawn("registry-agent-update", move || {
                            update_manager.update_installed(&installed_agents);
                        });
                    }
                }
                Ok(())
            })
            .await?;
        Ok(())
    }

    pub(crate) fn shutdown_handle(&self) -> crate::shutdown::Shutdown {
        self.stop.clone()
    }

    pub(crate) fn request_shutdown(&self) {
        self.stop.cancel();
        if self.background.shutdown.cancel() {
            self.prompt_queue.close();
            let queue = Arc::clone(&self.prompt_queue);
            self.background
                .spawn_cleanup("queue-shutdown", move || queue.shutdown());
            let sessions = Arc::clone(&self.sessions);
            self.background
                .spawn_cleanup("session-shutdown", move || sessions.shutdown());
        }
    }

    /// Serve the configured transport until shutdown.
    pub async fn run(self) -> Result<()> {
        self.serve(None, None).await
    }

    /// Remote mode must wait for this process to bind before opening its tunnel.
    pub async fn run_with_ready(self, ready: tokio::sync::oneshot::Sender<()>) -> Result<()> {
        self.serve(Some(ready), None).await
    }

    pub async fn run_with_access(
        self,
        access: rpc::websocket::Listener,
        ready: tokio::sync::oneshot::Sender<()>,
    ) -> Result<()> {
        self.serve(Some(ready), Some(access)).await
    }

    async fn serve(
        self,
        ready: Option<tokio::sync::oneshot::Sender<()>>,
        access: Option<rpc::websocket::Listener>,
    ) -> Result<()> {
        self.config.validate()?;
        let addr = &self.config.daemon_addr;
        info!(%addr, transport = ?self.config.transport, "run starting");
        let listener = match self.config.transport {
            crate::config::DaemonTransport::Tcp => {
                let socket = TcpListener::bind(addr).await.map_err(|error| {
                    crate::Error::msg(format!("failed to bind rpc listener on {addr}: {error}"))
                })?;
                rpc::server::Listener::Tcp(socket)
            }
            crate::config::DaemonTransport::WebSocket => rpc::server::Listener::WebSocket(
                rpc::websocket::Listener::bind(&self.config).await?,
            ),
        };
        if let Some(ready) = ready {
            let _ = ready.send(());
        }
        let app = Arc::new(self);
        let result = if let Some(access) = access {
            // Both listeners share a stop signal and must finish draining before
            // maintenance cleanup is joined. Dropping the losing future skips it.
            let serve = |listener| async {
                let result = rpc::server::run(Arc::clone(&app), listener).await;
                app.request_shutdown();
                result
            };
            let (local, remote) = tokio::join!(
                serve(listener),
                serve(rpc::server::Listener::WebSocket(access)),
            );
            local.and(remote)
        } else {
            rpc::server::run(Arc::clone(&app), listener).await
        };
        app.request_shutdown();
        app.background.finish().await;
        result?;
        info!("run finished");
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use crate::{
        protocol::RunStatus,
        store::{AgentRun, Chat},
        App, Config,
    };

    #[tokio::test]
    async fn cooperative_stop_waits_for_background_cleanup() {
        let root = tempfile::tempdir().unwrap();
        let app = App::new(Config {
            app_dir: root.path().to_owned(),
            db_path: root.path().join("workspace.sqlite3"),
            daemon_addr: "127.0.0.1:0".into(),
            transport: Default::default(),
            default_workspace_path: None,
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
        let cancelled = app.background.shutdown.clone();
        let (started, worker_started) = tokio::sync::oneshot::channel();
        let (cleaned, mut cleanup) = tokio::sync::oneshot::channel();
        app.background.spawn("test-cleanup", move || {
            started.send(()).unwrap();
            while !cancelled.requested() {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            // Model cleanup that continues after cancellation was observed.
            std::thread::sleep(std::time::Duration::from_millis(50));
            cleaned.send(()).unwrap();
        });
        worker_started.await.unwrap();
        let stop = app.shutdown_handle();
        let (ready, listening) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(app.run_with_ready(ready));
        listening.await.unwrap();
        stop.cancel();
        tokio::time::timeout(std::time::Duration::from_secs(2), server)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(
            cleanup.try_recv().is_ok(),
            "server returned before its worker cleaned up"
        );
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn missing_registry_does_not_prevent_health_or_silently_return_an_empty_catalog() {
        use crate::{
            protocol::rpc::methods,
            rpc::handler::{dispatch, DispatchOutcome},
        };
        use serde_json::json;

        let root =
            std::env::temp_dir().join(format!("amarcode-registry-health-{}", uuid::Uuid::new_v4()));
        let app = App::new(Config {
            db_path: root.join("workspace.sqlite3"),
            default_workspace_path: None,
            app_dir: root.clone(),
            transport: Default::default(),
            ws_token_file: None,
            ws_tls_cert: None,
            ws_tls_key: None,
            ws_client_ca: None,
            ws_client_crl: None,
            e2ee: None,
            ws_allowed_origins: Vec::new(),
            daemon_addr: "127.0.0.1:0".into(),
            acp_registry_source: Some(
                root.join("missing-repository")
                    .to_string_lossy()
                    .into_owned(),
            ),
        })
        .await
        .expect("start daemon without waiting for registry");
        let health = dispatch(&app, methods::HEALTH, json!({})).await.unwrap();
        assert!(matches!(health, DispatchOutcome::Result(value) if value["status"] == "ok"));
        let catalog = dispatch(&app, methods::LIST_AGENTS, json!({}))
            .await
            .expect("built-in catalog remains available");
        assert!(
            matches!(catalog, DispatchOutcome::Result(value) if value["agents"][0]["id"] == "amarcode-acp")
        );
        // A catalog failure must not make the existing service unusable.
        assert!(dispatch(&app, methods::HEALTH, json!({})).await.is_ok());
        drop(app);
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn second_app_cannot_stop_runs_owned_by_the_first_app() {
        let app_dir = std::env::temp_dir().join(format!(
            "amarcode-app-instance-lock-{}",
            uuid::Uuid::new_v4()
        ));
        let config = Config {
            db_path: app_dir.join("workspace.sqlite3"),
            default_workspace_path: None,
            app_dir: app_dir.clone(),
            transport: Default::default(),
            ws_token_file: None,
            ws_tls_cert: None,
            ws_tls_key: None,
            ws_client_ca: None,
            ws_client_crl: None,
            e2ee: None,
            ws_allowed_origins: Vec::new(),
            daemon_addr: "127.0.0.1:0".to_owned(),
            acp_registry_source: None,
        };
        let first = App::new(config.clone()).await.expect("start first app");
        first
            .store
            .save_agent(&crate::protocol::AgentDefinition {
                id: "codex-acp".into(),
                name: "Codex".into(),
                command: "test-agent".into(),
                arguments: vec![],
                environment: vec![],
                available: false,
                created_at: "2026-01-01T00:00:00Z".into(),
                updated_at: "2026-01-01T00:00:00Z".into(),
            })
            .expect("create agent");
        first
            .store
            .create_chat(&Chat {
                id: "chat-1".to_owned(),
                workspace_path: "/tmp/workspace".to_owned(),
                title: "Instance lock test".to_owned(),
                created_at: "2026-01-01T00:00:00Z".to_owned(),
                updated_at: "2026-01-01T00:00:00Z".to_owned(),
                archived_at: None,
            })
            .expect("create chat");
        first
            .store
            .create_run(&AgentRun {
                id: "run-1".to_owned(),
                chat_id: "chat-1".to_owned(),
                agent_id: "codex-acp".to_owned(),
                acp_session_id: Some("session-1".to_owned()),
                status: RunStatus::Running,
                started_at: "2026-01-01T00:00:01Z".to_owned(),
                finished_at: None,
                error_message: None,
                context_usage: None,
            })
            .expect("create active run");

        let error = match App::new(config).await {
            Ok(_) => panic!("second app unexpectedly acquired database ownership"),
            Err(error) => error,
        };

        assert!(error.to_string().contains("already owns database"));
        assert_eq!(
            first
                .store
                .get_run("run-1")
                .expect("read active run")
                .expect("active run exists")
                .status,
            RunStatus::Running,
            "the rejected daemon must not run crash recovery"
        );

        drop(first);
        std::fs::remove_dir_all(app_dir).expect("remove test directory");
    }
}
