import { amarbotDaemon } from "./host";
import type { ClientLogLevel, ClientLogParams } from "@amarcode/protocol";

/** Identical entries within this window are logged once. */
const repeatWindowMs = 10_000;
/** Entries kept while the daemon is unreachable, sent once it answers. */
const maxPending = 50;
const maxDetailChars = 8_000;

const recent = new Map<string, number>();
let pending: ClientLogParams[] = [];
let flushing = false;

/** Readable details for anything thrown or passed as context. */
export function describeDetail(detail: unknown): string | undefined {
  if (detail === undefined || detail === null || detail === "")
    return undefined;
  if (detail instanceof Error) {
    const cause =
      detail.cause !== undefined
        ? `\ncause: ${describeDetail(detail.cause)}`
        : "";
    return `${detail.stack ?? `${detail.name}: ${detail.message}`}${cause}`.slice(
      0,
      maxDetailChars,
    );
  }
  if (typeof detail === "string") return detail.slice(0, maxDetailChars);
  try {
    return JSON.stringify(detail).slice(0, maxDetailChars);
  } catch {
    return String(detail).slice(0, maxDetailChars);
  }
}

async function flush() {
  if (flushing) return;
  flushing = true;
  try {
    while (pending.length) {
      const entry = pending[0]!;
      try {
        await amarbotDaemon().clientLog(entry);
      } catch (cause) {
        // Daemons before `client_log` reject the method: keeping entries
        // would only resend them, so drop the queue.
        if (/unknown method/i.test(String(cause))) pending = [];
        return;
      }
      pending.shift();
    }
  } finally {
    flushing = false;
  }
}

/**
 * Report an Amarbot warning or error to the daemon log, so it survives the
 * window. Never throws or waits: logging must not disturb the voice turn.
 */
export function amarbotLog(
  level: ClientLogLevel,
  message: string,
  context: { detail?: unknown; chatId?: string | null } = {},
): void {
  const text = message.trim();
  if (!text) return;
  const detail = describeDetail(context.detail);
  const key = `${level}\u0000${text}\u0000${detail ?? ""}`;
  const now = Date.now();
  for (const [entry, at] of recent)
    if (now - at > repeatWindowMs) recent.delete(entry);
  if (recent.has(key)) return;
  recent.set(key, now);

  (level === "error"
    ? console.error
    : level === "warn"
      ? console.warn
      : console.info)(
    `[amarbot] ${text}`,
    ...(context.detail === undefined ? [] : [context.detail]),
  );
  pending.push({
    level,
    source: "amarbot",
    message: text,
    ...(detail ? { detail } : {}),
    ...(context.chatId ? { chat_id: context.chatId } : {}),
  });
  if (pending.length > maxPending) pending = pending.slice(-maxPending);
  void flush();
}

/** Test hook: forget queued and recent entries. */
export function resetAmarbotLog() {
  recent.clear();
  pending = [];
  flushing = false;
}
