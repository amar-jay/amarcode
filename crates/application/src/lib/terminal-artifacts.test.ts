import { describe, expect, it } from "vitest";
import type { MessageDetail } from "@/types";
import { terminalArtifacts } from "./terminal-artifacts";

function message(
  updates: Record<string, unknown>[],
  status: MessageDetail["message"]["status"] = "streaming",
): MessageDetail {
  return {
    message: {
      id: "message",
      chat_id: "chat",
      agent_run_id: "run",
      role: "assistant",
      content: "",
      status,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:01Z",
    },
    agent_id: "agent",
    parts: updates.map((update, ordinal) => ({
      message_id: "message",
      ordinal,
      kind: "tool_call",
      content_json: JSON.stringify(update),
    })),
  };
}
const start = {
  sessionUpdate: "tool_call",
  toolCallId: "command",
  title: "Run echo",
  kind: "execute",
  status: "in_progress",
  rawInput: { command: "echo", args: ["hello world"] },
  content: [{ type: "terminal", terminalId: "terminal" }],
};
const update = (meta: Record<string, unknown>) => ({
  sessionUpdate: "tool_call_update",
  toolCallId: "command",
  _meta: meta,
});

describe("terminal artifacts", () => {
  it("replaces client snapshots and retains the exact command and final exit", () => {
    const [terminal] = terminalArtifacts(
      [
        message(
          [
            start,
            update({
              terminal_output: {
                terminal_id: "terminal",
                data: "first",
                truncated: false,
              },
            }),
            update({
              terminal_info: { terminal_id: "terminal", cwd: "/workspace" },
              terminal_output: {
                terminal_id: "terminal",
                data: "first\nlast",
                truncated: true,
              },
              terminal_exit: { terminal_id: "terminal", exit_code: 0 },
            }),
            {
              sessionUpdate: "tool_call_update",
              toolCallId: "command",
              status: "completed",
            },
          ],
          "complete",
        ),
      ],
      false,
    );
    expect(terminal).toMatchObject({
      command: "echo 'hello world'",
      cwd: "/workspace",
      output: "first\nlast",
      truncated: true,
      exitCode: 0,
      status: "completed",
    });
  });

  it("accumulates legacy metadata deltas without requiring update titles", () => {
    const [terminal] = terminalArtifacts(
      [
        message([
          start,
          update({
            terminal_output_delta: { terminal_id: "terminal", data: "first\n" },
          }),
          update({
            terminal_output_delta: { terminal_id: "terminal", data: "last\n" },
          }),
          update({ terminal_exit: { terminal_id: "terminal", exit_code: 2 } }),
        ]),
      ],
      true,
    );
    expect(terminal.output).toBe("first\nlast\n");
    expect(terminal.status).toBe("failed");
    expect(terminal.exitCode).toBe(2);
  });

  it("keeps deferred terminal summaries visible on chat reload", () => {
    const [terminal] = terminalArtifacts(
      [
        message(
          [
            {
              ...start,
              _deferred: true,
              status: "completed",
              _meta: {
                terminal_info: { terminal_id: "terminal", cwd: "/workspace" },
                terminal_exit: { terminal_id: "terminal", exit_code: 0 },
                terminal_output: { terminal_id: "terminal", truncated: false },
              },
            },
          ],
          "complete",
        ),
      ],
      false,
    );
    expect(terminal).toMatchObject({
      deferred: true,
      output: "",
      exitCode: 0,
      command: "echo 'hello world'",
    });
  });

  it("marks only the running tool call when a message is interrupted", () => {
    const command = (
      id: string,
      status: string,
      exitCode?: number,
    ): Record<string, unknown> => ({
      toolCallId: id,
      title: id,
      kind: "execute",
      status,
      rawInput: { command: id },
      content: [{ type: "terminal", terminalId: id }],
      ...(exitCode === undefined
        ? {}
        : {
            _meta: {
              terminal_exit: { terminal_id: id, exit_code: exitCode },
            },
          }),
    });
    const statuses = Object.fromEntries(
      terminalArtifacts(
        [
          message(
            [
              command("done", "completed", 0),
              command("broken", "failed", 1),
              command("current", "in_progress"),
            ],
            "interrupted",
          ),
        ],
        false,
      ).map((terminal) => [terminal.toolCallId, terminal.status]),
    );
    expect(statuses).toEqual({
      done: "completed",
      broken: "failed",
      current: "cancelled",
    });
  });

  it("does not turn every execute tool into a terminal and marks interrupted commands", () => {
    expect(
      terminalArtifacts(
        [
          message([
            { toolCallId: "unrelated", title: "Execute", kind: "execute" },
          ]),
        ],
        true,
      ),
    ).toEqual([]);
    expect(
      terminalArtifacts([message([start], "interrupted")], false)[0].status,
    ).toBe("cancelled");
  });
  it.each(["read", "read_file", "search", "edit", "fetch", "list_dir"])(
    "keeps %s tools out of terminal cards even with terminal metadata",
    (kind) => {
      expect(
        terminalArtifacts(
          [
            message([
              { ...start, kind, title: "Read file" },
              update({
                terminal_output: { terminal_id: "terminal", data: "contents" },
              }),
            ]),
          ],
          true,
        ),
      ).toEqual([]);
    },
  );

  it("honors a non-command kind received in a later update", () => {
    expect(
      terminalArtifacts(
        [message([start, { toolCallId: "command", kind: "read" }])],
        false,
      ),
    ).toEqual([]);
  });

  it("renders the display terminal claude-agent-acp sends in delta mode", () => {
    // Shape sent by @agentclientprotocol/claude-agent-acp when the client
    // advertises `_meta.terminal_output_delta`: the terminal id is the tool use
    // id, and the whole output arrives with the result.
    const id = "toolu_01";
    const [terminal] = terminalArtifacts(
      [
        message(
          [
            {
              sessionUpdate: "tool_call",
              toolCallId: id,
              title: "ls -la",
              kind: "execute",
              status: "pending",
              rawInput: { command: "ls -la", description: "List files" },
              content: [{ type: "terminal", terminalId: id }],
              _meta: {
                claudeCode: { toolName: "Bash" },
                terminal_info: { terminal_id: id },
              },
            },
            {
              sessionUpdate: "tool_call_update",
              toolCallId: id,
              status: "completed",
              content: [{ type: "terminal", terminalId: id }],
              _meta: {
                terminal_info: { terminal_id: id },
                terminal_output_delta: { terminal_id: id, data: "a\nb" },
                terminal_exit: { terminal_id: id, exit_code: 0, signal: null },
              },
            },
          ],
          "complete",
        ),
      ],
      false,
    );
    expect(terminal).toMatchObject({
      command: "ls -la",
      output: "a\nb",
      exitCode: 0,
      status: "completed",
    });
  });

  // Agents that run commands themselves and report the result without a
  // terminal. Shapes are trimmed from real sessions.
  const run = (
    updates: Record<string, unknown>[],
    status: MessageDetail["message"]["status"] = "complete",
  ) => terminalArtifacts([message(updates, status)], status === "streaming");
  const call = (input: Record<string, unknown>, extra = {}) => ({
    sessionUpdate: "tool_call",
    toolCallId: "call",
    kind: "execute",
    status: "pending",
    rawInput: input,
    ...extra,
  });
  const done = (fields: Record<string, unknown>) => ({
    sessionUpdate: "tool_call_update",
    toolCallId: "call",
    status: "completed",
    ...fields,
  });

  it.each([
    [
      "claude-acp without terminal metadata",
      { command: "ls", description: "List" },
      {
        content: [
          {
            type: "content",
            content: { type: "text", text: "```console\na\nb\n```" },
          },
        ],
        rawOutput: "a\nb",
      },
      { output: "a\nb" },
    ],
    [
      "cursor",
      { command: "ls" },
      { rawOutput: { exitCode: 0, stdout: "a\nb", stderr: "" } },
      { output: "a\nb", exitCode: 0 },
    ],
    [
      "antigravity",
      { CommandLine: "git diff", Cwd: "/repo" },
      {
        rawOutput: {
          commandLine: "git diff",
          exit_code: 1,
          combinedOutput: "diff",
          formatted_output: "diff",
        },
      },
      {
        command: "git diff",
        cwd: "/repo",
        output: "diff",
        exitCode: 1,
        status: "failed",
      },
    ],
    [
      "github-copilot",
      { command: "git status", description: "Status" },
      {
        content: [{ type: "content", content: { type: "text", text: " M a" } }],
        rawOutput: {
          content: " M a",
          detailedContent: " M a",
          contents: [{ type: "shell_exit", exitCode: 0, cwd: "/repo" }],
        },
      },
      { output: " M a", exitCode: 0, cwd: "/repo" },
    ],
    [
      "grok-build (output bytes)",
      { command: "echo hi", description: "Say hi", variant: "Bash" },
      {
        rawOutput: {
          type: "Bash",
          current_dir: "/repo",
          exit_code: 0,
          output: [104, 105],
          output_for_prompt: "exit: 0\nhi",
          signal: null,
          truncated: false,
        },
      },
      { output: "hi", cwd: "/repo", exitCode: 0 },
    ],
    [
      "muse-code",
      { command: "grep x", description: "Search" },
      {
        rawOutput: {
          exit_code: 0,
          terminal_status: "completed",
          output: "a:1",
          formatted_output: "a:1",
          truncated: true,
        },
      },
      { output: "a:1", exitCode: 0, truncated: true },
    ],
    [
      "opencode (output only in content)",
      { command: "sed -n 1p f", cwd: "/repo" },
      {
        content: [{ type: "content", content: { type: "text", text: "line" } }],
        rawOutput: {
          metadata: { status: "completed", truncated: false, exit: 0 },
        },
      },
      { output: "line", cwd: "/repo", exitCode: 0 },
    ],
  ])("shows %s commands as a terminal", (_agent, input, result, expected) => {
    const fields: Record<string, unknown> = input;
    const [terminal] = run([call(fields), done(result)]);
    expect(terminal).toMatchObject({
      toolCallId: "call",
      command: fields.command ?? fields.CommandLine,
      status: "completed",
      ...expected,
    });
  });

  it("reports a failed agent-run command and its error", () => {
    const [terminal] = run([
      call({ command: "cargo test", description: "Test" }),
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "call",
        status: "failed",
        rawOutput: { error: "tool_execution_failed", message: "denied" },
      },
    ]);
    expect(terminal).toMatchObject({ output: "denied", status: "failed" });
  });

  it("does not show the description as output while a command runs", () => {
    const [terminal] = run(
      [
        call({ command: "cargo test", description: "Run tests" }),
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "call",
          status: "in_progress",
          content: [
            { type: "content", content: { type: "text", text: "Run tests" } },
          ],
        },
      ],
      "streaming",
    );
    expect(terminal).toMatchObject({ output: "", status: "running" });
  });

  it("keeps the command from an earlier update when a later one omits rawInput", () => {
    const [terminal] = run([
      call({ command: "make" }),
      done({ rawOutput: { stdout: "ok" } }),
    ]);
    expect(terminal.command).toBe("make");
  });

  it("does not synthesize a terminal for non-command or command-less tools", () => {
    expect(
      run([
        { ...call({ command: "cat f" }), kind: "read" },
        done({ rawOutput: "contents" }),
      ]),
    ).toEqual([]);
    expect(run([call({ description: "nothing to run" })])).toEqual([]);
  });
});
