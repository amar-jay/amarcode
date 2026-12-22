import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceContext } from "@amarcode/protocol";
import { installTestDaemon } from "./test-daemon";

const { daemon } = installTestDaemon();
import {
  conversation,
  decide,
  MAX_REPLY_CHARS,
  narrateProgress,
  parseJudgement,
  readStream,
  relevantExchange,
  reportResult,
  type SpeechSituation,
} from "./brain";

const context = (extra: Partial<VoiceContext> = {}): VoiceContext => ({
  agent: "finished",
  messages: [
    { role: "user", text: "Fix the failing build." },
    { role: "assistant", text: "Done. The build passes now." },
  ],
  workspace: {
    branch: "main",
    uncommitted_changes: [{ path: "app.rs", status: "M" }],
  },
  activity: [],
  plan: null,
  memory: { recent: [], older: [], constraints: [] },
  ...extra,
});
const calm: SpeechSituation = {
  agent: "finished",
  speaking: false,
  screen: true,
};
const busy: SpeechSituation = {
  agent: "working",
  speaking: false,
  screen: true,
};
const signal = () => new AbortController().signal;

/** Answer every model call with `content`, recording request bodies. */
function answer(...contents: string[]) {
  const bodies: Record<string, unknown>[] = [];
  const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    const content = contents[Math.min(bodies.length - 1, contents.length - 1)];
    return Response.json({ choices: [{ message: { content } }] });
  });
  vi.stubGlobal("fetch", fetch);
  return { fetch, bodies };
}

function sse(parts: string[], done = true) {
  const encoder = new TextEncoder();
  const wire =
    parts
      .map(
        (part) =>
          `data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`,
      )
      .join("") + (done ? "data: [DONE]\n\n" : "");
  return new ReadableStream<Uint8Array>({
    start(controller) {
      // Split mid-line to exercise buffering.
      const bytes = encoder.encode(wire);
      controller.enqueue(bytes.slice(0, 7));
      controller.enqueue(bytes.slice(7));
      controller.close();
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.unstubAllGlobals());

describe("parseJudgement", () => {
  it("maps labels to judgements", () => {
    expect(parseJudgement("APPROVE")).toEqual({ kind: "approve" });
    expect(() => parseJudgement("APPROVE some other action")).toThrow();
    expect(parseJudgement("TASK")).toEqual({
      kind: "task",
      handoff: undefined,
    });
    expect(parseJudgement(" task.")).toEqual({
      kind: "task",
      handoff: undefined,
    });
    expect(parseJudgement("CHAT: Hey! I'm here.")).toEqual({
      kind: "chat",
      reply: "Hey! I'm here.",
    });
    expect(parseJudgement("chat - Still on the settings page.")).toEqual({
      kind: "chat",
      reply: "Still on the settings page.",
    });
    expect(parseJudgement("CHAT")).toEqual({ kind: "chat" });
    expect(parseJudgement("CLARIFY: Which workspace file?")).toEqual({
      kind: "clarify",
      question: "Which workspace file?",
    });
    expect(() => parseJudgement("CLARIFY:")).toThrow();
    expect(parseJudgement("REPLACE")).toEqual({
      kind: "control",
      action: "replace",
    });
    expect(parseJudgement("STOP")).toEqual({
      kind: "control",
      action: "stop_work",
    });
    expect(parseJudgement("QUIET")).toEqual({
      kind: "control",
      action: "stop_speaking",
    });
    expect(parseJudgement("Wait.")).toEqual({
      kind: "control",
      action: "pause",
    });
    expect(parseJudgement("CONTINUE")).toEqual({
      kind: "control",
      action: "resume",
    });
    expect(parseJudgement("Ack")).toEqual({
      kind: "control",
      action: "backchannel",
    });
    expect(parseJudgement("NO")).toEqual({ kind: "not_addressed" });
    expect(() => parseJudgement("Maybe")).toThrow();
    const long = parseJudgement(`CHAT: ${"a".repeat(MAX_REPLY_CHARS + 20)}`);
    expect(long.kind === "chat" && [...long.reply!].length).toBe(
      MAX_REPLY_CHARS + 1,
    );
  });

  it("reads handoffs with spoken lines and constraints in either order", () => {
    const expected = {
      kind: "task",
      handoff: {
        prompt:
          "In crates/amarbot, fix the failing import in daemon-turn.ts.\nRun bun test to confirm.",
        say: "On it: I'll fix the import in the web client.",
        constraints: ["No new dependencies"],
      },
    };
    for (const order of [
      'SAY: On it: I\'ll fix the import in the web client.\nCONSTRAINTS: ["No new dependencies"]',
      'CONSTRAINTS: ["No new dependencies"]\nSAY: On it: I\'ll fix the import in the web client.',
    ]) {
      expect(
        parseJudgement(
          `TASK: In crates/amarbot, fix the failing import in daemon-turn.ts.\nRun bun test to confirm.\n${order}`,
        ),
      ).toEqual(expected);
    }
    expect(() =>
      parseJudgement("TASK: Fix it.\nCONSTRAINTS: not json"),
    ).toThrow();
    expect(() => parseJudgement('TASK\nCONSTRAINTS: ["x"]')).toThrow();
    expect(
      parseJudgement(
        "REPLACE: Revert the settings change instead.\nSAY: Okay, reverting the settings change.",
      ),
    ).toEqual({
      kind: "replace",
      handoff: {
        prompt: "Revert the settings change instead.",
        say: "Okay, reverting the settings change.",
      },
    });
  });
});

describe("readStream", () => {
  it("speaks only complete CHAT sentences and requires complete answers", async () => {
    const spoken: string[] = [];
    const result = await readStream(
      sse(["CH", "AT: Still running.", " The test suite is next."]),
      (text) => spoken.push(text),
    );
    expect(spoken).toEqual(["Still running."]);
    expect(result).toEqual({
      kind: "chat",
      reply: "Still running. The test suite is next.",
    });
    const silent = () => {
      throw new Error("a task must be silent");
    };
    await expect(
      readStream(sse(["TASK: Modify the build."], false), silent),
    ).rejects.toThrow();
    expect(await readStream(sse(["TASK: Modify the build."]), silent)).toEqual({
      kind: "task",
      handoff: { prompt: "Modify the build." },
    });
    // A cut-off answer keeps what was already spoken.
    expect(await readStream(sse(["CHAT: One. Two"], false), () => {})).toEqual({
      kind: "chat",
      reply: "One.",
    });
  });
});

describe("prompt context", () => {
  it("gives the newest messages the most room and leaves out a report", () => {
    expect(conversation({ messages: [] })).toBe("(none yet)");
    expect(conversation(context())).toBe(
      "User: Fix the failing build.\nAgent: Done. The build passes now.",
    );
    expect(conversation(context(), true)).toBe("User: Fix the failing build.");
    const long = conversation({
      messages: [{ role: "user", text: "a".repeat(24_050) }],
    });
    expect(long).toBe(`User: ${"a".repeat(24_000)}…`);
  });

  it("finds the older exchange the speech refers back to", () => {
    const older = [
      { user: "keep remote transport separate", reply: "Okay." },
      { user: "rename the parser module", reply: "Done." },
    ];
    expect(relevantExchange(older, "what about the remote transport?")).toEqual(
      older[0],
    );
    expect(relevantExchange(older, "hello there")).toBeUndefined();
  });
});

describe("decide", () => {
  it("answers from context and records the exchange", async () => {
    const { bodies } = answer("CHAT: I changed app.rs to fix the build.");
    const decision = await decide({
      chatId: "c",
      transcript: "What did you change?",
      context: context(),
      situation: calm,
      signal: signal(),
    });
    expect(decision).toEqual({
      addressed: true,
      checked: true,
      reply: "I changed app.rs to fix the build.",
    });
    const messages = bodies[0]!.messages as { role: string; content: string }[];
    expect(messages[0]!.content).toContain("You are Amarbot");
    expect(
      messages.some((m) => m.content.startsWith("Workspace snapshot")),
    ).toBe(true);
    expect(messages.at(-1)!.content).toBe(
      "Agent: finished its last request\nReply being read aloud: no\n\n" +
        "Recent conversation:\nUser: Fix the failing build.\nAgent: Done. The build passes now.\n\n" +
        "<speech>What did you change?</speech>",
    );
    expect(bodies[0]!.stream).toBeUndefined();
    await vi.waitFor(() =>
      expect(daemon.recordVoiceExchange).toHaveBeenCalledWith({
        chat_id: "c",
        exchange: {
          user: "What did you change?",
          reply: "I changed app.rs to fix the build.",
        },
        constraints: [],
      }),
    );
  });

  it("hands work off with a spoken line and carries the handoff forward", async () => {
    answer(
      'TASK: Cache the WAV fixtures in echo-scene.ts.\nSAY: On it: caching the fixtures.\nCONSTRAINTS: ["Keep assertions unchanged"]',
    );
    const decision = await decide({
      chatId: "c",
      transcript: "cache the fixtures too",
      context: context({
        memory: {
          recent: [],
          older: [],
          constraints: [],
          clarification: { user: "speed it up", reply: "Which part?" },
        },
      }),
      situation: busy,
      signal: signal(),
    });
    expect(decision).toEqual({
      addressed: true,
      checked: true,
      action: "prompt",
      prompt: "Cache the WAV fixtures in echo-scene.ts.",
      acknowledgement: "On it: caching the fixtures.",
    });
    await vi.waitFor(() =>
      expect(daemon.recordVoiceExchange).toHaveBeenCalled(),
    );
    // The handoff resolves the open question, which is cleared.
    expect(daemon.recordVoiceExchange.mock.calls[0]![0]).toEqual({
      chat_id: "c",
      exchange: {
        user: "cache the fixtures too",
        reply: "Cache the WAV fixtures in echo-scene.ts.",
      },
      constraints: ["Keep assertions unchanged"],
      handoff: "Cache the WAV fixtures in echo-scene.ts.",
    });
  });

  it("keeps the original utterance through a follow-up question", async () => {
    answer("CLARIFY: Which branch should I delete?");
    const decision = await decide({
      chatId: "c",
      transcript: "the old one",
      context: context({
        memory: {
          recent: [],
          older: [],
          constraints: [],
          clarification: { user: "delete the branch", reply: "Which branch?" },
          handoff: "Fix the build.",
        },
      }),
      situation: calm,
      signal: signal(),
    });
    expect(decision.reply).toBe("Which branch should I delete?");
    await vi.waitFor(() =>
      expect(daemon.recordVoiceExchange).toHaveBeenCalled(),
    );
    expect(daemon.recordVoiceExchange.mock.calls[0]![0]).toMatchObject({
      clarification: {
        user: "delete the branch",
        reply: "Which branch should I delete?",
      },
      handoff: "Fix the build.",
    });
  });

  it("approves only an announced request, without streaming", async () => {
    const approval = { request_id: "a", notice: "Run the tests?" };
    const { bodies } = answer("APPROVE");
    const onSpeech = vi.fn();
    expect(
      await decide({
        chatId: "c",
        transcript: "yes",
        context: context({ approval }),
        situation: { ...busy, agent: "waiting" },
        signal: signal(),
        onSpeech,
      }),
    ).toEqual({ addressed: true, checked: true, approve: true });
    expect(bodies[0]!.stream).toBeUndefined();
    expect(
      (bodies[0]!.messages as { content: string }[]).some((m) =>
        m.content.includes('"Run the tests?"'),
      ),
    ).toBe(true);
    const unannounced = await decide({
      chatId: "c",
      transcript: "yes",
      context: context(),
      situation: calm,
      signal: signal(),
    });
    expect(unannounced.approve).toBeUndefined();
    expect(unannounced.reply).toContain("select the approval in the chat");
    expect(daemon.recordVoiceExchange).toHaveBeenCalledTimes(1);
  });

  it("drops hands-free speech for someone else and controls only when interrupting", async () => {
    answer("NO");
    expect(
      await decide({
        chatId: "c",
        transcript: "Honey?",
        context: context(),
        situation: calm,
        signal: signal(),
      }),
    ).toEqual({ addressed: false, checked: true });
    answer("QUIET");
    expect(
      await decide({
        chatId: "c",
        transcript: "shh",
        context: context(),
        situation: calm,
        signal: signal(),
      }),
    ).toEqual({ addressed: false, checked: true });
    expect(
      await decide({
        chatId: "c",
        transcript: "shh",
        context: context(),
        situation: { ...calm, speaking: true },
        signal: signal(),
      }),
    ).toEqual({ addressed: true, checked: true, action: "stop_speaking" });
    expect(daemon.recordVoiceExchange).not.toHaveBeenCalled();
  });

  it("asks to repeat when the model fails, and never sends that work", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 503 })),
    );
    expect(
      await decide({
        chatId: "c",
        transcript: "Fix it",
        context: context(),
        situation: busy,
        signal: signal(),
      }),
    ).toEqual({
      addressed: true,
      checked: false,
      action: "status",
      reply: "Could you say that again?",
    });
    expect(daemon.recordVoiceExchange).not.toHaveBeenCalled();
  });

  it("does not call the model for empty speech", async () => {
    const { fetch } = answer("CHAT: Hi.");
    expect(
      await decide({
        chatId: "c",
        transcript: "  ",
        context: context(),
        situation: calm,
        signal: signal(),
      }),
    ).toEqual({ addressed: false, checked: true });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("reportResult", () => {
  it("speaks a short plain report as it is", async () => {
    const { fetch } = answer("CHAT: unused");
    expect(
      await reportResult({
        chatId: "c",
        request: "Run it",
        report: "Done. All tests pass.",
        signal: signal(),
      }),
    ).toBe("Done. All tests pass.");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("puts a long report into Amarbot's words with its context", async () => {
    daemon.voiceContext.mockResolvedValueOnce(context());
    const { bodies } = answer("CHAT: I fixed the build and all tests pass.");
    const report =
      "# Result\n\n**The build passed.** All tests ran successfully.\n\n| a | b |";
    expect(
      await reportResult({
        chatId: "c",
        request: "Fix the build",
        report,
        signal: signal(),
      }),
    ).toBe("I fixed the build and all tests pass.");
    const main = (bodies[0]!.messages as { content: string }[]).at(-1)!.content;
    expect(main).toContain(`<report>${report}</report>`);
    expect(main).toContain("<speech>Fix the build</speech>");
    // The report is not repeated as conversation.
    expect(main).toContain(
      "Recent conversation:\nUser: Fix the failing build.\n\n",
    );
  });

  it("falls back to the report's opening when the model is unavailable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    expect(
      await reportResult({
        chatId: "c",
        request: "Run the build",
        report: "# Result\n\n**The build passed.** All tests ran successfully.",
        signal: signal(),
      }),
    ).toBe("The build passed. All tests ran successfully.");
    expect(
      await reportResult({
        chatId: "c",
        request: "Run the build",
        report: "```sh\nnpm run build\n```",
        signal: signal(),
      }),
    ).toBe(
      "I'm done, but I couldn't put the result into words. It's in the chat.",
    );
  });
});

describe("narrateProgress", () => {
  it("stays quiet unless work is running and there is news", async () => {
    const { fetch } = answer("CHAT: I'm running the tests now.");
    daemon.voiceContext.mockResolvedValueOnce(context({ agent: "finished" }));
    expect(
      await narrateProgress({ chatId: "c", signal: signal() }),
    ).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();

    const working = context({
      agent: "working",
      activity: [
        { kind: "tool_call", title: "Run tests", status: "in_progress" },
      ],
    });
    daemon.voiceContext.mockResolvedValueOnce(working);
    expect(await narrateProgress({ chatId: "c", signal: signal() })).toBe(
      "I'm running the tests now.",
    );
    answer("NO");
    daemon.voiceContext.mockResolvedValueOnce(working);
    expect(
      await narrateProgress({
        chatId: "c",
        last: "I'm running the tests now.",
        signal: signal(),
      }),
    ).toBeUndefined();
  });
});
