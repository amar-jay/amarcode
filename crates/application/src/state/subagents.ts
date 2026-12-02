import { atom } from "jotai";
import type { JsonValue, SubagentSession } from "@/types";

/**
 * Live transcripts of ACP subagents (child sessions), built from the
 * daemon's `subagentSessionUpdate` events. The subagents themselves (title,
 * state, cancellability) come from the session snapshot; this holds only what
 * they said and did while the chat was open. It is not persisted.
 */
export type SubagentTranscriptItem =
  | { kind: "text"; id: string; text: string }
  | { kind: "tool"; id: string; title: string; status: string }
  | {
      kind: "message";
      id: string;
      /** Relative to the displayed child; unknown until participants are reported. */
      direction: "to" | "from" | "unknown";
      senderSessionId?: string;
      recipientSessionId?: string;
      senderMessageId?: string;
      recipientMessageId?: string;
      text: string;
    };

export type SubagentTranscripts = Record<string, SubagentTranscriptItem[]>;

const MAX_ITEMS = 200;

type Update = Record<string, JsonValue>;

const asText = (value: JsonValue | undefined): string => {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(asText).join("");
  if (value && typeof value === "object" && typeof value.text === "string")
    return value.text;
  return "";
};

const asString = (value: JsonValue | undefined) =>
  typeof value === "string" ? value : undefined;

function upsert(
  items: SubagentTranscriptItem[],
  item: SubagentTranscriptItem,
  merge: (current: SubagentTranscriptItem) => SubagentTranscriptItem,
) {
  const index = items.findIndex(
    (current) => current.kind === item.kind && current.id === item.id,
  );
  const next =
    index === -1
      ? [...items, item]
      : items.map((current, at) => (at === index ? merge(current) : current));
  return next.slice(-MAX_ITEMS);
}

/**
 * Fold one ACP `session/update` `update` into a transcript. `self` is the
 * session the transcript belongs to, so `session_message` direction can be told.
 */
export function reduceSubagentUpdate(
  items: SubagentTranscriptItem[],
  update: Update,
  self: string,
): SubagentTranscriptItem[] {
  switch (update.sessionUpdate) {
    case "agent_message_chunk": {
      const text = asText(update.content);
      if (!text) return items;
      const last = items.at(-1);
      const id = asString(update.messageId);
      // Without ids, consecutive chunks belong to the same message.
      if (last?.kind === "text" && (id === undefined || last.id === id))
        return [...items.slice(0, -1), { ...last, text: last.text + text }];
      return [
        ...items,
        { kind: "text" as const, id: id ?? `text-${items.length}`, text },
      ].slice(-MAX_ITEMS);
    }
    case "tool_call":
    case "tool_call_update": {
      const id = asString(update.toolCallId);
      if (!id) return items;
      const title = asString(update.title);
      const status = asString(update.status);
      return upsert(
        items,
        {
          kind: "tool",
          id,
          title: title ?? "Tool call",
          status: status ?? "pending",
        },
        (current) =>
          current.kind === "tool"
            ? {
                ...current,
                title: title ?? current.title,
                status: status ?? current.status,
              }
            : current,
      );
    }
    case "session_message":
    case "session_message_chunk": {
      const id = asString(update.messageId);
      if (!id) return items;
      const previous = items.find(
        (item) => item.kind === "message" && item.id === id,
      );
      const current = previous?.kind === "message" ? previous : undefined;
      const metadata = { ...current };
      for (const key of [
        "senderSessionId",
        "recipientSessionId",
        "senderMessageId",
        "recipientMessageId",
      ] as const) {
        if (update.sessionUpdate === "session_message" && key in update) {
          metadata[key] = asString(update[key]);
        }
      }
      const direction = messageDirection(metadata, self, self);
      const text =
        update.sessionUpdate === "session_message_chunk"
          ? (current?.text ?? "") + asText(update.content)
          : "content" in update
            ? asText(update.content)
            : (current?.text ?? "");
      const item: SubagentTranscriptItem = {
        ...metadata,
        kind: "message",
        id,
        direction,
        text,
      };
      return upsert(items, item, () => item);
    }
    default:
      return items;
  }
}

type Participants = { senderSessionId?: string; recipientSessionId?: string };

function messageDirection(
  message: Participants,
  target: string,
  source: string,
): "to" | "from" | "unknown" {
  if (message.senderSessionId === target) return "from";
  if (message.recipientSessionId === target) return "to";
  // On a child's incoming view the recipient may be omitted, and vice versa.
  if (source === target && message.senderSessionId) return "to";
  if (source === target && message.recipientSessionId) return "from";
  return "unknown";
}

/** Keep wire identities in their original session, even before participants arrive. */
export function projectSubagentTranscripts(
  sources: SubagentTranscripts,
  subagents: SubagentSession[],
): SubagentTranscripts {
  const result: SubagentTranscripts = {};
  const known = (id: string | undefined) =>
    subagents.some((child) => child.session_id === id);
  for (const [source, items] of Object.entries(sources)) {
    for (const item of items) {
      const target = known(source)
        ? source
        : item.kind === "message"
          ? known(item.recipientSessionId)
            ? item.recipientSessionId
            : known(item.senderSessionId)
              ? item.senderSessionId
              : undefined
          : undefined;
      if (!target) continue;
      // Prefer the child's incoming view when the parent explicitly links to it.
      if (
        source !== target &&
        item.kind === "message" &&
        sources[target]?.some(
          (view) =>
            view.kind === "message" &&
            ((item.senderSessionId === target &&
              item.senderMessageId === view.id) ||
              (item.recipientSessionId === target &&
                item.recipientMessageId === view.id) ||
              (view.senderSessionId === source &&
                view.senderMessageId === item.id) ||
              (view.recipientSessionId === source &&
                view.recipientMessageId === item.id)),
        )
      )
        continue;
      const projected = { ...item, id: JSON.stringify([source, item.id]) };
      if (projected.kind === "message")
        projected.direction = messageDirection(projected, target, source);
      (result[target] ??= []).push(projected);
    }
  }
  return Object.fromEntries(
    Object.entries(result).map(([id, items]) => [id, items.slice(-MAX_ITEMS)]),
  );
}

/** Transcripts for one chat's run; replaced when either changes. */
export const subagentTranscriptsAtom = atom<{
  chatId: string;
  runId: string;
  sources: SubagentTranscripts;
  bySession: SubagentTranscripts;
} | null>(null);

export const applySubagentSessionUpdateAtom = atom(
  null,
  (
    get,
    set,
    {
      chatId,
      runId,
      sessionId,
      update,
      subagents,
    }: {
      chatId: string;
      runId: string;
      sessionId: string;
      update: JsonValue;
      subagents: SubagentSession[];
    },
  ) => {
    if (!update || typeof update !== "object" || Array.isArray(update)) return;
    const isChild = subagents.some((child) => child.session_id === sessionId);
    const isMessage =
      update.sessionUpdate === "session_message" ||
      update.sessionUpdate === "session_message_chunk";
    if (!isChild && !isMessage) return;
    const current = get(subagentTranscriptsAtom);
    const sources =
      current?.chatId === chatId && current.runId === runId
        ? current.sources
        : {};
    const items = sources[sessionId] ?? [];
    const next = reduceSubagentUpdate(items, update, sessionId);
    if (next === items) return;
    const updated = { ...sources, [sessionId]: next };
    set(subagentTranscriptsAtom, {
      chatId,
      runId,
      sources: updated,
      bySession: projectSubagentTranscripts(updated, subagents),
    });
  },
);

/** The title of the subagent a permission or input request came from, if any. */
export function subagentRequester(
  details: JsonValue,
  subagents: SubagentSession[] | undefined,
): string | undefined {
  if (!details || typeof details !== "object" || Array.isArray(details))
    return undefined;
  const sessionId = details.sessionId;
  const subagent = subagents?.find((item) => item.session_id === sessionId);
  if (!subagent) return undefined;
  return subagent.title?.trim() || "Subagent";
}
