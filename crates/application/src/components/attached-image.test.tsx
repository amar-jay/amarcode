import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { MessageDetail } from "@/types";
import { AttachedFiles } from "./attached-image";

test("stored file attachments can be opened in the default app", () => {
  const item: MessageDetail = {
    agent_id: null,
    message: {
      id: "message",
      chat_id: "chat",
      agent_run_id: null,
      role: "user",
      content: "",
      status: "complete",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    },
    parts: [
      {
        message_id: "message",
        ordinal: 0,
        kind: "file",
        content_json: JSON.stringify({
          attachmentId: "attachment",
          filename: "notes.txt",
          mediaType: "text/plain",
        }),
      },
    ],
  };

  const markup = renderToStaticMarkup(<AttachedFiles item={item} />);

  expect(markup).toContain("notes.txt");
  expect(markup).toContain('aria-label="Open notes.txt"');
  expect(markup).toContain('title="Open with the default app"');
});
