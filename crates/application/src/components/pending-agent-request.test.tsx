import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";
vi.mock("@/lib/notify", () => ({ notifyAttention: () => {} }));
import {
  PendingAgentRequestCard,
  type PendingAgentRequest,
} from "./pending-agent-request";

const render = (request: PendingAgentRequest) =>
  renderToStaticMarkup(
    <PendingAgentRequestCard request={request} onRespond={async () => {}} />,
  );

describe("pending agent request", () => {
  test("is an inline panel, not a modal that blocks the interface", () => {
    const html = render({
      kind: "approval",
      requestId: "r1",
      details: {
        toolCall: {
          title: "Run tests",
          rawInput: { command: "cargo test", cwd: "/repo" },
        },
        options: [
          { optionId: "reject", name: "Reject", kind: "reject_once" },
          { optionId: "always", name: "Always allow", kind: "allow_always" },
          { optionId: "once", name: "Allow once", kind: "allow_once" },
        ],
      },
    });
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain("aria-modal");
    expect(html).toContain('aria-label="Permission required"');
    expect(html).toContain("cargo test");
    expect(html).toContain("/repo");
    // One button per option, the default (allow once) first and reject last, each with
    // its number shortcut; no separate radio-and-continue step.
    const labels = [
      ...html.matchAll(/<kbd[^>]*>(\d)<\/kbd><span[^>]*>([^<]+)</g),
    ].map(([, key, label]) => `${key}:${label}`);
    expect(labels).toEqual(["1:Allow once", "2:Always allow", "3:Reject"]);
    expect(html).not.toContain("Continue");
  });

  test("offers an input request's choices as one-click buttons", () => {
    const html = render({
      kind: "input",
      requestId: "r2",
      details: {
        message: "Which environment?",
        requestedSchema: {
          properties: { env: { title: "Environment", enum: ["dev", "prod"] } },
        },
      },
    });
    expect(html).not.toContain('role="dialog"');
    expect(html).toContain("Which environment?");
    expect(html).toContain(">dev<");
    expect(html).toContain(">prod<");
  });

  test("asks for free text inline when the request has no choices", () => {
    const html = render({
      kind: "input",
      requestId: "r3",
      details: { message: "Name the branch" },
    });
    expect(html).toContain("Name the branch");
    expect(html).toContain('placeholder="Type your answer"');
    expect(html).toContain(">Send<");
  });
});
