/**
 * Browser-side connection memory for the web client.
 *
 * - Saved connections (localStorage): daemon URLs used before, with their
 *   access token only when the user chose to remember it on this device.
 * - Active session (sessionStorage): the connection this tab is using, so a
 *   reload reconnects; it ends when the tab closes or the user disconnects.
 * - Launch links: `#url=<daemon url>&token=<access token>` connects at once.
 *   The fragment never reaches the web server, and it is removed from the
 *   address bar and history before connecting.
 */
import { connectBrowserDaemon, normalizeRemoteUrl } from "@/lib/browser-daemon";

export type SavedConnection = {
  url: string;
  token?: string;
  lastUsed: number;
};
export type ActiveSession = { url: string; token: string };
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const SAVED = "amarcode-web-connections";
const ACTIVE = "amarcode-web-session";
const LEGACY_URL = "amarcode-web-url";
const TOKEN = /^[A-Za-z0-9_-]{32,512}$/;

function parse(raw: string | null): unknown {
  try {
    return raw ? JSON.parse(raw) : undefined;
  } catch {
    return undefined;
  }
}

export function savedConnections(store: Store = localStorage) {
  const value = parse(store.getItem(SAVED));
  const list = (Array.isArray(value) ? value : []).flatMap(
    (item): SavedConnection[] =>
      item &&
      typeof item.url === "string" &&
      typeof item.lastUsed === "number" &&
      (item.token === undefined ||
        (typeof item.token === "string" && TOKEN.test(item.token)))
        ? [{ url: item.url, token: item.token, lastUsed: item.lastUsed }]
        : [],
  );
  // Older builds remembered a single URL without its token.
  const legacy = store.getItem(LEGACY_URL);
  if (legacy) {
    store.removeItem(LEGACY_URL);
    if (!list.some((item) => item.url === legacy)) {
      list.push({ url: legacy, lastUsed: 0 });
      store.setItem(SAVED, JSON.stringify(list));
    }
  }
  return list.sort((a, b) => b.lastUsed - a.lastUsed);
}

export function rememberConnection(
  url: string,
  token: string | undefined,
  store: Store = localStorage,
  now = Date.now(),
) {
  const rest = savedConnections(store).filter((item) => item.url !== url);
  const entry: SavedConnection = { url, lastUsed: now };
  if (token) entry.token = token;
  store.setItem(SAVED, JSON.stringify([entry, ...rest]));
}

export function forgetConnection(url: string, store: Store = localStorage) {
  const rest = savedConnections(store).filter((item) => item.url !== url);
  if (rest.length) store.setItem(SAVED, JSON.stringify(rest));
  else store.removeItem(SAVED);
}

export function activeSession(
  store: Store = sessionStorage,
): ActiveSession | undefined {
  const value = parse(store.getItem(ACTIVE)) as Partial<ActiveSession>;
  return typeof value?.url === "string" &&
    typeof value.token === "string" &&
    TOKEN.test(value.token)
    ? { url: value.url, token: value.token }
    : undefined;
}

export function startSession(
  session: ActiveSession,
  store: Store = sessionStorage,
) {
  store.setItem(ACTIVE, JSON.stringify(session));
}

export function endSession(store: Store = sessionStorage) {
  store.removeItem(ACTIVE);
}

/** Disconnect for good: a reload would otherwise resume the session. */
export function disconnectWeb() {
  endSession();
  window.location.reload();
}

/**
 * Connection details passed in the address: `url` and `token` from the
 * fragment, or `url` alone from the query string (a token in the query would
 * be sent to the web server, so it is ignored there). Bare hosts get `wss://`.
 */
export function launchLink(location: Pick<Location, "search" | "hash">) {
  const hash = new URLSearchParams(location.hash.replace(/^#/, ""));
  const query = new URLSearchParams(location.search);
  const raw = (hash.get("url") ?? query.get("url"))?.trim();
  const token = hash.get("token")?.trim() || undefined;
  const present =
    hash.has("url") ||
    hash.has("token") ||
    query.has("url") ||
    query.has("token");
  const url =
    raw && !/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? `wss://${raw}` : raw;
  return { url: url || undefined, token, present };
}

/** Connect, resume this connection on reload, and save it for next time. */
export async function openSession(url: string, token: string, keep: boolean) {
  await connectBrowserDaemon(url, token);
  const normalized = normalizeRemoteUrl(url);
  startSession({ url: normalized, token: token.trim() });
  rememberConnection(normalized, keep ? token.trim() : undefined);
}
