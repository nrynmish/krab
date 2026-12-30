// Run the real desktop worker, coordinator and Docker sandbox with a proxy
// between them that injects network failures. The last scenarios pair computers
// with an account instead and have no proxy. Needs Docker, the managed TeX Live
// image and a Rust toolchain, so CI does not run it.
//
//   node --import tsx scripts/worker-e2e.ts [scenario…]
import assert from "node:assert/strict";
import {
  execFileSync,
  fork,
  spawn,
  type ChildProcess,
} from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import {
  createServer,
  request as forward,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { resolve as absolute } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { api } from "../apps/api/src/app";
import { change, createProject } from "../apps/api/src/documents";
import { digest, type Job } from "../apps/api/src/queue";
import { local, sqlite, store } from "../apps/api/src/storage";
import { compileWorker, containers, startWorker, type Driver } from "./driver";

const origin = "http://127.0.0.1";
/** What a test asks of the coordinator's process. */
type Call = "unpair" | "compile" | "code" | "expire" | "jobs" | "remove";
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
  const plays: Record<
    string,
    (worker: string, log: string[]) => Promise<void>
  > = {
    ...Object.fromEntries(
      Object.entries(scenarios).map(([name, scenario]) => [
        name,
        (worker: string, log: string[]) => play(worker, scenario, log),
      ]),
    ),
    ...Object.fromEntries(
      Object.entries(accounts).map(([name, run]) => [
        name,
        (worker: string, log: string[]) => host(worker, run, log),
      ]),
    ),
  };
  const chosen = process.argv.slice(2);
  const names = Object.keys(plays).filter(
    (name) => !chosen.length || chosen.some((part) => name.includes(part)),
  );
  const worker = compileWorker();
  let failed = 0;
  const queue = [...names];
  // Every build may use 0.4 cores and 1 GiB.
  const lanes = Array.from({ length: 5 }, async () => {
    for (let name; (name = queue.shift());) {
      const start = Date.now();
      const log: string[] = [];
      try {
        await plays[name](worker, log);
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

/** `root` is where the source of another version was unpacked. */
async function serve(dir: string, listen = 0, root?: string) {
  const server = fork(
    root ? root + "/scripts/worker-e2e.ts" : fileURLToPath(import.meta.url),
    ["--serve", dir, String(listen)],
    { execArgv: ["--import", "tsx", "--no-warnings"], cwd: root },
  );
  const port = await new Promise<number>((resolve, reject) => {
    server.once("message", (value) => resolve(value as number));
    server.once("exit", () => reject(Error("Coordinator ended")));
  });
  return { server, port };
}

// The last version that does not know computers of an account.
const OLD = "203b6fe";
function unpack(root: string) {
  mkdirSync(root);
  const paths = ["apps/api", "packages", "scripts", "package.json"];
  const archive = execFileSync("git", ["archive", OLD, ...paths], {
    maxBuffer: 1 << 28,
  });
  execFileSync("tar", ["-x", "-C", root], { input: archive });
  symlinkSync(absolute("node_modules"), root + "/node_modules");
}

function seconds(start: number) {
  return Math.round((Date.now() - start) / 1000);
}

/** A document that takes a while, or whose PDF is about 6 MB. */
function sources(scenario: Pick<Scenario, "work" | "large">) {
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
      ({ server, port } = await serve(dir, port));
    },
    revoke: () => void server!.send("unpair" satisfies Call),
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

type Stage = {
  ask<T>(call: Call): Promise<T>;
  /** The pairing code that the interface shows. */
  code(): Promise<string>;
  /** A computer with its own folder, or that of an earlier one. */
  computer(name: string): Driver;
  /** Whether that computer has a pairing on its disk. */
  saved(name: string): boolean;
  /** Kill the coordinator and start this version in its place. */
  replace(version: "old" | "new"): Promise<void>;
  until(what: string, done: () => unknown, seconds?: number): Promise<void>;
};
const reached = (computer: Driver, state: string) =>
  computer.steps.some((step) => step.state === state);

/** Computers that are paired with an account, without a proxy in between. */
const accounts: Record<string, (stage: Stage) => Promise<void>> = {
  async "a computer is paired with an account and remembers it"(stage) {
    const { ask, code, computer, until } = stage;
    const first = computer("laptop");
    const refusals = () =>
      first.steps.filter((step) => step.state === "error").length;
    const valid = await code();
    first.send("connect " + valid.replace(/pair_.*/, "pair_" + "x".repeat(22)));
    await until("an unknown code is refused", () => refusals() === 1);
    await ask("expire");
    first.send("connect " + valid);
    await until("an expired code is refused", () => refusals() === 2);
    assert(!reached(first, "paired"));
    const next = await code();
    first.send("connect " + next);
    await until("the first build", () => reached(first, "completed"));
    assert.equal(await first.stop(), 0);
    // A code works once. The computer keeps a key of its own instead.
    const other = computer("desktop");
    other.send("connect " + next);
    await until("a used code is refused", () => reached(other, "error"));
    await ask("compile");
    const again = computer("laptop");
    await until("the second build", () => reached(again, "completed"));
    assert(!reached(again, "paired"));
    const jobs = await ask<Job[]>("jobs");
    assert.deepEqual(
      jobs.map((j) => [j.status, j.attempts]),
      [
        ["ready", 1],
        ["ready", 1],
      ],
    );
    for (const { output } of [first, again, other])
      for (const secret of [valid, next])
        assert(!output().includes(secret.split("#")[1]));
  },
  async "a killed computer's build goes to another one"(stage) {
    const { ask, code, computer, until } = stage;
    const first = computer("laptop");
    first.send("connect " + (await code()));
    // Containers also run to look for compilers, before there is a job.
    await until("the job", async () => {
      const [{ status }] = await ask<Job[]>("jobs");
      return status === "running" && containers(first.pid).length;
    });
    first.kill();
    await first.ended;
    // The container ends with its input, although nobody is left to remove it.
    await until("the container ends", () => !containers(first.pid).length);
    const second = computer("desktop");
    second.send("connect " + (await code()));
    await until("the build", () => reached(second, "completed"), 90);
    const [{ status, attempts, log }] = await ask<Job[]>("jobs");
    assert.deepEqual(
      { status, attempts },
      { status: "ready", attempts: 2 },
      log,
    );
  },
  async "two computers share the builds of an account"(stage) {
    const { ask, code, computer, until } = stage;
    for (let n = 0; n < 3; n++) await ask("compile");
    const both = [computer("laptop"), computer("desktop")];
    for (const each of both) {
      each.send("connect " + (await code()));
      await until("it is paired", () => reached(each, "paired"));
    }
    const completed = (each: Driver) =>
      each.steps.filter((step) => step.state === "completed").length;
    await until(
      "all builds",
      () => completed(both[0]) + completed(both[1]) === 4,
      90,
    );
    const jobs = await ask<Job[]>("jobs");
    for (const { status, attempts, log } of jobs)
      assert.deepEqual(
        { status, attempts },
        { status: "ready", attempts: 1 },
        log,
      );
    assert.equal(new Set(jobs.map((j) => j.worker)).size, 2);
    // Nobody built what the other one had.
    assert(both.every(completed));
  },
  async "a pairing outlives an old version of the server, but not a removal"(
    stage,
  ) {
    const { ask, code, computer, until, saved, replace } = stage;
    const count = (each: Driver, state: string, text = "") =>
      each.steps.filter(
        (step) => step.state === state && String(step.message).includes(text),
      ).length;
    const unknown = "does not recognize this computer right now";
    const refusals = (each: Driver) =>
      count(each, "coordinator-failure", unknown);
    const first = computer("laptop");
    first.send("connect " + (await code()));
    await until("the first build", () => reached(first, "completed"));

    // The deployment is undone. The old version answers 401.
    await replace("old");
    await until("several refusals", () => refusals(first) >= 3);
    assert(saved("laptop") && !reached(first, "revoked"));
    // Nobody touches the computer. It goes on when the new version is back.
    await replace("new");
    await ask("compile");
    await until("the second build", () => count(first, "completed") === 2);

    // The app is started while the old version runs.
    await replace("old");
    assert.equal(await first.stop(), 0);
    const second = computer("laptop");
    await until("a refusal", () => refusals(second) >= 1);
    second.send("pause");
    await until("the pause", () => reached(second, "paused"));
    assert(saved("laptop"));
    await replace("new");
    await ask("compile");
    second.send("resume");
    await until("the third build", () => reached(second, "completed"));

    // Its person removes it on the website, which is final.
    await ask("remove");
    await until("the revocation", () => reached(second, "revoked"));
    assert(!saved("laptop"));
    second.send("connect " + (await code()));
    await ask("compile");
    await until("the fourth build", () => count(second, "completed") === 2);
    assert(saved("laptop"));
  },
};

async function host(
  executable: string,
  run: (stage: Stage) => Promise<void>,
  log: string[],
) {
  const dir = mkdtempSync(tmpdir() + "/krab-e2e-");
  const db = await store(sqlite(dir + "/krab.db"));
  await db.write((s) => {
    s.people.push({ id: "owner", name: "Owner", subject: "test:owner" });
    s.sessions.push({
      id: "owner",
      key: digest("owner"),
      expires: Date.now() + 3600_000,
    });
    const p = createProject("owner", "End to end");
    p.files.find((f) => f.path === "main.tex")!.text = sources({ work: 6 });
    s.projects.push(p);
    change(s, "owner", p.id, { op: "compile", engine: "pdflatex" });
  });
  await db.close();
  const started = await serve(dir);
  const { port } = started;
  let { server } = started;
  const computers: Driver[] = [];
  const stage: Stage = {
    ask: (call) =>
      new Promise((resolve) => {
        const answered = (message: unknown) => {
          if (!(call in (message as object))) return;
          server.off("message", answered);
          resolve((message as Record<string, never>)[call]);
        };
        server.on("message", answered);
        server.send(call);
      }),
    code: async () => `${origin}:${port}#${await stage.ask<string>("code")}`,
    computer(name) {
      mkdirSync(dir + "/" + name, { recursive: true });
      const started = startWorker(executable, {
        KRAB_E2E_STAY: "1",
        KRAB_E2E_DIR: dir + "/" + name,
      });
      computers.push(started);
      return started;
    },
    saved: (name) => existsSync(`${dir}/${name}/pairing.json`),
    async replace(version) {
      const gone = new Promise((resolve) => server.once("exit", resolve));
      server.kill("SIGKILL");
      await gone;
      const root = dir + "/old-version";
      if (version === "old" && !existsSync(root)) unpack(root);
      const next = await serve(dir, port, version === "old" ? root : undefined);
      server = next.server;
    },
    async until(what, done, limit = 60) {
      const start = Date.now();
      while (!(await done())) {
        assert(Date.now() - start < limit * 1000, "Timed out: " + what);
        await sleep(200);
      }
    },
  };
  try {
    await run(stage);
    for (const computer of computers) {
      if (computer.running()) assert.equal(await computer.stop(), 0);
      assert.deepEqual(containers(computer.pid), []);
    }
  } finally {
    for (const computer of computers) {
      log.push(...(computer.output().match(/^(STEP|krab-worker).*\n/gm) ?? []));
      computer.kill();
    }
    server.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
}

const [mode, folder, listen] = process.argv.slice(2);
if (mode === "--serve") {
  // A coordinator in its own process, so that it can be killed.
  const db = await store(sqlite(folder + "/krab.db"));
  const app = await api(db, local(folder + "/objects"), { origin });
  const [{ id, workers }] = db.read().projects;
  const calls: Record<Call, () => Promise<unknown>> = {
    unpair: () =>
      db.write((s) =>
        change(s, "owner", id, { op: "unpair", id: workers[0].id }),
      ),
    compile: () =>
      db.write((s) =>
        change(s, "owner", id, { op: "compile", engine: "pdflatex" }),
      ),
    // As the button "Connect a computer" does.
    code: async () => {
      const response = await app.inject({
        method: "POST",
        url: "/api/devices",
        headers: { origin, cookie: "krab=owner" },
        payload: {},
      });
      return response.json().code;
    },
    expire: () =>
      db.write((s) => {
        for (const code of s.codes!) code.expires = Date.now();
      }),
    jobs: async () => db.read().projects[0].jobs,
    // As the button "Remove" does.
    remove: async () => {
      const response = await app.inject({
        method: "POST",
        url: "/api/devices/remove",
        headers: { origin, cookie: "krab=owner" },
        payload: { id: db.read().devices![0].id },
      });
      return response.statusCode;
    },
  };
  process.on("message", async (call: Call) =>
    process.send!({ [call]: (await calls[call]()) ?? null }),
  );
  process.on("disconnect", () => process.exit());
  await app.listen({ host: "127.0.0.1", port: Number(listen) });
  process.send!((app.server.address() as AddressInfo).port);
} else await main();
