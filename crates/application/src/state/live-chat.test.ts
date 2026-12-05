import { createStore } from "jotai";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
  });
});

const notifyMock = vi.fn();
vi.mock("@/lib/notify", () => ({
  notify: (...args: unknown[]) => notifyMock(...args),
  notifyToast: vi.fn(),
  notifyAttention: vi.fn(),
}));

vi.mock("@/api", () => ({
  daemonApi: {
    getChat: vi.fn(async () => ({
      chat: {
        id: "chat-1",
        workspace_path: "/workspace",
        title: "Test",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
        archived_at: null,
      },
      messages: [],
      session_config: [],
      context_usage: null,
    })),
    setSessionConfigOption: vi.fn(),
    prompt: vi.fn(),
    respondPermission: vi.fn(),
    getMessageParts: vi.fn(async () => []),
  },
}));

import {
  activeSessionAtom,
  bindSessionAgentAtom,
  selectChatAtom,
} from "./navigation";
import { agentsAtom, selectedAgentIdAtom } from "./agents";
import { chatsAtom } from "./chats";
import {
  applyLiveChatEventAtom,
  applySessionSnapshotAtom,
  failStartedPromptAtom,
  liveChatAtom,
  liveChatAgentAtom,
  openLiveChatAtom,
  loadLiveChatAtom,
  setLiveSessionConfigOptionAtom,
  type LiveChatState,
} from "./live-chat";

beforeEach(() => {
  notifyMock.mockClear();
});

const chat = {
  id: "chat-1",
  workspace_path: "/workspace",
  title: "Test",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  archived_at: null,
};

it("restores separate agent choices when switching between chats", () => {
  const store = createStore();
  const agents = [
    { id: "agent-1", name: "First", available: true },
    { id: "agent-2", name: "Second", available: true },
  ] as import("@/types").AgentInfo[];
  const secondChat = { ...chat, id: "chat-2" };
  store.set(agentsAtom, agents);
  store.set(chatsAtom, [chat, secondChat]);
  store.set(selectedAgentIdAtom, agents[0].id);
  store.set(selectChatAtom, secondChat.id);
  store.set(bindSessionAgentAtom, agents[1]);
  store.set(selectChatAtom, chat.id);
  store.set(openLiveChatAtom, chat.id);
  store.set(applySessionSnapshotAtom, sessionSnapshot());
  expect(store.get(liveChatAgentAtom)?.id).toBe(agents[0].id);
  store.set(selectChatAtom, secondChat.id);
  expect(store.get(liveChatAgentAtom)?.id).toBe(agents[1].id);
  expect(store.get(selectedAgentIdAtom)).toBe(agents[0].id);
});

const sessionSnapshot = (
  patch: Partial<import("@/types").ChatSessionSnapshot> = {},
): import("@/types").ChatSessionSnapshot => ({
  daemon_instance_id: "test",
  chat_id: "chat-1",
  revision: 1,
  run_id: "run-1",
  agent_id: "agent-1",
  run_status: "running",
  turn: null,
  pending_requests: [],
  error_message: null,
  error_kind: null,
  context_restoration: null,
  subagents: [],
  ...patch,
});

describe("failed home-composer prompts", () => {
  it("clears the optimistic flag before the live chat mounts", () => {
    const store = createStore();
    store.set(activeSessionAtom, {
      chat,
      initialRunId: null,
      initialTurnActive: true,
    });

    store.set(failStartedPromptAtom, {
      chatId: chat.id,
      error: "Agent executable was not found",
    });

    expect(store.get(activeSessionAtom)?.initialTurnActive).toBe(false);
  });

  it("ends an already-mounted live turn with the startup error", () => {
    const store = createStore();
    const live: LiveChatState = {
      chatId: chat.id,
      detail: null,
      runId: null,
      runStatus: null,
      turnStatus: "started",
      pendingRequest: null,
      contextRestoration: null,
      contextUsage: null,
      sessionCommands: null,
      sessionConfig: [],
      sessionConfigAgentId: null,
      loading: true,
      error: null,
      errorKind: null,
      authRequired: null,
    };
    store.set(liveChatAtom, live);

    store.set(failStartedPromptAtom, {
      chatId: chat.id,
      error: "ACP connection closed",
    });

    expect(store.get(liveChatAtom)).toMatchObject({
      turnStatus: "failed",
      error: "ACP connection closed",
    });
  });
});

describe("agent failure notifications", () => {
  it("keeps the failure banner and toasts the specific error", () => {
    const store = createStore();
    store.set(liveChatAtom, {
      chatId: chat.id,
      detail: null,
      runId: "run-1",
      runStatus: "running",
      turnStatus: "started",
      pendingRequest: null,
      contextRestoration: null,
      contextUsage: null,
      sessionCommands: null,
      sessionConfig: [],
      sessionConfigAgentId: null,
      loading: false,
      error: null,
      errorKind: null,
      authRequired: null,
    });

    store.set(
      applySessionSnapshotAtom,
      sessionSnapshot({
        turn: {
          user_message_id: "msg-1",
          status: "failed",
          stop_reason: null,
          error_message:
            "Internal error: provider returned 401 Unauthorized: API key expired.",
          error_kind: "error",
        },
        error_message:
          "Internal error: provider returned 401 Unauthorized: API key expired.",
        error_kind: "error",
      }),
    );

    expect(store.get(liveChatAtom)).toMatchObject({
      turnStatus: "failed",
      error:
        "Internal error: provider returned 401 Unauthorized: API key expired.",
      errorKind: "error",
    });
    expect(notifyMock).toHaveBeenCalledWith(
      "Internal error: provider returned 401 Unauthorized: API key expired.",
      "error",
      expect.objectContaining({
        id: "agent-failure:Internal error: provider returned 401 Unauthorized: API key expired.",
        duration: 12_000,
      }),
      chat.id,
    );
  });
});

describe("ACP context usage", () => {
  it("applies live usage updates to the open chat", () => {
    const store = createStore();
    store.set(liveChatAtom, {
      chatId: chat.id,
      detail: null,
      runId: "run-1",
      runStatus: "running",
      turnStatus: "started",
      pendingRequest: null,
      contextRestoration: null,
      contextUsage: null,
      sessionCommands: null,
      sessionConfig: [],
      sessionConfigAgentId: null,
      loading: false,
      error: null,
      errorKind: null,
      authRequired: null,
    });

    store.set(applyLiveChatEventAtom, {
      type: "contextUsageUpdated",
      payload: {
        chat_id: chat.id,
        run_id: "run-1",
        usage: {
          used: 53_000,
          size: 200_000,
          cost: { amount: 0.42, currency: "USD" },
        },
      },
    });

    expect(store.get(liveChatAtom)?.contextUsage).toEqual({
      used: 53_000,
      size: 200_000,
      cost: { amount: 0.42, currency: "USD" },
    });
  });
});

describe("agent-owned session configuration", () => {
  it("does not modify the previous agent's live options after switching agents", async () => {
    const store = createStore();
    store.set(activeSessionAtom, {
      chat,
      agent: {
        id: "agent-2",
        name: "Agent 2",
        icon: null,
        command: "agent-2",
        arguments: [],
        environment: [],
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
        available: true,
        is_builtin: false,
        resolved_command: "agent-2",
        unavailable_reason: null,
      },
      initialRunId: null,
      initialTurnActive: false,
    });
    store.set(liveChatAtom, {
      chatId: chat.id,
      detail: null,
      runId: "run-1",
      runStatus: "running",
      turnStatus: "completed",
      pendingRequest: null,
      contextRestoration: null,
      contextUsage: null,
      sessionCommands: null,
      sessionConfig: [
        {
          id: "model",
          name: "Previous model",
          description: null,
          category: null,
          type: "select",
          current_value: "old-model",
          options: [
            { value: "old-model", name: "Old model", description: null },
          ],
        },
      ],
      sessionConfigAgentId: "agent-1",
      loading: false,
      error: null,
      errorKind: null,
      authRequired: null,
    });

    await store.set(setLiveSessionConfigOptionAtom, {
      configId: "model",
      value: { type: "id", value: "new-model" },
    });

    expect(store.get(liveChatAtom)?.sessionConfig[0].current_value).toBe(
      "old-model",
    );
    expect(store.get(liveChatAtom)?.sessionConfigAgentId).toBe("agent-1");
  });
});

describe("dynamic session commands", () => {
  const catalog = (revision: number, names: string[]) => ({
    run_id: "command-run",
    agent_id: "agent-1",
    revision,
    commands: names.map((name) => ({
      name,
      description: `${name} command`,
      input: null,
    })),
  });

  it("replaces advertisements, ignores old revisions, and honors an empty list", () => {
    const store = createStore();
    store.set(openLiveChatAtom, "chat-1");
    const update = (revision: number, names: string[], chatId = "chat-1") =>
      store.set(applyLiveChatEventAtom, {
        type: "sessionCommandsUpdated",
        payload: { chat_id: chatId, catalog: catalog(revision, names) },
      });
    update(1, ["plan", "test"]);
    update(2, ["review"]);
    update(1, ["old"]);
    update(3, ["other-chat"], "chat-2");
    expect(
      store
        .get(liveChatAtom)
        ?.sessionCommands?.commands.map((command) => command.name),
    ).toEqual(["review"]);
    update(3, []);
    expect(store.get(liveChatAtom)?.sessionCommands?.commands).toEqual([]);
    store.set(
      applySessionSnapshotAtom,
      sessionSnapshot({ run_id: "command-run", run_status: "stopped" }),
    );
    expect(store.get(liveChatAtom)?.sessionCommands).toBeNull();
  });

  it("does not overwrite a streamed catalog with a slower detail response", async () => {
    const { daemonApi } = await import("@/api");
    const store = createStore();
    store.set(openLiveChatAtom, "chat-1");
    let resolve!: (
      value: Awaited<ReturnType<typeof daemonApi.getChat>>,
    ) => void;
    vi.mocked(daemonApi.getChat).mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const loading = store.set(loadLiveChatAtom, "chat-1");
    store.set(applyLiveChatEventAtom, {
      type: "sessionCommandsUpdated",
      payload: {
        chat_id: "chat-1",
        catalog: catalog(2, ["review"]),
      },
    });
    resolve({
      session_state: {
        daemon_instance_id: "test",
        chat_id: "chat-1",
        revision: 0,
        run_id: "command-run",
        agent_id: "agent",
        run_status: "running",
        turn: null,
        pending_requests: [],
        error_message: null,
        error_kind: null,
        context_restoration: null,
        subagents: [],
      },
      chat,
      messages: [],
      session_config: [],
      context_usage: null,
      session_commands: catalog(1, ["plan"]),
    });
    await loading;
    expect(store.get(liveChatAtom)?.sessionCommands?.commands[0].name).toBe(
      "review",
    );
  });
});
