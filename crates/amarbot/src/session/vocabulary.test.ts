import { beforeEach, expect, it, vi } from "vitest";
import type { ChatDetail } from "@amarcode/protocol";
import { installTestDaemon } from "./test-daemon";

const { daemon } = installTestDaemon();
import {
  compactTerms,
  manifestTerms,
  messageTerms,
  resetVocabularyCache,
  vocabularyPrompt,
} from "./vocabulary";

beforeEach(() => {
  vi.clearAllMocks();
  resetVocabularyCache();
  daemon.getChat.mockResolvedValue({
    chat: { workspace_path: "/home/me/VoiceProject" },
    messages: [{ message: { content: "Discuss AudioWorklet please" } }],
  } as unknown as ChatDetail);
  daemon.listWorkspaceFiles.mockResolvedValue([
    "credentials/PrivateThing.txt",
    "node_modules/Unwanted/index.js",
    "a/b/c/d/TooDeep.ts",
    ".env",
    "package.json",
    "src/AmarBot/speech-hold.ts",
  ]);
  daemon.readWorkspaceFile.mockResolvedValue(
    JSON.stringify({ name: "voice-app", dependencies: { WebRTC: "1" } }),
  );
});

it("builds bounded hints from messages and the workspace, skipping private and deep entries", async () => {
  const prompt = await vocabularyPrompt("chat-1");
  expect(prompt).toMatch(/^Technical vocabulary: AudioWorklet, /);
  for (const term of [
    "AmarBot",
    "VoiceProject",
    "voice-app",
    "WebRTC",
    "speech-hold",
    "hold",
  ])
    expect(prompt).toContain(term);
  for (const term of ["PrivateThing", "Unwanted", "TooDeep", ".env"])
    expect(prompt).not.toContain(term);
  expect(daemon.readWorkspaceFile).toHaveBeenCalledExactlyOnceWith(
    "/home/me/VoiceProject",
    "package.json",
  );
  expect(daemon.getChat).toHaveBeenCalledWith("chat-1", true, false, {
    messageLimit: 6,
  });
});

it("reads the workspace once a minute at most", async () => {
  await vocabularyPrompt("chat-1");
  await vocabularyPrompt("chat-1");
  expect(daemon.listWorkspaceFiles).toHaveBeenCalledTimes(1);
});

it("still gives message hints when the workspace cannot be read", async () => {
  daemon.listWorkspaceFiles.mockRejectedValue(new Error("unavailable"));
  expect(await vocabularyPrompt("chat-1")).toBe(
    "Technical vocabulary: AudioWorklet",
  );
});

it("reads module names from Cargo and Go manifests", () => {
  expect(
    manifestTerms("Cargo.toml", '[package]\nname = "amarcode-daemon"'),
  ).toEqual(["amarcode-daemon"]);
  expect(manifestTerms("go.mod", "module github.com/amar/voicekit")).toEqual([
    "github.com",
    "amar",
    "voicekit",
  ]);
  expect(manifestTerms("package.json", "not json")).toEqual([]);
});

it("keeps technical words from messages", () => {
  expect(
    messageTerms(["Fix the speech_hold and AudioWorklet, plain words."]),
  ).toEqual(["speech_hold", "AudioWorklet"]);
});

it("deduplicates and limits terms, including non-Latin ones", () => {
  const result = compactTerms([
    "AmarBot",
    "amarbot",
    "src",
    ...Array.from({ length: 500 }, (_, i) => `术语${i}`),
  ]);
  expect(result.match(/AmarBot/gi)).toHaveLength(1);
  expect(result).not.toContain("src");
  expect([...result].length).toBeLessThanOrEqual(1000);
  expect(result.split(", ").length).toBeLessThanOrEqual(80);
});
