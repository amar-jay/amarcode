//! Daemon-owned update jobs. Activation runs in a separate OS-managed supervisor.
pub mod bootstrap;
pub mod journal;
pub(crate) mod releases;
pub mod supervisor;
use std::path::Path;

use crate::{
    config::{DaemonTransport, DEFAULT_DAEMON_ADDR},
    Config,
};
use amarcode_protocol::rpc::{DaemonUpdateCheck, DaemonUpdateJob, DaemonUpdateStatus};
use journal::{Phase, Record};
use std::{path::PathBuf, time::Duration};

pub fn release_root() -> Result<PathBuf, String> {
    // Deliberately independent of workspace/database overrides.
    crate::config::resolve_default()
        .map_err(|e| e.to_string())?
        .parent()
        .map(|p| p.join("daemon"))
        .ok_or("daemon release directory unavailable".into())
}
fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(90))
        .build()
        .map_err(|e| e.to_string())
}
pub fn compare(current: &str, latest: &str) -> Result<DaemonUpdateCheck, String> {
    let current_version = semver::Version::parse(current).map_err(|e| e.to_string())?;
    let latest_version = semver::Version::parse(latest).map_err(|e| e.to_string())?;
    Ok(if latest_version > current_version {
        DaemonUpdateCheck::Available {
            current_version: current.into(),
            version: latest.into(),
        }
    } else {
        DaemonUpdateCheck::UpToDate {
            current_version: current.into(),
        }
    })
}

/// Launch through the OS service manager, never as a daemon-owned child.
pub fn launch(executable: &Path, root: &Path, restart: bool) -> Result<(), String> {
    crate::service_control::launch_update_supervisor(executable, root, restart)
        .map_err(|e| e.to_string())
}

fn can_update_to(protocol: u32) -> Result<(), String> {
    if protocol < amarcode_protocol::PROTOCOL_VERSION {
        return Err("daemon release has an older protocol version".into());
    }
    Ok(())
}
fn can_update_from(protocol: u32) -> Result<(), String> {
    if protocol > amarcode_protocol::PROTOCOL_VERSION {
        return Err("installed daemon has a newer protocol version".into());
    }
    Ok(())
}
/// A release this daemon may update to. Updates are always requested by the
/// user, so a release may bring a newer protocol (newer clients need it), but
/// never an older one, which would strand clients already on this protocol.
pub(crate) fn compatible(manifest: &releases::VerifiedManifest) -> Result<(), String> {
    can_update_to(manifest.manifest.protocol_version)?;
    manifest.artifact(releases::platform_target()?)?;
    Ok(())
}
/// An installed release this executable may update from or roll back to:
/// the same protocol or an older one.
pub(crate) fn updatable_from(release: &releases::InstalledRelease) -> Result<(), String> {
    can_update_from(release.protocol_version())?;
    releases::platform_target()?;
    Ok(())
}
/// An installed release this executable can serve clients through: exactly
/// its own protocol.
pub(crate) fn compatible_installed(release: &releases::InstalledRelease) -> Result<(), String> {
    if release.protocol_version() != amarcode_protocol::PROTOCOL_VERSION {
        return Err("installed daemon has an incompatible protocol version".into());
    }
    releases::platform_target()?;
    Ok(())
}
fn installed(config: &Config) -> Result<(PathBuf, releases::InstalledRelease, PathBuf), String> {
    // Both local and remote clients update the same managed TCP instance.
    // Optional WebSocket access is persisted in remote.json and survives activation.
    // Custom instances must not be re-registered with lost environment overrides.
    if config.transport != DaemonTransport::Tcp
        || config.daemon_addr != DEFAULT_DAEMON_ADDR
        || config.app_dir != crate::config::resolve_default().map_err(|e| e.to_string())?
        || config.db_path != config.app_dir.join(crate::config::DEFAULT_DB_NAME)
        || config.acp_registry_source.as_deref() != Some(crate::config::DEFAULT_ACP_REGISTRY_SOURCE)
    {
        return Err("updates require the standard managed daemon service".into());
    }
    let service = crate::service_control::ServiceController::status(
        &crate::service_control::NativeServiceController,
    )
    .map_err(|e| e.to_string())?;
    if !service.installed || service.state != crate::service_control::ServiceState::Running {
        return Err("the native daemon service is not running".into());
    }
    let root = release_root()?;
    let current = releases::load_installed(&root)?;
    updatable_from(&current)?;
    let executable = current.installed_executable(&root)?;
    if current.version() != env!("CARGO_PKG_VERSION")
        || executable.canonicalize().map_err(|e| e.to_string())?
            != std::env::current_exe()
                .and_then(|path| path.canonicalize())
                .map_err(|e| e.to_string())?
    {
        return Err(
            "updates are disabled for a development or unregistered daemon executable".into(),
        );
    }
    Ok((root, current, executable))
}
pub async fn check(config: &Config) -> Result<DaemonUpdateCheck, String> {
    let owned = config.clone();
    let (_, current, _) = match tokio::task::spawn_blocking(move || installed(&owned))
        .await
        .map_err(|e| e.to_string())?
    {
        Ok(installed) => installed,
        Err(reason) => return Ok(DaemonUpdateCheck::Unavailable { reason }),
    };
    let latest = releases::fetch_latest(&client()?).await?;
    compatible(&latest)?;
    compare(current.version(), &latest.manifest.version)
}
pub async fn start(config: &Config, version: String) -> Result<DaemonUpdateJob, String> {
    let owned = config.clone();
    let (root, previous, executable) = tokio::task::spawn_blocking(move || installed(&owned))
        .await
        .map_err(|e| e.to_string())??;
    start_managed(
        root,
        previous,
        executable,
        config.daemon_addr.clone(),
        version,
    )
    .await
}

pub(crate) async fn start_managed(
    root: PathBuf,
    previous: releases::InstalledRelease,
    executable: PathBuf,
    address: String,
    version: String,
) -> Result<DaemonUpdateJob, String> {
    let _request = journal::lock(&root, "request.lock")?;
    // A concurrent activation may have committed after the caller verified its
    // installation. Never pin stale rollback state for a new job.
    let committed = releases::load_installed(&root)?;
    if committed.installed_executable(&root)? != previous.installed_executable(&root)? {
        return Err("the installed daemon changed; retry the update request".into());
    }
    if let Some(record) = journal::load(&root, None)? {
        if record.job.finished
            && record.job.version == version
            && previous.version() == version
            && matches!(&record.job.status, DaemonUpdateStatus::Ready { .. })
        {
            return Ok(record.job);
        }
        if !record.job.finished {
            if record.job.version != version {
                return Err("another update version is already in progress".into());
            }
            let launch_root = root.clone();
            tokio::task::spawn_blocking(move || launch(&executable, &launch_root, false))
                .await
                .map_err(|e| e.to_string())??;
            return Ok(record.job);
        }
    }
    let latest = releases::fetch_latest(&client()?).await?;
    compatible(&latest)?;
    if latest.manifest.version != version {
        return Err("the approved release has changed; check for updates again".into());
    }
    if !matches!(
        compare(previous.version(), &version)?,
        DaemonUpdateCheck::Available { .. }
    ) {
        return Err("the selected release is not newer than the installed daemon".into());
    }
    let mut record = Record {
        job: DaemonUpdateJob {
            id: uuid::Uuid::new_v4().to_string(),
            version,
            previous_version: previous.version().to_owned(),
            status: DaemonUpdateStatus::Downloading {
                received: 0,
                total: latest.artifact(releases::platform_target()?)?.size,
            },
            finished: false,
        },
        phase: Phase::Queued,
        address,
        recovery_failures: 0,
        last_error: None,
    };
    let directory = record.directory(&root);
    previous.save_as_current(&directory.join("previous"))?;
    latest.save_as_current(&directory.join("target"))?;
    journal::publish(&root, &record)?;
    let launch_root = root.clone();
    let launch = tokio::task::spawn_blocking(move || launch(&executable, &launch_root, true))
        .await
        .map_err(|e| e.to_string())?;
    if let Err(error) = launch {
        // A scheduler may accept the job before its client command reports an
        // error. Never overwrite a running/completed supervisor's journal.
        if let Ok(_supervisor) = journal::lock(&root, "supervisor.lock") {
            if let Some(current) = journal::load(&root, Some(&record.job.id))? {
                if current.job.finished {
                    return Ok(current.job);
                }
            }
            record.finish(
                &root,
                DaemonUpdateStatus::Failed {
                    error: error.clone(),
                },
            )?;
            return Err(error);
        }
    }
    Ok(record.job)
}
pub fn get(id: Option<&str>) -> Result<Option<DaemonUpdateJob>, String> {
    Ok(journal::load(&release_root()?, id)?.map(|record| record.job))
}

/// Resume a journaled job if the original RPC daemon exited before handing it
/// to the native supervisor. This never runs inside the workspace DB lock.
pub fn resume(config: &Config) -> Result<(), String> {
    resume_cancellable(config, &crate::shutdown::Shutdown::default())
}

pub(crate) fn resume_cancellable(
    config: &Config,
    shutdown: &crate::shutdown::Shutdown,
) -> Result<(), String> {
    shutdown.check().map_err(|e| e.to_string())?;
    let root = release_root()?;
    let Some(record) = journal::load(&root, None)? else {
        return Ok(());
    };
    if record.job.finished {
        return Ok(());
    }
    let _request = journal::lock(&root, "request.lock")?;
    if let Ok((_, _, executable)) = installed(config) {
        shutdown.check().map_err(|e| e.to_string())?;
        launch(&executable, &root, false)?;
    }
    Ok(())
}

#[cfg(test)]
mod protocol_tests {
    use super::*;

    #[test]
    fn updates_may_bring_a_newer_protocol_but_never_an_older_one() {
        let current = amarcode_protocol::PROTOCOL_VERSION;
        assert!(can_update_to(current).is_ok());
        assert!(can_update_to(current + 1).is_ok());
        assert!(can_update_to(current - 1).is_err());
        // A newer executable may replace or roll back to an older install.
        assert!(can_update_from(current).is_ok());
        assert!(can_update_from(current - 1).is_ok());
        assert!(can_update_from(current + 1).is_err());
    }
}
