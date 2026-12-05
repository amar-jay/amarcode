import { DiffArtifact, diffArtifacts } from "@/components/diff-artifact-card";
import { MessageDetail, MessagePart } from "@/types";
import {
  FileText,
  Pencil,
  Trash2,
  Move,
  Search,
  Terminal,
  Globe,
  Wrench,
  type LucideIcon,
  Dot,
  ListTree,
} from "lucide-react";
import { exactCommand } from "@/lib/command-display";
import {
  terminalArtifacts,
  type TerminalArtifact,
} from "@/lib/terminal-artifacts";

const TOOL_KIND_ICONS = {
  read: FileText,
  read_file: FileText,
  edit: Pencil,
  delete: Trash2,
  list_dir: ListTree,
  move: Move,
  run_terminal_command: Terminal,
  search: Search,
  search_replace: Search,
  grep: Search,
  execute: Terminal,
  thinking: Dot,
  fetch: Globe,
  other: Wrench,
} as Record<ToolKind, LucideIcon>;

export type ToolKind =
  | "read"
  | "read_file"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "search_replace"
  | "grep"
  | "execute"
  | "thinking"
  | "fetch"
  | "other";

export function getToolKindIcon(kind?: ToolKind): LucideIcon {
  if (!kind) return Wrench;
  if (!(kind in TOOL_KIND_ICONS)) return Wrench;
  return TOOL_KIND_ICONS[kind];
}

//TODO: use proper one.
type ToolMessage = {
  _meta?: {
    terminal_info?: {
      cwd: string;
      terminal_id: string;
    };

    terminal_output_delta?: {
      data: string;
      terminal_id: string;
    };

    terminal_exit?: {
      exit_code: number;
      signal: string | null;
      terminal_id: string;
    };

    [key: string]: unknown;
  };

  sessionUpdate: "tool_call" | "tool_call_update";

  toolCallId: string;

  status?: "in_progress" | "completed" | "failed";

  kind?: string;

  title?: string;
  name?: string;
  toolName?: string;

  content?: Array<Record<string, unknown>>;

  rawInput?: {
    command?: string;
    args?: unknown[];
    cwd?: string;
    [key: string]: unknown;
  };

  rawOutput?: {
    exit_code: number;
    formatted_output: string;
  };

  [key: string]: unknown;
};

/** One user bubble, or one assistant turn (many ACP messages collapsed). */
export type ChatBlock =
  | { kind: "user"; key: string; item: MessageDetail }
  | {
      kind: "assistant";
      key: string;
      items: MessageDetail[];
      content: string;
      streaming: boolean;
      status: string;
      timeline: TimelineStep[];
      entries: AssistantEntry[];
      diffs: DiffArtifact[];
      terminals: TerminalArtifact[];
      agentId: string | null;
      /** The model that wrote the end of this reply, when the agent said. */
      model: string | null;
      startedAt: string;
      completedAt: string;
    };

/** Who wrote a reply: the agent, and the model when the agent reported one. */
export type ReplyAuthor = { agentId: string | null; model: string | null };

/**
 * Whether `next` was written by a different agent or model than `previous`.
 * An unknown model (older messages, agents without a model choice) is never
 * a change on its own.
 */
export function authorChanged(
  previous: ReplyAuthor | null,
  next: ReplyAuthor,
): boolean {
  if (!previous) return false;
  if (previous.agentId && next.agentId && previous.agentId !== next.agentId)
    return true;
  return Boolean(previous.model && next.model && previous.model !== next.model);
}

export type TimelineStep = {
  key: string;
  label: string;
  kind: string;
  description?: string;
  icon?: LucideIcon;
  status: "complete" | "active";
};

export type AssistantEntry =
  | { kind: "reasoning"; key: string; steps: TimelineStep[] }
  | { kind: "diff"; key: string; artifact: DiffArtifact }
  | { kind: "terminal"; key: string; terminal: TerminalArtifact }
  | { kind: "text"; key: string; content: string }
  /** The agent switched model partway through this reply. */
  | { kind: "handoff"; key: string; model: string };

/**
 * Combine consecutive reasoning entries into one, as happens once the entries
 * between them (such as terminals in compact mode) are hidden. Only finished
 * reasoning is combined: when `streaming`, the trailing entry is still running
 * and keeps its own block. The combined entry keeps the first entry's key so
 * its open state carries over.
 */
export function mergeCompletedReasoning(
  entries: AssistantEntry[],
  streaming: boolean,
): AssistantEntry[] {
  const merged: AssistantEntry[] = [];
  for (const [index, entry] of entries.entries()) {
    const previous = merged.at(-1);
    const running = streaming && index === entries.length - 1;
    if (
      entry.kind === "reasoning" &&
      previous?.kind === "reasoning" &&
      !running
    )
      merged[merged.length - 1] = {
        ...previous,
        steps: [...previous.steps, ...entry.steps],
      };
    else merged.push(entry);
  }
  return merged;
}

/** Place tool snapshots at their first occurrence, rather than at completion. */
function orderedEntries(
  block: Extract<ChatBlock, { kind: "assistant" }>,
  prompt: string,
): AssistantEntry[] {
  const entries: AssistantEntry[] = [];
  const seenTools = new Set<string>();
  const steps = new Map(block.timeline.map((step) => [step.key, step]));
  let leadingText = true;
  const addText = (key: string, content: string) => {
    if (leadingText) content = removeLeadingPromptEcho(content, prompt);
    if (!content.trim()) return;
    leadingText = false;
    entries.push({ kind: "text", key, content });
  };
  let model: string | null = null;
  for (const { message, parts, model: itemModel } of block.items) {
    if (itemModel) {
      if (model && model !== itemModel)
        entries.push({
          kind: "handoff",
          key: `${message.id}-handoff`,
          model: itemModel,
        });
      model = itemModel;
    }
    for (const part of [...parts].sort((a, b) => a.ordinal - b.ordinal)) {
      const key = `${message.id}-${part.kind === "thinking" ? "thinking" : "tool"}-${part.ordinal}`;
      if (part.kind === "text") {
        addText(`${message.id}-text-${part.ordinal}`, partText(part) ?? "");
        continue;
      }
      if (part.kind === "tool_call") {
        let toolId: string;
        try {
          const value = JSON.parse(part.content_json);
          toolId =
            value.toolCallId ?? value.tool_call_id ?? `part-${part.ordinal}`;
        } catch {
          continue;
        }
        if (seenTools.has(toolId)) continue;
        const diffs = block.diffs.filter((diff) => diff.toolCallId === toolId);
        const terminals = block.terminals.filter(
          (terminal) => terminal.toolCallId === toolId,
        );
        if (diffs.length || terminals.length) {
          seenTools.add(toolId);
          for (const artifact of diffs)
            entries.push({
              kind: "diff",
              key: `diff-${artifact.key}`,
              artifact,
            });
          for (const terminal of terminals)
            entries.push({
              kind: "terminal",
              key: `terminal-${terminal.key}`,
              terminal,
            });
          continue;
        }
      }
      const step = steps.get(key);
      if (!step) continue;
      const previous = entries.at(-1);
      if (previous?.kind === "reasoning") previous.steps.push(step);
      else entries.push({ kind: "reasoning", key: step.key, steps: [step] });
    }
    // Older messages may have only the aggregate content and no text parts.
    if (!parts.some((part) => part.kind === "text"))
      addText(`${message.id}-text`, message.content);
  }
  return entries;
}

function partText(part: MessagePart): string | null {
  try {
    const value: unknown = JSON.parse(part.content_json);
    return typeof value === "object" &&
      value !== null &&
      "text" in value &&
      typeof value.text === "string" &&
      Boolean(value.text.trim())
      ? value.text
      : null;
  } catch {
    return null;
  }
}

function stringed(value: unknown, fallback: string): string {
  return typeof value === "string" ? value.trim() : fallback;
}
function getToolLabel(msg: ToolMessage): string | undefined {
  switch ("string") {
    case typeof msg.title:
      return msg.title?.trim();
    case typeof msg.name:
      return msg.name?.trim();
    case typeof msg.toolName:
      return msg.toolName?.trim();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toolSummary(
  part: MessagePart,
  _verbose: boolean,
  thinking: ReadonlyMap<string, ToolMessage>,
) {
  try {
    const value = JSON.parse(part.content_json);
    if (typeof value !== "object" || value === null) return null;
    const record = thinking.get(value.toolCallId) ?? (value as ToolMessage);
    const label = getToolLabel(record);
    if (!label) return null;
    const id = stringed(record.toolCallId, label);
    if (record.kind === "think" || record.kind === "thinking") {
      const text = (record.content ?? [])
        .flatMap((entry) => {
          const content = entry.type === "content" ? entry.content : entry;
          return isRecord(content) &&
            content.type === "text" &&
            typeof content.text === "string"
            ? [content.text]
            : [];
        })
        .join("\n");
      return {
        id,
        label: text.trim() ? text : label,
        kind: "thinking" as const,
      };
    }
    if (!record.kind) {
      record.kind = cleanToolTitle(label).toLocaleLowerCase();
    }
    const kind = stringed(
      record.kind,
      stringed(record.label, "other"),
    ) as ToolKind;

    // Commands are security-sensitive: always show the exact executable and argv.
    if (
      isRecord(record.rawInput) &&
      typeof record.rawInput.command === "string"
    ) {
      const command = exactCommand(
        stringed(record.rawInput.command, stringed(record.command, label)),
        record.rawInput.args,
      );
      return { id, label: command, kind };
    }
    return { id, label, kind };
  } catch {
    return null;
  }
}

export function cleanToolTitle(value: string): string {
  const result = value.trim().replace(/^[\r\n\s]*\*\*+|\*\*+[\r\n\s]*$/g, "");
  return result.trim();
}

export function cleanThinking(value: string): string {
  const sp = value.trim().split(/\r?\n+/);
  return sp.map((s) => cleanToolTitle(s)).join("\n");
}

export function assistantMessageTone(
  content: string,
): "warning" | "error" | null {
  const text = content.trim();
  if (/^(error|failed|failure|unable to|cannot |can't )/i.test(text))
    return "error";
  if (/^(warning|caution|notice)/i.test(text)) return "warning";
  return null;
}

/** Hide the exact prompt echo produced by older daemon versions. */
function removeLeadingPromptEcho(content: string, prompt: string): string {
  const echoedPrompt = prompt.trim();
  return echoedPrompt && content.startsWith(echoedPrompt)
    ? content.slice(echoedPrompt.length).trimStart()
    : content;
}

/** Keep an initial notice distinct from the assistant's actual response. */
export function splitLeadingWarning(
  content: string,
): { warning: string; response: string } | null {
  const paragraphs = content.trim().split(/\n\s*\n/);
  const [warning, ...response] = paragraphs;

  if (
    !warning ||
    !response.length ||
    !/^(warning|caution|notice)/i.test(warning)
  ) {
    return null;
  }

  return { warning, response: response.join("\n\n") };
}

function buildTimeline(
  items: MessageDetail[],
  streaming: boolean,
  verbose: boolean,
  diffToolCallIds: ReadonlySet<string>,
): TimelineStep[] {
  const seenTools = new Set<string>();
  const steps: TimelineStep[] = [];
  // ACP think tools carry cumulative text snapshots. Keep the latest snapshot
  // at the initial tool position, including updates without a title or kind.
  const thinking = new Map<string, ToolMessage>();
  for (const { parts } of items) {
    for (const part of [...parts].sort((a, b) => a.ordinal - b.ordinal)) {
      if (part.kind !== "tool_call") continue;
      try {
        const value = JSON.parse(part.content_json);
        if (!isRecord(value) || typeof value.toolCallId !== "string") continue;
        if (
          value.kind !== "think" &&
          value.kind !== "thinking" &&
          !thinking.has(value.toolCallId)
        )
          continue;
        thinking.set(value.toolCallId, {
          ...thinking.get(value.toolCallId),
          ...value,
        } as ToolMessage);
      } catch {
        // Ignore malformed activity, as with ordinary tool summaries.
      }
    }
  }

  for (const { message, parts } of items) {
    const ordered = parts
      .filter((part) => part.kind === "thinking" || part.kind === "tool_call")
      .sort((left, right) => left.ordinal - right.ordinal);

    for (const part of ordered) {
      if (part.kind === "thinking") {
        const text = partText(part);
        if (!text?.trim()) continue;
        // Compact mode: skip very short status-style thoughts that only add noise.
        if (!verbose && text.trim().length < 8) continue;
        steps.push({
          key: `${message.id}-thinking-${part.ordinal}`,
          label: text,
          kind: "thinking",
          status: "complete",
        });
        continue;
      }
      const tool = toolSummary(part, verbose, thinking);
      if (!tool || seenTools.has(tool.id) || diffToolCallIds.has(tool.id))
        continue;
      seenTools.add(tool.id);
      steps.push({
        key: `${message.id}-tool-${part.ordinal}`,
        label: tool.label,
        icon: getToolKindIcon(tool.kind),
        kind: tool.kind,
        status:
          streaming && message.status === "streaming" ? "active" : "complete",
      });
    }
  }
  return steps;
}

export type ChatBlockCache = Map<
  string,
  {
    block: Extract<ChatBlock, { kind: "assistant" }>;
    verbose: boolean;
    prompt: string;
  }
>;

/**
 * ACP may emit several assistant messages per turn (commentary vs final, or
 * per-messageId streams). Render them as one bubble so the UI doesn't look
 * like interleaved "Reasoning…" islands.
 */
export function groupChatBlocks(
  messages: MessageDetail[],
  turnWorking: boolean,
  verbose: boolean,
  cache?: ChatBlockCache,
): ChatBlock[] {
  const blocks: ChatBlock[] = [];

  for (const item of messages) {
    if (item.message.role === "user") {
      blocks.push({ kind: "user", key: item.message.id, item });
      continue;
    }
    if (item.message.role !== "assistant") continue;

    // Skip empty assistant shells, they only produce orphan "Thinking…" rows.
    const hasText = Boolean(item.message.content.trim());
    const hasParts = item.parts.some(
      (part) => part.kind === "thinking" || part.kind === "tool_call",
    );
    const hasDiff = diffArtifacts(item.parts).length > 0;
    if (!hasText && !hasParts && !hasDiff) continue;

    const runId = item.message.agent_run_id;
    const prev = blocks[blocks.length - 1];
    const canMerge =
      prev?.kind === "assistant" &&
      runId != null &&
      prev.items[0]?.message.agent_run_id === runId;

    if (canMerge && prev.kind === "assistant") {
      prev.items.push(item);
      continue;
    }

    blocks.push({
      kind: "assistant",
      key: item.message.id,
      items: [item],
      content: "",
      streaming: false,
      status: item.message.status,
      timeline: [],
      entries: [],
      diffs: [],
      terminals: [],
      agentId: item.agent_id,
      model: null,
      startedAt: item.message.created_at,
      completedAt: item.message.updated_at,
    });
  }

  // Materialize merged fields.
  for (const [index, block] of blocks.entries()) {
    if (block.kind !== "assistant") continue;
    const preceding = blocks[index - 1];
    const prompt =
      preceding?.kind === "user" &&
      preceding.item.message.agent_run_id ===
        block.items[0]?.message.agent_run_id
        ? preceding.item.message.content
        : "";
    // Message statuses can lag behind turn completion. Only the current
    // turn's trailing block may animate; historical chunks are not liveness.
    const streaming =
      turnWorking &&
      block.items.some(
        (item) => item.message.id === messages.at(-1)?.message.id,
      );
    const cached = cache?.get(block.key);
    if (
      cached &&
      cached.verbose === verbose &&
      cached.prompt === prompt &&
      cached.block.streaming === streaming &&
      cached.block.items.length === block.items.length &&
      cached.block.items.every((item, i) => item === block.items[i])
    ) {
      blocks[index] = cached.block;
      continue;
    }
    block.content = block.items
      .map((item) => item.message.content)
      .filter((text) => text.trim())
      .join("\n\n---\n\n");
    const previous = blocks[index - 1];
    if (
      previous?.kind === "user" &&
      previous.item.message.agent_run_id ===
        block.items[0]?.message.agent_run_id
    ) {
      block.content = removeLeadingPromptEcho(
        block.content,
        previous.item.message.content,
      );
    }
    block.streaming = streaming;
    block.status = block.items.some((item) => item.message.status === "failed")
      ? "failed"
      : block.items.some((item) => item.message.status === "interrupted")
        ? "interrupted"
        : block.streaming
          ? "streaming"
          : "complete";
    block.diffs = block.items.flatMap((item) => diffArtifacts(item.parts));
    block.terminals = terminalArtifacts(block.items, block.streaming);
    block.timeline = buildTimeline(
      block.items,
      block.streaming,
      verbose,
      new Set([
        ...block.diffs.map((artifact) => artifact.toolCallId),
        ...block.terminals.map((terminal) => terminal.toolCallId),
      ]),
    );
    block.entries = orderedEntries(
      block,
      previous?.kind === "user" &&
        previous.item.message.agent_run_id ===
          block.items[0]?.message.agent_run_id
        ? previous.item.message.content
        : "",
    );
    block.agentId = block.items.find((item) => item.agent_id)?.agent_id ?? null;
    block.model = block.items.findLast((item) => item.model)?.model ?? null;
    block.startedAt =
      previous?.kind === "user"
        ? previous.item.message.created_at
        : (block.items[0]?.message.created_at ?? block.startedAt);
    block.completedAt =
      block.items[block.items.length - 1]?.message.updated_at ??
      block.startedAt;
    cache?.set(block.key, { block, verbose, prompt });
  }

  if (cache) {
    const keys = new Set(blocks.map((block) => block.key));
    for (const key of cache.keys()) if (!keys.has(key)) cache.delete(key);
  }
  return blocks;
}

/**
 * Where the chat moved to a different agent or model, keyed by the block the
 * marker goes before: the prompt that started the reply, or the reply itself.
 */
export function replyHandoffs(blocks: ChatBlock[]): Map<string, ReplyAuthor> {
  const handoffs = new Map<string, ReplyAuthor>();
  let previous: ReplyAuthor | null = null;
  for (const [index, block] of blocks.entries()) {
    if (block.kind !== "assistant") continue;
    const first: ReplyAuthor = {
      agentId: block.agentId,
      model: block.items.find((item) => item.model)?.model ?? null,
    };
    if (authorChanged(previous, first)) {
      const prompt = blocks[index - 1];
      const anchor =
        prompt?.kind === "user" &&
        prompt.item.message.agent_run_id ===
          block.items[0]?.message.agent_run_id
          ? prompt
          : block;
      handoffs.set(anchor.key, first);
    }
    previous = { agentId: block.agentId, model: block.model };
  }
  return handoffs;
}
