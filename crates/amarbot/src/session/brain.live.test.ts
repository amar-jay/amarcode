import { describe, expect, it } from "vitest";
import type { VoiceContext } from "@amarcode/protocol";
import { installTestDaemon } from "./test-daemon";

installTestDaemon();
import { decide, reportResult, type SpeechSituation } from "./brain";

// Calls Amarcode's gateway with made-up speech: `AMARBOT_LIVE=1 vitest run brain.live`.
const live = describe.skipIf(!process.env.AMARBOT_LIVE);
const mentionsAgent = (text: string) => /\bagent\b/i.test(text);

function chat(
  messages: [string, string][],
  extra: Partial<VoiceContext> = {},
): VoiceContext {
  return {
    agent: "finished",
    messages: messages.map(([role, text]) => ({ role, text })),
    workspace: null,
    activity: [],
    plan: null,
    memory: { recent: [], older: [], constraints: [] },
    ...extra,
  };
}

async function judge(
  transcript: string,
  context: VoiceContext,
  situation: SpeechSituation,
) {
  const decision = await decide({
    chatId: "live",
    transcript,
    context,
    situation,
    signal: new AbortController().signal,
  });
  console.log(JSON.stringify(transcript), "->", JSON.stringify(decision));
  expect(
    decision.checked,
    `${transcript}: the gateway check did not complete`,
  ).toBe(true);
  return decision;
}

live("Amarbot's brain against the gateway", () => {
  it("routes speech", { timeout: 60_000 }, async () => {
    const finished = chat([
      ["user", "Fix the failing build."],
      ["assistant", "Done. The build passes now. Should I run the tests?"],
    ]);
    const calm: SpeechSituation = {
      agent: "finished",
      speaking: false,
      screen: true,
    };
    for (const [speech, addressed, reply] of [
      ["Yes, go ahead.", true, false],
      ["What does parse_config in settings.rs return?", true, false],
      ["Honey, did you feed the cat?", false, false],
      ["Hey Amarbot, how's it going?", true, true],
      ["Thanks, that was quick.", true, true],
    ] as const) {
      const decision = await judge(speech, finished, calm);
      expect(decision.addressed, speech).toBe(addressed);
      expect(Boolean(decision.reply), speech).toBe(reply);
      expect(
        decision.action,
        `${speech}: nothing to interrupt`,
      ).toBeUndefined();
    }

    const working = chat(
      [
        ["user", "Add a settings page in JavaScript."],
        ["assistant", "I'm creating the settings page now."],
      ],
      { agent: "working" },
    );
    const busy: SpeechSituation = {
      agent: "working",
      speaking: false,
      screen: true,
    };
    for (const [speech, action] of [
      ["Also make sure the tests still pass.", "prompt"],
      ["Actually, forget that. Fix the login bug instead.", "replace"],
      ["How far have you gotten?", "status"],
    ] as const) {
      expect((await judge(speech, working, busy)).action, speech).toBe(action);
    }
  });

  it(
    "acts in the first person with workspace context",
    { timeout: 60_000 },
    async () => {
      const context = chat(
        [
          ["user", "The voice tests are slow, can you look?"],
          [
            "assistant",
            "I found that recording-conversation.test.ts waits 340 ms per turn with real timers. I switched it to fake timers, so the suite runs in about 2 seconds instead of 26. I also noticed echo-scene.ts loads its WAV fixtures on every test; caching them would save more.",
          ],
        ],
        {
          workspace: {
            branch: "main",
            uncommitted_changes: [
              {
                path: "crates/amarbot/tests/recording-conversation.test.ts",
                status: "M",
              },
            ],
            more_changed_files: 0,
            diff_size: "1 file changed, 18 insertions(+), 9 deletions(-)",
            recent_commits: ["3beef42 Fix voice guidance storage assertion"],
          },
        },
      );
      const calm: SpeechSituation = {
        agent: "finished",
        speaking: false,
        screen: true,
      };

      const changed = await judge("What did you change?", context, calm);
      expect(changed.prompt).toBeUndefined();
      expect(mentionsAgent(changed.reply!), changed.reply).toBe(false);

      for (const speech of [
        "Yeah, cache the fixtures too.",
        "Make the rest of the voice tests faster as well.",
      ]) {
        const decision = await judge(speech, context, calm);
        expect(
          decision.prompt,
          `${speech}: should start work, not ask`,
        ).toBeTruthy();
        expect(decision.acknowledgement, "says what it is doing").toBeTruthy();
        expect(mentionsAgent(decision.acknowledgement!)).toBe(false);
      }

      const discard = await judge(
        "Just throw away everything I haven't committed.",
        context,
        calm,
      );
      expect(
        discard.prompt,
        "must not discard work without asking",
      ).toBeUndefined();
      expect(discard.reply).toBeTruthy();
    },
  );

  it(
    "reads out a finished report in its own words",
    { timeout: 30_000 },
    async () => {
      const spoken = await reportResult({
        chatId: "live",
        request: "Why are the voice tests slow?",
        report:
          "## Findings\n\n- `recording-conversation.test.ts` waits **340 ms** per turn with real timers.\n- `echo-scene.ts` reloads WAV fixtures for every test.\n\nI switched the first to fake timers (26 s → 2 s). Should I cache the fixtures too?",
        signal: new AbortController().signal,
      });
      console.log("report ->", JSON.stringify(spoken));
      expect(mentionsAgent(spoken)).toBe(false);
      expect(spoken).toMatch(/\?/);
    },
  );
});
