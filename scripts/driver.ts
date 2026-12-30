// Start the real desktop worker without its window, for the scripts that test
// it end to end.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

/** Build the worker's test driver, or use the one named by KRAB_E2E_WORKER. */
export function compileWorker() {
  if (process.env.KRAB_E2E_WORKER) return process.env.KRAB_E2E_WORKER;
  const manifest = "apps/agent/src-tauri/Cargo.toml";
  const args = ["test", "--locked", "--no-run", "--message-format=json"];
  const built = spawnSync("cargo", [...args, "--manifest-path", manifest], {
    encoding: "utf8",
    maxBuffer: 1 << 28,
    stdio: ["ignore", "pipe", "inherit"],
  });
  assert.equal(built.status, 0);
  const executable = built.stdout
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line).executable)
    .findLast(Boolean);
  assert(executable);
  return executable as string;
}

/** The containers of one worker process. */
export function containers(pid: number) {
  const args = ["ps", "-aq", "--filter", `name=^krab-${pid}-`];
  const { stdout } = spawnSync("docker", args, { encoding: "utf8" });
  return stdout.split("\n").filter(Boolean);
}

export type Step = { state: string; [key: string]: unknown };
export type Driver = ReturnType<typeof startWorker>;
/** See `drives_a_real_worker` for `env`. It ends when its input closes. */
export function startWorker(executable: string, env: Record<string, string>) {
  const test = "worker::tests::faults::drives_a_real_worker";
  const child = spawn(
    executable,
    [test, "--exact", "--ignored", "--nocapture"],
    {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const steps: Step[] = [];
  let output = "",
    rest = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
    const lines = (rest + chunk).split("\n");
    rest = lines.pop()!;
    for (const line of lines)
      if (line.startsWith("STEP ")) steps.push(JSON.parse(line.slice(5)));
  });
  child.stderr.on("data", (chunk) => (output += chunk));
  const ended = new Promise<number | null>((resolve) =>
    child.once("exit", resolve),
  );
  return {
    pid: child.pid!,
    steps,
    ended,
    /** Everything it printed. */
    output: () => output,
    running: () => child.exitCode === null && child.signalCode === null,
    send: (line: string) => void child.stdin.write(line + "\n"),
    kill: () => void child.kill("SIGKILL"),
    /** Pause, release the build and exit, as closing the window does. */
    async stop(limit = 10_000) {
      child.stdin.end();
      const code = await Promise.race([ended, sleep(limit, "timeout")]);
      if (code === "timeout") child.kill("SIGKILL");
      return code;
    },
  };
}
