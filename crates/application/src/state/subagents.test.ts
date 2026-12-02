import { createStore } from "jotai";
import { describe, expect, it } from "vitest";
import type { SubagentSession } from "@/types";
import {
  applySubagentSessionUpdateAtom,
  reduceSubagentUpdate,
  subagentRequester,
  subagentTranscriptsAtom,
} from "./subagents";

const child: SubagentSession = {
  session_id: "child",
  parent_session_id: "parent",
  title: "Test investigator",
  description: null,
  state: "running",
  stop_reason: null,
  error: null,
  can_cancel: true,
  cwd: null,
  additional_directories: null,
};

describe("subagent transcripts", () => {
  it("joins message chunks and tracks tool calls by id", () => {
    let items = reduceSubagentUpdate(
      [],
      {
        sessionUpdate: "agent_message_chunk",
        messageId: "m1",
        content: { type: "text", text: "Look" },
      },
      "child",
    );
    items = reduceSubagentUpdate(
      items,
      {
        sessionUpdate: "agent_message_chunk",
        messageId: "m1",
        content: { type: "text", text: "ing." },
      },
      "child",
    );
    items = reduceSubagentUpdate(
      items,
      { sessionUpdate: "tool_call", toolCallId: "t1", title: "Run tests" },
      "child",
    );
    items = reduceSubagentUpdate(
      items,
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        status: "completed",
      },
      "child",
    );
    expect(items).toEqual([
      { kind: "text", id: "m1", text: "Looking." },
      { kind: "tool", id: "t1", title: "Run tests", status: "completed" },
    ]);
  });

  it("ignores updates it does not show", () => {
    const items = reduceSubagentUpdate(
      [],
      { sessionUpdate: "usage_update", used: 5, size: 10 },
      "child",
    );
    expect(items).toEqual([]);
  });

  it("files messages sent on the chat's session under the subagent", () => {
    const store = createStore();
    const apply = (sessionId: string, update: Record<string, unknown>) =>
      store.set(applySubagentSessionUpdateAtom, {
        chatId: "chat",
        runId: "run",
        sessionId,
        update: update as never,
        subagents: [child],
      });
    apply("parent", {
      sessionUpdate: "session_message",
      messageId: "to-child",
      senderSessionId: "parent",
      recipientSessionId: "child",
      content: [{ type: "text", text: "Find the " }],
    });
    // A chunk names only its message.
    apply("parent", {
      sessionUpdate: "session_message_chunk",
      messageId: "to-child",
      content: { type: "text", text: "failing test." },
    });
    apply("child", {
      sessionUpdate: "session_message",
      messageId: "reply",
      senderSessionId: "child",
      recipientSessionId: "parent",
      content: [{ type: "text", text: "Found it." }],
    });
    // Traffic from sessions that were never announced is dropped.
    apply("stranger", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "?" },
    });
    expect(store.get(subagentTranscriptsAtom)?.bySession).toEqual({
      child: [
        {
          kind: "message",
          id: JSON.stringify(["parent", "to-child"]),
          senderSessionId: "parent",
          recipientSessionId: "child",
          direction: "to",
          text: "Find the failing test.",
        },
        {
          kind: "message",
          id: JSON.stringify(["child", "reply"]),
          direction: "from",
          text: "Found it.",
          senderSessionId: "child",
          recipientSessionId: "parent",
        },
      ],
    });
  });

  it("starts over for a new run", () => {
    const store = createStore();
    const apply = (runId: string, text: string) =>
      store.set(applySubagentSessionUpdateAtom, {
        chatId: "chat",
        runId,
        sessionId: "child",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text },
        },
        subagents: [child],
      });
    apply("run-1", "old");
    apply("run-2", "new");
    expect(store.get(subagentTranscriptsAtom)).toMatchObject({
      chatId: "chat",
      runId: "run-2",
      bySession: {
        child: [
          {
            kind: "text",
            id: JSON.stringify(["child", "text-0"]),
            text: "new",
          },
        ],
      },
    });
  });

  it("resolves incoming direction and late participant patches without replacing text", () => {
    let items = reduceSubagentUpdate(
      [],
      {
        sessionUpdate: "session_message_chunk",
        messageId: "m",
        content: { type: "text", text: "Investigate" },
      },
      "child",
    );
    expect(items[0]).toMatchObject({ direction: "unknown" });
    items = reduceSubagentUpdate(
      items,
      {
        sessionUpdate: "session_message",
        messageId: "m",
        senderSessionId: "parent",
      },
      "child",
    );
    expect(items[0]).toMatchObject({ direction: "to", text: "Investigate" });
    items = reduceSubagentUpdate(
      items,
      {
        sessionUpdate: "session_message",
        messageId: "m",
        senderSessionId: null,
      },
      "child",
    );
    expect(items[0]).toMatchObject({
      direction: "unknown",
      text: "Investigate",
    });
  });

  it("scopes repeated message ids to the enclosing session and buffers chunks before metadata", () => {
    const store = createStore();
    const other = { ...child, session_id: "other" };
    const apply = (sessionId: string, update: Record<string, unknown>) =>
      store.set(applySubagentSessionUpdateAtom, {
        chatId: "chat",
        runId: "run",
        sessionId,
        update: update as never,
        subagents: [child, other],
      });
    apply("child", {
      sessionUpdate: "session_message",
      messageId: "m",
      senderSessionId: "parent",
      content: [{ type: "text", text: "Child instruction" }],
    });
    apply("parent", {
      sessionUpdate: "session_message_chunk",
      messageId: "m",
      content: { type: "text", text: "Other instruction" },
    });
    expect(store.get(subagentTranscriptsAtom)?.bySession.child).toHaveLength(1);
    apply("parent", {
      sessionUpdate: "session_message",
      messageId: "m",
      senderSessionId: "parent",
      recipientSessionId: "other",
    });
    apply("parent", {
      sessionUpdate: "session_message_chunk",
      messageId: "m",
      content: { type: "text", text: " continued" },
    });
    const transcripts = store.get(subagentTranscriptsAtom)?.bySession;
    expect(transcripts?.child).toHaveLength(1);
    expect(transcripts?.other).toEqual([
      expect.objectContaining({
        direction: "to",
        text: "Other instruction continued",
      }),
    ]);
  });

  it("uses explicit message references to avoid showing both views of an instruction", () => {
    const store = createStore();
    const apply = (sessionId: string, update: Record<string, unknown>) =>
      store.set(applySubagentSessionUpdateAtom, {
        chatId: "chat",
        runId: "run",
        sessionId,
        update: update as never,
        subagents: [child],
      });
    apply("parent", {
      sessionUpdate: "session_message",
      messageId: "out",
      recipientSessionId: "child",
      content: [{ type: "text", text: "Investigate" }],
    });
    apply("child", {
      sessionUpdate: "session_message",
      messageId: "in",
      senderSessionId: "parent",
      content: [{ type: "text", text: "Investigate" }],
    });
    apply("parent", {
      sessionUpdate: "session_message",
      messageId: "out",
      recipientMessageId: "in",
    });
    expect(store.get(subagentTranscriptsAtom)?.bySession.child).toEqual([
      expect.objectContaining({
        id: JSON.stringify(["child", "in"]),
        direction: "to",
        text: "Investigate",
      }),
    ]);
  });

  it("names the subagent behind a request", () => {
    expect(subagentRequester({ sessionId: "child" }, [child])).toBe(
      "Test investigator",
    );
    expect(subagentRequester({ sessionId: "parent" }, [child])).toBeUndefined();
  });
});
