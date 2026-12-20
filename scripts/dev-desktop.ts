import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, connect } from "node:net";
import { homedir } from "node:os";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const target = process.env.CARGO_TARGET_DIR
  ? resolve(root, process.env.CARGO_TARGET_DIR)
  : join(root, "target");
const output = join(target, "debug");
const suffix = process.platform === "win32" ? ".exe" : "";
const args = process.argv.slice(2).filter((arg) => arg !== "--");
const dataArgument = args.indexOf("--data-dir");
const localData = args.includes("--local-data");
if (localData && dataArgument >= 0)
  throw new Error("Choose either --local-data or --data-dir");
let data = join(target, "amarcode-dev");
if (localData) {
  args.splice(args.indexOf("--local-data"), 1);
  const localRoot =
    process.platform === "win32"
      ? process.env.LOCALAPPDATA
      : process.platform === "darwin"
        ? join(homedir(), "Library", "Application Support")
        : process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  if (!localRoot && !process.env.AMARCODE_APPDIR)
    throw new Error(
      "Could not locate the local data directory; use --data-dir",
    );
  data = resolve(
    process.env.AMARCODE_APPDIR ||
      join(localRoot!, "com.amarcode.desktop", "data"),
  );
}
if (dataArgument >= 0) {
  const value = args[dataArgument + 1];
  if (!value || value.startsWith("--"))
    throw new Error("--data-dir requires a directory");
  data = resolve(value);
  args.splice(dataArgument, 2);
}
mkdirSync(output, { recursive: true });
mkdirSync(data, { recursive: true });
mkdirSync(join(target, "amarcode-dev"), { recursive: true });
function build(command: string, args: string[], cwd = root) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`${command} failed (${result.status})`);
}
build("cargo", [
  "build",
  "--locked",
  "-p",
  "amarcode-daemon",
  "--bin",
  "amarcode-daemon",
]);
const port = await new Promise<number>((resolvePort, reject) => {
  const server = createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    if (!address || typeof address === "string")
      return reject(new Error("No development port"));
    server.close(() => resolvePort(address.port));
  });
});
const env: NodeJS.ProcessEnv = {
  ...process.env,
  AMARCODE_DEV_DAEMON: "1",
  AMARCODE_APPDIR: data,
  AMARCODE_STORE_PATH: join(data, "workspace.sqlite3"),
  AMARCODE_DAEMON_ADDR: `127.0.0.1:${port}`,
  AMARCODE_WORKLOAD_ISOLATION: "none",
  AMARCODE_DEV_CONNECTION_PATH: join(target, "amarcode-dev", "connection.json"),
};
delete env.AMARCODE_DAEMON_SERVICE_EXECUTABLE;
let daemon: ChildProcess | undefined;
let desktop: ChildProcess | undefined;
let stopping = false;
let cleanupTask: Promise<void> | undefined;
const grouped = process.platform !== "win32";
function signalChild(child: ChildProcess, signal: NodeJS.Signals) {
  if (grouped && child.pid) {
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  } else {
    child.kill(signal);
  }
}
async function stop(child?: ChildProcess) {
  if (!child) return;
  signalChild(child, "SIGTERM");
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((done) => {
    const timer = setTimeout(() => {
      signalChild(child, "SIGKILL");
      done();
    }, 8_000);
    child.once("exit", () => {
      clearTimeout(timer);
      done();
    });
  });
}
function cleanup() {
  if (cleanupTask) return cleanupTask;
  stopping = true;
  cleanupTask = (async () => {
    await stop(desktop);
    await stop(daemon);
  })();
  return cleanupTask;
}
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    void cleanup();
  });
try {
  daemon = spawn(join(output, `amarcode-daemon${suffix}`), ["run"], {
    cwd: root,
    env,
    stdio: "inherit",
    detached: grouped,
  });
  daemon.on("error", (error) => console.error(error));
  let ready = false;
  for (let attempt = 0; attempt < 100 && !stopping; attempt++) {
    if (daemon.exitCode !== null || daemon.signalCode !== null)
      throw new Error("Development daemon exited before startup");
    ready = await new Promise<boolean>((done) => {
      const socket = connect(port, "127.0.0.1");
      socket.setTimeout(200);
      socket.once("connect", () => {
        socket.destroy();
        done(true);
      });
      socket.once("error", () => {
        socket.destroy();
        done(false);
      });
      socket.once("timeout", () => {
        socket.destroy();
        done(false);
      });
    });
    if (ready) break;
    await new Promise((done) => setTimeout(done, 100));
  }
  if (!ready || stopping)
    throw new Error("Development daemon did not become ready");
  console.log(`Development daemon: ${env.AMARCODE_DAEMON_ADDR}, data: ${data}`);
  const config = JSON.stringify({
    build: { beforeDevCommand: "bun run dev" },
    bundle: { externalBin: [] },
  });
  if (!args.includes("--check")) {
    desktop = spawn(
      "bun",
      ["run", "tauri", "dev", "--config", config, ...args],
      {
        cwd: join(root, "crates/application"),
        env,
        stdio: "inherit",
        detached: grouped,
      },
    );
    daemon.once("exit", () => {
      if (!stopping) {
        process.exitCode = 1;
        void cleanup();
      }
    });
    process.exitCode = await new Promise<number>((done, reject) => {
      desktop!.once("error", reject);
      desktop!.once("exit", (code) => done(code ?? 1));
    });
  }
} finally {
  await cleanup();
}
