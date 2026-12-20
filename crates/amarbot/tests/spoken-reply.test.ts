import { expect, test } from "bun:test";
import { createSpokenReplyFormatter } from "../src/spoken-reply";

test("speaks prose, link labels, and inline identifiers without Markdown markers", () => {
  const speakable = createSpokenReplyFormatter();
  expect(
    speakable(
      "# Results\n- **Two tests passed.**\n- See the [run log](https://example.test/check_(12)).\n- Try `make verify`.\n",
    ),
  ).toBe("Results Two tests passed. See the run log. Try make verify.");
  expect(speakable("Use snake_case and the __configured__ value.")).toBe(
    "Use snake_case and the configured value.",
  );
});

test("omits fenced code across reply chunks and resumes after the closing fence", () => {
  const speakable = createSpokenReplyFormatter();
  expect(speakable("The fix is ready.")).toBe("The fix is ready.");
  // The wire retains this separator even if a delta contains only whitespace.
  expect(speakable("\n")).toBe("");
  expect(speakable("```ts\n")).toBe("The code is in the chat.");
  expect(speakable('const message = "This should not be read aloud.";\n')).toBe(
    "",
  );
  expect(speakable("```\nTests are next.")).toBe("Tests are next.");
  expect(speakable("\n~~~sh\nbun test\n~~~\n")).toBe("");
  expect(speakable("All tests passed.")).toBe("All tests passed.");
});

test("a shorter fence or a different marker inside code cannot resume narration", () => {
  const speakable = createSpokenReplyFormatter();
  expect(speakable("````md\n")).toBe("The code is in the chat.");
  expect(speakable("```\n~~~\nDo not speak this.\n")).toBe("");
  expect(speakable("````\nContinue here.")).toBe("Continue here.");
});

test("keeps incomplete links out of speech and speaks table cells without pipes", () => {
  const speakable = createSpokenReplyFormatter();
  expect(speakable("See [crates/daemon](file:///home/")).toBe("");
  expect(speakable("workspace/crates/daemon).\n")).toBe("See daemon.");
  expect(speakable("| Component | Purpose |\n| --- | --- |\n")).toBe(
    "Component, Purpose",
  );
  expect(speakable("| Daemon | Runs sessions |")).toBe("");
  expect(speakable("", true)).toBe("Daemon, Runs sessions");
});
