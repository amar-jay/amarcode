import { describe, expect, test } from "vitest";
import { mayChangeWorkspace } from "./use-workspace-auto-refresh";
import type { EditorEvent } from "@/types";

const part = (kind: string) =>
  ({
    type: "messagePartAdded",
    payload: { message_id: "m", ordinal: 1, kind },
  }) as EditorEvent;
const turn = (status: string) =>
  ({
    type: "turnUpdated",
    payload: {
      chat_id: "c",
      run_id: "r",
      user_message_id: "u",
      status,
      stop_reason: null,
      error_message: null,
      error_kind: null,
    },
  }) as EditorEvent;

describe("workspace auto refresh", () => {
  test("refreshes after agent tool activity and finished turns", () => {
    expect(mayChangeWorkspace(part("tool_call"), "/repo")).toBe(true);
    expect(mayChangeWorkspace(part("tool_result"), "/repo")).toBe(true);
    expect(mayChangeWorkspace(part("text"), "/repo")).toBe(false);
    expect(mayChangeWorkspace(turn("completed"), "/repo")).toBe(true);
    expect(mayChangeWorkspace(turn("started"), "/repo")).toBe(false);
  });

  test("only for file changes in this workspace", () => {
    const changed = (workspace_path: string) =>
      ({
        type: "workspaceFilesChanged",
        payload: { workspace_path, paths: ["a.ts"] },
      }) as EditorEvent;
    expect(mayChangeWorkspace(changed("/repo"), "/repo")).toBe(true);
    expect(mayChangeWorkspace(changed("/other"), "/repo")).toBe(false);
  });
});
