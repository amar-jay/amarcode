//! Terminal client for an already-running authenticated remote daemon.
use crate::{Error, Result};
use futures_util::{SinkExt, StreamExt};
use std::{
    io::{IsTerminal, Read, Write},
    path::PathBuf,
};
use tokio_tungstenite::tungstenite::Message;

fn terminal_url(value: &str) -> Result<String> {
    let value = value.trim();
    let mut url =
        reqwest::Url::parse(value).map_err(|_| Error::msg("Enter a valid wss:// daemon URL"))?;
    let loopback = matches!(
        url.host_str(),
        Some("localhost" | "127.0.0.1" | "[::1]" | "::1")
    );
    if !(url.scheme() == "wss" || url.scheme() == "ws" && loopback)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !matches!(url.path(), "" | "/" | "/rpc" | "/terminal" | "/files")
    {
        return Err(Error::msg("Use wss:// for remote access (ws:// is allowed only on loopback), without credentials or query parameters"));
    }
    url.set_path("/terminal");
    Ok(url.into())
}
/// The daemon URL for another authenticated route (`/terminal` or `/files`).
fn route_url(terminal_url: &str, route: &str) -> Result<String> {
    let mut url =
        reqwest::Url::parse(terminal_url).map_err(|_| Error::msg("Invalid daemon URL"))?;
    url.set_path(route);
    Ok(url.into())
}

/// Connects to `route` on a daemon, shared by `amarcoded ssh` and `scp`.
///
/// Without a URL it uses the last session: `ask` confirms it first (ssh);
/// otherwise it says which daemon it is using (scp). A saved token is reused
/// for the same daemon, re-asked once if rejected, and a successful connection
/// becomes the new last session.
pub(crate) async fn open_session(
    url: Option<String>,
    token_file: Option<PathBuf>,
    ask: bool,
    route: &str,
) -> Result<
    tokio_tungstenite::WebSocketStream<impl tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>,
> {
    let session_file = last_session_path();
    let saved = session_file.as_deref().and_then(read_last_session);
    let (url, saved_token) = match url {
        // An explicit URL reuses the saved token only if it is the same daemon.
        Some(url) => {
            let url = terminal_url(&url)?;
            let token = saved.filter(|s| s.url == url).map(|s| s.token);
            (url, token)
        }
        None => match saved {
            Some(last) if !ask => {
                eprintln!("Using {} (last session)", last.url);
                (last.url, Some(last.token))
            }
            Some(last) if confirm(&format!("Reconnect to {}? [Y/n] ", last.url))? => {
                (last.url, Some(last.token))
            }
            _ => {
                eprint!("Remote daemon URL: ");
                std::io::stderr().flush()?;
                let mut line = String::new();
                std::io::stdin().read_line(&mut line)?;
                (terminal_url(&line)?, None)
            }
        },
    };
    let token_file = token_file.or_else(|| {
        if saved_token.is_some() {
            None
        } else {
            std::env::var_os("AMARCODE_WS_TOKEN_FILE").map(PathBuf::from)
        }
    });
    let reused = token_file.is_none() && saved_token.is_some();
    let mut token = match (token_file, saved_token) {
        (Some(path), _) => crate::rpc::websocket::load_token(&path)?,
        (None, Some(token)) => token,
        (None, None) => prompt_token()?,
    };
    validate_token(&token)?;
    let target = route_url(&url, route)?;
    let socket = match open_terminal(&target, &token).await {
        Ok(socket) => socket,
        // The saved token may have been rotated: ask once for the current one.
        Err(error) if reused => {
            eprintln!("Could not connect with the saved token ({error}).");
            token = prompt_token()?;
            validate_token(&token)?;
            open_terminal(&target, &token).await?
        }
        Err(error) => return Err(error),
    };
    if let Some(path) = &session_file {
        let last = LastSession {
            url: url.clone(),
            token: token.clone(),
        };
        if let Err(error) = write_last_session(path, &last) {
            eprintln!("Could not remember this session: {error}");
        }
    }
    Ok(socket)
}

struct RawMode;
impl Drop for RawMode {
    fn drop(&mut self) {
        let _ = crossterm::terminal::disable_raw_mode();
    }
}

/// `x11`: None detects the local display; Some forces forwarding on or off.
pub async fn connect(
    url: Option<String>,
    token_file: Option<PathBuf>,
    x11: Option<bool>,
) -> Result<i32> {
    if !std::io::stdin().is_terminal() || !std::io::stdout().is_terminal() {
        return Err(Error::msg("amarcoded ssh requires an interactive terminal"));
    }
    let local_display = match x11 {
        Some(false) => None,
        Some(true) => Some(crate::x11::LocalDisplay::from_environment().await?),
        None if std::env::var_os("DISPLAY").is_none_or(|display| display.is_empty()) => None,
        None => match crate::x11::LocalDisplay::from_environment().await {
            Ok(display) => Some(display),
            Err(error) => {
                eprintln!("X11 forwarding unavailable: {error}. Continuing without it.");
                None
            }
        },
    };
    let mut forwarding = crate::x11::Mux::new();
    let mut socket = open_session(url, token_file, true, "/terminal").await?;
    let mut dimensions = crossterm::terminal::size()?;
    let mut open = serde_json::json!({"type":"open","cols":dimensions.0,"rows":dimensions.1});
    if let Some(local) = &local_display {
        open["x11"] = serde_json::to_value(local.request())?;
    }
    send(&mut socket, Message::Text(open.to_string().into())).await?;
    if local_display.is_some() {
        negotiate_x11(&mut socket).await?;
    }
    let shutdown = shutdown_signal()?;
    tokio::pin!(shutdown);
    crossterm::terminal::enable_raw_mode()?;
    let _raw = RawMode;
    let (tx, mut input) = tokio::sync::mpsc::channel(16);
    std::thread::spawn(move || {
        let mut stdin = std::io::stdin().lock();
        let mut bytes = [0; 4096];
        loop {
            match stdin.read(&mut bytes) {
                Ok(0) | Err(_) => break,
                Ok(count) => {
                    if tx.blocking_send(bytes[..count].to_vec()).is_err() {
                        break;
                    }
                }
            }
        }
    });
    let mut terminal_credits = crate::x11::TERMINAL_WINDOW;
    let mut resize = tokio::time::interval(std::time::Duration::from_millis(200));
    loop {
        tokio::select! {
            frame = forwarding.next(), if local_display.is_some() => {
                if let Some(frame) = frame {
                    send(&mut socket, Message::Text(serde_json::to_string(&frame)?.into())).await?;
                }
            }
            code = &mut shutdown => {
                let _ = send(&mut socket, Message::Close(None)).await;
                return Ok(code);
            }
            bytes = input.recv(), if local_display.is_none() || terminal_credits > 0 => match bytes {
                Some(bytes) => {
                    if local_display.is_some() { terminal_credits -= 1; }
                    send(&mut socket, Message::Binary(bytes.into())).await?;
                },
                None => { let _ = send(&mut socket, Message::Close(None)).await; return Ok(0); }
            },
            frame = socket.next() => match frame {
                Some(Ok(Message::Binary(bytes))) => {
                    let mut stdout = std::io::stdout().lock();
                    stdout.write_all(&bytes)?;
                    stdout.flush()?;
                }
                Some(Ok(Message::Text(text))) => {
                    let value: serde_json::Value = serde_json::from_str(&text)?;
                    if value["type"] == "terminal_ack" {
                        if local_display.is_none() || terminal_credits >= crate::x11::TERMINAL_WINDOW {
                            return Err(Error::msg("Unexpected terminal acknowledgement"));
                        }
                        terminal_credits += 1;
                        continue;
                    }
                    if value["type"].as_str().is_some_and(|kind| kind.starts_with("x11_")) {
                        let frame: crate::x11::Frame = serde_json::from_value(value)?;
                        let local = local_display.as_ref()
                            .ok_or_else(|| Error::msg("Remote requested X11 forwarding without permission"))?;
                        match frame {
                            crate::x11::Frame::Open { id } => forwarding.open_local(id, local.clone())?,
                            frame => forwarding.receive(frame)?,
                        }
                        continue;
                    }
                    if value["type"] == "error" {
                        return Err(Error::msg(value["message"].as_str().unwrap_or("Remote terminal failed")));
                    }
                    if value["type"] == "exit" {
                        let code = value["code"].as_i64().unwrap_or(1).clamp(0, 255) as i32;
                        let _ = send(&mut socket, Message::Close(None)).await;
                        return Ok(code);
                    }
                }
                Some(Ok(Message::Ping(bytes))) => send(&mut socket, Message::Pong(bytes)).await?,
                Some(Ok(Message::Pong(_))) => (),
                None | Some(Ok(Message::Close(_))) => return Err(Error::msg("Remote terminal disconnected")),
                Some(Err(e)) => return Err(Error::msg(e.to_string())),
                _ => (),
            },
            _ = resize.tick() => {
                let next = crossterm::terminal::size()?;
                if next != dimensions {
                    dimensions = next;
                    send(&mut socket, Message::Text(serde_json::json!({"type":"resize","cols":next.0,"rows":next.1}).to_string().into())).await?;
                }
            }
        }
    }
}

/// The last daemon `amarcoded ssh` connected to, kept in a private (0600) file
/// so the next run can reconnect with one keypress.
#[derive(serde::Serialize, serde::Deserialize, Debug, PartialEq)]
struct LastSession {
    url: String,
    token: String,
}

fn last_session_path() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("AMARCODE_SSH_SESSION_FILE") {
        return Some(PathBuf::from(path));
    }
    dirs::config_dir().map(|dir| dir.join("amarcode").join("ssh-session.json"))
}

/// Ignores the file unless it is private and still holds a valid session.
fn read_last_session(path: &std::path::Path) -> Option<LastSession> {
    crate::rpc::websocket::check_private_file(path).ok()?;
    let last: LastSession = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    (terminal_url(&last.url).ok()? == last.url && validate_token(&last.token).is_ok())
        .then_some(last)
}

fn write_last_session(path: &std::path::Path, last: &LastSession) -> Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| Error::msg("invalid session path"))?;
    std::fs::create_dir_all(parent)?;
    let temporary = path.with_extension(format!("{}.tmp", std::process::id()));
    let mut options = std::fs::OpenOptions::new();
    options.create(true).truncate(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temporary)?;
    file.write_all(&serde_json::to_vec_pretty(last)?)?;
    file.sync_all()?;
    drop(file);
    #[cfg(windows)]
    if path.exists() {
        std::fs::remove_file(path)?;
    }
    std::fs::rename(&temporary, path)?;
    Ok(())
}

fn confirm(question: &str) -> Result<bool> {
    eprint!("{question}");
    std::io::stderr().flush()?;
    let mut line = String::new();
    std::io::stdin().read_line(&mut line)?;
    Ok(matches!(
        line.trim().to_ascii_lowercase().as_str(),
        "" | "y" | "yes"
    ))
}

fn prompt_token() -> Result<String> {
    Ok(rpassword::prompt_password("Daemon access token: ")?
        .trim()
        .to_owned())
}

fn validate_token(token: &str) -> Result<()> {
    if !(32..=512).contains(&token.len())
        || !token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-._~".contains(&b))
    {
        return Err(Error::msg("Invalid daemon access token"));
    }
    Ok(())
}

async fn open_terminal(
    url: &str,
    token: &str,
) -> Result<
    tokio_tungstenite::WebSocketStream<impl tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>,
> {
    amarcode_transport::encrypted::connect(url, token, amarcode_protocol::MAX_RPC_MESSAGE_BYTES)
        .await
        .map_err(|e| Error::msg(format!("Cannot connect to the daemon: {e}")))
}

async fn negotiate_x11<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(
    socket: &mut tokio_tungstenite::WebSocketStream<S>,
) -> Result<()> {
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            match socket.next().await {
                Some(Ok(Message::Text(text))) => {
                    let value: serde_json::Value = serde_json::from_str(&text)?;
                    if value["type"] == "x11_ready" && value["version"] == 1 {
                        return Ok(());
                    }
                    return Err(Error::msg(value["message"].as_str().unwrap_or(
                        "Remote daemon does not support X11 forwarding; update it or reconnect with --no-x11",
                    )));
                }
                Some(Ok(Message::Ping(bytes))) => send(socket, Message::Pong(bytes)).await?,
                Some(Ok(Message::Pong(_))) => (),
                _ => {
                    return Err(Error::msg(
                        "Remote daemon does not support X11 forwarding; update it or reconnect with --no-x11",
                    ))
                }
            }
        }
    })
    .await
    .map_err(|_| Error::msg("X11 forwarding negotiation timed out; update the remote daemon"))??;
    Ok(())
}

fn shutdown_signal() -> Result<impl std::future::Future<Output = i32>> {
    #[cfg(unix)]
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    #[cfg(unix)]
    let mut hangup = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::hangup())?;
    Ok(async move {
        #[cfg(unix)]
        {
            tokio::select! {
                _ = terminate.recv() => 143,
                _ = hangup.recv() => 129,
                _ = tokio::signal::ctrl_c() => 130,
            }
        }
        #[cfg(not(unix))]
        {
            let _ = tokio::signal::ctrl_c().await;
            130
        }
    })
}

async fn send<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(
    socket: &mut tokio_tungstenite::WebSocketStream<S>,
    message: Message,
) -> Result<()> {
    tokio::time::timeout(std::time::Duration::from_secs(15), socket.send(message))
        .await
        .map_err(|_| Error::msg("Remote terminal write timed out"))?
        .map_err(|e| Error::msg(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::terminal_url;
    use super::{read_last_session, write_last_session, LastSession};

    #[test]
    fn remembers_the_last_session_in_a_private_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested/ssh-session.json");
        let last = LastSession {
            url: "wss://daemon.example/terminal".into(),
            token: "t".repeat(40),
        };
        write_last_session(&path, &last).unwrap();
        assert_eq!(read_last_session(&path), Some(last));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
            // A file others can read is not trusted (or used) as a credential.
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
            assert_eq!(read_last_session(&path), None);
        }
    }

    #[test]
    fn ignores_saved_sessions_that_are_not_valid() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ssh-session.json");
        for last in [
            LastSession {
                url: "wss://daemon.example/terminal".into(),
                token: "short".into(),
            },
            LastSession {
                url: "ws://remote.example/terminal".into(),
                token: "t".repeat(40),
            },
        ] {
            write_last_session(&path, &last).unwrap();
            assert_eq!(read_last_session(&path), None);
        }
        assert_eq!(read_last_session(&dir.path().join("missing.json")), None);
    }
    #[tokio::test]
    async fn x11_requires_explicit_support_instead_of_silently_opening_an_old_shell() {
        use futures_util::SinkExt;
        use tokio_tungstenite::{
            tungstenite::{protocol::Role, Message},
            WebSocketStream,
        };
        for supported in [false, true] {
            let (a, b) = tokio::io::duplex(4096);
            let mut client = WebSocketStream::from_raw_socket(a, Role::Client, None).await;
            let mut server = WebSocketStream::from_raw_socket(b, Role::Server, None).await;
            server
                .send(if supported {
                    Message::Text(
                        serde_json::json!({"type":"x11_ready","version":1})
                            .to_string()
                            .into(),
                    )
                } else {
                    Message::Binary(b"old shell prompt".to_vec().into())
                })
                .await
                .unwrap();
            let result = super::negotiate_x11(&mut client).await;
            assert_eq!(result.is_ok(), supported);
            if !supported {
                assert!(result.unwrap_err().to_string().contains("update"));
            }
        }
    }

    #[test]
    fn remote_terminal_requires_tls_and_never_accepts_url_credentials() {
        assert_eq!(
            terminal_url("wss://host.example/rpc").unwrap(),
            "wss://host.example/terminal"
        );
        assert!(terminal_url("ws://127.0.0.1:43721").is_ok());
        assert_eq!(
            terminal_url("wss://m-01234567-89ab-4cde-8fab-0123456789ab.example.com/rpc").unwrap(),
            "wss://m-01234567-89ab-4cde-8fab-0123456789ab.example.com/terminal"
        );
        for url in [
            "ws://host.example",
            "https://host.example",
            "wss://user:secret@host.example",
            "wss://host.example?token=secret",
            "wss://host.example/other",
        ] {
            assert!(terminal_url(url).is_err());
        }
    }
}
