import { afterEach, expect, it, vi } from "vitest";
import { summarizeAgentReply } from "./agent-summary";

vi.mock("./log", () => ({ amarbotLog: vi.fn() }));

afterEach(() => vi.unstubAllGlobals());

it("extracts a spoken outcome when the summary service is unavailable", async () => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  const reply = "# Result\n\n**The build passed.** All tests ran successfully.";

  await expect(
    summarizeAgentReply(
      "Run the build and tests",
      reply,
      new AbortController().signal,
    ),
  ).resolves.toBe("The build passed. All tests ran successfully.");
});

it("states what is known when the reply contains only code", async () => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  const reply = "```sh\nnpm run build\n```";

  await expect(
    summarizeAgentReply("Run the build", reply, new AbortController().signal),
  ).resolves.toBe(
    "The agent finished and returned a reply. I couldn’t confirm the outcome from the reply.",
  );
});
