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
          id: "to-child",
          direction: "to",
          text: "Find the failing test.",
        },
        { kind: "message", id: "reply", direction: "from", text: "Found it." },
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
    expect(store.get(subagentTranscriptsAtom)).toEqual({
      chatId: "chat",
      runId: "run-2",
      bySession: { child: [{ kind: "text", id: "text-0", text: "new" }] },
    });
  });

  it("names the subagent behind a request", () => {
    expect(subagentRequester({ sessionId: "child" }, [child])).toBe(
      "Test investigator",
    );
    expect(subagentRequester({ sessionId: "parent" }, [child])).toBeUndefined();
  });
});
