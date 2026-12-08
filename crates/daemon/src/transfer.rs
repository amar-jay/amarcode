//! File copying between `amarcoded scp` and a remote daemon's `/files` route.
//!
//! One authenticated WebSocket carries any number of requests, one at a time.
//! Control messages are JSON text frames; file contents follow their `file`
//! header as binary frames totalling exactly `size` bytes.
//!
//! - put: client → `{"type":"put","target","name","kind"}`; server → `ready`;
//!   client → entries… `done`; server → `ok`.
//! - get: client → `{"type":"get","path","recursive"}`; server → `source`,
//!   entries… `done`.
//!
//! Entry paths are relative to the copied root ("" is the root itself) and
//! are validated on receipt, so a peer can never write outside that root.
//! Remote paths follow scp: relative paths and `~` start at the home directory.
use crate::{Error, Result};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::path::{Component, Path, PathBuf};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio_tungstenite::{tungstenite::Message, WebSocketStream};

/// Below every transport's frame limit, including end-to-end encryption.
const CHUNK: usize = 32 * 1024;

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    File,
    Dir,
}

#[derive(Serialize, Deserialize, Debug)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Frame {
    Put {
        target: String,
        name: String,
        kind: Kind,
        /// Several sources: `target` must be an existing directory.
        #[serde(default)]
        into: bool,
    },
    Get {
        path: String,
        recursive: bool,
    },
    Ready {
        path: String,
    },
    Source {
        kind: Kind,
        name: String,
        /// Total bytes to come, for the progress bar (absent from older daemons).
        #[serde(default)]
        total: Option<u64>,
    },
    Dir {
        path: String,
        mode: Option<u32>,
    },
    File {
        path: String,
        size: u64,
        mode: Option<u32>,
    },
    Done,
    Ok,
    Error {
        message: String,
    },
}

#[derive(Default, Debug, Clone, Copy, PartialEq, Eq)]
pub struct Totals {
    pub files: u64,
    pub bytes: u64,
    /// Directory symlinks and special files, which are not copied.
    pub skipped: u64,
}

/// What a copy reports as it goes, for progress display.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Progress<'a> {
    /// A file is starting.
    File { path: &'a str, size: u64 },
    /// More of the current file has been copied.
    Bytes(u64),
    /// The file is complete.
    Done { path: &'a str, size: u64 },
}

pub type OnProgress<'a> = dyn FnMut(Progress<'_>) + Send + 'a;

pub async fn send_frame<S: AsyncRead + AsyncWrite + Unpin>(
    socket: &mut WebSocketStream<S>,
    frame: &Frame,
) -> Result<()> {
    socket
        .send(Message::Text(serde_json::to_string(frame)?.into()))
        .await
        .map_err(|e| Error::msg(format!("Connection failed: {e}")))
}

/// The next control frame; a peer's `error` frame becomes this side's error.
pub async fn next_frame<S: AsyncRead + AsyncWrite + Unpin>(
    socket: &mut WebSocketStream<S>,
) -> Result<Option<Frame>> {
    loop {
        match socket.next().await {
            Some(Ok(Message::Text(text))) => {
                let frame: Frame = serde_json::from_str(&text)
                    .map_err(|_| Error::msg("Invalid file transfer message"))?;
                if let Frame::Error { message } = frame {
                    return Err(Error::msg(message));
                }
                return Ok(Some(frame));
            }
            Some(Ok(Message::Ping(bytes))) => socket
                .send(Message::Pong(bytes))
                .await
                .map_err(|e| Error::msg(e.to_string()))?,
            Some(Ok(Message::Pong(_))) => {}
            Some(Ok(Message::Close(_))) | None => return Ok(None),
            Some(Ok(_)) => return Err(Error::msg("Unexpected file data")),
            Some(Err(e)) => return Err(Error::msg(format!("Connection failed: {e}"))),
        }
    }
}

pub async fn expect_frame<S: AsyncRead + AsyncWrite + Unpin>(
    socket: &mut WebSocketStream<S>,
) -> Result<Frame> {
    next_frame(socket)
        .await?
        .ok_or_else(|| Error::msg("Connection closed during the transfer"))
}

fn mode_of(metadata: &std::fs::Metadata) -> Option<u32> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        Some(metadata.permissions().mode() & 0o777)
    }
    #[cfg(not(unix))]
    {
        let _ = metadata;
        None
    }
}

async fn apply_mode(path: &Path, mode: Option<u32>) -> Result<()> {
    #[cfg(unix)]
    if let Some(mode) = mode {
        use std::os::unix::fs::PermissionsExt;
        tokio::fs::set_permissions(path, std::fs::Permissions::from_mode(mode & 0o777)).await?;
    }
    #[cfg(not(unix))]
    let _ = (path, mode);
    Ok(())
}

/// `rel` joined to `root`, refusing anything that could leave `root`.
fn inside(root: &Path, rel: &str) -> Result<PathBuf> {
    let rel = Path::new(rel);
    if rel
        .components()
        .any(|component| !matches!(component, Component::Normal(_)))
    {
        return Err(Error::msg("Refusing an unsafe path in the transfer"));
    }
    // `join("")` would add a trailing slash, which a file root cannot have.
    Ok(if rel.as_os_str().is_empty() {
        root.to_path_buf()
    } else {
        root.join(rel)
    })
}

fn rel_string(path: &Path) -> Result<String> {
    path.components()
        .map(|component| match component {
            Component::Normal(part) => part
                .to_str()
                .map(str::to_owned)
                .ok_or_else(|| Error::msg(format!("{} is not valid UTF-8", path.display()))),
            _ => Err(Error::msg("Unexpected path component")),
        })
        .collect::<Result<Vec<_>>>()
        .map(|parts| parts.join("/"))
}

/// Sends `root` (a file, or with `recursive` a directory tree) as entries.
pub async fn send_tree<S: AsyncRead + AsyncWrite + Unpin>(
    socket: &mut WebSocketStream<S>,
    root: &Path,
    progress: &mut OnProgress<'_>,
) -> Result<Totals> {
    let mut totals = Totals::default();
    let mut pending = vec![PathBuf::new()];
    while let Some(rel) = pending.pop() {
        let path = if rel.as_os_str().is_empty() {
            root.to_path_buf()
        } else {
            root.join(&rel)
        };
        // The root may be a symlink; inside a tree, directory links are skipped
        // so a link cycle cannot make the copy endless.
        let follow = rel.as_os_str().is_empty()
            || !tokio::fs::symlink_metadata(&path)
                .await?
                .file_type()
                .is_symlink();
        let metadata = tokio::fs::metadata(&path).await?;
        let rel_text = rel_string(&rel)?;
        if metadata.is_dir() {
            if !follow {
                totals.skipped += 1;
                continue;
            }
            send_frame(
                socket,
                &Frame::Dir {
                    path: rel_text,
                    mode: mode_of(&metadata),
                },
            )
            .await?;
            let mut children = Vec::new();
            let mut entries = tokio::fs::read_dir(&path).await?;
            while let Some(entry) = entries.next_entry().await? {
                children.push(rel.join(entry.file_name()));
            }
            // Popped from the end: reverse so files go in name order.
            children.sort();
            children.reverse();
            pending.extend(children);
        } else if metadata.is_file() {
            let size = metadata.len();
            send_frame(
                socket,
                &Frame::File {
                    path: rel_text.clone(),
                    size,
                    mode: mode_of(&metadata),
                },
            )
            .await?;
            progress(Progress::File {
                path: &rel_text,
                size,
            });
            let mut file = tokio::fs::File::open(&path).await?;
            let mut left = size;
            let mut buffer = vec![0; CHUNK];
            while left > 0 {
                let want = left.min(CHUNK as u64) as usize;
                let read = file.read(&mut buffer[..want]).await?;
                if read == 0 {
                    return Err(Error::msg(format!(
                        "{} changed while it was being copied",
                        path.display()
                    )));
                }
                socket
                    .send(Message::Binary(buffer[..read].to_vec().into()))
                    .await
                    .map_err(|e| Error::msg(format!("Connection failed: {e}")))?;
                left -= read as u64;
                progress(Progress::Bytes(read as u64));
            }
            totals.files += 1;
            totals.bytes += size;
            progress(Progress::Done {
                path: &rel_text,
                size,
            });
        } else {
            totals.skipped += 1;
        }
    }
    send_frame(socket, &Frame::Done).await?;
    Ok(totals)
}

/// Receives entries into `root` until `done`. Files are written beside their
/// destination and renamed into place, so a failed copy never leaves a
/// half-written file where the old one was.
pub async fn receive_tree<S: AsyncRead + AsyncWrite + Unpin>(
    socket: &mut WebSocketStream<S>,
    root: &Path,
    progress: &mut OnProgress<'_>,
) -> Result<Totals> {
    let mut totals = Totals::default();
    loop {
        match expect_frame(socket).await? {
            Frame::Done => return Ok(totals),
            Frame::Dir { path, mode } => {
                let target = inside(root, &path)?;
                match tokio::fs::metadata(&target).await {
                    Ok(existing) if existing.is_dir() => {}
                    Ok(_) => {
                        return Err(Error::msg(format!(
                            "{} exists and is not a directory",
                            target.display()
                        )))
                    }
                    Err(_) => {
                        tokio::fs::create_dir(&target).await.map_err(|e| {
                            Error::msg(format!("Cannot create {}: {e}", target.display()))
                        })?;
                        apply_mode(&target, mode).await?;
                    }
                }
            }
            Frame::File { path, size, mode } => {
                let target = inside(root, &path)?;
                if tokio::fs::metadata(&target)
                    .await
                    .is_ok_and(|existing| existing.is_dir())
                {
                    return Err(Error::msg(format!("{} is a directory", target.display())));
                }
                let name = target
                    .file_name()
                    .ok_or_else(|| Error::msg("Invalid destination file name"))?;
                let temporary = target.with_file_name(format!(
                    ".{}.{}.amarcode-part",
                    name.to_string_lossy(),
                    uuid::Uuid::new_v4().simple()
                ));
                progress(Progress::File { path: &path, size });
                let result = async {
                    let mut file = tokio::fs::File::create(&temporary).await.map_err(|e| {
                        Error::msg(format!("Cannot write {}: {e}", target.display()))
                    })?;
                    let mut left = size;
                    while left > 0 {
                        match socket.next().await {
                            Some(Ok(Message::Binary(bytes))) => {
                                if bytes.len() as u64 > left {
                                    return Err(Error::msg("More file data than announced"));
                                }
                                file.write_all(&bytes).await?;
                                left -= bytes.len() as u64;
                                progress(Progress::Bytes(bytes.len() as u64));
                            }
                            Some(Ok(Message::Text(text))) => {
                                return Err(match serde_json::from_str(&text) {
                                    Ok(Frame::Error { message }) => Error::msg(message),
                                    _ => Error::msg("File data ended early"),
                                });
                            }
                            Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                            Some(Err(e)) => {
                                return Err(Error::msg(format!("Connection failed: {e}")))
                            }
                            _ => return Err(Error::msg("Connection closed during the transfer")),
                        }
                    }
                    file.sync_all().await?;
                    drop(file);
                    apply_mode(&temporary, mode).await?;
                    #[cfg(windows)]
                    if tokio::fs::metadata(&target).await.is_ok() {
                        tokio::fs::remove_file(&target).await?;
                    }
                    tokio::fs::rename(&temporary, &target).await?;
                    Ok(())
                }
                .await;
                if result.is_err() {
                    let _ = tokio::fs::remove_file(&temporary).await;
                }
                result?;
                totals.files += 1;
                totals.bytes += size;
                progress(Progress::Done { path: &path, size });
            }
            _ => return Err(Error::msg("Unexpected file transfer message")),
        }
    }
}

/// Bytes a copy of `root` will send, skipping what `send_tree` skips.
pub async fn tree_size(root: &Path) -> Result<u64> {
    let mut total = 0;
    let mut pending = vec![root.to_path_buf()];
    while let Some(path) = pending.pop() {
        let metadata = tokio::fs::metadata(&path).await?;
        if metadata.is_dir() {
            if path != root
                && tokio::fs::symlink_metadata(&path)
                    .await?
                    .file_type()
                    .is_symlink()
            {
                continue;
            }
            let mut entries = tokio::fs::read_dir(&path).await?;
            while let Some(entry) = entries.next_entry().await? {
                pending.push(entry.path());
            }
        } else if metadata.is_file() {
            total += metadata.len();
        }
    }
    Ok(total)
}

/// Home for remote scp paths. Prefer non-empty `HOME` (then `USERPROFILE`) so
/// redirected environments work consistently across Unix and Windows, since
/// `dirs::home_dir` ignores `HOME` on Windows.
fn home_dir() -> Result<PathBuf> {
    home_dir_from(
        std::env::var_os("HOME"),
        std::env::var_os("USERPROFILE"),
        dirs::home_dir,
    )
}

fn home_dir_from(
    home: Option<std::ffi::OsString>,
    userprofile: Option<std::ffi::OsString>,
    fallback: impl FnOnce() -> Option<PathBuf>,
) -> Result<PathBuf> {
    home.filter(|value| !value.is_empty())
        .or_else(|| userprofile.filter(|value| !value.is_empty()))
        .map(PathBuf::from)
        .or_else(fallback)
        .ok_or_else(|| Error::msg("Home directory is unavailable"))
}

/// The remote side's view of a path: `~` and relative paths start at home.
pub fn remote_path(path: &str) -> Result<PathBuf> {
    remote_path_in(path, home_dir)
}

fn remote_path_in(path: &str, home: impl FnOnce() -> Result<PathBuf>) -> Result<PathBuf> {
    Ok(match path {
        "" | "~" => home()?,
        _ if path.starts_with("~/") || path.starts_with("~\\") => home()?.join(&path[2..]),
        _ if Path::new(path).is_absolute() => PathBuf::from(path),
        _ => home()?.join(path),
    })
}

/// Where a copy of `name` lands for `target`, as `cp` and `scp` decide it: inside
/// `target` if that is an existing directory, otherwise at `target` itself.
pub async fn destination(target: &Path, name: &str, kind: Kind, into: bool) -> Result<PathBuf> {
    let root = match tokio::fs::metadata(target).await {
        Ok(existing) if existing.is_dir() => inside(target, name)?,
        _ if into => {
            return Err(Error::msg(format!(
                "{} is not a directory",
                target.display()
            )))
        }
        _ => target.to_path_buf(),
    };
    let parent = root
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    if !tokio::fs::metadata(parent)
        .await
        .is_ok_and(|parent| parent.is_dir())
    {
        return Err(Error::msg(format!(
            "{}: no such directory",
            parent.display()
        )));
    }
    match (kind, tokio::fs::metadata(&root).await) {
        (Kind::File, Ok(existing)) if existing.is_dir() => {
            Err(Error::msg(format!("{} is a directory", root.display())))
        }
        (Kind::Dir, Ok(existing)) if !existing.is_dir() => Err(Error::msg(format!(
            "{} exists and is not a directory",
            root.display()
        ))),
        _ => Ok(root),
    }
}

/// The source's name for its copy; a trailing `/` or `.` still names the folder.
pub fn source_name(path: &Path) -> Result<String> {
    let resolved;
    let path = if path.file_name().is_none() {
        resolved = std::path::absolute(path)?;
        resolved.as_path()
    } else {
        path
    };
    path.file_name()
        .and_then(|name| name.to_str())
        .map(str::to_owned)
        .ok_or_else(|| Error::msg(format!("{} has no file name", path.display())))
}

/// Serves one `/files` connection on the daemon.
pub async fn serve<S: AsyncRead + AsyncWrite + Unpin>(
    socket: &mut WebSocketStream<S>,
) -> Result<()> {
    let mut none = |_: Progress<'_>| {};
    while let Some(frame) = next_frame(socket).await? {
        match frame {
            Frame::Put {
                target,
                name,
                kind,
                into,
            } => {
                // A bare name only: the client cannot choose a parent this way.
                if name.is_empty() || Path::new(&name).components().count() != 1 {
                    return Err(Error::msg("Invalid file name"));
                }
                let root = destination(&remote_path(&target)?, &name, kind, into).await?;
                send_frame(
                    socket,
                    &Frame::Ready {
                        path: root.display().to_string(),
                    },
                )
                .await?;
                receive_tree(socket, &root, &mut none).await?;
                send_frame(socket, &Frame::Ok).await?;
            }
            Frame::Get { path, recursive } => {
                let root = remote_path(&path)?;
                let metadata = tokio::fs::metadata(&root)
                    .await
                    .map_err(|e| Error::msg(format!("{}: {e}", root.display())))?;
                let kind = if metadata.is_dir() {
                    if !recursive {
                        return Err(Error::msg(format!(
                            "{} is a directory (use -r)",
                            root.display()
                        )));
                    }
                    Kind::Dir
                } else {
                    Kind::File
                };
                send_frame(
                    socket,
                    &Frame::Source {
                        kind,
                        name: source_name(&root)?,
                        total: Some(tree_size(&root).await?),
                    },
                )
                .await?;
                send_tree(socket, &root, &mut none).await?;
            }
            _ => return Err(Error::msg("Unexpected file transfer request")),
        }
    }
    Ok(())
}

/// A path as given to `amarcoded scp`: `:path` is on the daemon.
fn remote_spec(spec: &str) -> Option<&str> {
    spec.strip_prefix(':')
}

fn human(bytes: u64) -> String {
    let units = ["B", "KB", "MB", "GB", "TB"];
    let mut value = bytes as f64;
    let mut unit = 0;
    while value >= 1024.0 && unit < units.len() - 1 {
        value /= 1024.0;
        unit += 1;
    }
    if unit == 0 {
        format!("{bytes} B")
    } else {
        format!("{value:.1} {}", units[unit])
    }
}

/// `amarcoded scp [-r] SOURCE... TARGET`: copies files to or from the daemon
/// over the same authenticated (and, if configured, end-to-end encrypted)
/// connection as `amarcoded ssh`, reusing its last session.
pub async fn scp(
    mut paths: Vec<String>,
    recursive: bool,
    quiet: bool,
    url: Option<String>,
    token_file: Option<PathBuf>,
) -> Result<()> {
    let target = paths
        .pop()
        .filter(|_| !paths.is_empty())
        .ok_or_else(|| Error::msg("Give at least one source and a target"))?;
    let upload = remote_spec(&target).is_some();
    if paths
        .iter()
        .any(|path| remote_spec(path).is_some() == upload)
    {
        return Err(Error::msg(if upload {
            "Copy local files to the daemon (`amarcoded scp FILE :DIR`); sources cannot also be remote"
        } else {
            "Mark the daemon side with a leading colon, e.g. `amarcoded scp FILE :DIR` or `amarcoded scp :FILE .`"
        }));
    }
    let into = paths.len() > 1;
    // Check local sources before connecting, so a typo costs no round trip.
    if upload {
        for path in &paths {
            let metadata =
                std::fs::metadata(path).map_err(|e| Error::msg(format!("{path}: {e}")))?;
            if metadata.is_dir() && !recursive {
                return Err(Error::msg(format!("{path} is a directory (use -r)")));
            }
        }
    }
    let mut socket = crate::shell::open_session(url, token_file, false, "/files").await?;
    let started = std::time::Instant::now();
    let mut total = Totals::default();
    for source in &paths {
        let totals = if upload {
            let local = Path::new(source);
            let kind = if std::fs::metadata(local)?.is_dir() {
                Kind::Dir
            } else {
                Kind::File
            };
            let name = source_name(local)?;
            let size = tree_size(local).await?;
            send_frame(
                &mut socket,
                &Frame::Put {
                    target: remote_spec(&target).unwrap_or_default().to_owned(),
                    name: name.clone(),
                    kind,
                    into,
                },
            )
            .await?;
            let Frame::Ready { path } = expect_frame(&mut socket).await? else {
                return Err(Error::msg("Unexpected reply from the daemon"));
            };
            let mut meter = Meter::new(&name, &path, Some(size), quiet);
            let totals = send_tree(&mut socket, local, &mut |event| meter.update(event)).await;
            meter.finish(totals.as_ref().ok());
            let totals = totals?;
            let Frame::Ok = expect_frame(&mut socket).await? else {
                return Err(Error::msg("Unexpected reply from the daemon"));
            };
            totals
        } else {
            let remote = remote_spec(source).unwrap_or_default();
            send_frame(
                &mut socket,
                &Frame::Get {
                    path: remote.to_owned(),
                    recursive,
                },
            )
            .await?;
            let Frame::Source { kind, name, total } = expect_frame(&mut socket).await? else {
                return Err(Error::msg("Unexpected reply from the daemon"));
            };
            let root = destination(Path::new(&target), &name, kind, into).await?;
            let mut meter = Meter::new(&name, &root.display().to_string(), total, quiet);
            let totals = receive_tree(&mut socket, &root, &mut |event| meter.update(event)).await;
            meter.finish(totals.as_ref().ok());
            totals?
        };
        total.files += totals.files;
        total.bytes += totals.bytes;
        total.skipped += totals.skipped;
    }
    let _ = socket.close(None).await;
    if !quiet {
        let seconds = started.elapsed().as_secs_f64().max(0.001);
        eprintln!(
            "Copied {} file{} ({}) in {:.1}s, {}/s",
            total.files,
            if total.files == 1 { "" } else { "s" },
            human(total.bytes),
            seconds,
            human((total.bytes as f64 / seconds) as u64)
        );
        if total.skipped > 0 {
            eprintln!(
                "Skipped {} directory link{} or special file{}",
                total.skipped,
                if total.skipped == 1 { "" } else { "s" },
                if total.skipped == 1 { "" } else { "s" }
            );
        }
    }
    Ok(())
}

/// Live progress for one source: a byte bar on a terminal (current file as
/// its message), plain per-file lines otherwise, and a summary line when done.
struct Meter {
    bar: indicatif::ProgressBar,
    known: bool,
    destination: String,
    quiet: bool,
    plain: bool,
}

impl Meter {
    fn new(name: &str, destination: &str, total: Option<u64>, quiet: bool) -> Self {
        let plain = !crate::cli_ui::interactive();
        let bar = if quiet || plain {
            indicatif::ProgressBar::hidden()
        } else {
            crate::cli_ui::transfer_bar(total.unwrap_or(0), name)
        };
        Self {
            bar,
            known: total.is_some(),
            destination: destination.to_owned(),
            quiet,
            plain,
        }
    }

    fn update(&mut self, event: Progress<'_>) {
        match event {
            Progress::File { path, size } => {
                // Without a total from an older daemon, grow it file by file.
                if !self.known {
                    self.bar.inc_length(size);
                }
                // A single file is already named by the bar's prefix.
                if !path.is_empty() {
                    self.bar.set_message(path.to_owned());
                }
            }
            Progress::Bytes(bytes) => self.bar.inc(bytes),
            Progress::Done { path, size } => {
                if self.plain && !self.quiet {
                    eprintln!("{}  {}", labelled(&self.destination, path), human(size));
                }
            }
        }
    }

    fn finish(&self, totals: Option<&Totals>) {
        self.bar.finish_and_clear();
        if let (Some(totals), false, false) = (totals, self.quiet, self.plain) {
            eprintln!(
                "{}  {}{}",
                self.destination,
                human(totals.bytes),
                if totals.files == 1 {
                    String::new()
                } else {
                    format!(" in {} files", totals.files)
                }
            );
        }
    }
}

fn labelled(root: &str, rel: &str) -> String {
    if rel.is_empty() {
        root.to_owned()
    } else {
        format!("{}/{rel}", root.trim_end_matches('/'))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn entry_paths_cannot_leave_the_destination() {
        let root = Path::new("/dest");
        assert_eq!(inside(root, "a/b").unwrap(), Path::new("/dest/a/b"));
        assert_eq!(inside(root, "").unwrap(), Path::new("/dest"));
        for bad in ["../x", "a/../../x", "/etc/passwd", "./a"] {
            assert!(inside(root, bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn relative_remote_paths_prefer_home_then_userprofile() {
        let home = PathBuf::from("/redirected/home");
        let profile = PathBuf::from("/windows/profile");
        let fallback = PathBuf::from("/dirs/fallback");

        assert_eq!(
            home_dir_from(
                Some(home.clone().into_os_string()),
                Some(profile.clone().into_os_string()),
                || Some(fallback.clone()),
            )
            .unwrap(),
            home
        );
        assert_eq!(
            home_dir_from(
                Some(std::ffi::OsString::new()),
                Some(profile.clone().into_os_string()),
                || Some(fallback.clone()),
            )
            .unwrap(),
            profile
        );
        assert_eq!(
            home_dir_from(None, None, || Some(fallback.clone())).unwrap(),
            fallback
        );

        assert_eq!(remote_path_in("", || Ok(home.clone())).unwrap(), home);
        assert_eq!(remote_path_in("~", || Ok(home.clone())).unwrap(), home);
        assert_eq!(
            remote_path_in("project", || Ok(home.clone())).unwrap(),
            home.join("project")
        );
        assert_eq!(
            remote_path_in("~/notes.txt", || Ok(home.clone())).unwrap(),
            home.join("notes.txt")
        );
        assert_eq!(
            remote_path_in("~\\notes.txt", || Ok(home.clone())).unwrap(),
            home.join("notes.txt")
        );
    }

    #[tokio::test]
    async fn destination_follows_cp_rules() {
        let dir = tempfile::tempdir().unwrap();
        let existing = dir.path().join("existing");
        std::fs::create_dir(&existing).unwrap();
        // Into an existing directory; otherwise to the named path.
        assert_eq!(
            destination(&existing, "a.txt", Kind::File, false)
                .await
                .unwrap(),
            existing.join("a.txt")
        );
        let renamed = dir.path().join("b.txt");
        assert_eq!(
            destination(&renamed, "a.txt", Kind::File, false)
                .await
                .unwrap(),
            renamed
        );
        assert!(
            destination(&dir.path().join("missing/x"), "a", Kind::File, false)
                .await
                .is_err()
        );
        std::fs::write(&renamed, "x").unwrap();
        assert!(destination(&renamed, "d", Kind::Dir, false).await.is_err());
        // Several sources need an existing directory to go into.
        assert!(destination(&dir.path().join("new"), "a", Kind::File, true)
            .await
            .is_err());
    }

    #[tokio::test]
    async fn copies_a_tree_through_a_socket() {
        use tokio_tungstenite::tungstenite::protocol::Role;
        let source = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(source.path().join("tree/sub")).unwrap();
        std::fs::write(source.path().join("tree/a.txt"), "alpha").unwrap();
        let big: Vec<u8> = (0..(CHUNK * 3 + 7)).map(|i| i as u8).collect();
        std::fs::write(source.path().join("tree/sub/big.bin"), &big).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let script = source.path().join("tree/run.sh");
            std::fs::write(&script, "#!/bin/sh\n").unwrap();
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
            std::os::unix::fs::symlink(source.path().join("tree"), source.path().join("tree/loop"))
                .unwrap();
        }
        let target = tempfile::tempdir().unwrap();
        let (a, b) = tokio::io::duplex(256 * 1024);
        let mut sender = WebSocketStream::from_raw_socket(a, Role::Client, None).await;
        let mut receiver = WebSocketStream::from_raw_socket(b, Role::Server, None).await;
        let root = source.path().join("tree");
        let dest = target.path().join("copy");
        let mut events = Vec::new();
        let mut on_sent = |_: Progress<'_>| {};
        let mut on_received = |event: Progress<'_>| {
            if let Progress::Bytes(bytes) = event {
                events.push(bytes)
            }
        };
        let (sent, received) = tokio::join!(
            send_tree(&mut sender, &root, &mut on_sent),
            receive_tree(&mut receiver, &dest, &mut on_received)
        );
        let (sent, received) = (sent.unwrap(), received.unwrap());
        assert_eq!(events.iter().sum::<u64>(), received.bytes);
        assert_eq!(tree_size(&root).await.unwrap(), sent.bytes);
        assert_eq!(sent.files, received.files);
        assert_eq!(sent.bytes, received.bytes);
        assert_eq!(std::fs::read(dest.join("a.txt")).unwrap(), b"alpha");
        assert_eq!(std::fs::read(dest.join("sub/big.bin")).unwrap(), big);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dest.join("run.sh"))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o755);
            assert_eq!(sent.skipped, 1, "the directory symlink is not followed");
            assert!(!dest.join("loop").exists());
        }
        // No partial files are left behind.
        let leftovers = walk(&dest)
            .into_iter()
            .filter(|path| path.to_string_lossy().ends_with(".amarcode-part"))
            .count();
        assert_eq!(leftovers, 0);
    }

    #[tokio::test]
    async fn a_peer_cannot_write_outside_the_destination() {
        use tokio_tungstenite::tungstenite::protocol::Role;
        let target = tempfile::tempdir().unwrap();
        let (a, b) = tokio::io::duplex(64 * 1024);
        let mut peer = WebSocketStream::from_raw_socket(a, Role::Client, None).await;
        let mut receiver = WebSocketStream::from_raw_socket(b, Role::Server, None).await;
        let dest = target.path().join("copy");
        std::fs::create_dir(&dest).unwrap();
        send_frame(
            &mut peer,
            &Frame::File {
                path: "../escaped".into(),
                size: 1,
                mode: None,
            },
        )
        .await
        .unwrap();
        assert!(receive_tree(&mut receiver, &dest, &mut |_| {})
            .await
            .is_err());
        assert!(!target.path().join("escaped").exists());
    }

    fn walk(dir: &Path) -> Vec<PathBuf> {
        let mut out = Vec::new();
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                out.extend(walk(&path));
            }
            out.push(path);
        }
        out
    }
}
