import { projectRoot } from "./commands";

export type Task = { label: string; run: () => Promise<void> };

/**
 * Run one publication phase: its tasks are independent, so up to `limit` run
 * at once. Every task is settled before this returns, so nothing from the
 * phase is still running when the next one starts. If any failed, throws one
 * error naming all of them, which stops the release before the next phase.
 */
export async function settlePhase(
  phase: string,
  tasks: Task[],
  limit = 4,
): Promise<void> {
  if (tasks.length === 0) return;
  let free = Math.max(1, limit);
  const waiting: (() => void)[] = [];
  const acquire = () =>
    free > 0
      ? (free--, Promise.resolve())
      : new Promise<void>((resolve) => waiting.push(resolve));
  const release = () => {
    const wake = waiting.shift();
    if (wake) wake();
    else free++;
  };
  const results = await Promise.allSettled(
    tasks.map(async (task) => {
      await acquire();
      try {
        await task.run();
      } finally {
        release();
      }
    }),
  );
  const failures = results.flatMap((result, index) =>
    result.status === "rejected"
      ? [{ label: tasks[index].label, reason: result.reason as unknown }]
      : [],
  );
  if (failures.length === 0) return;
  const detail = failures
    .map(
      ({ label, reason }) =>
        `  - ${label}: ${reason instanceof Error ? reason.message : String(reason)}`,
    )
    .join("\n");
  throw new AggregateError(
    failures.map(({ reason }) => reason),
    `${phase}: ${failures.length} of ${tasks.length} failed\n${detail}`,
  );
}

/**
 * Run a command without blocking, for tasks in a parallel phase. Its output
 * is printed when it ends, every line prefixed with `label`, so concurrent
 * commands do not interleave mid-line.
 */
export async function runLabelled(
  label: string,
  command: string[],
  cwd = projectRoot,
): Promise<void> {
  const process = Bun.spawn(command, { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ]);
  const lines = [`$ ${command.join(" ")}`, ...`${stdout}${stderr}`.split("\n")]
    .map((line) => line.trimEnd())
    .filter(Boolean);
  console.log(lines.map((line) => `[${label}] ${line}`).join("\n"));
  if (exitCode !== 0) {
    throw new Error(
      `command failed (${exitCode}): ${command.join(" ")}\n${stderr.trim()}`,
    );
  }
}
