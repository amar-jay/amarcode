//! Starts the bundled Amarbot voice peer on first use and relays WebRTC offers
//! to it. The desktop webview has no same-origin route to the peer, so the
//! offer travels through this command instead of the Vite development proxy.
//!
//! The peer binds an ephemeral loopback port, requires a per-launch token, and
//! exits when its stdin closes, so it cannot outlive the desktop process.

use std::{net::SocketAddr, path::PathBuf, process::Stdio, time::Duration};

use serde::Serialize;
use tauri::State;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpStream,
    process::{Child, ChildStdin, Command},
    sync::Mutex,
    time::timeout,
};

use crate::config::Config;

const STARTUP_TIMEOUT: Duration = Duration::from_secs(10);
// The peer gathers ICE candidates before it answers; its own write timeout is 15 s.
const OFFER_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_ANSWER_BYTES: u64 = 1 << 20;
const READY_PREFIX: &str = "AMARBOT_LISTENING ";

#[derive(Default)]
pub struct AmarbotPeer {
    running: Mutex<Option<Running>>,
}

struct Running {
    child: Child,
    // Held open for the peer's lifetime; dropping it tells the peer to exit.
    _stdin: ChildStdin,
    addr: SocketAddr,
    token: String,
}

/// Mirrors the peer's HTTP status so the client can explain the failure.
#[derive(Debug, Serialize)]
pub struct OfferError {
    status: Option<u16>,
    message: String,
}

impl OfferError {
    fn local(message: impl Into<String>) -> Self {
        Self {
            status: None,
            message: message.into(),
        }
    }
}

#[tauri::command]
pub async fn amarbot_offer(
    peer: State<'_, AmarbotPeer>,
    chat_id: String,
    agent_id: String,
    offer: serde_json::Value,
) -> Result<serde_json::Value, OfferError> {
    let (addr, token) = peer.ensure_running().await?;
    let body = serde_json::to_vec(&offer).map_err(|e| OfferError::local(e.to_string()))?;
    let path = format!(
        "/offer?chat_id={}&agent_id={}",
        encode_query(&chat_id),
        encode_query(&agent_id)
    );
    let (status, answer) = timeout(OFFER_TIMEOUT, post(addr, &token, &path, &body))
        .await
        .map_err(|_| OfferError::local("The Amarbot peer did not answer in time."))?
        .map_err(|e| OfferError::local(format!("Could not reach the Amarbot peer: {e}")))?;
    if status != 200 {
        return Err(OfferError {
            status: Some(status),
            message: String::from_utf8_lossy(&answer).trim().to_string(),
        });
    }
    serde_json::from_slice(&answer)
        .map_err(|e| OfferError::local(format!("The Amarbot peer sent an invalid answer: {e}")))
}

impl AmarbotPeer {
    async fn ensure_running(&self) -> Result<(SocketAddr, String), OfferError> {
        let mut running = self.running.lock().await;
        if let Some(current) = running.as_mut() {
            if matches!(current.child.try_wait(), Ok(None)) {
                return Ok((current.addr, current.token.clone()));
            }
        }
        // Drop any exited peer before starting a replacement.
        *running = None;
        let started = start().await?;
        let result = (started.addr, started.token.clone());
        *running = Some(started);
        Ok(result)
    }
}

async fn start() -> Result<Running, OfferError> {
    let executable = bundled_executable().map_err(OfferError::local)?;
    let token = random_token().map_err(OfferError::local)?;
    let mut command = Command::new(executable);
    command
        .env("AMARBOT_ADDR", "127.0.0.1:0")
        .env("AMARBOT_TOKEN", &token)
        .env("AMARBOT_EXIT_WITH_STDIN", "1")
        .env("AMARBOT_ALLOW_LOCAL_CHAT_SELECTION", "1")
        .env("AMARCODE_DAEMON_ADDR", &Config::get().daemon_addr)
        .env_remove("AMARBOT_CHAT_ID")
        .env_remove("AMARBOT_AGENT_ID")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    let mut child = command
        .spawn()
        .map_err(|e| OfferError::local(format!("Could not start the Amarbot peer: {e}")))?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| OfferError::local("Amarbot peer has no stdin"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| OfferError::local("Amarbot peer has no stdout"))?;
    let mut lines = BufReader::new(stdout).lines();
    let addr = timeout(STARTUP_TIMEOUT, async {
        while let Some(line) = lines.next_line().await? {
            if let Some(addr) = line.strip_prefix(READY_PREFIX) {
                return addr
                    .trim()
                    .parse::<SocketAddr>()
                    .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e));
            }
        }
        Err(std::io::Error::new(
            std::io::ErrorKind::UnexpectedEof,
            "the Amarbot peer exited during startup",
        ))
    })
    .await
    .map_err(|_| OfferError::local("The Amarbot peer did not start in time."))?
    .map_err(|e| OfferError::local(format!("Could not start the Amarbot peer: {e}")))?;
    if !addr.ip().is_loopback() {
        return Err(OfferError::local(
            "The Amarbot peer bound a non-loopback address.",
        ));
    }
    // Keep draining stdout so the peer never blocks on a full pipe.
    tauri::async_runtime::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });
    Ok(Running {
        child,
        _stdin: stdin,
        addr,
        token,
    })
}

/// Tauri places externalBin sidecars beside the desktop executable.
fn bundled_executable() -> Result<PathBuf, String> {
    let desktop = tauri::utils::platform::current_exe().map_err(|e| e.to_string())?;
    let path = desktop
        .parent()
        .ok_or("desktop executable has no parent directory")?
        .join(format!("amarbot{}", std::env::consts::EXE_SUFFIX));
    if !path.is_file() {
        return Err("The Amarbot voice peer is missing; reinstall Amarcode (developers: run bun scripts/prepare-desktop-daemon.ts --debug)".into());
    }
    Ok(path)
}

fn random_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| format!("Could not create an Amarbot token: {e}"))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn encode_query(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            encoded.push(byte as char);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

/// HTTP/1.0 keeps the response unchunked and closes the connection after it.
async fn post(
    addr: SocketAddr,
    token: &str,
    path: &str,
    body: &[u8],
) -> std::io::Result<(u16, Vec<u8>)> {
    let mut stream = TcpStream::connect(addr).await?;
    let head = format!(
        "POST {path} HTTP/1.0\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
        body.len()
    );
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(body).await?;
    let mut response = Vec::new();
    stream
        .take(MAX_ANSWER_BYTES)
        .read_to_end(&mut response)
        .await?;
    parse_response(&response)
}

fn parse_response(response: &[u8]) -> std::io::Result<(u16, Vec<u8>)> {
    let invalid =
        |message: &str| std::io::Error::new(std::io::ErrorKind::InvalidData, message.to_string());
    let split = response
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .ok_or_else(|| invalid("incomplete HTTP response"))?;
    let head =
        std::str::from_utf8(&response[..split]).map_err(|_| invalid("non-UTF-8 HTTP header"))?;
    let status = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| invalid("missing HTTP status"))?;
    Ok((status, response[split + 4..].to_vec()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_query_values() {
        assert_eq!(encode_query("chat-1_a.b~"), "chat-1_a.b~");
        assert_eq!(encode_query("a b&c=d/é"), "a%20b%26c%3Dd%2F%C3%A9");
    }

    #[test]
    fn parses_peer_responses() {
        let (status, body) = parse_response(
            b"HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n\r\n{\"type\":\"answer\"}",
        )
        .unwrap();
        assert_eq!(status, 200);
        assert_eq!(body, b"{\"type\":\"answer\"}");
        let (status, body) = parse_response(b"HTTP/1.0 409 Conflict\r\n\r\nwrong chat\n").unwrap();
        assert_eq!(status, 409);
        assert_eq!(body, b"wrong chat\n");
        assert!(parse_response(b"HTTP/1.0 200 OK\r\n").is_err());
        assert!(parse_response(b"garbage\r\n\r\n").is_err());
    }

    #[test]
    fn tokens_are_random_hex() {
        let first = random_token().unwrap();
        assert_eq!(first.len(), 64);
        assert!(first.bytes().all(|byte| byte.is_ascii_hexdigit()));
        assert_ne!(first, random_token().unwrap());
    }
}
