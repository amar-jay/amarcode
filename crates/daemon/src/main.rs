//! Process entrypoint for `amarcode-daemon`.
//!
//! Keep this thin:
//! 1. load `Config`
//! 2. init logging (stderr + app-dir file)
//! 3. build `App`
//! 4. run until shutdown signal

// Task Scheduler launches this binary directly. Do not allocate a console;
// explicit CLI invocations can still attach to their existing parent console.
#![cfg_attr(windows, windows_subsystem = "windows")]

use std::path::PathBuf;

use amarcode_daemon::{
    cleanup,
    config::DaemonTransport,
    logging,
    remote::ListenAddr,
    service_control::{NativeServiceController, ServiceController},
    App, Config,
};
use clap::{Parser, Subcommand};
use tracing::{error, info};

#[derive(Debug, Parser)]
#[command(name = "amarcode-daemon", version, about)]
#[command(propagate_version = true)]
#[command(group(clap::ArgGroup::new("mode").args(["remote", "local"])))]
struct Cli {
    /// RPC transport; WebSocket address and TLS settings are read from the environment.
    #[arg(long, value_enum, global = true)]
    transport: Option<DaemonTransport>,
    /// Start the shared daemon with public remote access through a Cloudflare tunnel.
    #[arg(long, global = true)]
    remote: bool,
    /// Start the shared daemon without a tunnel, accepting authenticated
    /// connections on ADDR (IP or IP:PORT, default 127.0.0.1). Addresses other
    /// than loopback require TLS.
    #[arg(
        long,
        global = true,
        value_name = "ADDR",
        num_args = 0..=1,
        require_equals = true
    )]
    local: Option<Option<ListenAddr>>,
    /// Default project folder for new chats in remote mode.
    #[arg(value_name = "WORKSPACE", requires = "mode")]
    workspace: Option<PathBuf>,
    /// Run in the foreground when no subcommand is supplied.
    #[command(subcommand)]
    command: Option<LifecycleCommand>,
}

#[derive(Clone, Debug, Eq, PartialEq, Subcommand)]
enum LifecycleCommand {
    /// Run the long-lived RPC server in the foreground.
    Run,
    /// Open an interactive shell on a remote daemon (URL and access token).
    Ssh {
        /// Remote link or daemon ws:// loopback / wss:// URL; prompted if omitted.
        url: Option<String>,
        /// Private token file; otherwise AMARCODE_WS_TOKEN_FILE or a hidden prompt.
        #[arg(long)]
        token_file: Option<PathBuf>,
        /// Require X11 forwarding (enabled automatically when a local display is available).
        #[arg(short = 'X', long, conflicts_with = "no_x11")]
        x11: bool,
        /// Disable automatic X11 forwarding.
        #[arg(long)]
        no_x11: bool,
    },
    /// Copy files to or from a remote daemon, like scp. Daemon paths start with
    /// a colon: `amarcoded scp notes.txt :~/` or `amarcoded scp -r :project/logs .`
    Scp {
        /// Copy directories recursively.
        #[arg(short = 'r', long)]
        recursive: bool,
        /// Print nothing but errors.
        #[arg(short = 'q', long)]
        quiet: bool,
        /// Daemon URL; defaults to the last `amarcoded ssh`/`scp` session.
        #[arg(long)]
        url: Option<String>,
        /// Private token file; otherwise the saved session, AMARCODE_WS_TOKEN_FILE, or a hidden prompt.
        #[arg(long)]
        token_file: Option<PathBuf>,
        /// SOURCE... TARGET; exactly one side is remote (`:path`).
        #[arg(required = true, num_args = 2.., value_name = "PATH")]
        paths: Vec<String>,
    },
    /// Resume a durable update job in an independent native service/task.
    UpdateSupervisor {
        #[arg(long)]
        release_root: PathBuf,
    },
    /// Manage desktop first installation, repair, and update compatibility.
    Bootstrap {
        #[command(subcommand)]
        command: amarcode_daemon::update::bootstrap::Command,
    },
    /// Open Cloudflare access to an already-running authenticated instance.
    Tunnel {
        /// Permanently revoke the named tunnel and reset this installation identity.
        #[arg(long)]
        rm: bool,
    },
    /// Enable/disable authenticated access to this instance; restart to apply.
    Access {
        #[arg(value_enum)]
        mode: AccessMode,
    },
    /// Register the current executable as a per-user login service.
    Install,
    /// Stop and unregister the per-user service without deleting user data.
    Uninstall,
    /// Stop and unregister the service, then permanently delete daemon data.
    Purge {
        /// Required acknowledgement for irreversible data deletion.
        #[arg(long)]
        confirm_data_loss: bool,
    },
    /// Start an already-installed service.
    Start,
    /// Stop the installed service gracefully.
    Stop,
    /// Restart an already-installed service.
    Restart,
    /// Report whether the service is installed and running.
    Status {
        /// Emit a stable JSON object for desktop and CLI clients.
        #[arg(long)]
        json: bool,
    },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, clap::ValueEnum)]
enum AccessMode {
    Enable,
    Disable,
}

fn main() {
    #[cfg(windows)]
    amarcode_daemon::windows::attach_parent_console();
    let cli = Cli::parse();
    let direct = cli.local.is_some();
    let remote_mode = cli.remote || direct;
    let listen = cli.local.flatten();
    let workspace = match cli.workspace.as_deref().map(resolve_workspace).transpose() {
        Ok(workspace) => workspace,
        Err(error) => {
            eprintln!("amarcoded: {error}");
            std::process::exit(2);
        }
    };
    let command = cli.command.unwrap_or(LifecycleCommand::Run);
    // Set the service environment before Tokio creates any worker threads.
    #[cfg(windows)]
    if matches!(
        &command,
        LifecycleCommand::Run | LifecycleCommand::UpdateSupervisor { .. }
    ) {
        if let Err(error) = amarcode_daemon::windows::prepare_environment() {
            eprintln!("amarcode-daemon: {error}");
            std::process::exit(1);
        }
    }
    let isolated = std::env::var_os("AMARCODE_REMOTE_ROOT").is_some();
    let transport = cli.transport.unwrap_or(if remote_mode && isolated {
        DaemonTransport::WebSocket
    } else {
        DaemonTransport::Tcp
    });
    let remote = if remote_mode {
        if command != LifecycleCommand::Run
            || (!isolated && transport != DaemonTransport::Tcp)
            || (isolated && transport != DaemonTransport::WebSocket)
        {
            eprintln!(
                "amarcode-daemon: --remote and --local require run; standard instances use TCP with an additional authenticated WebSocket listener"
            );
            std::process::exit(2);
        }
        match amarcode_daemon::remote::prepare(!direct) {
            Ok(setup) => Some(setup),
            Err(error) => {
                eprintln!("amarcode-daemon: {error}");
                std::process::exit(1);
            }
        }
    } else if command == (LifecycleCommand::Tunnel { rm: false }) {
        match amarcode_daemon::remote::prepare(true) {
            Ok(setup) => Some(setup),
            Err(error) => {
                eprintln!("amarcode-daemon: {error}");
                std::process::exit(1);
            }
        }
    } else if command == LifecycleCommand::Run && transport == DaemonTransport::Tcp {
        match amarcode_daemon::remote::configured() {
            Ok(setup) => setup,
            Err(error) => {
                eprintln!("amarcode-daemon: {error}");
                std::process::exit(1);
            }
        }
    } else {
        None
    };
    let no_tunnel = direct || !remote_mode;
    async_main(command, transport, remote, no_tunnel, listen, workspace);
}

fn async_main(
    command: LifecycleCommand,
    transport: DaemonTransport,
    remote: Option<amarcode_daemon::remote::Setup>,
    no_tunnel: bool,
    listen: Option<ListenAddr>,
    workspace: Option<PathBuf>,
) {
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("amarcode-daemon: failed to initialize runtime: {error}");
            std::process::exit(1);
        }
    };
    runtime.block_on(run_async_main(
        command, transport, remote, no_tunnel, listen, workspace,
    ));
    // Cancellation handles normal work. Bound the final wait as well: Tokio
    // cannot abort a blocked foreign-library/system resolver call.
    runtime.shutdown_timeout(std::time::Duration::from_secs(2));
}

async fn run_async_main(
    command: LifecycleCommand,
    transport: DaemonTransport,
    remote: Option<amarcode_daemon::remote::Setup>,
    no_tunnel: bool,
    listen: Option<ListenAddr>,
    workspace: Option<PathBuf>,
) {
    if let LifecycleCommand::Ssh {
        url,
        token_file,
        x11,
        no_x11,
    } = command
    {
        let x11 = if no_x11 {
            Some(false)
        } else if x11 {
            Some(true)
        } else {
            None
        };
        let result = amarcode_daemon::shell::connect(url, token_file, x11).await;
        match result {
            Ok(code) => std::process::exit(code),
            Err(error) => {
                eprintln!("amarcoded ssh: {error}");
                std::process::exit(1);
            }
        }
    }

    if let LifecycleCommand::Scp {
        paths,
        recursive,
        quiet,
        url,
        token_file,
    } = command
    {
        match amarcode_daemon::transfer::scp(paths, recursive, quiet, url, token_file).await {
            Ok(()) => std::process::exit(0),
            Err(error) => {
                eprintln!("amarcoded scp: {error}");
                std::process::exit(1);
            }
        }
    }

    if let LifecycleCommand::Bootstrap { ref command } = command {
        if let Err(error) = amarcode_daemon::update::bootstrap::run(command.clone()).await {
            eprintln!("amarcode bootstrap: {error}");
            std::process::exit(1);
        }
        return;
    }
    if let LifecycleCommand::UpdateSupervisor { ref release_root } = command {
        if let Err(error) = amarcode_daemon::update::supervisor::run(release_root).await {
            eprintln!("amarcode update supervisor: {error}");
            std::process::exit(1);
        }
        return;
    }
    if command == (LifecycleCommand::Tunnel { rm: true }) {
        if let Err(error) = amarcode_daemon::remote::remove_named().await {
            eprintln!("amarcoded tunnel --rm: {error}");
            std::process::exit(1);
        }
        return;
    }
    if command == (LifecycleCommand::Tunnel { rm: false }) {
        let outcome = match Config::get(DaemonTransport::Tcp) {
            Ok(config) => {
                amarcode_daemon::remote::tunnel(
                    config.clone(),
                    remote.expect("prepared tunnel setup"),
                )
                .await
            }
            Err(error) => Err(error),
        };
        if let Err(error) = outcome {
            eprintln!("amarcode-daemon: {error}");
            std::process::exit(1);
        }
        return;
    }
    if command != LifecycleCommand::Run {
        if let Err(error) = run_lifecycle_command(command) {
            eprintln!("amarcode-daemon: {error}");
            std::process::exit(1);
        }
        return;
    }

    // Config before logging so we know where to write daemon.log.
    // Failures here go to stderr because the subscriber is not up yet.
    let mut config = match Config::get(transport) {
        Ok(config) => config.clone(),
        Err(err) => {
            eprintln!("amarcode-daemon: failed to load config: {err}");
            std::process::exit(1);
        }
    };

    config.default_workspace_path = workspace;

    let quiet_remote = remote.is_some();
    let logging = if quiet_remote {
        logging::init_remote(&config)
    } else {
        logging::init(&config)
    };
    if let Err(err) = logging {
        eprintln!("amarcode-daemon: failed to initialize logging: {err}");
        std::process::exit(1);
    }

    info!(
        service = "amarcode-daemon",
        version = env!("CARGO_PKG_VERSION"),
        transport = ?config.transport,
        addr = %config.daemon_addr,
        app_dir = %config.app_dir.display(),
        db_path = %config.db_path.display(),
        log_path = %logging::log_file_path(&config.app_dir).display(),
        "starting"
    );

    let outcome = match remote {
        Some(setup) if config.transport == DaemonTransport::Tcp => {
            amarcode_daemon::remote::run_shared(config.clone(), setup, no_tunnel, listen).await
        }
        Some(setup) => amarcode_daemon::remote::run(config.clone(), setup, no_tunnel, listen).await,
        None => run(config.clone()).await,
    };
    if let Err(err) = outcome {
        error!(error = %err, "daemon exited with error");
        if quiet_remote {
            eprintln!("amarcode-daemon: {err}");
        }
        std::process::exit(1);
    }

    info!("shutdown complete");
}

fn run_lifecycle_command(command: LifecycleCommand) -> amarcode_daemon::Result<()> {
    let controller = NativeServiceController;
    match command {
        LifecycleCommand::Run
        | LifecycleCommand::Ssh { .. }
        | LifecycleCommand::Scp { .. }
        | LifecycleCommand::Tunnel { .. }
        | LifecycleCommand::UpdateSupervisor { .. }
        | LifecycleCommand::Bootstrap { .. } => {
            unreachable!("run is handled by the async entrypoint")
        }
        LifecycleCommand::Access { mode } => {
            amarcode_daemon::remote::configure_access(mode == AccessMode::Enable)?;
        }
        LifecycleCommand::Install => {
            let executable = std::env::current_exe()?;
            controller.install(&executable, std::env::var_os("PATH").as_deref())?;
            println!(
                "installed Amarcode per-user service from {}",
                display_path(executable)
            );
        }
        LifecycleCommand::Uninstall => {
            amarcode_daemon::service_control::remove_update_supervisor()?;
            controller.uninstall()?;
            println!("uninstalled Amarcode per-user service");
        }
        LifecycleCommand::Purge { confirm_data_loss } => {
            require_data_loss_confirmation(confirm_data_loss)?;
            amarcode_daemon::service_control::remove_update_supervisor()?;
            cleanup::purge_default(&controller)?;
            println!("removed Amarcode per-user service and daemon data");
        }
        LifecycleCommand::Start => {
            controller.start()?;
            println!("started Amarcode per-user service");
        }
        LifecycleCommand::Stop => {
            controller.stop()?;
            println!("stopped Amarcode per-user service");
        }
        LifecycleCommand::Restart => {
            controller.restart()?;
            println!("restarted Amarcode per-user service");
        }
        LifecycleCommand::Status { json } => {
            let status = controller.status()?;
            if json {
                println!("{}", serde_json::to_string(&status)?);
            } else {
                println!(
                    "installed: {}\nstate: {:?}{}",
                    status.installed,
                    status.state,
                    status
                        .definition_path
                        .as_deref()
                        .map(|path| format!("\ndefinition: {path}"))
                        .unwrap_or_default()
                );
            }
        }
    }
    Ok(())
}

fn resolve_workspace(path: &std::path::Path) -> amarcode_daemon::Result<PathBuf> {
    let resolved = std::fs::canonicalize(path).map_err(|error| {
        amarcode_daemon::Error::msg(format!("cannot open workspace {}: {error}", path.display()))
    })?;
    if !resolved.is_dir() {
        return Err(amarcode_daemon::Error::msg(format!(
            "workspace must be a directory: {}",
            path.display()
        )));
    }
    if resolved.to_str().is_none() {
        return Err(amarcode_daemon::Error::msg(
            "workspace path must be valid UTF-8",
        ));
    }
    std::fs::read_dir(&resolved).map_err(|error| {
        amarcode_daemon::Error::msg(format!("cannot read workspace {}: {error}", path.display()))
    })?;
    Ok(resolved)
}

fn require_data_loss_confirmation(confirmed: bool) -> amarcode_daemon::Result<()> {
    if confirmed {
        Ok(())
    } else {
        Err(amarcode_daemon::Error::msg(
            "purge permanently deletes local chats, settings, and logs; retry with --confirm-data-loss",
        ))
    }
}

fn display_path(path: PathBuf) -> String {
    path.to_string_lossy().into_owned()
}

async fn run(config: Config) -> amarcode_daemon::Result<()> {
    let app = App::new(config).await?;
    app.run().await
}

#[cfg(test)]
mod tests {
    use super::{require_data_loss_confirmation, Cli, LifecycleCommand};
    use clap::Parser;

    #[test]
    fn ssh_x11_accepts_explicit_flags_and_opt_out() {
        for flag in ["--x11", "-X"] {
            let cli =
                Cli::try_parse_from(["amarcoded", "ssh", flag, "wss://example.com/rpc"]).unwrap();
            assert!(matches!(
                cli.command,
                Some(LifecycleCommand::Ssh { x11: true, .. })
            ));
        }
        assert!(Cli::try_parse_from(["amarcoded", "--x11"]).is_err());
        assert!(matches!(
            Cli::try_parse_from(["amarcoded", "ssh", "--no-x11"])
                .unwrap()
                .command,
            Some(LifecycleCommand::Ssh {
                no_x11: true,
                x11: false,
                ..
            })
        ));
        assert!(Cli::try_parse_from(["amarcoded", "ssh", "--x11", "--no-x11"]).is_err());
    }

    #[test]
    fn remote_accepts_a_workspace_without_breaking_lifecycle_commands() {
        for arguments in [
            vec!["amarcoded", "--remote", "."],
            vec!["amarcoded", "--local", "project with spaces"],
            vec!["amarcoded", "./project", "--local"],
            vec!["amarcoded", "--local=0.0.0.0", "./project"],
        ] {
            let cli = Cli::try_parse_from(arguments).unwrap();
            assert!(cli.remote || cli.local.is_some());
            assert!(cli.workspace.is_some());
            assert!(cli.command.is_none());
        }
        assert!(Cli::try_parse_from(["amarcoded", "./project"]).is_err());
        assert!(Cli::try_parse_from(["amarcoded", "--remote", "./one", "./two"]).is_err());
        let cli = Cli::try_parse_from(["amarcoded", "--remote"]).unwrap();
        assert!(cli.workspace.is_none());
    }

    #[test]
    fn local_takes_an_optional_address_and_excludes_the_tunnel() {
        use super::ListenAddr;
        use std::net::{IpAddr, SocketAddr};
        let parse = |arguments: &[&str]| Cli::try_parse_from(arguments).map(|cli| cli.local);
        assert_eq!(parse(&["amarcoded", "--local"]).unwrap(), Some(None));
        assert_eq!(
            parse(&["amarcoded", "--local=0.0.0.0"]).unwrap(),
            Some(Some(ListenAddr::Ip("0.0.0.0".parse::<IpAddr>().unwrap())))
        );
        assert_eq!(
            parse(&["amarcoded", "--local=[::]"]).unwrap(),
            Some(Some(ListenAddr::Ip("::".parse::<IpAddr>().unwrap())))
        );
        assert_eq!(
            parse(&["amarcoded", "--local=100.64.0.1:9000"]).unwrap(),
            Some(Some(ListenAddr::Socket(
                "100.64.0.1:9000".parse::<SocketAddr>().unwrap()
            )))
        );
        assert_eq!(parse(&["amarcoded"]).unwrap(), None);
        for invalid in [
            vec!["amarcoded", "--local=example.com"],
            vec!["amarcoded", "--local=0.0.0.0:http"],
            vec!["amarcoded", "--local", "--remote"],
            vec!["amarcoded", "--remote", "--no-tunnel"],
        ] {
            assert!(Cli::try_parse_from(&invalid).is_err(), "{invalid:?}");
        }
    }

    #[test]
    fn workspace_resolution_accepts_directories_and_rejects_files_or_missing_paths() {
        use super::resolve_workspace;
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("project with spaces");
        std::fs::create_dir(&project).unwrap();
        assert_eq!(
            resolve_workspace(&project).unwrap(),
            project.canonicalize().unwrap()
        );
        assert_eq!(
            resolve_workspace(std::path::Path::new(".")).unwrap(),
            std::env::current_dir().unwrap().canonicalize().unwrap()
        );
        let file = root.path().join("file");
        std::fs::write(&file, "not a folder").unwrap();
        assert!(resolve_workspace(&file)
            .unwrap_err()
            .to_string()
            .contains("directory"));
        assert!(resolve_workspace(&root.path().join("missing")).is_err());
        #[cfg(unix)]
        {
            let link = root.path().join("alias");
            std::os::unix::fs::symlink(&project, &link).unwrap();
            assert_eq!(
                resolve_workspace(&link).unwrap(),
                project.canonicalize().unwrap()
            );
        }
    }

    #[test]
    fn scp_takes_sources_and_a_target() {
        assert_eq!(
            Cli::try_parse_from(["amarcoded", "scp", "-r", "a", "b", ":dir"])
                .unwrap()
                .command,
            Some(LifecycleCommand::Scp {
                recursive: true,
                quiet: false,
                url: None,
                token_file: None,
                paths: vec!["a".into(), "b".into(), ":dir".into()],
            })
        );
        assert!(Cli::try_parse_from(["amarcoded", "scp", "only-one"]).is_err());
    }

    #[test]
    fn parses_every_lifecycle_command() {
        let cases = [
            ("run", LifecycleCommand::Run),
            (
                "ssh",
                LifecycleCommand::Ssh {
                    url: None,
                    token_file: None,
                    x11: false,
                    no_x11: false,
                },
            ),
            ("install", LifecycleCommand::Install),
            ("uninstall", LifecycleCommand::Uninstall),
            ("start", LifecycleCommand::Start),
            ("stop", LifecycleCommand::Stop),
            ("restart", LifecycleCommand::Restart),
        ];
        for (argument, expected) in cases {
            assert_eq!(
                Cli::try_parse_from(["amarcode-daemon", argument])
                    .unwrap()
                    .command,
                Some(expected)
            );
        }
        assert_eq!(
            Cli::try_parse_from(["amarcode-daemon", "purge", "--confirm-data-loss"])
                .unwrap()
                .command,
            Some(LifecycleCommand::Purge {
                confirm_data_loss: true
            })
        );
        assert_eq!(
            Cli::try_parse_from(["amarcode-daemon", "status", "--json"])
                .unwrap()
                .command,
            Some(LifecycleCommand::Status { json: true })
        );
    }

    #[test]
    fn bootstrap_cli_accepts_the_approved_update_version_as_a_value() {
        use amarcode_daemon::update::bootstrap::Command;
        assert_eq!(
            Cli::try_parse_from([
                "amarcode-daemon",
                "bootstrap",
                "start-update",
                "--version",
                "1.2.3"
            ])
            .unwrap()
            .command,
            Some(LifecycleCommand::Bootstrap {
                command: Command::StartUpdate {
                    version: "1.2.3".into()
                }
            })
        );
        assert!(Cli::try_parse_from(["amarcode-daemon", "bootstrap", "start-update"]).is_err());
        for (arg, command) in [("ensure", Command::Ensure), ("install", Command::Install)] {
            assert_eq!(
                Cli::try_parse_from(["amarcode-daemon", "bootstrap", arg])
                    .unwrap()
                    .command,
                Some(LifecycleCommand::Bootstrap { command })
            );
        }
    }

    #[test]
    fn transport_flag_defaults_to_tcp_and_accepts_websocket() {
        use amarcode_daemon::config::DaemonTransport;
        assert_eq!(
            Cli::try_parse_from(["amarcode-daemon", "run"])
                .unwrap()
                .transport
                .unwrap_or_default(),
            DaemonTransport::Tcp
        );
        for args in [
            vec!["amarcode-daemon", "run", "--transport", "websocket"],
            vec!["amarcode-daemon", "--transport", "websocket", "run"],
        ] {
            assert_eq!(
                Cli::try_parse_from(args).unwrap().transport,
                Some(DaemonTransport::WebSocket)
            );
        }
        assert!(Cli::try_parse_from(["amarcode-daemon", "run", "--transport", "udp"]).is_err());
    }

    #[test]
    fn missing_command_defaults_to_run() {
        assert_eq!(
            Cli::try_parse_from(["amarcode-daemon"]).unwrap().command,
            None
        );
    }

    #[test]
    fn purge_requires_runtime_confirmation() {
        assert_eq!(
            Cli::try_parse_from(["amarcode-daemon", "purge"])
                .unwrap()
                .command,
            Some(LifecycleCommand::Purge {
                confirm_data_loss: false
            })
        );
        assert!(require_data_loss_confirmation(false).is_err());
        assert!(require_data_loss_confirmation(true).is_ok());
    }
}
