import { beforeEach, expect, it, vi } from "vitest";

vi.mock("@/api", () => ({ daemonApi: { clientLog: vi.fn() } }));

import { daemonApi } from "@/api";
import { amarbotLog, resetAmarbotLog } from "./amarbot-log";

const clientLog = vi.mocked(daemonApi.clientLog);
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  resetAmarbotLog();
  clientLog.mockReset();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

it("sends warnings to the daemon log with their cause and chat", async () => {
  clientLog.mockResolvedValue();
  amarbotLog("error", "Transcription request failed", {
    detail: new Error("gateway timed out"),
    chatId: "chat-1",
  });
  await settle();
  expect(clientLog).toHaveBeenCalledTimes(1);
  const entry = clientLog.mock.calls[0]![0];
  expect(entry).toMatchObject({
    level: "error",
    source: "amarbot",
    message: "Transcription request failed",
    chat_id: "chat-1",
  });
  expect(entry.detail).toContain("gateway timed out");
});

it("logs a repeated entry once", async () => {
  clientLog.mockResolvedValue();
  amarbotLog("warn", "The microphone is sending only silence.");
  amarbotLog("warn", "The microphone is sending only silence.");
  await settle();
  expect(clientLog).toHaveBeenCalledTimes(1);
});

it("keeps entries while the daemon is unreachable and sends them later", async () => {
  clientLog.mockRejectedValueOnce(new Error("connection refused"));
  amarbotLog("warn", "first");
  await settle();
  clientLog.mockResolvedValue();
  amarbotLog("warn", "second");
  await settle();
  expect(clientLog.mock.calls.map(([entry]) => entry.message)).toEqual([
    "first",
    "first",
    "second",
  ]);
});

it("stops sending to a daemon without client_log", async () => {
  clientLog.mockRejectedValue(new Error("unknown method: client_log"));
  amarbotLog("warn", "first");
  await settle();
  clientLog.mockResolvedValue();
  amarbotLog("warn", "second");
  await settle();
  expect(clientLog.mock.calls.map(([entry]) => entry.message)).toEqual([
    "first",
    "second",
  ]);
});
