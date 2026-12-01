import type { MessageDetail } from "@/types";
import { exactCommand } from "@/lib/command-display";

export type TerminalArtifact = {
  key: string;
  toolCallId: string;
  terminalId: string;
  command: string;
  cwd?: string;
  output: string;
  truncated: boolean;
  exitCode?: number;
  signal?: string;
  status: "running" | "completed" | "failed" | "cancelled";
  deferred: boolean;
};

type ToolState = {
  kind?: string;
  name?: string;
  title?: string;
  input?: Record<string, unknown>;
  status?: string;
  terminals: Set<string>;
  /** Latest `rawOutput` and text content, for agents without a terminal. */
  rawOutput?: unknown;
  contentText?: string;
  deferred: boolean;
  messageStatus?: MessageDetail["message"]["status"];
};
const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;
const number = (value: unknown): number | undefined =>
  typeof value === "number" ? value : undefined;

/** Text, or UTF-8 bytes serialized as a number array (grok-build). */
function decoded(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte < 256)
  )
    return new TextDecoder().decode(new Uint8Array(value as number[]));
  return undefined;
}

/** The command line, under the names agents use for it. */
function commandOf(input: Record<string, unknown> | undefined) {
  const value =
    input?.command ??
    input?.cmd ??
    input?.command_line ??
    input?.commandLine ??
    input?.CommandLine;
  if (typeof value === "string" && value.trim())
    return exactCommand(value, input?.args);
  if (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((part) => typeof part === "string")
  )
    return exactCommand(value[0], value.slice(1));
  return undefined;
}

const shellExit = (raw: Record<string, unknown> | undefined) =>
  Array.isArray(raw?.contents)
    ? raw.contents.map(record).find((item) => item?.type === "shell_exit")
    : undefined;

/**
 * Command output from `rawOutput`, for agents that run commands themselves
 * and report the result instead of a terminal: a plain string (Claude),
 * stdout/stderr (Cursor), formatted or combined output (Muse, Antigravity),
 * output bytes (grok), metadata output (OpenCode), or content (Copilot).
 */
function rawOutputText(raw: unknown): string | undefined {
  if (typeof raw === "string") return raw;
  const value = record(raw);
  if (!value) return undefined;
  const stdout = text(value.stdout);
  const stderr = text(value.stderr);
  if (stdout !== undefined || stderr !== undefined)
    return [stdout, stderr].filter(Boolean).join("\n");
  return (
    decoded(value.formatted_output) ??
    decoded(value.combinedOutput) ??
    decoded(value.output) ??
    text(record(value.metadata)?.output) ??
    text(value.detailedContent) ??
    text(value.content) ??
    text(value.message)
  );
}

/** Text content, minus the ```console fence some agents wrap output in. */
function contentText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const parts = content
    .map((value) => record(record(value)?.content))
    .filter((value) => value?.type === "text")
    .map((value) => text(value?.text) ?? "");
  if (!parts.length) return undefined;
  const joined = parts.join("\n");
  const fenced = joined.match(/^```[a-z]*\n([\s\S]*?)\n?```\s*$/);
  return fenced ? fenced[1] : joined;
}

function terminalStatus(
  tool: ToolState,
  terminal: TerminalArtifact,
  messageStatus: MessageDetail["message"]["status"] | undefined,
  streaming: boolean,
): TerminalArtifact["status"] {
  const finished =
    tool.status === "completed" ||
    tool.status === "failed" ||
    tool.status === "cancelled" ||
    terminal.exitCode !== undefined ||
    Boolean(terminal.signal);
  if (finished)
    return tool.status === "cancelled"
      ? "cancelled"
      : tool.status === "failed" ||
          terminal.signal ||
          (terminal.exitCode !== undefined && terminal.exitCode !== 0)
        ? "failed"
        : "completed";
  if (tool.status === "cancelled" || messageStatus === "interrupted")
    return "cancelled";
  if (tool.status === "failed" || messageStatus === "failed") return "failed";
  return streaming ? "running" : "completed";
}

/**
 * ACP v1 terminal references, client snapshots, agent-owned metadata deltas,
 * and command tool calls from agents that report output without a terminal.
 */
export function terminalArtifacts(
  items: MessageDetail[],
  streaming: boolean,
): TerminalArtifact[] {
  const tools = new Map<string, ToolState>();
  const terminals = new Map<string, TerminalArtifact>();
  for (const item of items) {
    for (const part of [...item.parts].sort((a, b) => a.ordinal - b.ordinal)) {
      if (part.kind !== "tool_call") continue;
      let update: Record<string, unknown> | undefined;
      try {
        update = record(JSON.parse(part.content_json));
      } catch {
        continue;
      }
      if (!update) continue;
      const toolCallId = text(update.toolCallId);
      if (!toolCallId) continue;
      const tool = tools.get(toolCallId) ?? {
        terminals: new Set<string>(),
        deferred: false,
      };
      tool.kind = text(update.kind) ?? tool.kind;
      tool.name = text(update.name) ?? text(update.toolName) ?? tool.name;
      tool.title = text(update.title) ?? text(update.name) ?? tool.title;
      tool.input = record(update.rawInput) ?? tool.input;
      tool.status = text(update.status) ?? tool.status;
      if (update.rawOutput !== undefined && update.rawOutput !== null)
        tool.rawOutput = update.rawOutput;
      tool.contentText = contentText(update.content) ?? tool.contentText;
      tool.deferred ||= update._deferred === true;
      tool.messageStatus = item.message.status;
      tools.set(toolCallId, tool);
      const meta = record(update._meta);
      const info = record(meta?.terminal_info);
      const snapshot = record(meta?.terminal_output);
      const delta = record(meta?.terminal_output_delta);
      const exit = record(meta?.terminal_exit);
      for (const value of [info, snapshot, delta, exit]) {
        const id = text(value?.terminal_id);
        if (id) tool.terminals.add(id);
      }
      if (Array.isArray(update.content)) {
        for (const value of update.content) {
          const content = record(value);
          if (
            content?.type === "terminal" &&
            typeof content.terminalId === "string"
          )
            tool.terminals.add(content.terminalId);
        }
      }
      for (const terminalId of tool.terminals) {
        const key = `${toolCallId}:${terminalId}`;
        const terminal =
          terminals.get(key) ??
          ({
            key,
            terminalId,
            toolCallId,
            command: "Terminal",
            output: "",
            truncated: false,
            status: "running",
            deferred: false,
          } satisfies TerminalArtifact);
        if (typeof tool.input?.command === "string")
          terminal.command = exactCommand(tool.input.command, tool.input.args);
        else terminal.command = tool.title ?? terminal.command;
        terminal.cwd = text(info?.cwd) ?? text(tool.input?.cwd) ?? terminal.cwd;
        if (snapshot?.terminal_id === terminalId) {
          if (typeof snapshot.data === "string")
            terminal.output = snapshot.data;
          terminal.truncated = snapshot.truncated === true;
        }
        if (delta?.terminal_id === terminalId && typeof delta.data === "string")
          terminal.output += delta.data;
        const raw = record(update.rawOutput);
        const rawText = text(raw?.formatted_output) ?? text(raw?.output);
        if (rawText !== undefined) terminal.output = rawText;
        if (exit?.terminal_id === terminalId) {
          if (typeof exit.exit_code === "number")
            terminal.exitCode = exit.exit_code;
          terminal.signal = text(exit.signal) ?? terminal.signal;
        }
        const rawExit = raw?.exit_code ?? raw?.exitCode;
        if (typeof rawExit === "number") terminal.exitCode = rawExit;
        if (terminal.output.length > 1024 * 1024) {
          terminal.output = terminal.output.slice(-1024 * 1024);
          terminal.truncated = true;
        }
        terminal.deferred ||= update._deferred === true;
        terminal.status = terminalStatus(
          tool,
          terminal,
          item.message.status,
          streaming,
        );
        terminals.set(key, terminal);
      }
    }
  }
  // Most agents run commands themselves and send neither a client terminal nor
  // terminal metadata: show their command tool calls as a terminal as well.
  for (const [toolCallId, tool] of tools) {
    if (tool.terminals.size > 0 || tool.kind !== "execute") continue;
    const command = commandOf(tool.input);
    if (!command) continue;
    const raw = record(tool.rawOutput);
    const metadata = record(raw?.metadata);
    const exit = shellExit(raw);
    const description = text(tool.input?.description)?.trim();
    const fallback =
      tool.contentText?.trim() === description ? undefined : tool.contentText;
    const terminal: TerminalArtifact = {
      key: `${toolCallId}:command`,
      terminalId: toolCallId,
      toolCallId,
      command,
      cwd:
        text(tool.input?.cwd) ??
        text(tool.input?.Cwd) ??
        text(tool.input?.working_dir) ??
        text(tool.input?.workdir) ??
        text(raw?.current_dir) ??
        text(raw?.workingDir) ??
        text(exit?.cwd),
      output: rawOutputText(tool.rawOutput) ?? fallback ?? "",
      truncated: raw?.truncated === true || metadata?.truncated === true,
      exitCode:
        number(raw?.exit_code) ??
        number(raw?.exitCode) ??
        number(metadata?.exit) ??
        number(exit?.exitCode),
      signal: text(raw?.signal),
      status: "running",
      deferred: tool.deferred,
    };
    if (terminal.output.length > 1024 * 1024) {
      terminal.output = terminal.output.slice(-1024 * 1024);
      terminal.truncated = true;
    }
    terminal.status = terminalStatus(
      tool,
      terminal,
      tool.messageStatus,
      streaming,
    );
    terminals.set(terminal.key, terminal);
  }
  // Some agents attach terminal metadata to non-command tools. Their semantic
  // kind still belongs in reasoning, regardless of how the agent ran the tool.
  const reasoningTools = new Set([
    "read",
    "read_file",
    "list_dir",
    "search",
    "search_replace",
    "grep",
    "edit",
    "write_file",
    "delete",
    "move",
    "fetch",
    "web_search",
    "thinking",
    "think",
  ]);
  return [...terminals.values()].filter((terminal) => {
    const tool = tools.get(terminal.toolCallId);
    return ![tool?.kind, tool?.name].some(
      (value) =>
        value &&
        reasoningTools.has(value.trim().toLowerCase().replaceAll(" ", "_")),
    );
  });
}
