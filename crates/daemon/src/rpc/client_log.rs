//! `client_log`: warnings and errors raised in clients (Amarbot in the app or
//! the remote web client), written to the daemon log so they outlive the
//! window that raised them.
//!
//! Entries are logged under the `amarcode_daemon::client` target. The log has
//! no rotation, so fields are bounded and a misbehaving client is rate
//! limited rather than allowed to fill the disk.

use std::{
    sync::Mutex,
    time::{Duration, Instant},
};

use crate::{
    protocol::rpc::{ClientLogLevel, ClientLogParams},
    Error, Result,
};

const MAX_SOURCE_CHARS: usize = 64;
const MAX_MESSAGE_CHARS: usize = 2_000;
const MAX_DETAIL_CHARS: usize = 8_000;
const MAX_CHAT_ID_CHARS: usize = 128;
/// Entries accepted per window across all clients; the rest are dropped.
const WINDOW_LIMIT: u32 = 120;
const WINDOW: Duration = Duration::from_secs(60);

struct Window {
    started: Instant,
    accepted: u32,
    dropped: u32,
}

static WINDOW_STATE: Mutex<Option<Window>> = Mutex::new(None);

/// Whether this entry fits the rate limit. Reports how many were dropped in
/// the previous window once the next one opens.
fn admit(now: Instant) -> bool {
    let mut state = WINDOW_STATE.lock().unwrap_or_else(|e| e.into_inner());
    let window = state.get_or_insert(Window {
        started: now,
        accepted: 0,
        dropped: 0,
    });
    if now.duration_since(window.started) >= WINDOW {
        if window.dropped > 0 {
            tracing::warn!(
                target: "amarcode_daemon::client",
                dropped = window.dropped,
                "client log entries dropped by rate limit"
            );
        }
        *window = Window {
            started: now,
            accepted: 0,
            dropped: 0,
        };
    }
    if window.accepted >= WINDOW_LIMIT {
        window.dropped += 1;
        return false;
    }
    window.accepted += 1;
    true
}

/// Truncate to `max` characters and keep each entry on one log line.
fn bounded(text: &str, max: usize) -> String {
    let mut out: String = text
        .trim()
        .chars()
        .take(max)
        .map(|c| if c.is_control() && c != '\n' { ' ' } else { c })
        .collect();
    if text.trim().chars().count() > max {
        out.push('…');
    }
    out
}

pub fn record(params: ClientLogParams) -> Result<()> {
    let message = bounded(&params.message, MAX_MESSAGE_CHARS);
    if message.is_empty() {
        return Err(Error::msg("Client log message is empty."));
    }
    if !admit(Instant::now()) {
        return Ok(());
    }
    // Newlines in a message would split the log line; details keep theirs
    // but are written with Debug escaping, which renders them as `\n`.
    let message = message.replace('\n', " ");
    let source = bounded(&params.source, MAX_SOURCE_CHARS);
    let chat_id = params
        .chat_id
        .as_deref()
        .map(|id| bounded(id, MAX_CHAT_ID_CHARS))
        .unwrap_or_default();
    let detail = params
        .detail
        .as_deref()
        .map(|detail| bounded(detail, MAX_DETAIL_CHARS))
        .unwrap_or_default();
    macro_rules! log {
        ($level:ident) => {
            tracing::$level!(
                target: "amarcode_daemon::client",
                source = %source,
                chat_id = %chat_id,
                detail = ?detail,
                "{message}"
            )
        };
    }
    match params.level {
        ClientLogLevel::Info => log!(info),
        ClientLogLevel::Warn => log!(warn),
        ClientLogLevel::Error => log!(error),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounded_truncates_and_strips_control_characters() {
        assert_eq!(bounded("  a\u{7}b  ", 10), "a b");
        assert_eq!(bounded("abcdef", 3), "abc…");
        assert_eq!(bounded("a\nb", 10), "a\nb");
    }

    #[test]
    fn rejects_empty_messages() {
        let params = ClientLogParams {
            level: ClientLogLevel::Warn,
            source: "amarbot".into(),
            message: "   ".into(),
            detail: None,
            chat_id: None,
        };
        assert!(record(params).is_err());
    }
}
