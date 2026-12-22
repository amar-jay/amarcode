//! Desktop composition root. Command adapters live in `commands/`; daemon
//! communication and service lifecycle live in `daemon/`.

mod amarbot;
mod app_update;
mod commands;
mod config;
mod daemon;
mod launcher;
#[cfg(target_os = "linux")]
mod microphone;
mod window;

pub use daemon::ssh::{SshTunnelConfig, SshTunnelEndpoint, SshTunnelManager};

pub fn run() {
    let cwd = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
    let workspace = match launcher::parse(std::env::args_os().skip(1), &cwd) {
        Ok(launcher::Command::Open(path)) => path,
        Ok(launcher::Command::Help) => {
            println!(
                "Usage: amarcode [WORKSPACE]\n\nOpen the desktop app in a local workspace. Relative paths use the calling directory.\nUse -- before a path beginning with a dash.\n\n  amarcode .\n  amarcode /path/to/project"
            );
            return;
        }
        Ok(launcher::Command::Version) => {
            println!("amarcode {}", env!("CARGO_PKG_VERSION"));
            return;
        }
        Err(error) => {
            eprintln!("amarcode: {error}");
            std::process::exit(2);
        }
    };
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(launcher::forward))
        .manage(launcher::Launcher::new(workspace))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            daemon::remote::initialize(app)?;
            tauri::async_runtime::spawn(async {
                daemon::connection_lifecycle::start();
            });
            #[cfg(target_os = "linux")]
            microphone::configure(app)?;
            window::fit_main_window(app)?;
            Ok(())
        })
        .manage(daemon::DaemonManager::new())
        .manage(daemon::DaemonClient::new())
        .invoke_handler(tauri::generate_handler![
            commands::application::app_check_update,
            commands::application::app_install_update,
            commands::application::remove_local_daemon,
            commands::application::exit_application,
            commands::clipboard::read_pasted_files,
            launcher::get_workspace_launch,
            launcher::acknowledge_workspace_launch,
            commands::daemon::daemon_bootstrap,
            commands::daemon::get_daemon_connection,
            commands::daemon::get_daemon_connection_status,
            commands::daemon::set_daemon_connection,
            commands::daemon::daemon_install,
            commands::daemon::daemon_check_update,
            commands::daemon::daemon_update,
            commands::daemon::daemon_health,
            commands::daemon::daemon_version,
            commands::daemon::get_daemon_config,
            commands::daemon::set_daemon_config,
            commands::daemon::vacuum_database,
            commands::agents::list_agents,
            commands::agents::install_agent,
            commands::agents::authenticate_agent,
            commands::agents::agent_setup,
            commands::agents::get_amarcode_acp_config,
            commands::agents::set_amarcode_acp_config,
            commands::chats::create_chat,
            commands::chats::list_chats,
            commands::chats::get_chat,
            commands::chats::get_message_parts,
            commands::chats::list_acp_events_for_chat,
            commands::chats::list_agent_runs_for_chat,
            commands::chats::get_attachment,
            commands::chats::open_attachment,
            commands::chats::update_chat,
            commands::chats::delete_chat,
            commands::sessions::discover_commands,
            commands::sessions::transcribe_audio,
            commands::sessions::transcription_hints,
            commands::sessions::client_log,
            commands::sessions::get_voice_memory,
            commands::sessions::restore_voice_memory,
            commands::sessions::voice_context,
            commands::sessions::record_voice_exchange,
            commands::sessions::approve_voice_request,
            commands::sessions::prompt,
            commands::sessions::enqueue_prompt,
            commands::sessions::update_prompt_queue,
            commands::sessions::set_session_config_option,
            commands::sessions::cancel,
            commands::sessions::cancel_subagent,
            commands::sessions::cancel_turn,
            commands::sessions::respond_permission,
            commands::sessions::respond_input,
            commands::workspace::list_workspace_files,
            commands::workspace::search_workspace_content,
            commands::workspace::get_workspace_info,
            commands::workspace::list_workspace_changes,
            commands::workspace::stage_workspace_file,
            commands::workspace::unstage_workspace_file,
            commands::workspace::stage_all_workspace_files,
            commands::workspace::commit_workspace_changes,
            commands::workspace::get_workspace_file_diff,
            commands::workspace::read_workspace_file,
            commands::workspace::save_workspace_file,
            commands::events::subscribe_events,
            amarbot::amarbot_synthesize,
        ])
        .build(tauri::generate_context!())
        .expect("error while building amarcode");

    // The remote daemon belongs to its host; only the local SSH tunnel is ours.
    app.run(|_, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            tauri::async_runtime::block_on(daemon::connection_lifecycle::shutdown());
        }
    });
}
