import { describe, expect, test } from "vitest";
import {
  activeSession,
  endSession,
  forgetConnection,
  launchLink,
  rememberConnection,
  savedConnections,
  startSession,
} from "./web-connections";

function memory() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
}
const TOKEN = "a".repeat(40);
const loc = (search: string, hash: string) => ({ search, hash });

describe("web connections", () => {
  test("remembers connections most recent first, with the token only when asked", () => {
    const store = memory();
    rememberConnection("wss://a.example/rpc", TOKEN, store, 1);
    rememberConnection("wss://b.example/rpc", undefined, store, 2);
    expect(savedConnections(store)).toEqual([
      { url: "wss://b.example/rpc", lastUsed: 2 },
      { url: "wss://a.example/rpc", token: TOKEN, lastUsed: 1 },
    ]);
    // Reconnecting without "remember" drops the stored token.
    rememberConnection("wss://a.example/rpc", undefined, store, 3);
    expect(savedConnections(store)[0]).toEqual({
      url: "wss://a.example/rpc",
      lastUsed: 3,
    });
  });

  test("forgetting removes the connection and its token", () => {
    const store = memory();
    rememberConnection("wss://a.example/rpc", TOKEN, store, 1);
    rememberConnection("wss://b.example/rpc", TOKEN, store, 2);
    forgetConnection("wss://a.example/rpc", store);
    expect(savedConnections(store).map((item) => item.url)).toEqual([
      "wss://b.example/rpc",
    ]);
    forgetConnection("wss://b.example/rpc", store);
    expect(store.data.size).toBe(0);
  });

  test("adopts the URL older builds remembered and ignores corrupt entries", () => {
    const store = memory();
    store.setItem(
      "amarcode-web-connections",
      JSON.stringify([
        { url: 1 },
        { url: "wss://x/rpc", lastUsed: 1, token: "short" },
      ]),
    );
    store.setItem("amarcode-web-url", "wss://old.example/rpc");
    expect(savedConnections(store)).toEqual([
      { url: "wss://old.example/rpc", lastUsed: 0 },
    ]);
    expect(store.getItem("amarcode-web-url")).toBeNull();
  });

  test("keeps the tab's session until it is ended", () => {
    const store = memory();
    expect(activeSession(store)).toBeUndefined();
    startSession({ url: "wss://a.example/rpc", token: TOKEN }, store);
    expect(activeSession(store)).toEqual({
      url: "wss://a.example/rpc",
      token: TOKEN,
    });
    endSession(store);
    expect(activeSession(store)).toBeUndefined();
  });

  test("reads launch links from the fragment, and only the URL from the query", () => {
    expect(
      launchLink(loc("", `#url=wss://a.example/rpc&token=${TOKEN}`)),
    ).toEqual({ url: "wss://a.example/rpc", token: TOKEN, present: true });
    expect(launchLink(loc(`?url=a.example&token=${TOKEN}`, ""))).toEqual({
      url: "wss://a.example",
      token: undefined,
      present: true,
    });
    expect(launchLink(loc("", ""))).toEqual({
      url: undefined,
      token: undefined,
      present: false,
    });
  });
});
