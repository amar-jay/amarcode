import { beforeEach, expect, it, vi } from "vitest";

import { installTestDaemon } from "./test-daemon";

const { daemon: daemonApi } = installTestDaemon();
import {
  appendAmarbotExchange,
  loadAmarbotHistory,
  parseAmarbotHistory,
  saveAmarbotHistory,
  syncAmarbotMemory,
} from "./history";

const store = new Map<string, string>();
const empty = { exchanges: [], constraints: [] };

beforeEach(() => {
  store.clear();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  });
  vi.mocked(daemonApi.getVoiceMemory).mockReset();
  vi.mocked(daemonApi.restoreVoiceMemory).mockReset();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

it("saves exchanges per chat and ignores blank ones", () => {
  appendAmarbotExchange("a", { user: " fix it ", reply: "Asked the agent." });
  appendAmarbotExchange("a", { user: "", reply: "nothing" });
  appendAmarbotExchange("b", { user: "status?", reply: "Still working." });
  expect(loadAmarbotHistory("a").exchanges).toEqual([
    { user: "fix it", reply: "Asked the agent." },
  ]);
  expect(loadAmarbotHistory("b").exchanges).toHaveLength(1);
});

it("keeps only the latest 200 exchanges", () => {
  saveAmarbotHistory("a", {
    exchanges: Array.from({ length: 250 }, (_, i) => ({
      user: `u${i}`,
      reply: `r${i}`,
    })),
  });
  const { exchanges } = loadAmarbotHistory("a");
  expect(exchanges).toHaveLength(200);
  expect(exchanges[0]!.user).toBe("u50");
});

it("treats corrupt storage as empty history", () => {
  expect(parseAmarbotHistory("{not json")).toEqual({ exchanges: [] });
  expect(
    parseAmarbotHistory(JSON.stringify({ exchanges: [{ user: 1 }, "x"] })),
  ).toEqual({ exchanges: [] });
});

it("restores the daemon's memory from saved history after a restart", async () => {
  saveAmarbotHistory("a", {
    exchanges: [{ user: "fix the build", reply: "Asked the agent.", at: 1 }],
    summary: "Earlier work.",
    constraints: ["no new dependencies"],
  });
  vi.mocked(daemonApi.getVoiceMemory).mockResolvedValue(empty);
  vi.mocked(daemonApi.restoreVoiceMemory).mockImplementation(
    async (_chatId, memory) => memory,
  );
  await syncAmarbotMemory("a");
  expect(daemonApi.restoreVoiceMemory).toHaveBeenCalledWith("a", {
    exchanges: [{ user: "fix the build", reply: "Asked the agent." }],
    summary: "Earlier work.",
    constraints: ["no new dependencies"],
  });
});

it("leaves memory the daemon already has and keeps its summary", async () => {
  appendAmarbotExchange("a", { user: "hi", reply: "Hello." });
  vi.mocked(daemonApi.getVoiceMemory).mockResolvedValue({
    exchanges: [{ user: "hi", reply: "Hello." }],
    summary: "Daemon summary.",
    constraints: [],
  });
  await syncAmarbotMemory("a");
  expect(daemonApi.restoreVoiceMemory).not.toHaveBeenCalled();
  expect(loadAmarbotHistory("a").summary).toBe("Daemon summary.");
});

it("shows the daemon's exchanges when this device has none", async () => {
  vi.mocked(daemonApi.getVoiceMemory).mockResolvedValue({
    exchanges: [{ user: "from another device", reply: "Done." }],
    constraints: [],
  });
  await syncAmarbotMemory("a");
  expect(loadAmarbotHistory("a").exchanges).toEqual([
    { user: "from another device", reply: "Done." },
  ]);
});

it("never throws when the daemon lacks the memory methods", async () => {
  vi.mocked(daemonApi.getVoiceMemory).mockRejectedValue(
    new Error("unknown method: get_voice_memory"),
  );
  await expect(syncAmarbotMemory("a")).resolves.toBeUndefined();
});
