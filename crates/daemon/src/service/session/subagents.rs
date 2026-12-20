//! ACP subagent sessions (stable in ACP v1 schema 1.20).
//!
//! An agent may delegate work to child sessions that it creates and owns. The
//! client opts in with `clientCapabilities.subagents`, learns about each child
//! from a `subagent_update` on the session that spawned it, and then receives
//! the child's own `session/update`s and requests under the child's
//! `sessionId`. The client never prompts, loads or closes a child; it may only
//! answer the child's requests and send `session/cancel` when the child
//! advertises `capabilities.cancel`.

use serde_json::{json, Value};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::Arc,
};
use tracing::debug;

use super::types::SessionInner;
use crate::{
    error::{Error, Result},
    protocol::{AgentEventMethod, EditorEvent, RpcDirection, RpcEnvelope, SubagentSession},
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
    if update
        .get("cwd")
        .and_then(Value::as_str)
        .is_some_and(|cwd| !Path::new(cwd).is_absolute())
    {
        return Err(Error::msg("subagent cwd must be absolute"));
    }
    if let Some(Value::Array(directories)) = update.get("additionalDirectories") {
        if directories.iter().any(|directory| {
            directory
                .as_str()
                .is_none_or(|path| !Path::new(path).is_absolute())
        }) {
            return Err(Error::msg(
                "subagent additional directories must be absolute",
            ));
        }
    }
    let mut state = inner
        .state
        .lock()
        .map_err(|_| Error::msg("session lock poisoned"))?;
    let Some(live) = state.get_mut(chat_id).filter(|live| live.run_id == run_id) else {
        return Ok(());
    };
    let ready = live.acp_session_id.is_some();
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
            additional_directories: None,
        });
    patch(subagent, update);
    let cancelled = subagent.state.as_deref() == Some("idle")
        && subagent.stop_reason.as_deref() == Some("cancelled");
    let mut visible = subagent.clone();
    // Resume notifications may precede its response. Authorization is provisional.
    if !ready {
        visible.can_cancel = false;
        visible.state = None;
        visible.stop_reason = None;
        visible.error = None;
    }
    let event = EditorEvent::SubagentUpdated {
        chat_id: chat_id.to_owned(),
        run_id: run_id.to_owned(),
        subagent: visible,
    };
    state.transition(&event, None, &inner.events);
    let _ = inner.events.send(event);
    drop(state);
    if cancelled {
        cancel_pending_requests(inner, run_id, chat_id, session_id)?;
    }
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
    if let Some(value) = update.get("additionalDirectories") {
        subagent.additional_directories = value.as_array().map(|directories| {
            directories
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        });
    }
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

/// Resolve each inherited directory field separately through the immediate parents.
pub(super) fn effective_directories(
    subagents: &std::collections::HashMap<String, SubagentSession>,
    session_id: &str,
    root: &Path,
) -> Result<(PathBuf, Vec<PathBuf>)> {
    let mut cwd = None;
    let mut additional = None;
    let mut cursor = Some(session_id);
    let mut visited = HashSet::new();
    while let Some(id) = cursor {
        if !visited.insert(id) {
            return Err(Error::msg("cyclic subagent ancestry"));
        }
        let Some(child) = subagents.get(id) else {
            break;
        };
        if cwd.is_none() {
            cwd = child.cwd.as_ref().map(PathBuf::from);
        }
        if additional.is_none() {
            additional = child
                .additional_directories
                .as_ref()
                .map(|paths| paths.iter().map(PathBuf::from).collect());
        }
        cursor = child.parent_session_id.as_deref();
    }
    Ok((
        cwd.unwrap_or_else(|| root.to_path_buf()),
        additional.unwrap_or_default(),
    ))
}

/// Claim before replying, so UI replies racing cancellation cannot answer twice.
pub(super) fn cancel_pending_requests(
    inner: &SessionInner,
    run_id: &str,
    chat_id: &str,
    session_id: &str,
) -> Result<()> {
    let (client, requests) = {
        let mut state = inner
            .state
            .lock()
            .map_err(|_| Error::msg("session lock poisoned"))?;
        let Some(live) = state.get(chat_id).filter(|live| live.run_id == run_id) else {
            return Ok(());
        };
        let client = Arc::clone(&live.client);
        let ids: Vec<_> = state
            .pending
            .values()
            .filter(|request| {
                request.run_id == run_id
                    && request.params.get("sessionId").and_then(Value::as_str) == Some(session_id)
                    && matches!(
                        AgentEventMethod::from(request.method.as_str()),
                        AgentEventMethod::PermissionRequested | AgentEventMethod::InputRequested
                    )
            })
            .map(|request| request.request_id.clone())
            .collect();
        let requests: Vec<_> = ids
            .iter()
            .filter_map(|id| state.claim_request(id, &inner.events))
            .collect();
        (client, requests)
    };
    for request in requests {
        let result = if AgentEventMethod::from(request.method.as_str())
            == AgentEventMethod::InputRequested
        {
            json!({"action": "cancel"})
        } else {
            json!({"outcome": {"outcome": "cancelled"}})
        };
        let sent = inner
            .store
            .save_acp_envelope(
                run_id,
                &RpcEnvelope {
                    direction: RpcDirection::Sent,
                    method: format!("response:{}", request.method),
                    payload: result.clone(),
                },
            )
            .and_then(|_| client.respond(request.acp_id, result).map_err(Error::from));
        if sent.is_err() {
            let _ = client.kill();
        }
        sent?;
    }
    Ok(())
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
            additional_directories: None,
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
    fn child_directories_inherit_independently_and_null_restores_inheritance() {
        let mut parent = subagent();
        parent.session_id = "coordinator".into();
        parent.cwd = Some("/tmp/worktree".into());
        parent.additional_directories = Some(vec!["/tmp/shared".into()]);
        let mut child = subagent();
        child.parent_session_id = Some("coordinator".into());
        child.additional_directories = Some(vec![]);
        let mut children = std::collections::HashMap::from([
            ("coordinator".into(), parent),
            ("child".into(), child),
        ]);
        assert_eq!(
            effective_directories(&children, "child", Path::new("/tmp/root")).unwrap(),
            (PathBuf::from("/tmp/worktree"), vec![])
        );
        patch(
            children.get_mut("child").unwrap(),
            &json!({ "additionalDirectories": null, "cwd": "/tmp/own" }),
        );
        assert_eq!(
            effective_directories(&children, "child", Path::new("/tmp/root")).unwrap(),
            (
                PathBuf::from("/tmp/own"),
                vec![PathBuf::from("/tmp/shared")]
            )
        );
        patch(children.get_mut("child").unwrap(), &json!({ "cwd": null }));
        assert_eq!(
            effective_directories(&children, "child", Path::new("/tmp/root"))
                .unwrap()
                .0,
            PathBuf::from("/tmp/worktree")
        );
        children.get_mut("coordinator").unwrap().parent_session_id = Some("child".into());
        assert!(effective_directories(&children, "child", Path::new("/tmp/root")).is_err());
    }

    #[cfg(unix)]
    fn live_inner() -> SessionInner {
        use super::super::types::{HistoryHydration, LiveRun};
        let (client, _) = crate::acp::AcpClient::spawn(
            "/bin/sh",
            &["-c".into(), "cat >/dev/null".into()],
            &[],
            None,
        )
        .unwrap();
        let (events, _) = tokio::sync::broadcast::channel(64);
        let mut state =
            super::super::runtime::SessionState::from(std::collections::HashMap::from([(
                "chat".into(),
                LiveRun {
                    run_id: "run".into(),
                    agent_id: "agent".into(),
                    client: Arc::new(client),
                    acp_session_id: Some("root".into()),
                    supports_images: false,
                    session_configuration: Default::default(),
                    commands: crate::protocol::SessionCommands {
                        run_id: "run".into(),
                        agent_id: "agent".into(),
                        revision: 0,
                        commands: vec![],
                    },
                    history_hydration: HistoryHydration::None,
                    streaming_message_ids: Default::default(),
                    last_streaming_message_id: None,
                    active_user_message_id: None,
                    subagents: Default::default(),
                },
            )]));
        state.transition(
            &EditorEvent::RunUpdated {
                run_id: "run".into(),
                status: crate::protocol::RunStatus::Starting,
                error_message: None,
                error_kind: None,
            },
            Some(&crate::store::AgentRun {
                id: "run".into(),
                chat_id: "chat".into(),
                agent_id: "agent".into(),
                acp_session_id: None,
                status: crate::protocol::RunStatus::Starting,
                started_at: "now".into(),
                finished_at: None,
                error_message: None,
                context_usage: None,
            }),
            &events,
        );
        SessionInner {
            store: Arc::new(crate::store::Store::open(Path::new(":memory:")).unwrap()),
            events,
            prompt_locks: Default::default(),
            state: std::sync::Mutex::new(state),
            voice_conversations: Default::default(),
            terminals: Default::default(),
        }
    }

    #[cfg(unix)]
    #[test]
    fn cancelled_descendant_dismisses_only_its_requests() {
        use super::super::types::PendingAgentRequest;
        let inner = live_inner();
        apply_subagent_update(
            &inner,
            "run",
            "chat",
            Some("root"),
            &json!({"sessionId": "child", "state": {"state": "running"}}),
        )
        .unwrap();
        apply_subagent_update(
            &inner,
            "run",
            "chat",
            Some("child"),
            &json!({"sessionId": "grandchild", "state": {"state": "requires_action"}}),
        )
        .unwrap();
        {
            let mut state = inner.state.lock().unwrap();
            for (id, session, method) in [
                ("permission", "grandchild", "session/request_permission"),
                ("question", "grandchild", "elicitation/create"),
                ("sibling", "child", "session/request_permission"),
            ] {
                let params = json!({"sessionId": session});
                state.pending.insert(
                    id.into(),
                    PendingAgentRequest {
                        request_id: id.into(),
                        run_id: "run".into(),
                        chat_id: "chat".into(),
                        acp_id: crate::acp::RpcId::String(id.into()),
                        method: method.into(),
                        params: params.clone(),
                    },
                );
                let event = EditorEvent::ApprovalRequired {
                    run_id: "run".into(),
                    request_id: id.into(),
                    details: params,
                };
                state.transition(&event, None, &inner.events);
            }
        }
        apply_subagent_update(&inner, "run", "chat", Some("child"), &json!({"sessionId": "grandchild", "state": {"state": "idle", "stopReason": "cancelled"}})).unwrap();
        // Duplicate terminal state must not produce duplicate replies.
        apply_subagent_update(&inner, "run", "chat", Some("child"), &json!({"sessionId": "grandchild", "state": {"state": "idle", "stopReason": "cancelled"}})).unwrap();
        let mut state = inner.state.lock().unwrap();
        assert_eq!(state.pending.len(), 1);
        assert!(state.pending.contains_key("sibling"));
        assert_eq!(state.snapshot("chat").pending_requests.len(), 1);
        let _ = state.get("chat").unwrap().client.kill();
    }

    #[cfg(unix)]
    #[test]
    fn setup_announcements_are_provisional_and_failed_attempts_are_cleared() {
        let inner = live_inner();
        inner
            .state
            .lock()
            .unwrap()
            .get_mut("chat")
            .unwrap()
            .acp_session_id = None;
        apply_subagent_update(&inner, "run", "chat", Some("old-root"), &json!({"sessionId": "child", "capabilities": {"cancel": {}}, "state": {"state": "running"}})).unwrap();
        let mut state = inner.state.lock().unwrap();
        let snapshot = state.snapshot("chat");
        assert!(!snapshot.subagents[0].can_cancel);
        assert_eq!(snapshot.subagents[0].state, None);
        assert!(state.get("chat").unwrap().subagents["child"].can_cancel);
        state.clear_subagents("chat", &inner.events);
        assert!(state.get("chat").unwrap().subagents.is_empty());
        assert!(state.snapshot("chat").subagents.is_empty());
        let _ = state.get("chat").unwrap().client.kill();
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
