//! Minimal ACP agent for end-to-end tests (real ACP method names).
//!
//! Speaks newline-delimited JSON-RPC on stdio:
//! - `initialize`
//! - `session/new` → `{ "sessionId": "..." }`
//! - `session/prompt` → streams `session/update` chunks, then result
//! - `session/cancel` / `session/close` → ack

use std::io::{self, BufRead, Write};

use serde_json::{json, Value};

fn main() {
    let stdin = io::stdin();
    let mut stdout = io::stdout();
    let mut session_id = String::from("mock-session-1");
    let mut session_mode = String::from("ask");
    let mut brave_mode = false;
    let mut model = String::from("capable");
    let mut thought_level = String::from("balanced");
    let mut cwd = String::new();
    let mut input = stdin.lock().lines();

    while let Some(line) = input.next() {
        let line = match line {
            Ok(l) => l,
            Err(err) => {
                eprintln!("mock-acp-agent: read error: {err}");
                break;
            }
        };
        if line.trim().is_empty() {
            continue;
        }

        let msg: Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(err) => {
                eprintln!("mock-acp-agent: bad json: {err}");
                continue;
            }
        };

        let method = msg.get("method").and_then(|m| m.as_str());
        let id = msg.get("id").cloned();
        let params = msg.get("params").cloned().unwrap_or(Value::Null);

        match method {
            Some("initialize") => {
                if std::env::var("AMARCODE_MOCK_SUBAGENTS").is_ok() {
                    assert_eq!(
                        params.pointer("/clientCapabilities/subagents"),
                        Some(&json!({}))
                    );
                }
                if std::env::var("AMARCODE_MOCK_TERMINAL").is_ok() {
                    assert_eq!(
                        params.pointer("/clientCapabilities/terminal"),
                        Some(&json!(true))
                    );
                    assert_eq!(
                        params.pointer("/clientCapabilities/_meta/terminal_output_delta"),
                        Some(&json!(true))
                    );
                }
                let supports_images =
                    std::env::var("AMARCODE_MOCK_IMAGE_SUPPORT").is_ok_and(|value| value == "1");
                if let Some(delay_ms) = std::env::var("AMARCODE_MOCK_INITIALIZE_DELAY_MS")
                    .ok()
                    .and_then(|value| value.parse::<u64>().ok())
                {
                    std::thread::sleep(std::time::Duration::from_millis(delay_ms));
                }
                reply(
                    &mut stdout,
                    id,
                    json!({
                        "protocolVersion": 1,
                        "agentCapabilities": {
                            "loadSession": false,
                            "promptCapabilities": { "image": supports_images, "audio": false, "embeddedContext": false }
                        },
                        "agentInfo": {
                            "name": "mock-acp-agent",
                            "title": "Mock ACP Agent",
                            "version": "0.1.0"
                        },
                        "authMethods": []
                    }),
                );
            }
            Some("session/new") => {
                if let Some(path) = params.get("cwd").and_then(|v| v.as_str()) {
                    session_id = format!("mock-session-{}", simple_hash(path));
                    cwd = path.to_owned();
                }
                if std::env::var("AMARCODE_MOCK_COMMANDS").is_ok() {
                    notify(
                        &mut stdout,
                        "session/update",
                        json!({
                            "sessionId": session_id,
                            "update": { "sessionUpdate": "available_commands_update", "availableCommands": [
                                { "name": "plan", "description": "Plan work", "input": { "hint": "task to plan" } },
                                { "name": "test", "description": "Run tests" }
                            ] }
                        }),
                    );
                }
                reply(
                    &mut stdout,
                    id,
                    json!({
                        "sessionId": session_id,
                        "configOptions": config_options(
                            &session_mode,
                            brave_mode,
                            &model,
                            &thought_level,
                        ),
                    }),
                );
            }
            Some("session/resume") if std::env::var("AMARCODE_MOCK_SUBAGENTS").is_ok() => {
                // A failed setup may already have sent provisional child data.
                notify(
                    &mut stdout,
                    "session/update",
                    json!({
                        "sessionId": params["sessionId"],
                        "update": { "sessionUpdate": "subagent_update", "sessionId": "failed-resume-child",
                            "capabilities": { "cancel": {} }, "state": { "state": "running" } }
                    }),
                );
                reply_error(
                    &mut stdout,
                    id,
                    -32603,
                    "mock resume failed after announcement",
                );
            }
            Some("session/set_config_option") => {
                match params.get("configId").and_then(Value::as_str) {
                    Some("mode") => {
                        let Some(value) = params.get("value").and_then(Value::as_str) else {
                            reply_error(&mut stdout, id, -32602, "Mode value must be an id");
                            continue;
                        };
                        if !matches!(value, "ask" | "code") {
                            reply_error(&mut stdout, id, -32602, "Unsupported mode");
                            continue;
                        }
                        session_mode = value.to_owned();
                    }
                    Some("brave_mode") => {
                        let Some(value) = params.get("value").and_then(Value::as_bool) else {
                            reply_error(&mut stdout, id, -32602, "brave_mode must be boolean");
                            continue;
                        };
                        brave_mode = value;
                    }
                    Some("model") => {
                        let Some(value) = params.get("value").and_then(Value::as_str) else {
                            reply_error(&mut stdout, id, -32602, "Model value must be an id");
                            continue;
                        };
                        if !matches!(value, "fast" | "capable") {
                            reply_error(&mut stdout, id, -32602, "Unsupported model");
                            continue;
                        }
                        model = value.to_owned();
                        thought_level = if model == "fast" { "low" } else { "balanced" }.into();
                    }
                    Some("thought_level") => {
                        let Some(value) = params.get("value").and_then(Value::as_str) else {
                            reply_error(&mut stdout, id, -32602, "Thought level must be an id");
                            continue;
                        };
                        let supported = if model == "fast" {
                            matches!(value, "low" | "medium")
                        } else {
                            matches!(value, "balanced" | "high")
                        };
                        if !supported {
                            reply_error(&mut stdout, id, -32602, "Unsupported thought level");
                            continue;
                        }
                        thought_level = value.to_owned();
                    }
                    _ => {
                        reply_error(&mut stdout, id, -32602, "Unknown config option");
                        continue;
                    }
                }
                reply(
                    &mut stdout,
                    id,
                    json!({
                        "configOptions": config_options(
                            &session_mode,
                            brave_mode,
                            &model,
                            &thought_level,
                        )
                    }),
                );
            }
            Some("session/prompt") => {
                if std::env::var("AMARCODE_MOCK_TERMINAL").is_ok() {
                    match run_terminal(&mut stdout, &mut input, &session_id, &cwd) {
                        Ok(()) => reply(&mut stdout, id, json!({"stopReason":"end_turn"})),
                        Err(error) => reply_error(&mut stdout, id, -32603, &error),
                    }
                    continue;
                }
                let text = extract_prompt_text(&params);
                let reply_text = format!("mock echo: {text}");
                if std::env::var("AMARCODE_MOCK_SUBAGENTS").is_ok() {
                    delegate_to_subagent(&mut stdout, &session_id);
                }
                if std::env::var("AMARCODE_MOCK_COMMANDS").is_ok() {
                    let commands = if text.starts_with("/review") {
                        json!([])
                    } else {
                        json!([{ "name": "review", "description": "Review the latest changes", "input": { "hint": "files to review" } }])
                    };
                    notify(
                        &mut stdout,
                        "session/update",
                        json!({
                            "sessionId": session_id,
                            "update": { "sessionUpdate": "available_commands_update", "availableCommands": commands }
                        }),
                    );
                }

                // Some ACP agents echo the prompt as a user-message update.
                // Clients already persist the submitted prompt, so this must
                // not create an assistant message.
                notify(
                    &mut stdout,
                    "session/update",
                    json!({
                        "sessionId": session_id,
                        "update": {
                            "sessionUpdate": "user_message_chunk",
                            "messageId": "mock-user-echo",
                            "content": { "type": "text", "text": text }
                        }
                    }),
                );

                // Use separate ACP message ids to model a progress/commentary
                // message followed by a final answer.
                notify(
                    &mut stdout,
                    "session/update",
                    json!({
                        "sessionId": session_id,
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "messageId": "mock-commentary",
                            "content": { "type": "text", "text": "mock progress." }
                        }
                    }),
                );
                notify(
                    &mut stdout,
                    "session/update",
                    json!({
                        "sessionId": session_id,
                        "update": {
                            "sessionUpdate": "tool_call",
                            "toolCallId": "mock-tool",
                            "title": "Mock tool"
                        }
                    }),
                );
                notify(
                    &mut stdout,
                    "session/update",
                    json!({
                        "sessionId": session_id,
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "messageId": "mock-final",
                            "content": { "type": "text", "text": reply_text }
                        }
                    }),
                );
                reply(&mut stdout, id, json!({ "stopReason": "end_turn" }));
            }
            Some("session/cancel")
                if std::env::var("AMARCODE_MOCK_SUBAGENTS").is_ok()
                    && params.get("sessionId") == Some(&json!(MOCK_SUBAGENT)) =>
            {
                // Cancelling a child stops its work but keeps it open.
                notify(
                    &mut stdout,
                    "session/update",
                    json!({
                        "sessionId": session_id,
                        "update": {
                            "sessionUpdate": "subagent_update",
                            "sessionId": MOCK_SUBAGENT,
                            "state": { "state": "idle", "stopReason": "cancelled" }
                        }
                    }),
                );
            }
            Some("session/cancel") | Some("session/close") | Some("session/load") => {
                reply(&mut stdout, id, json!({}));
            }
            Some(other) => {
                if id.is_some() {
                    reply_error(
                        &mut stdout,
                        id,
                        -32601,
                        &format!("Method not found: {other}"),
                    );
                }
            }
            None => {}
        }
    }
}

const MOCK_SUBAGENT: &str = "mock-subagent-1";

/// Announce a child session and send the kinds of traffic on it that must
/// stay out of the parent chat: a message, a title, usage and a tool call.
fn delegate_to_subagent(stdout: &mut impl Write, parent: &str) {
    let child_update = |stdout: &mut _, update: Value| {
        notify(
            stdout,
            "session/update",
            json!({ "sessionId": MOCK_SUBAGENT, "update": update }),
        )
    };
    notify(
        stdout,
        "session/update",
        json!({
            "sessionId": parent,
            "update": {
                "sessionUpdate": "subagent_update",
                "sessionId": MOCK_SUBAGENT,
                "title": "Test investigator",
                "description": "Investigates failing tests.",
                "capabilities": { "cancel": {} },
                "state": { "state": "running" }
            }
        }),
    );
    notify(
        stdout,
        "session/update",
        json!({
            "sessionId": parent,
            "update": {
                "sessionUpdate": "session_message",
                "messageId": "to-child-1",
                "senderSessionId": parent,
                "recipientSessionId": MOCK_SUBAGENT,
                "content": [{ "type": "text", "text": "Find the failing test." }]
            }
        }),
    );
    child_update(
        stdout,
        json!({
            "sessionUpdate": "agent_message_chunk",
            "messageId": "child-message",
            "content": { "type": "text", "text": "child-only text" }
        }),
    );
    child_update(
        stdout,
        json!({ "sessionUpdate": "session_info_update", "title": "Child session title" }),
    );
    child_update(
        stdout,
        json!({ "sessionUpdate": "usage_update", "used": 99999, "size": 100000 }),
    );
    child_update(
        stdout,
        json!({ "sessionUpdate": "tool_call", "toolCallId": "child-tool", "title": "Child tool" }),
    );
    notify(
        stdout,
        "session/update",
        json!({
            "sessionId": parent,
            "update": {
                "sessionUpdate": "subagent_update",
                "sessionId": MOCK_SUBAGENT,
                "state": { "state": "idle", "stopReason": "end_turn" }
            }
        }),
    );
}

fn config_options(mode: &str, brave_mode: bool, model: &str, thought_level: &str) -> Value {
    let thought_options = if model == "fast" {
        json!([
            { "value": "low", "name": "Low" },
            { "value": "medium", "name": "Medium" }
        ])
    } else {
        json!([
            { "value": "balanced", "name": "Balanced" },
            { "value": "high", "name": "High" }
        ])
    };
    json!([
        {
            "id": "mode",
            "name": "Session mode",
            "category": "mode",
            "type": "select",
            "currentValue": mode,
            "options": [
                { "value": "ask", "name": "Ask" },
                { "value": "code", "name": "Code" }
            ]
        },
        {
            "id": "brave_mode",
            "name": "Brave Mode",
            "type": "boolean",
            "currentValue": brave_mode
        },
        {
            "id": "model",
            "name": "Model",
            "category": "model",
            "type": "select",
            "currentValue": model,
            "options": [
                { "value": "fast", "name": "Fast" },
                { "value": "capable", "name": "Capable" }
            ]
        },
        {
            "id": "thought_level",
            "name": "Thought level",
            "category": "model_config",
            "type": "select",
            "currentValue": thought_level,
            "options": thought_options
        }
    ])
}

fn extract_prompt_text(params: &Value) -> String {
    if let Some(arr) = params.get("prompt").and_then(|v| v.as_array()) {
        return arr
            .iter()
            .filter_map(|block| block.get("text")?.as_str())
            .collect::<Vec<_>>()
            .join("");
    }
    params
        .get("prompt")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_owned()
}

fn reply(stdout: &mut impl Write, id: Option<Value>, result: Value) {
    let Some(id) = id else {
        return;
    };
    write_line(
        stdout,
        &json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": result,
        }),
    );
}

fn reply_error(stdout: &mut impl Write, id: Option<Value>, code: i64, message: &str) {
    let Some(id) = id else {
        return;
    };
    write_line(
        stdout,
        &json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": code, "message": message },
        }),
    );
}

fn notify(stdout: &mut impl Write, method: &str, params: Value) {
    write_line(
        stdout,
        &json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        }),
    );
}

fn write_line(stdout: &mut impl Write, value: &Value) {
    if let Ok(line) = serde_json::to_string(value) {
        let _ = writeln!(stdout, "{line}");
        let _ = stdout.flush();
    }
}

fn simple_hash(s: &str) -> u32 {
    s.bytes()
        .fold(0u32, |acc, b| acc.wrapping_mul(31).wrapping_add(b as u32))
}

fn client_request(
    output: &mut impl Write,
    input: &mut impl Iterator<Item = io::Result<String>>,
    id: &str,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    writeln!(
        output,
        "{}",
        json!({"jsonrpc":"2.0","id":id,"method":method,"params":params})
    )
    .map_err(|error| error.to_string())?;
    output.flush().map_err(|error| error.to_string())?;
    for line in input {
        let line = line.map_err(|error| error.to_string())?;
        let value: Value = serde_json::from_str(&line).map_err(|error| error.to_string())?;
        if value["id"] != id {
            continue;
        }
        if let Some(error) = value.get("error") {
            return Err(error.to_string());
        }
        return Ok(value["result"].clone());
    }
    Err("client disconnected".into())
}

fn run_terminal(
    output: &mut impl Write,
    input: &mut impl Iterator<Item = io::Result<String>>,
    session: &str,
    cwd: &str,
) -> Result<(), String> {
    #[cfg(unix)]
    let (command, args) = (
        "/bin/sh",
        vec![
            "-c",
            "printf 'first output\n'; sleep 0.5; printf 'last output\n'",
        ],
    );
    #[cfg(windows)]
    // Write LF explicitly. WriteLine uses Environment.NewLine (CRLF) and the
    // stream test compares the captured bytes to the Unix fixture.
    let (command, args) = ("powershell.exe", vec!["-NoProfile", "-NonInteractive", "-Command", "[Console]::Out.Write('first output' + [char]10); Start-Sleep -Milliseconds 500; [Console]::Out.Write('last output' + [char]10)"]);
    let raw_input = json!({"command":command,"args":args,"cwd":"."});
    notify(
        output,
        "session/update",
        json!({"sessionId":session,"update":{
        "sessionUpdate":"tool_call","toolCallId":"terminal-command","title":"Run test command","kind":"execute","status":"pending","rawInput":raw_input}}),
    );
    let permission = client_request(
        output,
        input,
        "permission-terminal",
        "session/request_permission",
        json!({
        "sessionId":session,"toolCall":{"toolCallId":"terminal-command","rawInput":raw_input},
        "options":[{"optionId":"allow-once","name":"Allow once","kind":"allow_once"}]}),
    )?;
    if permission.pointer("/outcome/optionId") != Some(&json!("allow-once")) {
        return Err("terminal permission denied".into());
    }
    let terminal = client_request(
        output,
        input,
        "create-terminal",
        "terminal/create",
        json!({"sessionId":session,"command":command,"args":args,"cwd":cwd,"outputByteLimit":4096}),
    )?;
    let terminal_id = &terminal["terminalId"];
    notify(
        output,
        "session/update",
        json!({"sessionId":session,"update":{
        "sessionUpdate":"tool_call_update","toolCallId":"terminal-command","status":"in_progress",
        "content":[{"type":"terminal","terminalId":terminal_id}]}}),
    );
    let params = json!({"sessionId":session,"terminalId":terminal_id});
    client_request(
        output,
        input,
        "wait-terminal",
        "terminal/wait_for_exit",
        params.clone(),
    )?;
    let captured = client_request(
        output,
        input,
        "output-terminal",
        "terminal/output",
        params.clone(),
    )?;
    assert!(captured["output"]
        .as_str()
        .is_some_and(|output| output.contains("first output") && output.contains("last output")));
    client_request(
        output,
        input,
        "release-terminal",
        "terminal/release",
        params,
    )?;
    // Deliberately replace terminal content with text, as real agents do. The
    // client's captured output must remain visible in compact chat summaries.
    notify(
        output,
        "session/update",
        json!({"sessionId":session,"update":{
        "sessionUpdate":"tool_call_update","toolCallId":"terminal-command","status":"completed",
        "content":[{"type":"content","content":{"type":"text","text":"Command finished"}}],"_meta":{"agent_marker":"finished"}}}),
    );
    notify(
        output,
        "session/update",
        json!({"sessionId":session,"update":{
        "sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Terminal command completed."}}}),
    );
    Ok(())
}
