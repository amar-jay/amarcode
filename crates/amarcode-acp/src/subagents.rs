//! Delegation to child sessions (ACP subagents, stable in v1 schema 1.20).
//!
//! The model calls `spawn_task` to hand a self-contained task to a child
//! agent. Each child is a session this agent creates and owns: it is
//! announced with a `subagent_update` on the session that spawned it, and its
//! own traffic (messages, tool calls, permission requests, usage) is sent
//! under the child's `sessionId` on the same connection. The client never
//! prompts, loads, or closes a child; it may answer the child's requests and
//! send `session/cancel` for it.
//!
//! Decisions:
//! - Children are ephemeral. They live only for the `spawn_task` call that
//!   created them, are never persisted, listed, or loaded, and keep no
//!   history afterwards, matching the daemon, which keeps children in memory.
//! - Children share the parent's `PermissionState`. Full access set on the
//!   parent applies to its children, and an "always" decision a child's
//!   request receives is remembered for the parent and its other children:
//!   delegated work runs on the user's behalf in the same workspace.
//! - All `spawn_task` calls in one model response run concurrently, before
//!   that response's other tools. The parent's own tools stay sequential.
//! - Cancelling the parent's turn cancels every child; `session/cancel` for
//!   a child cancels that child and its descendants only.
//! - Nesting is limited to `MAX_DEPTH`, and one response may start at most
//!   `MAX_TASKS_PER_ROUND` children.
//! - Each child turn has its own time and cost limits from the agent
//!   configuration, and its token usage and reported cost also count toward
//!   every ancestor's turn totals (`UsageMeter`), so the parent's cost cap
//!   covers delegated work, and a child also stops once any ancestor's
//!   budget is spent. Children have no persisted session, so their cost
//!   is not added to the parent session's saved total.
//! - `spawn_task` refuses to start children unless the client advertised
//!   `clientCapabilities.subagents`.

use std::{
    collections::HashMap,
    future::Future,
    sync::{Arc, Mutex},
};

use agent_client_protocol::{
    v1::{
        schema::{
            ContentBlock, ContentChunk, ErrorStopReason, IdleStateUpdate, IdleStopReason,
            MessageId, RunningStateUpdate, SessionCancelCapabilities, SessionId,
            SessionNotification, SessionUpdate, StateUpdate, StopReason,
            SubagentSessionCapabilities, SubagentUpdate, TextContent, ToolCall, ToolCallContent,
            ToolCallStatus, ToolCallUpdate, ToolCallUpdateFields, ToolKind,
        },
        ConnectionTo,
    },
    Client,
};
use serde_json::{json, Value};
use tokio::sync::watch;
use uuid::Uuid;

pub const SPAWN_TOOL: &str = "spawn_task";
/// Children may delegate once more; grandchildren may not.
pub const MAX_DEPTH: usize = 2;
pub const MAX_TASKS_PER_ROUND: usize = 6;
const MAX_TITLE_CHARS: usize = 80;
const MAX_TASK_CHARS: usize = 16_000;
const MAX_DESCRIPTION_CHARS: usize = 240;
/// Longest child report returned to the parent model.
const MAX_REPORT_BYTES: usize = 16_000;

/// Guidance a child receives before its task.
const CHILD_GUIDANCE: &str = "You are a sub-agent. A parent agent delegated the following self-contained task to you; the parent and the user will not see your intermediate messages, only your final answer. Work only on this task, in the same workspace and under the same rules. Finish with a concise report of what you found or changed and how you verified it; that report is returned to the parent.";

/// A turn's token and cost totals. A child's meter also adds everything it
/// records to its parent's, so each turn's totals include its descendants.
#[derive(Clone, Default)]
pub struct UsageMeter {
    inner: Arc<MeterInner>,
}

#[derive(Default)]
struct MeterInner {
    totals: Mutex<(u64, f64)>,
    parent: Option<UsageMeter>,
}

impl UsageMeter {
    /// A meter for a child turn that also counts toward this one.
    pub fn child(&self) -> Self {
        Self {
            inner: Arc::new(MeterInner {
                totals: Mutex::default(),
                parent: Some(self.clone()),
            }),
        }
    }

    /// Record usage here and in every ancestor; returns this turn's tokens.
    pub fn add(&self, tokens: u64, cost_usd: f64) -> u64 {
        let total = {
            let mut totals = self.lock();
            totals.0 = totals.0.saturating_add(tokens);
            totals.1 += cost_usd;
            totals.0
        };
        if let Some(parent) = &self.inner.parent {
            parent.add(tokens, cost_usd);
        }
        total
    }

    /// Whether this turn or any ancestor turn has reached `limit_usd`, so
    /// a child stops once the delegating turn's budget is spent.
    pub fn exceeds(&self, limit_usd: f64) -> bool {
        self.lock().1 >= limit_usd
            || self
                .inner
                .parent
                .as_ref()
                .is_some_and(|parent| parent.exceeds(limit_usd))
    }

    #[cfg(test)]
    pub fn tokens(&self) -> u64 {
        self.lock().0
    }

    #[cfg(test)]
    pub fn cost_usd(&self) -> f64 {
        self.lock().1
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, (u64, f64)> {
        self.inner
            .totals
            .lock()
            .unwrap_or_else(|error| error.into_inner())
    }
}

/// Where notifications go: the ACP connection, or a recorder in tests.
pub trait Notifier: Send + Sync {
    fn notify(&self, notification: SessionNotification);
}

impl Notifier for ConnectionTo<Client> {
    fn notify(&self, notification: SessionNotification) {
        let _ = self.send_notification(notification);
    }
}

/// The children running now, across all sessions.
#[derive(Clone, Default)]
pub struct Children {
    running: Arc<Mutex<HashMap<SessionId, Child>>>,
}

struct Child {
    depth: usize,
    cancel: Arc<watch::Sender<bool>>,
}

impl Children {
    /// 0 for a user session, 1 for its children, and so on.
    pub fn depth(&self, session_id: &SessionId) -> usize {
        self.lock().get(session_id).map_or(0, |child| child.depth)
    }

    /// Cancel a running child and, through it, its descendants. Returns
    /// false if no such child is running.
    pub fn cancel(&self, session_id: &SessionId) -> bool {
        self.lock()
            .get(session_id)
            .map(|child| child.cancel.send(true))
            .is_some()
    }

    #[cfg(test)]
    pub fn running(&self) -> usize {
        self.lock().len()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<SessionId, Child>> {
        self.running
            .lock()
            .unwrap_or_else(|error| error.into_inner())
    }
}

/// One delegated task, as the model asked for it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaskRequest {
    pub title: String,
    pub task: String,
}

pub fn parse_task(arguments: &str) -> Result<TaskRequest, String> {
    let value: Value =
        serde_json::from_str(arguments).map_err(|error| format!("invalid arguments: {error}"))?;
    let field = |key: &str| {
        value
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .ok_or_else(|| format!("{key} is required"))
    };
    let title = field("title")?;
    let task = field("task")?;
    if task.chars().count() > MAX_TASK_CHARS {
        return Err(format!("task must be at most {MAX_TASK_CHARS} characters"));
    }
    Ok(TaskRequest {
        title: clip(title, MAX_TITLE_CHARS),
        task: task.to_owned(),
    })
}

/// The model history a child starts from.
pub fn child_history(task: &str) -> Vec<Value> {
    vec![
        json!({ "role": "system", "content": CHILD_GUIDANCE }),
        json!({ "role": "user", "content": task }),
    ]
}

/// The child's final answer: its last assistant text.
pub fn child_report(history: &[Value]) -> String {
    history
        .iter()
        .rev()
        .filter(|message| message.get("role").and_then(Value::as_str) == Some("assistant"))
        .find_map(|message| {
            message
                .get("content")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(str::to_owned)
        })
        .unwrap_or_default()
}

/// How a child's turn ended.
#[derive(Debug, Clone, PartialEq)]
pub enum ChildResult {
    Completed {
        stop_reason: StopReason,
        report: String,
    },
    Cancelled,
    Failed(String),
}

/// Run one delegated task as a child of `parent`: register and announce the
/// child, run `turn` under its own session ID and cancellation, announce how
/// it ended, and return the tool result for the parent model. The child's
/// cancellation follows `parent_cancel` as well as its own `session/cancel`,
/// and its usage meter counts toward `usage`.
#[expect(
    clippy::too_many_arguments,
    reason = "a child needs its parent's registry, connection, identity, cancellation, and usage"
)]
pub async fn run_child<F, Fut>(
    children: &Children,
    notifier: &dyn Notifier,
    parent: &SessionId,
    call_id: &str,
    request: TaskRequest,
    parent_cancel: watch::Receiver<bool>,
    usage: &UsageMeter,
    turn: F,
) -> String
where
    F: FnOnce(SessionId, watch::Receiver<bool>, UsageMeter) -> Fut,
    Fut: Future<Output = ChildResult>,
{
    let tool_call = |status: ToolCallStatus, text: Option<&str>| {
        let mut fields = ToolCallUpdateFields::new().status(status);
        if let Some(text) = text {
            fields = fields
                .content(vec![ToolCallContent::from(ContentBlock::Text(
                    TextContent::new(text),
                ))])
                .raw_output(json!({ "text": text }));
        }
        notifier.notify(SessionNotification::new(
            parent.clone(),
            SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(call_id.to_owned(), fields)),
        ));
    };
    let depth = children.depth(parent) + 1;
    if depth > MAX_DEPTH {
        let error = "sub-agents cannot delegate further; do this work yourself";
        notifier.notify(SessionNotification::new(
            parent.clone(),
            SessionUpdate::ToolCall(
                ToolCall::new(call_id.to_owned(), format!("Delegate: {}", request.title))
                    .kind(ToolKind::Other)
                    .status(ToolCallStatus::Failed)
                    .raw_input(json!({ "title": request.title, "task": request.task })),
            ),
        ));
        return format!("Error: {error}");
    }

    let child_id = SessionId::new(format!("{parent}/task-{}", Uuid::new_v4()));
    let (cancel, cancellation) = watch::channel(false);
    let cancel = Arc::new(cancel);
    children.lock().insert(
        child_id.clone(),
        Child {
            depth,
            cancel: Arc::clone(&cancel),
        },
    );
    let _registration = Registration {
        children: children.clone(),
        session_id: child_id.clone(),
    };
    let relay_cancel = Arc::clone(&cancel);
    let mut parent_cancel = parent_cancel;
    let _relay = Relay(tokio::spawn(async move {
        while !*parent_cancel.borrow_and_update() {
            if parent_cancel.changed().await.is_err() {
                return;
            }
        }
        let _ = relay_cancel.send(true);
    }));

    notifier.notify(SessionNotification::new(
        parent.clone(),
        SessionUpdate::ToolCall(
            ToolCall::new(call_id.to_owned(), format!("Delegate: {}", request.title))
                .kind(ToolKind::Other)
                .status(ToolCallStatus::InProgress)
                .raw_input(json!({
                    "title": request.title,
                    "task": request.task,
                    "sessionId": child_id.to_string(),
                })),
        ),
    ));
    // Announced before any of the child's own traffic.
    notifier.notify(SessionNotification::new(
        parent.clone(),
        SessionUpdate::SubagentUpdate(
            SubagentUpdate::new(child_id.clone())
                .title(request.title.clone())
                .description(clip(&request.task, MAX_DESCRIPTION_CHARS))
                .capabilities(
                    SubagentSessionCapabilities::new().cancel(SessionCancelCapabilities::new()),
                )
                .state(StateUpdate::Running(RunningStateUpdate::new())),
        ),
    ));
    notifier.notify(SessionNotification::new(
        child_id.clone(),
        SessionUpdate::UserMessageChunk(
            ContentChunk::new(ContentBlock::Text(TextContent::new(&request.task)))
                .message_id(MessageId::new(Uuid::new_v4().to_string())),
        ),
    ));

    let result = turn(child_id.clone(), cancellation, usage.child()).await;

    let (stop_reason, output) = match &result {
        ChildResult::Completed {
            stop_reason,
            report,
        } => {
            let report = if report.is_empty() {
                "(the sub-agent gave no final report)".to_owned()
            } else {
                clip_bytes(report, MAX_REPORT_BYTES)
            };
            let status = stop_label(*stop_reason);
            (
                idle_reason(*stop_reason),
                Ok(format!(
                    "Sub-agent task \"{}\" ended ({status}). Its report:\n{report}",
                    request.title
                )),
            )
        }
        ChildResult::Cancelled => (
            IdleStopReason::Cancelled,
            Err("the sub-agent task was cancelled".to_owned()),
        ),
        ChildResult::Failed(error) => (
            IdleStopReason::Error(
                ErrorStopReason::new().error(
                    agent_client_protocol::v1::schema::Error::internal_error()
                        .data(Value::String(error.clone())),
                ),
            ),
            Err(format!("the sub-agent task failed: {error}")),
        ),
    };
    notifier.notify(SessionNotification::new(
        parent.clone(),
        SessionUpdate::SubagentUpdate(
            SubagentUpdate::new(child_id)
                .capabilities(SubagentSessionCapabilities::new())
                .state(StateUpdate::Idle(
                    IdleStateUpdate::new().stop_reason(stop_reason),
                )),
        ),
    ));
    match output {
        Ok(text) => {
            tool_call(ToolCallStatus::Completed, Some(&text));
            text
        }
        Err(error) => {
            tool_call(ToolCallStatus::Failed, Some(&error));
            format!("Error: {error}")
        }
    }
}

/// Removes a child from `Children` however its run ends.
struct Registration {
    children: Children,
    session_id: SessionId,
}

impl Drop for Registration {
    fn drop(&mut self) {
        self.children.lock().remove(&self.session_id);
    }
}

struct Relay(tokio::task::JoinHandle<()>);

impl Drop for Relay {
    fn drop(&mut self) {
        self.0.abort();
    }
}

fn idle_reason(reason: StopReason) -> IdleStopReason {
    match reason {
        StopReason::MaxTokens => IdleStopReason::MaxTokens,
        StopReason::MaxTurnRequests => IdleStopReason::MaxTurnRequests,
        StopReason::Refusal => IdleStopReason::Refusal,
        StopReason::Cancelled => IdleStopReason::Cancelled,
        _ => IdleStopReason::EndTurn,
    }
}

fn stop_label(reason: StopReason) -> &'static str {
    match reason {
        StopReason::MaxTokens => "stopped at the output token limit",
        StopReason::MaxTurnRequests => "stopped at a turn limit",
        StopReason::Refusal => "refused",
        StopReason::Cancelled => "cancelled",
        _ => "finished",
    }
}

fn clip(text: &str, max_chars: usize) -> String {
    let text = text.trim();
    match text.char_indices().nth(max_chars) {
        Some((end, _)) => format!("{}…", &text[..end]),
        None => text.to_owned(),
    }
}

fn clip_bytes(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_owned();
    }
    let mut end = max_bytes;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n[report truncated]", &text[..end])
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[derive(Default)]
    struct Recorder(Mutex<Vec<SessionNotification>>);

    impl Notifier for Recorder {
        fn notify(&self, notification: SessionNotification) {
            self.0.lock().unwrap().push(notification);
        }
    }

    impl Recorder {
        fn wire(&self) -> Vec<Value> {
            self.0
                .lock()
                .unwrap()
                .iter()
                .map(|notification| serde_json::to_value(notification).unwrap())
                .collect()
        }

        fn subagent_updates(&self) -> Vec<Value> {
            self.wire()
                .into_iter()
                .filter(|wire| wire["update"]["sessionUpdate"] == "subagent_update")
                .collect()
        }
    }

    fn request(title: &str) -> TaskRequest {
        TaskRequest {
            title: title.into(),
            task: format!("do {title}"),
        }
    }

    fn quiet() -> watch::Receiver<bool> {
        let (sender, receiver) = watch::channel(false);
        std::mem::forget(sender);
        receiver
    }

    #[test]
    fn parses_and_validates_task_arguments() {
        assert_eq!(
            parse_task(r#"{"title":" Tests ","task":" run them "}"#).unwrap(),
            TaskRequest {
                title: "Tests".into(),
                task: "run them".into()
            }
        );
        assert!(parse_task(r#"{"title":"x"}"#).is_err());
        assert!(parse_task(r#"{"title":"","task":"y"}"#).is_err());
        assert!(parse_task("not json").is_err());
    }

    #[test]
    fn child_report_is_the_last_assistant_text() {
        let history = vec![
            json!({"role":"system","content":CHILD_GUIDANCE}),
            json!({"role":"user","content":"task"}),
            json!({"role":"assistant","content":"looking","tool_calls":[]}),
            json!({"role":"tool","content":"output"}),
            json!({"role":"assistant","content":" Done: 3 failures fixed. "}),
        ];
        assert_eq!(child_report(&history), "Done: 3 failures fixed.");
        assert_eq!(child_report(&child_history("task")), "");
    }

    #[tokio::test]
    async fn spawning_a_child_announces_it_runs_it_and_returns_its_report() {
        let children = Children::default();
        let recorder = Recorder::default();
        let parent = SessionId::new("parent");
        let seen = Arc::new(Mutex::new(None));
        let observed = Arc::clone(&seen);
        let tracked = children.clone();
        let output = run_child(
            &children,
            &recorder,
            &parent,
            "call-1",
            request("Audit"),
            quiet(),
            &UsageMeter::default(),
            |child, _, _| async move {
                assert_eq!(tracked.depth(&child), 1);
                *observed.lock().unwrap() = Some(child);
                ChildResult::Completed {
                    stop_reason: StopReason::EndTurn,
                    report: "All good.".into(),
                }
            },
        )
        .await;

        assert!(output.contains("All good."), "{output}");
        assert!(output.contains("finished"), "{output}");
        assert_eq!(children.running(), 0, "children are ephemeral");
        let child = seen.lock().unwrap().clone().unwrap().to_string();
        let updates = recorder.subagent_updates();
        assert_eq!(updates.len(), 2);
        assert_eq!(updates[0]["sessionId"], "parent");
        assert_eq!(updates[0]["update"]["sessionId"], child);
        assert_eq!(updates[0]["update"]["title"], "Audit");
        assert_eq!(updates[0]["update"]["state"]["state"], "running");
        assert!(updates[0]["update"]["capabilities"]["cancel"].is_object());
        assert_eq!(updates[1]["update"]["state"]["state"], "idle");
        assert_eq!(updates[1]["update"]["state"]["stopReason"], "end_turn");
        assert!(updates[1]["update"]["capabilities"]["cancel"].is_null());
        let wire = recorder.wire();
        let tool_status: Vec<_> = wire
            .iter()
            .filter(|wire| wire["update"]["toolCallId"] == "call-1")
            .map(|wire| wire["update"]["status"].clone())
            .collect();
        assert_eq!(tool_status, [json!("in_progress"), json!("completed")]);
    }

    #[tokio::test]
    async fn children_run_concurrently() {
        let children = Children::default();
        let recorder = Recorder::default();
        let parent = SessionId::new("parent");
        let barrier = Arc::new(tokio::sync::Barrier::new(3));
        let usage = UsageMeter::default();
        let run = |title: &'static str| {
            let barrier = Arc::clone(&barrier);
            let tracked = children.clone();
            run_child(
                &children,
                &recorder,
                &parent,
                title,
                request(title),
                quiet(),
                &usage,
                move |_, _, _| async move {
                    // Only passes once all three children are running at once.
                    assert!(tracked.running() >= 1);
                    barrier.wait().await;
                    ChildResult::Completed {
                        stop_reason: StopReason::EndTurn,
                        report: format!("{title} done"),
                    }
                },
            )
        };
        let outputs = tokio::time::timeout(
            Duration::from_secs(5),
            futures_util::future::join_all([run("a"), run("b"), run("c")]),
        )
        .await
        .expect("children ran one after another");
        for (output, title) in outputs.iter().zip(["a", "b", "c"]) {
            assert!(output.contains(&format!("{title} done")), "{output}");
        }
        assert_eq!(children.running(), 0);
    }

    #[tokio::test]
    async fn child_traffic_uses_the_child_id_and_nested_children_are_announced_on_their_parent() {
        let children = Children::default();
        let recorder = Arc::new(Recorder::default());
        let parent = SessionId::new("parent");
        let nested = children.clone();
        let inner_recorder = Arc::clone(&recorder);
        run_child(
            &children,
            recorder.as_ref(),
            &parent,
            "outer",
            request("Outer"),
            quiet(),
            &UsageMeter::default(),
            |child, cancellation, usage| async move {
                inner_recorder.notify(SessionNotification::new(
                    child.clone(),
                    SessionUpdate::AgentMessageChunk(ContentChunk::new(ContentBlock::Text(
                        TextContent::new("working"),
                    ))),
                ));
                let grandchild_output = run_child(
                    &nested,
                    inner_recorder.as_ref(),
                    &child,
                    "inner",
                    request("Inner"),
                    cancellation.clone(),
                    &usage,
                    |grandchild, cancellation, usage| {
                        let nested = nested.clone();
                        async move {
                            assert_eq!(nested.depth(&grandchild), 2);
                            // Too deep: refused without starting a child.
                            let refused = run_child(
                                &nested,
                                &Recorder::default(),
                                &grandchild,
                                "deep",
                                request("Deep"),
                                cancellation,
                                &usage,
                                |_, _, _| async { unreachable!("depth limit") },
                            )
                            .await;
                            assert!(refused.starts_with("Error:"), "{refused}");
                            ChildResult::Completed {
                                stop_reason: StopReason::EndTurn,
                                report: "inner done".into(),
                            }
                        }
                    },
                )
                .await;
                assert!(grandchild_output.contains("inner done"));
                ChildResult::Completed {
                    stop_reason: StopReason::EndTurn,
                    report: "outer done".into(),
                }
            },
        )
        .await;

        let wire = recorder.wire();
        let outer = wire
            .iter()
            .find(|wire| wire["update"]["title"] == "Outer")
            .unwrap()["update"]["sessionId"]
            .clone();
        let inner = wire
            .iter()
            .find(|wire| wire["update"]["title"] == "Inner")
            .unwrap();
        assert_eq!(inner["sessionId"], outer, "announced on the child");
        let chunk = wire
            .iter()
            .find(|wire| wire["update"]["sessionUpdate"] == "agent_message_chunk")
            .unwrap();
        assert_eq!(chunk["sessionId"], outer);
        let task = wire
            .iter()
            .find(|wire| wire["update"]["sessionUpdate"] == "user_message_chunk")
            .unwrap();
        assert_eq!(task["sessionId"], outer);
        assert_eq!(task["update"]["content"]["text"], "do Outer");
        // Every announcement precedes the announced child's own traffic.
        let announced = wire
            .iter()
            .position(|wire| wire["update"]["title"] == "Outer")
            .unwrap();
        let first_traffic = wire
            .iter()
            .position(|wire| wire["sessionId"] == outer)
            .unwrap();
        assert!(announced < first_traffic);
    }

    #[tokio::test]
    async fn cancelling_a_child_stops_only_it_and_parent_cancellation_reaches_children() {
        let children = Children::default();
        let recorder = Recorder::default();
        let parent = SessionId::new("parent");
        let usage = UsageMeter::default();
        let (started_tx, mut started) = tokio::sync::mpsc::unbounded_channel();
        let wait_for_cancel = |title: &'static str| {
            let started_tx = started_tx.clone();
            move |child: SessionId, mut cancellation: watch::Receiver<bool>, _| async move {
                started_tx.send((title, child)).unwrap();
                tokio::select! {
                    _ = cancellation.wait_for(|cancelled| *cancelled) => ChildResult::Cancelled,
                    _ = tokio::time::sleep(Duration::from_millis(300)) => ChildResult::Completed {
                        stop_reason: StopReason::EndTurn,
                        report: format!("{title} finished"),
                    },
                }
            }
        };
        let canceller = children.clone();
        let (cancelled, kept, ()) = tokio::join!(
            run_child(
                &children,
                &recorder,
                &parent,
                "a",
                request("a"),
                quiet(),
                &usage,
                wait_for_cancel("a"),
            ),
            run_child(
                &children,
                &recorder,
                &parent,
                "b",
                request("b"),
                quiet(),
                &usage,
                wait_for_cancel("b"),
            ),
            async {
                let mut ids = HashMap::new();
                while ids.len() < 2 {
                    let (title, id) = started.recv().await.unwrap();
                    ids.insert(title, id);
                }
                assert!(canceller.cancel(&ids["a"]));
            },
        );
        assert!(cancelled.contains("cancelled"), "{cancelled}");
        assert!(kept.contains("b finished"), "{kept}");
        assert!(!children.cancel(&SessionId::new("parent/task-unknown")));
        let idle: Vec<_> = recorder
            .subagent_updates()
            .into_iter()
            .filter(|wire| wire["update"]["state"]["state"] == "idle")
            .map(|wire| wire["update"]["state"]["stopReason"].clone())
            .collect();
        assert!(idle.contains(&json!("cancelled")));
        assert!(idle.contains(&json!("end_turn")));

        // Cancelling the parent's turn cancels its running children.
        let (parent_cancel, parent_cancellation) = watch::channel(false);
        let (result, ()) = tokio::join!(
            run_child(
                &children,
                &recorder,
                &parent,
                "c",
                request("c"),
                parent_cancellation,
                &usage,
                wait_for_cancel("c"),
            ),
            async {
                started.recv().await.unwrap();
                parent_cancel.send(true).unwrap();
            },
        );
        assert!(result.contains("cancelled"), "{result}");
        assert_eq!(children.running(), 0);
    }

    #[tokio::test]
    async fn child_usage_counts_toward_every_ancestor_even_when_cancelled() {
        let children = Children::default();
        let recorder = Recorder::default();
        let parent = SessionId::new("parent");
        let parent_usage = UsageMeter::default();
        parent_usage.add(100, 0.5);
        let nested = children.clone();
        run_child(
            &children,
            &recorder,
            &parent,
            "outer",
            request("Outer"),
            quiet(),
            &parent_usage,
            |child, cancellation, usage| async move {
                assert_eq!(usage.add(40, 0.25), 40, "the child's own tokens");
                run_child(
                    &nested,
                    &Recorder::default(),
                    &child,
                    "inner",
                    request("Inner"),
                    cancellation,
                    &usage,
                    |_, _, usage| async move {
                        usage.add(10, 0.125);
                        ChildResult::Cancelled
                    },
                )
                .await;
                assert_eq!(usage.tokens(), 50, "includes its own child");
                assert_eq!(usage.cost_usd(), 0.375);
                ChildResult::Failed("provider error".into())
            },
        )
        .await;
        assert_eq!(parent_usage.tokens(), 150);
        assert_eq!(parent_usage.cost_usd(), 0.875);
        assert!(parent_usage.exceeds(0.875));
        assert!(!parent_usage.exceeds(0.9));
        // A child stops when its parent's budget is spent.
        let child = parent_usage.child();
        assert!(child.exceeds(0.5) && !child.exceeds(0.9));
    }
}
