//! Starts the bundled Amarbot voice peer on first use and relays WebRTC offers
//! to it. The desktop webview has no same-origin route to the peer, so the
//! offer travels through this command instead of the Vite development proxy.
//!
//! The peer binds an ephemeral loopback port, requires a per-launch token, and
//! exits when its stdin closes, so it cannot outlive the desktop process.

use std::{collections::HashMap, net::SocketAddr, path::PathBuf, process::Stdio, time::Duration};

use serde::Serialize;
use tauri::{
    http::HeaderMap,
    ipc::{Channel, InvokeBody, JavaScriptChannelId, Request},
    State, Webview,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpStream,
    process::{Child, ChildStdin, Command},
    sync::{oneshot, Mutex},
    time::timeout,
};

use crate::config::Config;

const STARTUP_TIMEOUT: Duration = Duration::from_secs(10);
// The peer gathers ICE candidates before it answers; its own write timeout is 15 s.
const OFFER_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_ANSWER_BYTES: u64 = 1 << 20;
const READY_PREFIX: &str = "AMARBOT_LISTENING ";
/// A two-minute turn of 16 kHz mono WAV is about 3.8 MiB; the peer accepts the same.
const MAX_RECORDING_BYTES: usize = 4 << 20;

#[derive(Default)]
pub struct AmarbotPeer {
    running: Mutex<Option<Running>>,
    recordings: Mutex<HashMap<String, Option<oneshot::Sender<()>>>>,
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

#[tauri::command]
pub async fn amarbot_recording(
    webview: Webview,
    peer: State<'_, AmarbotPeer>,
    request: Request<'_>,
) -> Result<(), OfferError> {
    // The recording arrives as the raw invoke body; a JSON argument would
    // spell every byte as a decimal number and inflate the IPC message ~4x.
    let InvokeBody::Raw(audio) = request.body() else {
        return Err(OfferError::local("Invalid Amarbot recording."));
    };
    let header = |name: &str| recording_header(request.headers(), name);
    // Hands-free turns are checked for whether they address the agent.
    let source = header("amarbot-source").unwrap_or_else(|| "manual".into());
    // Speech over agent work or a playing reply is classified for what to do with it.
    let interrupting = header("amarbot-interrupting").as_deref() == Some("1");
    let (Some(chat_id), Some(agent_id), Some(turn_id), Some(media_type), Some(on_event)) = (
        header("amarbot-chat-id"),
        header("amarbot-agent-id"),
        header("amarbot-turn-id"),
        header("amarbot-media-type"),
        header("amarbot-channel"),
    ) else {
        return Err(OfferError::local("Invalid Amarbot recording."));
    };
    let on_event: Channel<serde_json::Value> = on_event
        .parse::<JavaScriptChannelId>()
        .map_err(|_| OfferError::local("Invalid Amarbot recording."))?
        .channel_on(webview);
    if !matches!(
        media_type.as_str(),
        "audio/webm" | "audio/ogg" | "audio/mp4" | "audio/wav"
    ) || audio.is_empty()
        || audio.len() > MAX_RECORDING_BYTES
        || turn_id.is_empty()
        || turn_id.len() > 128
        || !matches!(source.as_str(), "manual" | "voice_activity")
    {
        return Err(OfferError::local("Invalid Amarbot recording."));
    }
    let (stop, cancelled) = oneshot::channel();
    {
        let mut recordings = peer.recordings.lock().await;
        if recordings.contains_key(&turn_id) {
            return Err(OfferError::local("This recording is already active."));
        }
        recordings.insert(turn_id.clone(), Some(stop));
    }
    let result = tokio::select! {
        _ = cancelled => Ok(()),
        result = async {
            let (addr, token) = peer.ensure_running().await?;
            let path = format!("/recording?chat_id={}&agent_id={}&turn_id={}&source={}{}",
                encode_query(&chat_id), encode_query(&agent_id), encode_query(&turn_id), source,
                if interrupting { "&interrupting=1" } else { "" });
            timeout(Duration::from_secs(21 * 60), stream_recording(addr, &token, &path, &media_type, &audio, on_event))
                .await.map_err(|_| OfferError::local("Amarbot recording timed out."))?
        } => result,
    };
    peer.recordings.lock().await.remove(&turn_id);
    result
}

#[tauri::command]
pub async fn amarbot_cancel_recording(
    peer: State<'_, AmarbotPeer>,
    turn_id: String,
) -> Result<(), OfferError> {
    if let Some(stop) = peer.recordings.lock().await.get_mut(&turn_id) {
        // Leave the ID reserved until the reader has shut down.
        if let Some(stop) = stop.take() {
            let _ = stop.send(());
        }
    }
    Ok(())
}

async fn stream_recording(
    addr: SocketAddr,
    token: &str,
    path: &str,
    media_type: &str,
    audio: &[u8],
    on_event: Channel<serde_json::Value>,
) -> Result<(), OfferError> {
    let io_error = |e| OfferError::local(format!("Could not stream the Amarbot reply: {e}"));
    let stream = send_post(addr, token, path, media_type, audio)
        .await
        .map_err(io_error)?;
    let mut stream = BufReader::new(stream).take(MAX_ANSWER_BYTES);
    let mut header = Vec::new();
    loop {
        let offset = header.len();
        if stream
            .read_until(b'\n', &mut header)
            .await
            .map_err(io_error)?
            == 0
        {
            return Err(OfferError::local(
                "Amarbot closed the recording connection.",
            ));
        }
        if &header[offset..] == b"\r\n" {
            break;
        }
    }
    let (status, _) = parse_response(&header).map_err(io_error)?;
    if status != 200 {
        let mut message = String::new();
        stream
            .read_to_string(&mut message)
            .await
            .map_err(io_error)?;
        return Err(OfferError {
            status: Some(status),
            message: message.trim().to_string(),
        });
    }
    let mut lines = stream.lines();
    while let Some(line) = lines.next_line().await.map_err(io_error)? {
        let event: serde_json::Value = serde_json::from_str(&line)
            .map_err(|e| OfferError::local(format!("Invalid Amarbot turn event: {e}")))?;
        let terminal = matches!(
            event["phase"].as_str(),
            Some("reply" | "error" | "interrupted")
        );
        on_event
            .send(event)
            .map_err(|e| OfferError::local(e.to_string()))?;
        if terminal {
            return Ok(());
        }
    }
    Err(OfferError::local(
        "The Amarbot reply ended before the turn finished.",
    ))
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

/// Reads a percent-encoded recording header; the webview encodes each value
/// with `encodeURIComponent` so any ID survives as a header.
fn recording_header(headers: &HeaderMap, name: &str) -> Option<String> {
    let value = headers.get(name)?.to_str().ok()?.as_bytes();
    let mut decoded = Vec::with_capacity(value.len());
    let mut index = 0;
    while index < value.len() {
        if value[index] == b'%' {
            let hex = std::str::from_utf8(value.get(index + 1..index + 3)?).ok()?;
            decoded.push(u8::from_str_radix(hex, 16).ok()?);
            index += 3;
        } else {
            decoded.push(value[index]);
            index += 1;
        }
    }
    String::from_utf8(decoded).ok()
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
    let stream = send_post(addr, token, path, "application/json", body).await?;
    let mut response = Vec::new();
    stream
        .take(MAX_ANSWER_BYTES)
        .read_to_end(&mut response)
        .await?;
    parse_response(&response)
}

async fn send_post(
    addr: SocketAddr,
    token: &str,
    path: &str,
    media_type: &str,
    body: &[u8],
) -> std::io::Result<TcpStream> {
    let mut stream = TcpStream::connect(addr).await?;
    let head = format!(
        "POST {path} HTTP/1.0\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\nContent-Type: {media_type}\r\nContent-Length: {}\r\n\r\n",
        body.len()
    );
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(body).await?;
    Ok(stream)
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
    fn recording_headers_are_percent_decoded() {
        let mut headers = HeaderMap::new();
        headers.insert("amarbot-chat-id", "chat%20%C3%A9%2F1".parse().unwrap());
        headers.insert("amarbot-bad", "%G1".parse().unwrap());
        headers.insert("amarbot-short", "abc%2".parse().unwrap());
        assert_eq!(
            recording_header(&headers, "amarbot-chat-id").as_deref(),
            Some("chat é/1")
        );
        assert_eq!(recording_header(&headers, "amarbot-bad"), None);
        assert_eq!(recording_header(&headers, "amarbot-short"), None);
        assert_eq!(recording_header(&headers, "amarbot-missing"), None);
    }

    #[tokio::test]
    async fn recording_relay_delivers_events_before_the_reply_finishes() {
        use tauri::ipc::InvokeResponseBody;
        use tokio::{net::TcpListener, sync::mpsc};

        timeout(Duration::from_secs(3), async {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let (events, mut received) = mpsc::unbounded_channel();
            let on_event = Channel::new(move |body| {
                let InvokeResponseBody::Json(json) = body else {
                    panic!("expected a JSON turn event");
                };
                events.send(serde_json::from_str::<serde_json::Value>(&json).unwrap()).unwrap();
                Ok(())
            });
            let relay = stream_recording(addr, "test-token", "/recording", "audio/webm", b"audio", on_event);
            let server = async {
                let (stream, _) = listener.accept().await.unwrap();
                let mut stream = BufReader::new(stream);
                let mut header = String::new();
                loop {
                    let offset = header.len();
                    assert_ne!(stream.read_line(&mut header).await.unwrap(), 0);
                    if &header[offset..] == "\r\n" { break; }
                }
                assert!(header.starts_with("POST /recording HTTP/1.0\r\n"));
                assert!(header.contains("Authorization: Bearer test-token\r\n"));
                assert!(header.contains("Content-Type: audio/webm\r\n"));
                let mut audio = [0; 5];
                stream.read_exact(&mut audio).await.unwrap();
                assert_eq!(&audio, b"audio");
                stream.get_mut().write_all(b"HTTP/1.0 200 OK\r\nContent-Type: application/x-ndjson\r\n\r\n{\"phase\":\"transcribing\"}\n").await.unwrap();
                assert_eq!(received.recv().await.unwrap()["phase"], "transcribing");
                stream.get_mut().write_all(b"{\"phase\":\"reply\",\"text\":\"Hello\"}\n").await.unwrap();
                assert_eq!(received.recv().await.unwrap()["text"], "Hello");
            };
            let (result, ()) = tokio::join!(relay, server);
            result.unwrap();
        }).await.expect("recording relay timed out");
    }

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

/// Produce a short WAV for Linux webviews without browser speech synthesis.
#[tauri::command]
pub async fn amarbot_synthesize(text: String) -> Result<String, String> {
    #[cfg(target_os = "linux")]
    {
        use base64::{engine::general_purpose::STANDARD, Engine};
        if text.trim().is_empty() || text.chars().count() > 360 {
            return Err("Invalid speech segment.".into());
        }
        let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
        std::fs::write(dir.path().join("speech.txt"), text).map_err(|e| e.to_string())?;
        let output = timeout(
            Duration::from_secs(10),
            Command::new("ffmpeg")
                .current_dir(dir.path())
                .args([
                    "-nostdin",
                    "-loglevel",
                    "error",
                    "-f",
                    "lavfi",
                    "-i",
                    "flite=textfile=speech.txt:voice=slt",
                    "-t",
                    "60",
                    "speech.wav",
                ])
                .stdin(Stdio::null())
                .kill_on_drop(true)
                .output(),
        )
        .await
        .map_err(|_| "Desktop speech synthesis timed out.")?
        .map_err(|_| "Desktop speech requires FFmpeg with the flite filter.")?;
        if !output.status.success() {
            return Err(
                "Desktop speech synthesis failed. Check that FFmpeg includes flite.".into(),
            );
        }
        let audio = std::fs::read(dir.path().join("speech.wav")).map_err(|e| e.to_string())?;
        Ok(STANDARD.encode(audio))
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = text;
        Err("Desktop speech synthesis is unavailable on this platform.".into())
    }
}
