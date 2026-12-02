//! ACP subagent sessions (stable in ACP v1 schema 1.20).
//!
//! An agent may delegate work to child sessions that it creates and owns. The
//! client opts in with `clientCapabilities.subagents`, learns about each child
//! from a `subagent_update` on the session that spawned it, and then receives
//! the child's own `session/update`s and requests under the child's
//! `sessionId`. The client never prompts, loads or closes a child; it may only
//! answer the child's requests and send `session/cancel` when the child
//! advertises `capabilities.cancel`.

use serde_json::Value;
use tracing::debug;

use super::types::SessionInner;
use crate::{
    error::{Error, Result},
    protocol::{EditorEvent, SubagentSession},
};

/// Apply a `subagent_update` announced on `announcer` (the chat's session, or
/// a known child for nested delegation). Every field except `sessionId` is a
/// patch: absent leaves it, `null` clears it, a value replaces it whole.
pub(super) fn apply_subagent_update(
    inner: &SessionInner,
    run_id: &str,
    chat_id: &str,
    announcer: Option<&str>,
    update: &Value,
) -> Result<()> {
    let Some(session_id) = update.get("sessionId").and_then(Value::as_str) else {
        debug!(%chat_id, "ignoring subagent_update without a sessionId");
        return Ok(());
    };
    let mut state = inner
        .state
        .lock()
        .map_err(|_| Error::msg("session lock poisoned"))?;
    let Some(live) = state.get_mut(chat_id).filter(|live| live.run_id == run_id) else {
        return Ok(());
    };
    let subagent = live
        .subagents
        .entry(session_id.to_owned())
        .or_insert_with(|| SubagentSession {
            session_id: session_id.to_owned(),
            parent_session_id: announcer.map(str::to_owned),
            title: None,
            description: None,
            state: None,
            stop_reason: None,
            error: None,
            can_cancel: false,
            cwd: None,
        });
    patch(subagent, update);
    let event = EditorEvent::SubagentUpdated {
        chat_id: chat_id.to_owned(),
        run_id: run_id.to_owned(),
        subagent: subagent.clone(),
    };
    state.transition(&event, None, &inner.events);
    let _ = inner.events.send(event);
    Ok(())
}

fn patch(subagent: &mut SubagentSession, update: &Value) {
    let text = |key: &str, field: &mut Option<String>| match update.get(key) {
        None => {}
        Some(Value::String(value)) => *field = Some(value.clone()),
        Some(_) => *field = None,
    };
    text("title", &mut subagent.title);
    text("description", &mut subagent.description);
    text("cwd", &mut subagent.cwd);
    if let Some(capabilities) = update.get("capabilities") {
        // Replaced as a whole, never merged.
        subagent.can_cancel = capabilities.get("cancel").is_some_and(Value::is_object);
    }
    match update.get("state") {
        None => {}
        Some(Value::Object(state)) => {
            subagent.state = state
                .get("state")
                .and_then(Value::as_str)
                .map(str::to_owned);
            subagent.stop_reason = state
                .get("stopReason")
                .and_then(Value::as_str)
                .map(str::to_owned);
            subagent.error = state.get("error").filter(|error| !error.is_null()).cloned();
        }
        // Cleared: activity is no longer confirmed, which is not idle.
        Some(_) => {
            subagent.state = None;
            subagent.stop_reason = None;
            subagent.error = None;
        }
    }
}

/// Whether `session_id` is a child announced during this live run.
pub(super) fn is_subagent(
    inner: &SessionInner,
    run_id: &str,
    chat_id: &str,
    session_id: &str,
) -> Result<bool> {
    let state = inner
        .state
        .lock()
        .map_err(|_| Error::msg("session lock poisoned"))?;
    Ok(state
        .get(chat_id)
        .filter(|live| live.run_id == run_id)
        .is_some_and(|live| live.subagents.contains_key(session_id)))
}

/// Forward a child's own update. It must not touch the chat's transcript,
/// title, options or usage: a child's cost is already in its ancestors'.
pub(super) fn forward_session_update(
    inner: &SessionInner,
    run_id: &str,
    chat_id: &str,
    session_id: &str,
    update: &Value,
) {
    let _ = inner.events.send(EditorEvent::SubagentSessionUpdate {
        chat_id: chat_id.to_owned(),
        run_id: run_id.to_owned(),
        session_id: session_id.to_owned(),
        update: update.clone(),
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn subagent() -> SubagentSession {
        SubagentSession {
            session_id: "child".into(),
            parent_session_id: Some("parent".into()),
            title: None,
            description: None,
            state: None,
            stop_reason: None,
            error: None,
            can_cancel: false,
            cwd: None,
        }
    }

    #[test]
    fn subagent_updates_patch_only_the_fields_they_carry() {
        let mut record = subagent();
        patch(
            &mut record,
            &json!({
                "sessionId": "child",
                "title": "Test investigator",
                "description": "Investigates failures.",
                "capabilities": { "cancel": {} },
                "state": { "state": "running" },
            }),
        );
        assert_eq!(record.title.as_deref(), Some("Test investigator"));
        assert_eq!(record.state.as_deref(), Some("running"));
        assert!(record.can_cancel);

        // Absent fields are unchanged; a new state replaces the old one whole.
        patch(
            &mut record,
            &json!({ "sessionId": "child", "state": { "state": "idle", "stopReason": "end_turn" } }),
        );
        assert_eq!(record.title.as_deref(), Some("Test investigator"));
        assert_eq!(record.state.as_deref(), Some("idle"));
        assert_eq!(record.stop_reason.as_deref(), Some("end_turn"));
        assert!(record.can_cancel);

        // `null` clears; capabilities are replaced, not merged.
        patch(
            &mut record,
            &json!({ "sessionId": "child", "description": null, "capabilities": {}, "state": null }),
        );
        assert_eq!(record.description, None);
        assert!(!record.can_cancel);
        assert_eq!(record.state, None);
        assert_eq!(record.stop_reason, None);
    }

    #[test]
    fn failed_work_keeps_its_error() {
        let mut record = subagent();
        patch(
            &mut record,
            &json!({ "sessionId": "child", "state": {
                "state": "idle", "stopReason": "error",
                "error": { "code": -32603, "message": "boom" }
            } }),
        );
        assert_eq!(record.stop_reason.as_deref(), Some("error"));
        assert_eq!(record.error.as_ref().unwrap()["message"], "boom");
    }
}
