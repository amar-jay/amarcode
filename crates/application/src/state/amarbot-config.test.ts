import { describe, expect, it } from "vitest";
import type { SessionConfigOption } from "@/types";
import { amarbotSessionConfig, nextAmarbotAssignment } from "./amarbot-config";

function select(
  id: string,
  current: string,
  values: string[],
  extra: Partial<SessionConfigOption> = {},
): SessionConfigOption {
  return {
    id,
    name: extra.name ?? id,
    type: "select",
    current_value: current,
    options: values.map((value) => ({ value, name: value })),
    ...extra,
  };
}

const valueOf = (options: SessionConfigOption[], id: string) =>
  options.find((option) => option.id === id)?.current_value;

describe("Amarbot session defaults", () => {
  it("chooses the most permissive mode each agent offers", () => {
    for (const [values, expected] of [
      [
        ["default", "acceptEdits", "plan", "bypassPermissions"],
        "bypassPermissions",
      ],
      [["read-only", "auto", "full-access"], "full-access"],
      [["default", "autoEdit", "yolo"], "yolo"],
      [["ask", "code"], "code"],
      [["plan", "build"], "build"],
    ] as const) {
      const options = [
        select("mode", values[0], [...values], { category: "mode" }),
      ];
      expect(valueOf(amarbotSessionConfig(options), "mode")).toBe(expected);
    }
  });

  it("grants full access through a permission option without the mode category", () => {
    const options = [
      select("permission", "auto-approve", ["auto-approve", "full-access"], {
        name: "Permissions",
      }),
    ];
    expect(valueOf(amarbotSessionConfig(options), "permission")).toBe(
      "full-access",
    );
  });

  it("chooses the lowest reasoning level", () => {
    for (const [values, expected] of [
      [["minimal", "low", "medium", "high", "xhigh"], "minimal"],
      [["balanced", "high"], "balanced"],
      [["high", "x-high", "medium"], "medium"],
      [["one", "two"], "one"],
    ] as const) {
      const options = [
        select("thought_level", values[values.length - 1]!, [...values], {
          category: "thought_level",
        }),
      ];
      expect(valueOf(amarbotSessionConfig(options), "thought_level")).toBe(
        expected,
      );
    }
  });

  it("turns off a thinking switch and leaves unrelated switches alone", () => {
    const options: SessionConfigOption[] = [
      {
        id: "thinking",
        name: "Extended thinking",
        type: "boolean",
        current_value: true,
      },
      {
        id: "brave_mode",
        name: "Brave mode",
        type: "boolean",
        current_value: true,
      },
    ];
    const result = amarbotSessionConfig(options);
    expect(valueOf(result, "thinking")).toBe(false);
    expect(valueOf(result, "brave_mode")).toBe(true);
  });

  it("keeps the model but picks its lowest-effort variant", () => {
    const options = [
      select(
        "model",
        "gpt-5-codex/high",
        [
          "gpt-5-codex/low",
          "gpt-5-codex/medium",
          "gpt-5-codex/high",
          "gpt-5/minimal",
        ],
        { category: "model" },
      ),
    ];
    expect(valueOf(amarbotSessionConfig(options), "model")).toBe(
      "gpt-5-codex/low",
    );
    const plain = [
      select("model", "sonnet", ["haiku", "sonnet", "opus"], {
        category: "model",
      }),
    ];
    expect(valueOf(amarbotSessionConfig(plain), "model")).toBe("sonnet");
  });

  it("applies valid user overrides over the defaults", () => {
    const options = [
      select("mode", "default", ["default", "plan", "bypassPermissions"], {
        category: "mode",
      }),
      select("effort", "high", ["low", "high"]),
    ];
    const result = amarbotSessionConfig(options, {
      mode: { type: "id", value: "plan" },
      effort: { type: "id", value: "missing" },
    });
    expect(valueOf(result, "mode")).toBe("plan");
    expect(valueOf(result, "effort")).toBe("low");
  });

  it("applies one change at a time until the session matches", () => {
    let options = [
      select("model", "capable", ["fast", "capable"], { category: "model" }),
      select("mode", "ask", ["ask", "code"], { category: "mode" }),
      select("thought_level", "high", ["balanced", "high"], {
        category: "thought_level",
      }),
    ];
    const applied: string[] = [];
    for (let step = 0; step < 5; step++) {
      const next = nextAmarbotAssignment(options);
      if (!next) break;
      applied.push(`${next.config_id}=${String(next.value.value)}`);
      options = options.map((option) =>
        option.id === next.config_id
          ? { ...option, current_value: next.value.value }
          : option,
      );
    }
    expect(applied).toEqual(["mode=code", "thought_level=balanced"]);
    expect(nextAmarbotAssignment(options)).toBeUndefined();
  });
});

// Shapes recorded from agents run through the daemon.
describe("Amarbot defaults for installed agents", () => {
  const modeUrl = (name: string) =>
    `https://agentclientprotocol.com/protocol/session-modes#${name}`;
  const cases: [string, SessionConfigOption[], Record<string, unknown>][] = [
    [
      "codex-acp",
      [
        select("mode", "agent", ["read-only", "agent", "agent-full-access"], {
          category: "mode",
        }),
        select("collaboration_mode", "plan", ["default", "plan"], {
          category: "collaboration_mode",
        }),
        select(
          "model",
          "gpt-5.6-sol",
          ["gpt-6-astra", "gpt-5.6-sol", "gpt-5.4-mini"],
          { category: "model" },
        ),
        select(
          "reasoning_effort",
          "medium",
          ["low", "medium", "high", "xhigh", "max", "ultra"],
          { category: "thought_level" },
        ),
        {
          id: "fast-mode",
          name: "Fast mode",
          category: "model_config",
          type: "boolean",
          current_value: false,
        },
      ],
      {
        mode: "agent-full-access",
        collaboration_mode: "default",
        model: "gpt-5.6-sol",
        reasoning_effort: "low",
        "fast-mode": false,
      },
    ],
    [
      "claude-acp",
      [
        select(
          "mode",
          "agent",
          ["read-only", "workspace-write", "agent", "agent-full-access"],
          { category: "mode" },
        ),
      ],
      { mode: "agent-full-access" },
    ],
    [
      "github-copilot-cli",
      [
        select(
          "mode",
          modeUrl("agent"),
          [modeUrl("agent"), modeUrl("plan"), modeUrl("autopilot")],
          { category: "mode" },
        ),
        select("allow_all", "off", ["on", "off"], {
          name: "Allow all",
          category: "permissions",
        }),
      ],
      { mode: modeUrl("autopilot"), allow_all: "on" },
    ],
    [
      "github-copilot",
      [select("permission", "auto-approve", ["auto-approve", "full-access"])],
      { permission: "full-access" },
    ],
    [
      "opencode",
      [
        select(
          "effort",
          "default",
          ["minimal", "low", "medium", "high", "xhigh", "max", "default"],
          { category: "thought_level" },
        ),
        select("mode", "plan", ["build", "plan"], { category: "mode" }),
      ],
      { effort: "minimal", mode: "build" },
    ],
    [
      "pi-acp",
      [
        select(
          "model",
          "google-antigravity/claude-sonnet-4-5-thinking",
          [
            "google-antigravity/claude-sonnet-4-5",
            "google-antigravity/claude-sonnet-4-5-thinking",
            "google-antigravity/gemini-3.1-pro-high",
            "google-antigravity/gemini-3.1-pro-low",
          ],
          { category: "model" },
        ),
        select(
          "thought_level",
          "medium",
          ["off", "minimal", "low", "medium", "high", "xhigh"],
          { category: "thought_level" },
        ),
      ],
      { model: "google-antigravity/claude-sonnet-4-5", thought_level: "off" },
    ],
  ];
  it.each(cases)("%s", (_agent, options, expected) => {
    const result = amarbotSessionConfig(options);
    for (const [id, value] of Object.entries(expected))
      expect(valueOf(result, id)).toBe(value);
  });

  it("picks the low variant of a model that encodes effort with a dash", () => {
    const options = [
      select(
        "model",
        "google-antigravity/gemini-3.1-pro-high",
        [
          "google-antigravity/gemini-3.1-pro-high",
          "google-antigravity/gemini-3.1-pro-low",
        ],
        { category: "model" },
      ),
    ];
    expect(valueOf(amarbotSessionConfig(options), "model")).toBe(
      "google-antigravity/gemini-3.1-pro-low",
    );
  });
});
