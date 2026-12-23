import { describe, expect, test } from "bun:test";
import { settlePhase } from "./parallel";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("settlePhase", () => {
  test("runs tasks concurrently up to the limit", async () => {
    let running = 0;
    let peak = 0;
    const task = (label: string) => ({
      label,
      run: async () => {
        running++;
        peak = Math.max(peak, running);
        await sleep(20);
        running--;
      },
    });
    await settlePhase("phase", ["a", "b", "c", "d", "e"].map(task), 2);
    expect(peak).toBe(2);
    expect(running).toBe(0);
  });

  test("waits for every task, then reports all failures together", async () => {
    const finished: string[] = [];
    const error = await settlePhase("Uploads", [
      {
        label: "fast-fail",
        run: async () => {
          throw new Error("boom");
        },
      },
      {
        label: "slow-ok",
        run: async () => {
          await sleep(30);
          finished.push("slow-ok");
        },
      },
      {
        label: "slow-fail",
        run: async () => {
          await sleep(10);
          throw new Error("bad gateway");
        },
      },
    ]).catch((caught: unknown) => caught);
    // The slow task finished even though another failed first.
    expect(finished).toEqual(["slow-ok"]);
    expect(error).toBeInstanceOf(AggregateError);
    const message = (error as AggregateError).message;
    expect(message).toContain("Uploads: 2 of 3 failed");
    expect(message).toContain("fast-fail: boom");
    expect(message).toContain("slow-fail: bad gateway");
  });

  test("does nothing for an empty phase", async () => {
    await settlePhase("empty", []);
  });
});
