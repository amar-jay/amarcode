import { useEffect, useRef } from "react";
import { subscribeDaemonEvents } from "@/state/daemon-events";
import type { EditorEvent } from "@/types";

/** Whether a daemon event may mean files in this workspace changed. */
export function mayChangeWorkspace(event: EditorEvent, workspacePath: string) {
  switch (event.type) {
    case "workspaceFilesChanged":
      return event.payload.workspace_path === workspacePath;
    // Agents edit files and run commands through tool calls; a finished turn
    // catches whatever the last tool call left behind.
    case "messagePartAdded":
      return ["tool_call", "tool_result", "file"].includes(event.payload.kind);
    case "turnUpdated":
      return event.payload.status !== "started";
    default:
      return false;
  }
}

export type AutoRefresh = (options: { tree: boolean }) => Promise<unknown>;

/**
 * Keeps the open workspace panel current without a manual refresh: after
 * agent activity, when the window regains focus, and on a light poll for
 * changes made elsewhere (a terminal, another editor, a git command). The
 * file tree walk costs more than `git status`, so polls include it less often.
 */
export function useWorkspaceAutoRefresh(
  active: boolean,
  workspacePath: string,
  refresh: AutoRefresh,
  { pollMs = 5_000, treeEvery = 3, settleMs = 750 } = {},
) {
  const latest = useRef(refresh);
  useEffect(() => {
    latest.current = refresh;
  }, [refresh]);

  useEffect(() => {
    if (!active || !workspacePath) return;
    let running = false;
    let queued: { tree: boolean } | undefined;
    let timer: number | undefined;
    let polls = 0;
    const visible = () => document.visibilityState === "visible";
    const run = async (options: { tree: boolean }) => {
      // One refresh at a time; a request during one runs once it finishes.
      if (running) {
        queued = { tree: Boolean(queued?.tree || options.tree) };
        return;
      }
      running = true;
      try {
        await latest.current(options);
      } catch {
        // A failed background refresh keeps the last good state.
      } finally {
        running = false;
        const next = queued;
        queued = undefined;
        if (next) void run(next);
      }
    };
    // Bursts of tool-call updates collapse into one refresh shortly after.
    const soon = () => {
      if (timer !== undefined) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        void run({ tree: true });
      }, settleMs);
    };
    const unsubscribe = subscribeDaemonEvents((event) => {
      if (mayChangeWorkspace(event, workspacePath)) soon();
    });
    const onFocus = () => {
      if (visible()) soon();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    const poll = window.setInterval(() => {
      if (!visible()) return;
      polls += 1;
      void run({ tree: polls % treeEvery === 0 });
    }, pollMs);
    return () => {
      unsubscribe();
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
      window.clearInterval(poll);
      window.clearTimeout(timer);
    };
  }, [active, workspacePath, pollMs, treeEvery, settleMs]);
}
