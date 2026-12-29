// Races and lost connections that only a real PostgreSQL server can show. Every
// coordinator has its own connection, so the server runs their statements in
// separate processes.
import { fork, type ChildProcess } from "node:child_process";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { Job } from "../apps/api/src/queue";
import { postgresStore, store } from "../apps/api/src/storage";
import {
  coordinator,
  database,
  done,
  memory,
  none,
  poll,
  seed,
  server,
} from "./coordinator";

/** Watches and disturbs the coordinators of one database. */
function observer(url: string) {
  const sql = postgres(url, { max: 3 });
  onTestFinished(() => sql.end());
  const waiting = async () => {
    const rows = await sql`
      SELECT pid FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'
        AND query LIKE 'UPDATE krab_workspace%'`;
    return rows.map((r) => r.pid as number);
  };
  return {
    sql,
    waiting,
    /** Hold the row until released, so that saves pile up behind it. */
    async hold() {
      const row = await sql.reserve();
      await row`BEGIN`;
      await row`SELECT 1 FROM krab_workspace FOR UPDATE`;
      return async () => {
        await row`COMMIT`;
        row.release();
      };
    },
    queued: (count: number) =>
      vi.waitFor(async () => expect(await waiting()).toHaveLength(count), 3000),
    async saved() {
      const [row] = await sql`SELECT generation, data FROM krab_workspace`;
      return { generation: row.generation, jobs: row.data.projects[0].jobs };
    },
  };
}

/** Forwards to the server, and can lose what it answers. */
async function lossy(url: string) {
  const target = new URL(url);
  const clients = new Set<Socket>(),
    upstreams = new Set<Socket>();
  let losing = false;
  const proxy = createServer((client) => {
    const upstream = connect(Number(target.port), target.hostname);
    clients.add(client);
    upstreams.add(upstream);
    for (const socket of [client, upstream]) socket.on("error", () => {});
    client.on("data", (bytes) => upstream.write(bytes));
    client.on("end", () => upstream.end());
    upstream.on("close", () => client.destroy());
    upstream.on("data", (bytes) => {
      // The server says that it has committed.
      if (losing && /UPDATE 1/.test(bytes.toString("latin1"))) {
        losing = false;
        client.destroy();
      } else if (!client.destroyed) client.write(bytes);
    });
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => {
    for (const socket of [...clients, ...upstreams]) socket.destroy();
    proxy.close();
  });
  const through = new URL(url);
  through.port = String((proxy.address() as AddressInfo).port);
  through.hostname = "127.0.0.1";
  return {
    url: through.href,
    /** Close the connection instead of passing on the next commit. */
    loseCommit: () => void (losing = true),
    losing: () => losing,
    /** Close it now. The server does not notice while it works. */
    cut() {
      for (const client of clients) client.destroy();
    },
  };
}

/** A coordinator in a process of its own, over HTTP. */
async function separate(url: string) {
  const file = fileURLToPath(new URL("./serve.ts", import.meta.url));
  const child: ChildProcess = fork(file, [url], {
    execArgv: ["--import", "tsx", "--no-warnings"],
  });
  const gone = new Promise((resolve) => child.once("exit", resolve));
  onTestFinished(async () => {
    child.kill("SIGKILL");
    await gone;
  });
  const port = await new Promise((resolve, reject) => {
    child.once("message", resolve);
    child.once("exit", () => reject(Error("The coordinator ended")));
  });
  const base = "http://127.0.0.1:" + port;
  return {
    async kill(signal: NodeJS.Signals) {
      child.kill(signal);
      return gone;
    },
    ready: async () => (await fetch(base + "/api/ready")).status,
    async send(payload: object, key = "one") {
      const response = await fetch(base + "/api/worker", {
        method: "POST",
        headers: {
          authorization: "Bearer " + key,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
      });
      return { code: response.status, body: await response.json() };
    },
  };
}

describe.runIf(server)("PostgreSQL", { timeout: 20000 }, () => {
  async function setup(jobs = 1) {
    const db = await database("postgres");
    const objects = memory();
    const first = await coordinator(db.open(), objects);
    await seed(first, jobs);
    const second = () => coordinator(db.open(), objects);
    return { db, objects, first, second, watch: observer(db.url) };
  }

  it("grants one lease when two coordinators claim the same job at once", async () => {
    for (let round = 0; round < 5; round++) {
      const { first, second, watch } = await setup();
      const rival = await second();
      const open = await watch.hold();
      const claims = [first.send(poll()), rival.send(poll(), "two")];
      // Both have chosen the job, and the server holds both saves.
      await watch.queued(2);
      expect([first.job().status, rival.job().status]).toEqual([
        "queued",
        "queued",
      ]);
      await open();
      const replies = await Promise.all(claims);
      expect(replies.map((r) => r.code).sort()).toEqual([200, 500]);
      const { job } = replies.find((r) => r.code === 200)!.body;
      const { jobs } = await watch.saved();
      expect(jobs).toMatchObject([
        { id: job.id, lease: job.lease, attempts: 1, status: "running" },
      ]);
    }
  });

  it("accepts a cancellation or a result from two coordinators, never both", async () => {
    const outcomes = new Set<string>();
    for (let round = 0; round < 6; round++) {
      const { first, second, watch } = await setup();
      const { finish } = await first.claim();
      const rival = await second();
      const open = await watch.hold();
      const cancel = () => rival.owner({ op: "cancel", id: finish.id });
      const order = [() => first.send(finish), cancel];
      if (round % 2) order.reverse();
      const replies = [order[0]()];
      await watch.queued(1);
      replies.push(order[1]());
      await watch.queued(2);
      await open();
      const codes = (await Promise.all(replies)).map((r) => r.code);
      expect([...codes].sort()).toEqual([200, 500]);
      const finished = codes[round % 2] === 200;
      const [job] = (await watch.saved()).jobs;
      expect(job.status).toBe(finished ? "ready" : "cancelled");
      expect(!!job.artifact).toBe(finished);
      outcomes.add(job.status);
    }
    expect(outcomes).toEqual(new Set(["ready", "cancelled"]));
  });

  it("refunds a lease once when two coordinators release it", async () => {
    const { first, second, watch } = await setup();
    const { pause } = await first.claim();
    const rival = await second();
    const open = await watch.hold();
    const request = { ...pause, reason: "machine" };
    const replies = [first.send(request), rival.send(request)];
    await watch.queued(2);
    await open();
    await Promise.all(replies);
    // Repeating it through either changes nothing more.
    await first.send(request);
    await rival.send(request);
    const [job] = (await watch.saved()).jobs;
    expect(job).toMatchObject({ status: "queued", attempts: 0 });
    expect(job.refunds).toHaveLength(1);
  });

  it("hands over to a new coordinator and keeps the old one from writing", async () => {
    const { first, second, watch } = await setup(2);
    // A deployment starts the new process while the old one still saves.
    const next = await second();
    const old = await first.claim("one");
    expect(await next.ready()).toBe(200);
    expect(next.job()).toMatchObject({ status: "running" });
    expect((await next.send(old.beat)).body).toEqual(none);
    // The old one cannot save, and stays that way.
    const before = await watch.saved();
    for (let n = 0; n < 3; n++) {
      expect((await first.send(old.finish)).code).toBe(500);
      expect((await first.send(poll(), "two")).code).toBe(500);
      expect(await first.ready()).toBe(503);
    }
    expect(await watch.saved()).toEqual(before);
    expect((await next.send(old.finish)).code).toBe(200);
    expect(await next.ready()).toBe(200);
  });

  it("finds its own commit when the connection drops before the answer", async () => {
    const { db, first, objects, watch } = await setup();
    await first.stop();
    const link = await lossy(db.url);
    const { send, claim, job, ready } = await coordinator(
      postgresStore(link.url),
      objects,
    );
    const { beat, finish } = await claim();
    const { generation } = await watch.saved();
    link.loseCommit();
    expect((await send(finish)).code).toBe(500);
    expect(link.losing()).toBe(false);
    // The database has it. The coordinator does not know yet.
    const saved = await watch.saved();
    expect(saved).toMatchObject({
      generation: generation + 1,
      jobs: [{ status: "ready", accepted: beat.lease }],
    });
    expect(job().status).toBe("running");
    expect((await send(beat)).body).toEqual(done);
    expect(job()).toEqual(saved.jobs[0]);
    expect((await send(finish)).code).toBe(409);
    expect(await ready()).toBe(200);
    expect((await watch.saved()).jobs).toEqual(saved.jobs);
  });

  it("finds a save that commits long after its connection is gone", async () => {
    const { db, first, objects, watch } = await setup();
    await first.stop();
    const link = await lossy(db.url);
    const { send, claim, job, ready } = await coordinator(
      postgresStore(link.url),
      objects,
    );
    const { beat, finish } = await claim();
    const { generation } = await watch.saved();
    const open = await watch.hold();
    const lost = send(finish);
    await watch.queued(1);
    link.cut();
    expect((await lost).code).toBe(500);
    // Nothing has changed yet, so the next save waits behind the lost one.
    const late = send(beat);
    await watch.queued(2);
    expect((await watch.saved()).generation).toBe(generation);
    await open();
    expect((await late).code).toBe(500);
    // Neither was repeated. The lost one is found and kept.
    expect((await send(beat)).body).toEqual(done);
    expect(job()).toMatchObject({ status: "ready", attempts: 1 });
    expect(await ready()).toBe(200);
    expect((await watch.saved()).jobs[0].accepted).toBe(beat.lease);
  });

  it("keeps nothing of a save whose server process is killed", async () => {
    const { first, watch } = await setup();
    const { beat, finish } = await first.claim();
    const before = await watch.saved();
    const open = await watch.hold();
    const lost = first.send(finish);
    await watch.queued(1);
    const [pid] = await watch.waiting();
    await watch.sql`SELECT pg_terminate_backend(${pid})`;
    expect((await lost).code).toBe(500);
    await open();
    expect(await watch.saved()).toEqual(before);
    expect((await first.send(beat)).body).toEqual(none);
    expect((await first.send(finish)).code).toBe(200);
    expect(first.job()).toMatchObject({ status: "ready", attempts: 1 });
    expect((await watch.saved()).generation).toBe(before.generation + 2);
  });

  it("gives up on a server that stops answering, and recovers", async () => {
    const { db, first, objects, watch } = await setup();
    await first.stop();
    const { send, claim, job, ready } = await coordinator(
      postgresStore(db.url, 400),
      objects,
    );
    const { beat, finish } = await claim();
    const open = await watch.hold();
    const start = Date.now();
    expect((await send(finish)).code).toBe(500);
    expect(Date.now() - start).toBeLessThan(2000);
    await open();
    // The save was only waiting, so it commits after all.
    await vi.waitFor(async () =>
      expect((await watch.saved()).jobs[0].status).toBe("ready"),
    );
    expect((await send(beat)).body).toEqual(done);
    expect(job()).toMatchObject({ status: "ready", attempts: 1 });
    expect(await ready()).toBe(200);
  });

  it("starts several coordinators on an empty database at once", async () => {
    const { open } = await database("postgres");
    const stores = await Promise.all(
      Array.from({ length: 6 }, () => store(open())),
    );
    for (const s of stores) expect(s.read().projects).toEqual([]);
    await Promise.all(stores.map((s) => s.close()));
  });

  it("keeps a build through a killed coordinator process and a clean stop", async () => {
    const { db, first, watch } = await setup();
    await first.stop();
    const one = await separate(db.url);
    const { job } = (await one.send(poll())).body;
    const { id, lease } = job;
    await one.kill("SIGKILL");
    const two = await separate(db.url);
    const beat = { op: "beat", id, lease };
    expect((await two.send(beat)).body).toEqual(none);
    // Asked to stop during a save, it completes that first.
    const open = await watch.hold();
    const last = two.send({ ...beat, op: "finish", log: "failed" });
    last.catch(() => {});
    await watch.queued(1);
    const stopped = two.kill("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 200));
    await open();
    expect(await stopped).toBe(0);
    expect((await watch.saved()).jobs[0]).toMatchObject({
      status: "failed",
      log: "failed",
      attempts: 1,
    });
    const three = await separate(db.url);
    expect((await three.send(beat)).body).toEqual(done);
    expect(await three.ready()).toBe(200);
  });

  it("grants every job once to rival coordinator processes", async () => {
    const { db, first, watch } = await setup(5);
    await first.stop();
    const [a, b] = await Promise.all([separate(db.url), separate(db.url)]);
    const claimed: string[] = [];
    const work = async (rival: typeof a, key: string) => {
      for (let n = 0; n < 12; n++) {
        const { code, body } = await rival.send(poll(), key);
        if (code !== 200 || !body.job) continue;
        claimed.push(body.job.lease);
        const { id, lease } = body.job;
        await rival.send({ op: "finish", id, lease, log: "failed" }, key);
      }
    };
    await Promise.all([work(a, "one"), work(b, "two")]);
    // One of them gives way for good, and the other still writes.
    const last: number[] = [];
    for (const rival of [a, b, a, b, a, b])
      last.push((await rival.send({ op: "pause" }, "one")).code);
    expect(last.slice(-2).sort()).toEqual([200, 500]);
    expect([await a.ready(), await b.ready()].sort()).toEqual([200, 503]);
    // Every job was handed out once, to one worker, and has one result. Only a
    // job of the coordinator that gave way can still be waiting for its lease.
    const { jobs }: { jobs: Job[] } = await watch.saved();
    expect(new Set(claimed).size).toBe(claimed.length);
    const leases = jobs.map((j) => j.accepted ?? j.lease ?? "released");
    const open = jobs.filter((j) => !j.accepted);
    expect(open.length).toBeLessThanOrEqual(1);
    for (const [n, lease] of leases.entries()) {
      expect(jobs[n].attempts).toBe(1);
      if (lease !== "released") expect(claimed).toContain(lease);
    }
  });
});
