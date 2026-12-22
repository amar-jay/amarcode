import { amarbotDaemon, amarbotStorageKey } from "./host";
import type { VoiceMemorySnapshot } from "@amarcode/protocol";
import { amarbotLog } from "./log";

/**
 * Amarbot's conversation per chat, kept in localStorage on this device.
 *
 * The daemon holds Amarbot's working memory only in RAM, so a daemon restart
 * forgets it. This copy lets the panel show past exchanges and lets a resumed
 * call put the memory back (`restore_voice_memory`).
 */
export type AmarbotExchange = {
  user: string;
  reply: string;
  /** Milliseconds since the epoch; absent for exchanges read from the daemon. */
  at?: number;
};

export type AmarbotHistory = {
  exchanges: AmarbotExchange[];
  /** Daemon's rolling summary of older exchanges, last seen. */
  summary?: string;
  /** Daemon's standing user constraints, last seen. */
  constraints?: string[];
};

const maxExchanges = 200;
const maxChats = 100;
const prefix = "amarcode-amarbot-history:";

const historyKey = (chatId: string) => amarbotStorageKey(`${prefix}${chatId}`);
const indexKey = () => amarbotStorageKey("amarcode-amarbot-history-index");

const listeners = new Set<(chatId: string) => void>();

/** Called with a chat ID whenever that chat's saved history changes. */
export function subscribeAmarbotHistory(
  listener: (chatId: string) => void,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function readIndex(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(indexKey()) ?? "[]");
    return Array.isArray(value)
      ? value.filter((id): id is string => typeof id === "string")
      : [];
  } catch {
    return [];
  }
}

function isExchange(value: unknown): value is AmarbotExchange {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.user === "string" && typeof entry.reply === "string";
}

/** The stored text of a chat's history: a stable snapshot for React. */
export function amarbotHistorySnapshot(chatId: string): string | null {
  return localStorage.getItem(historyKey(chatId));
}

export function loadAmarbotHistory(chatId: string): AmarbotHistory {
  return parseAmarbotHistory(amarbotHistorySnapshot(chatId));
}

export function parseAmarbotHistory(raw: string | null): AmarbotHistory {
  try {
    const value: unknown = JSON.parse(raw ?? "null");
    if (!value || typeof value !== "object") return { exchanges: [] };
    const stored = value as Record<string, unknown>;
    return {
      exchanges: Array.isArray(stored.exchanges)
        ? stored.exchanges.filter(isExchange)
        : [],
      ...(typeof stored.summary === "string" && stored.summary
        ? { summary: stored.summary }
        : {}),
      ...(Array.isArray(stored.constraints)
        ? {
            constraints: stored.constraints.filter(
              (item): item is string => typeof item === "string",
            ),
          }
        : {}),
    };
  } catch {
    return { exchanges: [] };
  }
}

/** Save a chat's history, evicting the least recently used chats if full. */
export function saveAmarbotHistory(chatId: string, history: AmarbotHistory) {
  const trimmed: AmarbotHistory = {
    ...history,
    exchanges: history.exchanges.slice(-maxExchanges),
  };
  const index = [chatId, ...readIndex().filter((id) => id !== chatId)];
  while (index.length > maxChats)
    localStorage.removeItem(historyKey(index.pop()!));
  const value = JSON.stringify(trimmed);
  for (;;) {
    try {
      localStorage.setItem(historyKey(chatId), value);
      localStorage.setItem(indexKey(), JSON.stringify(index));
      break;
    } catch (cause) {
      // Storage full: drop the oldest other chat and try again.
      const evicted = index.length > 1 ? index.pop() : undefined;
      if (!evicted) {
        amarbotLog("warn", "Could not save Amarbot history", {
          detail: cause,
          chatId,
        });
        return;
      }
      localStorage.removeItem(historyKey(evicted));
    }
  }
  for (const listener of listeners) listener(chatId);
}

export function appendAmarbotExchange(
  chatId: string,
  exchange: AmarbotExchange,
) {
  const user = exchange.user.trim();
  const reply = exchange.reply.trim();
  if (!user || !reply) return;
  const history = loadAmarbotHistory(chatId);
  saveAmarbotHistory(chatId, {
    ...history,
    exchanges: [...history.exchanges, { ...exchange, user, reply }],
  });
}

function hasMemory(memory: VoiceMemorySnapshot) {
  return Boolean(
    memory.exchanges.length || memory.summary || memory.constraints.length,
  );
}

/** Keep the daemon's summary and constraints, and its exchanges if we have none. */
function rememberDaemonMemory(chatId: string, memory: VoiceMemorySnapshot) {
  if (!hasMemory(memory)) return;
  const local = loadAmarbotHistory(chatId);
  saveAmarbotHistory(chatId, {
    exchanges: local.exchanges.length
      ? local.exchanges
      : memory.exchanges.map(({ user, reply }) => ({ user, reply })),
    ...(memory.summary ? { summary: memory.summary } : {}),
    constraints: memory.constraints,
  });
}

/**
 * Bring this device's history and the daemon's memory for a chat together:
 * read the daemon's memory, and if it has none (it restarted, or the chat was
 * last used elsewhere), seed it from the saved history. Never throws.
 */
export async function syncAmarbotMemory(chatId: string): Promise<void> {
  try {
    const memory = await amarbotDaemon().getVoiceMemory(chatId);
    if (hasMemory(memory)) {
      rememberDaemonMemory(chatId, memory);
      return;
    }
    const local = loadAmarbotHistory(chatId);
    if (!local.exchanges.length && !local.summary) return;
    rememberDaemonMemory(
      chatId,
      await amarbotDaemon().restoreVoiceMemory(chatId, {
        exchanges: local.exchanges.map(({ user, reply }) => ({ user, reply })),
        ...(local.summary ? { summary: local.summary } : {}),
        constraints: local.constraints ?? [],
      }),
    );
  } catch (cause) {
    amarbotLog("warn", "Could not sync Amarbot memory with the daemon", {
      detail: cause,
      chatId,
    });
  }
}

/** After a turn, keep the daemon's latest summary and constraints. */
export async function refreshAmarbotMemory(chatId: string): Promise<void> {
  try {
    rememberDaemonMemory(chatId, await amarbotDaemon().getVoiceMemory(chatId));
  } catch {
    // Older daemons lack the method; the local exchanges are still saved.
  }
}
