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
      /** `to` when the chat's agent wrote to the subagent, else `from`. */
      direction: "to" | "from";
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
    case "session_message": {
      const id = asString(update.messageId);
      if (!id) return items;
      const text = "content" in update ? asText(update.content) : undefined;
      const direction =
        asString(update.recipientSessionId) === self ? "to" : "from";
      return upsert(
        items,
        { kind: "message", id, direction, text: text ?? "" },
        (current) =>
          current.kind === "message" && text !== undefined
            ? { ...current, text }
            : current,
      );
    }
    case "session_message_chunk": {
      const id = asString(update.messageId);
      const text = asText(update.content);
      if (!id || !text) return items;
      return upsert(
        items,
        { kind: "message", id, direction: "to", text },
        (current) =>
          current.kind === "message"
            ? { ...current, text: current.text + text }
            : current,
      );
    }
    default:
      return items;
  }
}

/**
 * Which subagent's transcript an update belongs to. A child's own traffic
 * carries its id; messages between sessions may arrive on the chat's session
 * and are filed under the subagent they were sent to or received from.
 */
export function subagentForUpdate(
  sessionId: string,
  update: Update,
  subagents: SubagentSession[],
  transcripts: SubagentTranscripts,
): string | undefined {
  const known = (id: string | undefined) =>
    id && subagents.some((subagent) => subagent.session_id === id)
      ? id
      : undefined;
  if (known(sessionId)) return sessionId;
  const participant =
    known(asString(update.recipientSessionId)) ??
    known(asString(update.senderSessionId));
  if (participant) return participant;
  // A chunk names only its message; find who that message is with.
  const messageId = asString(update.messageId);
  return Object.entries(transcripts).find(([, items]) =>
    items.some((item) => item.kind === "message" && item.id === messageId),
  )?.[0];
}

/** Transcripts for one chat's run; replaced when either changes. */
export const subagentTranscriptsAtom = atom<{
  chatId: string;
  runId: string;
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
    const current = get(subagentTranscriptsAtom);
    const bySession =
      current?.chatId === chatId && current.runId === runId
        ? current.bySession
        : {};
    const target = subagentForUpdate(sessionId, update, subagents, bySession);
    if (!target) return;
    const items = bySession[target] ?? [];
    const next = reduceSubagentUpdate(items, update, target);
    if (next === items) return;
    set(subagentTranscriptsAtom, {
      chatId,
      runId,
      bySession: { ...bySession, [target]: next },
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
