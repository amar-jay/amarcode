import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const debug =
  process.argv.includes("--debug") || process.env.TAURI_ENV_DEBUG === "true";
const targetArgument = process.argv.indexOf("--target");
const requestedTarget =
  targetArgument < 0 ? undefined : process.argv[targetArgument + 1];
if (
  targetArgument >= 0 &&
  (!requestedTarget || requestedTarget.startsWith("--"))
) {
  throw new Error("--target requires a Rust target triple");
}
function run(
  command: string,
  args: string[],
  capture = false,
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): string {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? root,
    env: options.env ?? process.env,
    encoding: "utf8",
    stdio: capture ? "pipe" : "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${command} failed (${result.status}): ${result.stderr ?? ""}`,
    );
  }
  return result.stdout?.trim() ?? "";
}

// Tauri supplies this for its hooks, including cross-compilation. The explicit
// argument also supports preparing sidecars before invoking Cargo directly.
const target =
  requestedTarget ??
  process.env.TAURI_ENV_TARGET_TRIPLE ??
  process.env.CARGO_BUILD_TARGET ??
  run("rustc", ["--print", "host-tuple"], true);
if (!/^[a-zA-Z0-9_]+(?:-[a-zA-Z0-9_]+)+$/.test(target)) {
  throw new Error(`Invalid Rust target triple: ${target}`);
}
const profile = debug ? "debug" : "release";
run("cargo", [
  "build",
  "--locked",
  "-p",
  "amarcode-daemon",
  "--bin",
  "amarcode-daemon",
  "--target",
  target,
  ...(debug ? [] : ["--release"]),
]);
const extension = target.includes("windows") ? ".exe" : "";
const targetDir = process.env.CARGO_TARGET_DIR
  ? resolve(root, process.env.CARGO_TARGET_DIR)
  : join(root, "target");
const destination = join(
  root,
  "crates/application/src-tauri/binaries",
  `amarcoded-${target}${extension}`,
);
mkdirSync(dirname(destination), { recursive: true });
copyFileSync(
  join(targetDir, target, profile, `amarcode-daemon${extension}`),
  destination,
);
console.log(`Prepared bundled daemon: ${destination}`);

// The Amarbot voice peer is a Go/Pion sidecar that the desktop app starts on
// first use. Map the Rust target triple to Go's platform names.
const goArch: Record<string, string> = {
  x86_64: "amd64",
  aarch64: "arm64",
  i686: "386",
};
const goOs = target.includes("windows")
  ? "windows"
  : target.includes("apple-darwin")
    ? "darwin"
    : target.includes("linux")
      ? "linux"
      : undefined;
const arch = goArch[target.split("-")[0] ?? ""];
if (!goOs || !arch) {
  throw new Error(`No Go platform for the Amarbot peer on ${target}`);
}
const peer = join(
  root,
  "crates/application/src-tauri/binaries",
  `amarbot-${target}${extension}`,
);
run(
  "go",
  [
    "build",
    "-trimpath",
    ...(debug ? [] : ["-ldflags=-s -w"]),
    "-o",
    peer,
    "./cmd/amarbot",
  ],
  false,
  {
    cwd: join(root, "crates/amarbot/pion"),
    env: { ...process.env, GOOS: goOs, GOARCH: arch, CGO_ENABLED: "0" },
  },
);
console.log(`Prepared bundled Amarbot peer: ${peer}`);
