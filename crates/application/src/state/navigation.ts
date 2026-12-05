import { atom } from "jotai";
import { atomWithStorage } from "jotai/utils";
import type { AgentInfo, Chat } from "@/types";
import { chatsAtom } from "./chats";
import {
  workspacePathAtom,
  daemonWorkspacePathAtom,
  effectiveDefaultWorkspacePathAtom,
} from "./workspace";
import { sidePanelOpenAtom, workspaceFileOpenRequestAtom } from "./ui";

/**
 * Which surface the main pane shows.
 * `null` → home composer; otherwise the live chat for `chat`.
 */
export type ActiveSession = {
  chat: Chat;
  agent?: AgentInfo;
  /** Run to attach on first paint (usually null; events fill it in). */
  initialRunId: string | null;
  /** Home composer just kicked off a prompt for this chat. */
  initialTurnActive?: boolean;
};

export const activeSessionAtom = atom<ActiveSession | null>(null);
export const chatAgentChoicesAtom = atomWithStorage<Record<string, string>>(
  "amarcode-chat-agent-choices",
  {},
  undefined,
  { getOnInit: true },
);

/** Apply the server suggestion without changing an open chat or a manually chosen project. */
export const applyDaemonWorkspaceAtom = atom(null, (get, set, path: string) => {
  const previous = get(daemonWorkspacePathAtom);
  const current = get(workspacePathAtom);
  set(daemonWorkspacePathAtom, path);
  if (!get(activeSessionAtom) && (!current || current === previous)) {
    set(workspacePathAtom, get(effectiveDefaultWorkspacePathAtom));
  }
});

/** Open an existing chat from the sidebar. */
export const selectChatAtom = atom(null, (get, set, chatId: string) => {
  const chat = get(chatsAtom).find((item) => item.id === chatId);
  if (!chat) return;
  set(activeSessionAtom, {
    chat,
    initialRunId: null,
    initialTurnActive: false,
  });
  if (chat.workspace_path) set(workspacePathAtom, chat.workspace_path);
});

/** Return to the home composer. */
export const startNewChatAtom = atom(null, (get, set) => {
  set(sidePanelOpenAtom, false);
  set(workspaceFileOpenRequestAtom, null);
  set(activeSessionAtom, null);
  set(workspacePathAtom, get(effectiveDefaultWorkspacePathAtom));
});

/** After home composer creates a chat + fires a prompt. */
export const openStartedChatAtom = atom(
  null,
  (
    _get,
    set,
    payload: {
      chat: Chat;
      agent: AgentInfo;
    },
  ) => {
    set(chatAgentChoicesAtom, (choices) => ({
      ...choices,
      [payload.chat.id]: payload.agent.id,
    }));
    set(activeSessionAtom, {
      chat: payload.chat,
      agent: payload.agent,
      initialRunId: null,
      initialTurnActive: true,
    });
  },
);

/** Change workspace from home; clears the open chat so folders don't mix. */
export const setWorkspacePathAtom = atom(null, (_get, set, path: string) => {
  set(workspacePathAtom, path);
  set(activeSessionAtom, null);
});

/** Save a composer selection for the open chat. */
export const bindSessionAgentAtom = atom(null, (get, set, agent: AgentInfo) => {
  const session = get(activeSessionAtom);
  if (!session) return;
  set(chatAgentChoicesAtom, (choices) => ({
    ...choices,
    [session.chat.id]: agent.id,
  }));
  set(activeSessionAtom, { ...session, agent });
});

/** An explicit desktop launch selects a new local workspace without changing defaults. */
export const openWorkspaceLaunchAtom = atom(null, (_get, set, path: string) => {
  set(sidePanelOpenAtom, false);
  set(workspaceFileOpenRequestAtom, null);
  set(activeSessionAtom, null);
  set(workspacePathAtom, path);
});
