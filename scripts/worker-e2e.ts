// Run the real desktop worker, coordinator and Docker sandbox with a proxy
// between them that injects network failures. Needs Docker, the managed TeX Live
// image and a Rust toolchain, so CI does not run it.
//
//   node --import tsx scripts/worker-e2e.ts [scenario…]
import assert from "node:assert/strict";
import { fork, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import {
  createServer,
  request as forward,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { api } from "../apps/api/src/app";
import { change, createProject } from "../apps/api/src/documents";
import { digest } from "../apps/api/src/queue";
import { local, sqlite, store } from "../apps/api/src/storage";

const origin = "http://127.0.0.1";
const [mode, folder, listen] = process.argv.slice(2);
if (mode === "--serve") {
  // A coordinator in its own process, so that it can be killed.
  const db = await store(sqlite(folder + "/krab.db"));
  const app = await api(db, local(folder + "/objects"), { origin });
  process.on("message", async () => {
    const [p] = db.read().projects;
    await db.write((s) =>
      change(s, "owner", p.id, { op: "unpair", id: p.workers[0].id }),
    );
  });
  process.on("disconnect", () => process.exit());
  await app.listen({ host: "127.0.0.1", port: Number(listen) });
  process.send!((app.server.address() as AddressInfo).port);
} else await main();

type Fault =
  | { status: number }
  | "reset" // Half of the request arrives.
  | "lose" // The coordinator answers, but the answer is lost.
  | { rate: number }; // Bytes per second.
type Run = {
  count(op: string): number;
  /** Requests that reached the coordinator in full. */
  passed(op: string): number;
  until(what: string, done: () => boolean, seconds?: number): Promise<void>;
  kill(): Promise<void>;
  /** Send what an earlier request said, again. */
  repeat(op: string): Promise<number>;
  start(): Promise<void>;
  revoke(): void;
  pause(): void;
  outage: boolean;
  building(): boolean;
  logged(text: string): boolean;
};
type Scenario = {
  /** Seconds of TeX work, roughly. */
  work?: number;
  large?: boolean;
  fault?(op: string, n: number): Fault | undefined;
  during?(run: Run): Promise<void>;
  states: string[];
  job: { status: string; attempts: number };
  check?(run: Run, seconds: number): void;
};

async function main() {
  const scenarios: Record<string, Scenario> = {
    "heartbeats fail, then recover": {
      work: 10,
      fault: (op, n) =>
        op !== "beat"
          ? undefined
          : ([{ status: 503 }, "reset", { status: 502 }, "lose"] as const)[n],
      states: ["completed"],
      job: { status: "ready", attempts: 1 },
      check: (run) => assert(run.passed("beat") >= 2),
    },
    "a finish gets 503 once": {
      fault: (op, n) =>
        op === "finish" && n === 0 ? { status: 503 } : undefined,
      states: ["completed"],
      job: { status: "ready", attempts: 1 },
      check: (run) => assert.equal(run.count("finish"), 2),
    },
    "an upload is reset half way": {
      large: true,
      fault: (op, n) => (op === "finish" && n === 0 ? "reset" : undefined),
      states: ["completed"],
      job: { status: "ready", attempts: 1 },
      check: (run) => {
        assert.equal(run.count("finish"), 2);
        assert.equal(run.passed("finish"), 1);
      },
    },
    "a result is accepted but its answer is lost": {
      large: true,
      fault: (op) => (op === "finish" ? "lose" : undefined),
      states: ["completed"],
      job: { status: "ready", attempts: 1 },
      check: (run) => assert.equal(run.count("finish"), 1),
    },
    "an upload outlasts the lease": {
      large: true,
      fault: (op) => (op === "finish" ? { rate: 230_000 } : undefined),
      states: ["completed"],
      job: { status: "ready", attempts: 1 },
      check: (run, seconds) => {
        assert(seconds > 32, "too fast to prove anything: " + seconds);
        assert.equal(run.count("finish"), 1);
      },
    },
    "the coordinator is killed and restarted during a build": {
      work: 12,
      async during(run) {
        await run.until("build", run.building);
        await run.kill();
        await run.until("a failure", () => run.logged("heartbeat attempt 1"));
        await run.start();
        await run.until("recovery", () => run.logged("heartbeat recovered"));
      },
      states: ["completed"],
      job: { status: "ready", attempts: 1 },
    },
    "an outage outlasts the lease": {
      work: 45,
      async during(run) {
        await run.until("build", run.building);
        const start = Date.now();
        run.outage = true;
        await run.until("the build stops", () => !run.building());
        const seconds = (Date.now() - start) / 1000;
        assert(seconds < 30, "ran on without a lease: " + seconds);
        await sleep(Math.max(0, 32 - seconds) * 1000);
        assert.equal(run.passed("finish"), 0);
        run.outage = false;
        await run.until("another build", run.building);
        run.pause();
      },
      states: ["coordinator-failure", "stopped"],
      // The first worker vanished. The second was paused by its user.
      job: { status: "queued", attempts: 1 },
    },
    "a worker is paused during an upload": {
      large: true,
      fault: (op) => (op === "finish" ? { rate: 500_000 } : undefined),
      async during(run) {
        await run.until("upload", () => run.count("finish") === 1);
        await sleep(2000);
        run.pause();
      },
      states: ["stopped"],
      job: { status: "queued", attempts: 0 },
      check: (run) => assert.equal(run.passed("finish"), 0),
    },
    "a worker is revoked during a build": {
      work: 20,
      async during(run) {
        await run.until("build", run.building);
        run.revoke();
      },
      states: ["revoked"],
      job: { status: "queued", attempts: 0 },
      check: (run) => assert.equal(run.count("finish"), 0),
    },
    "a job is lost on its way and handed back late": {
      work: 8,
      // The first request to hand it back is lost too, and arrives again later.
      fault: (op, n) =>
        (op === "poll" || op === "pause") && n === 0 ? "lose" : undefined,
      async during(run) {
        await run.until("another build", run.building);
        assert.equal(await run.repeat("pause"), 200);
      },
      states: ["coordinator-failure", "completed"],
      job: { status: "ready", attempts: 1 },
      check: (run) => assert.equal(run.passed("poll"), 2),
    },
    "the coordinator is killed right after accepting a result": {
      fault: (op) => (op === "finish" ? "lose" : undefined),
      async during(run) {
        await run.until("acceptance", () => run.passed("finish") === 1);
        await run.kill();
        await run.start();
      },
      states: ["completed"],
      job: { status: "ready", attempts: 1 },
      check: (run) => assert.equal(run.passed("finish"), 1),
    },
  };
  const chosen = process.argv.slice(2);
  const names = Object.keys(scenarios).filter(
    (name) => !chosen.length || chosen.some((part) => name.includes(part)),
  );
  const worker = compile();
  let failed = 0;
  const queue = [...names];
  // Every build may use 0.4 cores and 1 GiB.
  const lanes = Array.from({ length: 5 }, async () => {
    for (let name; (name = queue.shift());) {
      const start = Date.now();
      const log: string[] = [];
      try {
        await play(worker, scenarios[name], log);
        console.log(`PASS ${name} (${seconds(start)} s)`);
      } catch (error) {
        failed++;
        console.log(`FAIL ${name} (${seconds(start)} s)\n`, error);
      }
      console.log(log.join("").replace(/^/gm, "     "));
    }
  });
  await Promise.all(lanes);
  console.log(`${names.length - failed} of ${names.length} scenarios passed`);
  process.exit(failed || !names.length ? 1 : 0);
}

function seconds(start: number) {
  return Math.round((Date.now() - start) / 1000);
}

function compile() {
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

/** A document that takes a while, or whose PDF is about 6 MB. */
function sources(scenario: Scenario) {
  const spin = `\\newcount\\n\\loop\\ifnum\\n<${(scenario.work ?? 0) * 4_000_000}\\advance\\n by 1\\repeat`;
  const embed = `\\pdfcompresslevel=0 \\immediate\\pdfobj stream file {blob.png}\\pdfrefobj\\pdflastobj`;
  return `\\documentclass{article}\\begin{document}${scenario.large ? embed : ""}${spin} Done.\\end{document}`;
}

async function play(worker: string, scenario: Scenario, log: string[]) {
  const dir = mkdtempSync(tmpdir() + "/krab-e2e-");
  const key = randomBytes(32).toString("base64url");
  const objects = local(dir + "/objects");
  const db = await store(sqlite(dir + "/krab.db"));
  const blob = randomBytes(6_000_000);
  const object = await objects.put(blob);
  await db.write((s) => {
    s.people.push({ id: "owner", name: "Owner" } as (typeof s.people)[number]);
    const p = createProject("owner", "End to end");
    const main = p.files.find((f) => f.path === "main.tex")!;
    main.text = sources(scenario);
    if (scenario.large)
      p.files.push({
        ...main,
        id: crypto.randomUUID(),
        path: "blob.png",
        kind: "asset",
        text: undefined,
        object,
        sizeBytes: blob.length,
      } as typeof main);
    p.workers.push({
      id: crypto.randomUUID(),
      name: "worker",
      user: "owner",
      key: digest(key),
    });
    s.projects.push(p);
    change(s, "owner", p.id, { op: "compile", engine: "pdflatex" });
  });
  await db.close();

  const counts: Record<string, number> = {},
    passed: Record<string, number> = {},
    firsts: Record<string, string> = {};
  let port = 0,
    server: ChildProcess | undefined;
  const run: Run = {
    outage: false,
    count: (op) => counts[op] ?? 0,
    passed: (op) => passed[op] ?? 0,
    async until(what, done, limit = 60) {
      const start = Date.now();
      while (!done()) {
        assert(Date.now() - start < limit * 1000, "Timed out: " + what);
        assert.equal(child.exitCode, null, "The worker ended before: " + what);
        await sleep(200);
      }
    },
    async repeat(op) {
      const response = await fetch(`${origin}:${port}/api/worker`, {
        method: "POST",
        headers: {
          authorization: "Bearer " + key,
          "content-type": "application/json",
        },
        body: firsts[op],
      });
      return response.status;
    },
    async kill() {
      const gone = new Promise((resolve) => server!.once("exit", resolve));
      server!.kill("SIGKILL");
      await gone;
    },
    async start() {
      server = fork(
        fileURLToPath(import.meta.url),
        ["--serve", dir, String(port)],
        { execArgv: ["--import", "tsx", "--no-warnings"] },
      );
      port = await new Promise<number>((resolve, reject) => {
        server!.once("message", (value) => resolve(value as number));
        server!.once("exit", () => reject(Error("Coordinator ended")));
      });
    },
    revoke: () => void server!.send("unpair"),
    pause: () => void child.stdin!.end(),
    logged: (text) => output.includes(text),
    building: () => containers(child.pid!).length > 0 && run.passed("beat") > 0,
  };

  async function relay(req: IncomingMessage, res: ServerResponse) {
    if (run.outage) return req.socket.resetAndDestroy();
    const length = Number(req.headers["content-length"]);
    // Only a result is this large. Smaller requests are read to find out.
    let op = length > 1_000_000 ? "finish" : "";
    const chunks: Buffer[] = [];
    if (!op) {
      for await (const chunk of req) chunks.push(chunk);
      op = JSON.parse(Buffer.concat(chunks).toString()).op;
      firsts[op] ??= Buffer.concat(chunks).toString();
    }
    const n = (counts[op] = (counts[op] ?? 0) + 1) - 1;
    const fault = scenario.fault?.(op, n);
    if (!chunks.length) {
      let size = 0;
      for await (const chunk of req) {
        chunks.push(chunk);
        size += chunk.length;
        if (fault === "reset" && size > length / 2)
          return req.socket.resetAndDestroy();
        if (typeof fault === "object" && "rate" in fault)
          await sleep((chunk.length / fault.rate) * 1000);
      }
      if (size !== length) return;
    }
    if (fault === "reset") return req.socket.resetAndDestroy();
    if (typeof fault === "object" && "status" in fault)
      return void res.writeHead(fault.status).end("{}");
    const out = forward(
      {
        host: "127.0.0.1",
        port,
        path: req.url,
        method: "POST",
        headers: req.headers,
        agent: false,
      },
      async (reply) => {
        const body: Buffer[] = [];
        for await (const chunk of reply) body.push(chunk);
        if (reply.statusCode === 200) passed[op] = (passed[op] ?? 0) + 1;
        if (fault === "lose") return req.socket.resetAndDestroy();
        res
          .writeHead(reply.statusCode!, reply.headers)
          .end(Buffer.concat(body));
      },
    );
    out.on("error", () => req.socket.resetAndDestroy());
    out.end(Buffer.concat(chunks));
  }
  const proxy = createServer((req, res) => {
    relay(req, res).catch(() => req.socket.destroy());
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  await run.start();

  const at = Date.now();
  const address = `${origin}:${(proxy.address() as AddressInfo).port}`;
  const test = "worker::tests::faults::drives_a_real_worker";
  const child = spawn(worker, [test, "--exact", "--ignored", "--nocapture"], {
    env: { ...process.env, KRAB_E2E_PAIR: address + "#" + key },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "";
  const note = (chunk: Buffer) => {
    output += chunk;
    log.push(...(String(chunk).match(/^(STEP|krab-worker).*\n/gm) ?? []));
  };
  child.stdout.on("data", note);
  child.stderr.on("data", note);
  const ended = new Promise<number | null>((resolve) =>
    child.once("exit", resolve),
  );
  try {
    await scenario.during?.(run);
    const code = await Promise.race([ended, sleep(100_000, "timeout")]);
    assert.equal(code, 0, "The worker failed:\n" + output);
    if (output.includes("compilation-failed")) {
      await run.kill();
      const failed = await store(sqlite(dir + "/krab.db"));
      log.push(failed.read().projects[0].jobs[0].log.slice(-1500) + "\n");
      await failed.close();
    }
    const states = [...output.matchAll(/^STEP (.*)$/gm)].map(
      (line) => JSON.parse(line[1]).state as string,
    );
    assert.deepEqual(
      // An outage is reported again for every poll that fails.
      states.filter(
        (state, i) => state !== "available" && state !== states[i - 1],
      ),
      scenario.states,
    );
    assert.deepEqual(containers(child.pid!), []);
    assert(!output.includes(key) && !output.includes(address));
    scenario.check?.(run, (Date.now() - at) / 1000);
    await run.kill();
    // What the coordinator saved.
    const saved = await store(sqlite(dir + "/krab.db"));
    const [job] = saved.read().projects[0].jobs;
    await saved.close();
    const { status, attempts } = job;
    assert.deepEqual({ status, attempts }, scenario.job, job.log);
    assert.equal(!!job.artifact, status === "ready");
    if (job.artifact) {
      const pdf = await objects.get(job.artifact);
      assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
      if (scenario.large) assert(pdf.includes(blob));
    }
  } finally {
    child.stdin.end();
    if (child.exitCode === null) {
      await Promise.race([ended, sleep(5000)]);
      child.kill("SIGKILL");
    }
    server?.kill("SIGKILL");
    proxy.closeAllConnections();
    proxy.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The containers of one worker process. */
function containers(pid: number) {
  const args = ["ps", "-aq", "--filter", `name=^krab-${pid}-`];
  const { stdout } = spawnSync("docker", args, { encoding: "utf8" });
  return stdout.split("\n").filter(Boolean);
}
