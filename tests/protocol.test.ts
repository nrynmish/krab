import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { backup, restore } from "../apps/api/src/backup";
import { preview, type Job } from "../apps/api/src/queue";
import {
  coordinator,
  database,
  done,
  gate,
  memory,
  none,
  pdf,
  poll,
  seed,
  server,
  session,
  type Coordinator,
} from "./coordinator";

// The rules of docs/protocol.md, through the whole API and on both databases.
afterEach(() => vi.useRealTimers());
const clock = () => vi.useFakeTimers({ toFake: ["Date"] });
const seconds = (n: number) => vi.advanceTimersByTime(n * 1000);
const codes = (replies: { code: number }[]) => replies.map((r) => r.code);
const other = Buffer.from("%PDF-1.5").toString("base64");

/** Let a worker claim a job and vanish. */
async function abandon({ claim }: Coordinator, key?: string) {
  await claim(key);
  seconds(31);
}

describe.each(["sqlite", "postgres"] as const)("on %s", (kind) => {
  describe.runIf(kind === "sqlite" || server)("the coordinator", () => {
    async function setup(jobs = 1, objects = memory()) {
      const db = await database(kind);
      const first = await coordinator(await db.open(), objects);
      await seed(first, jobs);
      const restart = async () => {
        await first.stop();
        return coordinator(await db.open(), objects);
      };
      return { ...first, db, objects, restart };
    }

    // Claims and leases

    it("gives each job to one worker, and each worker one job", async () => {
      const { send, project } = await setup(2);
      const replies = await Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          send(poll(), ["one", "two"][i % 2]),
        ),
      );
      const jobs = replies.map((r) => r.body.job).filter(Boolean);
      expect(jobs).toHaveLength(2);
      expect(new Set(jobs.map((j) => j.id)).size).toBe(2);
      const holders = project().jobs.map((j) => j.worker);
      expect(new Set(holders).size).toBe(2);
      expect(project().jobs.map((j) => j.attempts)).toEqual([1, 1]);
    });

    it("does not renew, finish or release an expired lease", async () => {
      clock();
      const first = await setup();
      const { send, claim, job } = first;
      const old = await claim();
      seconds(29);
      expect((await send(old.beat)).body).toEqual(none);
      seconds(30);
      const before = structuredClone(job());
      expect((await send(old.beat)).code).toBe(409);
      expect((await send(old.finish)).code).toBe(409);
      expect(job()).toEqual(before);
      // Releasing it gives no attempt back. It has expired, whoever notices.
      const pause = { ...old.pause, reason: "user" };
      expect((await send(pause)).body).toEqual(none);
      expect(job()).toMatchObject({ status: "queued", attempts: 1 });
      expect(job().refunds).toBeUndefined();
      expect(job().log).toMatch(/^Worker disconnected or timed out/);
    });

    it.each(["two", "one"])(
      "ignores everything from a lease that expired and went to worker %s",
      async (next) => {
        clock();
        const { send, claim, job } = await setup();
        const old = await claim("one", { session: session(1) });
        seconds(31);
        const current = await claim(next, { session: session(2) });
        const before = structuredClone(job());
        expect((await send(old.beat)).code).toBe(409);
        expect((await send(old.finish)).code).toBe(409);
        // Any way to hand back the old job.
        for (const pause of [
          old.pause,
          { ...old.pause, reason: "user" },
          { ...old.pause, reason: "machine" },
          { op: "pause", session: session(1) },
        ])
          expect(await send(pause)).toEqual({ code: 200, body: none });
        expect(job()).toEqual(before);
        expect((await send(current.beat, next)).body).toEqual(none);
      },
    );

    it("protects a newer job of the same worker from a late pause", async () => {
      const { send, claim, job } = await setup();
      const old = await claim("one", { session: session(1) });
      await send({ ...old.pause, reason: "user" });
      const current = await claim("one", { session: session(2) });
      const before = structuredClone(job());
      for (const late of [
        old.pause,
        { ...old.pause, reason: "user" },
        { ...old.pause, reason: "machine" },
        { op: "pause", session: session(1) },
        { op: "pause", session: session(1), reason: "user" },
        // The right job with the wrong lease, and the other way round.
        { ...current.pause, lease: old.pause.lease },
        { ...current.pause, id: crypto.randomUUID() },
      ])
        expect((await send(late)).code).toBe(200);
      expect(job()).toEqual(before);
      expect((await send(current.finish)).code).toBe(200);
      expect(job().status).toBe("ready");
    });

    it("keeps the meaning of a pause from an older worker", async () => {
      const { send, claim, job } = await setup();
      for (const attempts of [1, 2, 3]) {
        await claim();
        // It names nothing, so it covers whatever this worker holds.
        expect((await send({ op: "pause" }, "two")).body).toEqual(none);
        expect(job()).toMatchObject({ status: "running", attempts });
        expect((await send({ op: "pause" })).body).toEqual(none);
        expect(job().attempts).toBe(attempts);
      }
      expect(job()).toMatchObject({ status: "failed", inputs: [] });
      expect(job().refunds).toBeUndefined();
      expect((await send(poll())).body).toEqual(none);
    });

    // Attempts

    it("gives the attempt of each lease back once, whoever is to blame", async () => {
      const { send, claim, job, owner, project } = await setup();
      const leases: string[] = [];
      for (const reason of ["user", "machine", undefined]) {
        const held = await claim("one", { session: session(leases.length) });
        expect(job().attempts).toBe(1);
        const pause = reason
          ? { ...held.pause, reason }
          : { op: "pause", session: session(leases.length) };
        // Repeated at once and later.
        await Promise.all([send(pause), send(pause), send(pause)]);
        await send(pause);
        leases.push(held.pause.lease);
        expect(job()).toMatchObject({ status: "queued", attempts: 0 });
        expect(job().refunds!.map((r) => r.lease)).toEqual(leases);
      }
      const revoked = await claim("two");
      const { id } = project().workers[1];
      await owner({ op: "unpair", id });
      await owner({ op: "unpair", id });
      expect(job()).toMatchObject({ status: "queued", attempts: 0 });
      expect(job().refunds!.map((r) => r.cause)).toEqual([
        "paused",
        "machine",
        "undelivered",
        "revoked",
      ]);
      expect((await send(revoked.finish, "two")).code).toBe(410);
      const last = await claim("one", { session: session(9) });
      expect((await send(last.finish)).code).toBe(200);
      expect(job()).toMatchObject({ status: "ready", attempts: 1 });
    });

    it("saves the refund and the end of the lease together or not at all", async () => {
      const db = await database(kind);
      const backend = await db.open();
      const first = await coordinator(backend);
      await seed(first);
      const { send, claim, job } = first;
      const held = await claim("one", { session: session(1) });
      const before = structuredClone(job());
      vi.spyOn(backend, "save").mockRejectedValueOnce(Error("Unavailable"));
      const pause = { ...held.pause, reason: "machine" };
      expect((await send(pause)).code).toBe(500);
      expect(job()).toEqual(before);
      expect((await backend.load()).data.projects[0].jobs[0]).toEqual(before);
      expect((await send(pause)).code).toBe(200);
      const saved = (await backend.load()).data.projects[0].jobs[0];
      expect(saved).toMatchObject({ status: "queued", attempts: 0 });
      expect(saved.refunds).toHaveLength(1);
      expect(saved.lease).toBeUndefined();
    });

    it("gives back at most ten attempts, then counts to three", async () => {
      const { send, claim, job } = await setup();
      const pause = async (n: number) => {
        const held = await claim("one", { session: session(n) });
        await send({ ...held.pause, reason: "machine" });
      };
      for (let n = 0; n < 10; n++) await pause(n);
      expect(job()).toMatchObject({ status: "queued", attempts: 0 });
      expect(job().log).not.toContain("counts");
      await pause(10);
      expect(job()).toMatchObject({ status: "queued", attempts: 1 });
      expect(job().log).toContain("This attempt counts");
      await pause(11);
      await pause(12);
      expect(job()).toMatchObject({ status: "failed", attempts: 3 });
      expect(job().refunds).toHaveLength(10);
      expect(job().log).toContain("Gave up after 3 attempts");
      expect((await send(poll())).body).toEqual(none);
    });

    it("counts workers that vanish, and stops after three", async () => {
      clock();
      const first = await setup();
      const { job, send } = first;
      for (const attempts of [1, 2, 3]) {
        await abandon(first, attempts % 2 ? "one" : "two");
        await send(poll({ freeMiB: 0 }));
        expect(job().attempts).toBe(attempts);
      }
      expect(job()).toMatchObject({ status: "failed", inputs: [] });
      expect(job().finished).toBe(Date.now());
    });

    it("never gives an attempt back for a build that has a result", async () => {
      for (const extra of [{}, { pdf: undefined }]) {
        const { send, claim, job, owner, project } = await setup();
        const held = await claim("one", { session: session(1) });
        await send({ ...held.finish, ...extra });
        const before = structuredClone(job());
        expect(before.status).toBe("pdf" in extra ? "failed" : "ready");
        for (const reason of ["user", "machine", undefined])
          await send({ ...held.pause, reason });
        await send({ op: "pause", session: session(1) });
        await send({ op: "pause" });
        await owner({ op: "unpair", id: project().workers[0].id });
        expect(job()).toEqual(before);
        expect(job()).toMatchObject({ attempts: 1 });
        expect(job().refunds).toBeUndefined();
      }
    });

    it("requeues a build whose input cannot be read, within the limits", async () => {
      const objects = memory();
      const { send, job, state } = await setup(1, objects);
      await state.write((s) => {
        s.projects[0].jobs[0].inputs.push({ path: "a.png", object: "gone" });
      });
      for (let n = 1; n <= 12; n++) {
        expect((await send(poll())).body).toEqual(none);
        expect(job()).toMatchObject({
          status: "queued",
          attempts: Math.max(0, n - 10),
        });
        expect(job().log).toMatch(/^Unable to read a compilation input/);
        expect(job().log.includes("This attempt counts")).toBe(n > 10);
      }
      // Storage recovers just in time.
      objects.stored.set("gone", Buffer.from("a"));
      const { body } = await send(poll());
      expect(body.job.files[1]).toEqual({ path: "a.png", data: "YQ==" });
      expect(job()).toMatchObject({ status: "running", log: "" });
    });

    // Cancellation and results

    it("cancels once, and says so when it is too late", async () => {
      const { send, claim, job, owner } = await setup(3);
      const queued = { op: "cancel", id: job(2).id } as const;
      const held = await claim();
      const cancel = { op: "cancel", id: held.beat.id } as const;
      for (const [n, action] of [
        [2, queued],
        [0, cancel],
      ] as const) {
        expect((await owner(action)).code).toBe(200);
        const before = structuredClone(job(n));
        expect(before).toMatchObject({ status: "cancelled", inputs: [] });
        expect((await owner(action)).code).toBe(200);
        expect(job(n)).toEqual(before);
      }
      expect((await send(held.beat)).code).toBe(409);
      expect((await send(held.finish)).code).toBe(409);
      expect(job()).toMatchObject({ status: "cancelled" });
      const next = await claim();
      await send(next.finish);
      const before = structuredClone(job(1));
      const late = await owner({ op: "cancel", id: next.beat.id });
      expect(late).toEqual({
        code: 409,
        body: { error: "Build already finished" },
      });
      expect(job(1)).toEqual(before);
      // An unknown build and one of another project.
      for (const id of [crypto.randomUUID(), held.beat.id])
        expect((await owner({ op: "cancel", id }, 1)).code).toBe(404);
    });

    it("lets a cancellation or a result win, never both", async () => {
      const { send, claim, project, owner } = await setup(8);
      for (let n = 0; n < 8; n++) {
        const { finish } = await claim();
        const cancel = () => owner({ op: "cancel", id: finish.id });
        const [a, b] = await Promise.all(
          n % 2 ? [send(finish), cancel()] : [cancel(), send(finish)],
        );
        expect([a.code, b.code].sort()).toEqual([200, 409]);
        const { status, artifact } = project().jobs[n];
        const finished = (n % 2 ? a : b).code === 200;
        expect(status).toBe(finished ? "ready" : "cancelled");
        expect(!!artifact).toBe(finished);
      }
    });

    it("cancels a build whose result is being stored", async () => {
      const objects = memory();
      const { arrived, pass, open } = gate();
      const put = objects.put;
      objects.put = async (bytes) => (await pass(), put(bytes));
      const { send, claim, job, owner } = await setup(1, objects);
      const { finish } = await claim();
      const late = send(finish);
      await arrived;
      expect((await owner({ op: "cancel", id: finish.id })).code).toBe(200);
      open();
      expect((await late).code).toBe(409);
      expect(job()).toMatchObject({ status: "cancelled" });
      expect(job().artifact).toBeUndefined();
    });

    it("stores overlapping copies of a result once, and no other result", async () => {
      const objects = memory();
      const { arrived, pass, open } = gate();
      const put = vi.fn(objects.put);
      objects.put = async (bytes) => (await pass(), put(bytes));
      const { send, claim, job } = await setup(1, objects);
      const { finish, beat } = await claim();
      const copies = [send(finish)];
      await arrived;
      copies.push(send(finish), send(finish));
      const rivals = [
        { ...finish, pdf: other },
        { ...finish, log: "other" },
        { ...finish, pdf: undefined },
      ].map((rival) => send(rival));
      // Workers try again after a 503, and learn the verdict.
      expect(codes(await Promise.all(rivals))).toEqual([503, 503, 503]);
      open();
      expect(codes(await Promise.all(copies))).toEqual([200, 200, 200]);
      expect(put).toHaveBeenCalledTimes(1);
      expect(objects.stored.size).toBe(1);
      const accepted = structuredClone(job());
      expect(accepted).toMatchObject({ status: "ready", log: "ok" });
      expect((await send(finish)).code).toBe(409);
      expect((await send({ ...finish, pdf: other })).code).toBe(409);
      expect((await send(beat)).body).toEqual(done);
      expect(job()).toEqual(accepted);
      expect(objects.stored.size).toBe(1);
    });

    it("shares a failed upload too, and accepts the next one", async () => {
      const objects = memory();
      const { arrived, pass, open } = gate();
      const put = objects.put;
      let failures = 1;
      objects.put = async (bytes) => {
        await pass();
        if (failures-- > 0) throw Error("Object transfer failed");
        return put(bytes);
      };
      const { send, claim, job } = await setup(1, objects);
      const { finish, beat } = await claim();
      const copies = [send(finish)];
      await arrived;
      copies.push(send(finish));
      // Answered later than the copy, which therefore has joined the first one.
      expect((await send(beat)).body).toEqual(none);
      open();
      expect(codes(await Promise.all(copies))).toEqual([500, 500]);
      expect(job().status).toBe("running");
      expect((await send(finish)).code).toBe(200);
      expect(job()).toMatchObject({ status: "ready", attempts: 1 });
    });

    it("keeps a result with its own project, job and revision", async () => {
      const first = await setup(2);
      const { send, claim, owner, project, state } = first;
      const mine = await claim("one");
      const theirs = await claim("other");
      const second = await claim("two");
      const before = structuredClone(state.read().projects);
      for (const [key, id, lease] of [
        ["other", mine.beat.id, mine.beat.lease],
        ["one", theirs.beat.id, theirs.beat.lease],
        ["one", second.beat.id, mine.beat.lease],
        ["one", mine.beat.id, second.beat.lease],
        ["one", second.beat.id, second.beat.lease],
      ]) {
        const names = { id, lease };
        expect((await send({ ...mine.finish, ...names }, key)).code).toBe(409);
        expect((await send({ ...mine.beat, ...names }, key)).code).toBe(409);
        await send({ op: "pause", ...names }, key);
      }
      expect(state.read().projects).toEqual(before);
      // The document changes during the build. A worker cannot say otherwise.
      await owner({ op: "create", kind: "source", path: "new.tex", data: "" });
      const revision = before[0].revision;
      expect(project().revision).toBe(revision + 1);
      const extra = { revision: revision + 1, project: project(1).id };
      expect((await send({ ...mine.finish, ...extra })).code).toBe(200);
      const [built] = project().jobs;
      expect(built).toMatchObject({
        status: "ready",
        revision,
        project: project().id,
      });
      expect(preview(project().jobs, revision + 1)).toBeUndefined();
      expect(preview(project().jobs, revision)).toBe(built);
      expect(project(1).jobs).toEqual(before[1].jobs);
    });

    it("keeps a consistent history through retries", async () => {
      clock();
      const first = await setup();
      const { send, claim, job, owner, view } = first;
      const { id, hash, revision, created } = job();
      await abandon(first);
      const held = await claim("two");
      expect(job().log).toBe("");
      await send({ ...held.pause, reason: "machine" }, "two");
      const queued = (await view()).builds[0];
      expect(queued).toMatchObject({ status: "queued" });
      expect(queued.log).toMatch(/^The worker's computer/);
      expect(queued).not.toHaveProperty("started");
      const start = Date.now();
      const last = await claim();
      seconds(5);
      await send(last.finish);
      await owner({ op: "compile", engine: "pdflatex" });
      const builds = (await view()).builds;
      expect(builds.map((b) => b.status)).toEqual(["queued", "ready"]);
      expect(builds[1]).toEqual({
        id,
        hash,
        revision,
        created,
        project: first.project().id,
        engine: "pdflatex",
        status: "ready",
        log: "ok",
        worker: first.project().workers[0].id,
        version: "2026",
        artifact: job().artifact,
        started: start,
        finished: start + 5000,
      });
    });

    it("stores a log that the database would refuse", async () => {
      const { send, claim, job, owner, db } = await setup();
      const { finish } = await claim();
      const log = "a\0b\ud800c😀";
      expect((await send({ ...finish, log })).code).toBe(200);
      const saved = (await (await db.open()).load()).data.projects[0].jobs[0];
      for (const j of [job(), saved]) expect(j.log).toBe("a\ufffdb\ufffdc😀");
      for (const data of ["a\0b", "\udc00"]) {
        const file = { kind: "source", path: "new.tex", data } as const;
        expect((await owner({ op: "create", ...file })).code).toBe(400);
      }
    });

    // Restarts and failures of the database

    it("continues, refuses or excuses a lease after a restart", async () => {
      clock();
      for (const away of [10, 40]) {
        const first = await setup();
        const held = await first.claim("one", { session: session(1) });
        await first.stop();
        seconds(away);
        const later = await first.restart();
        const alive = away < 30;
        expect(await later.status()).toBe(alive ? "Busy" : "Unknown");
        expect((await later.send(held.beat)).code).toBe(alive ? 200 : 409);
        expect((await later.send(held.finish)).code).toBe(alive ? 200 : 409);
        if (alive) {
          expect(later.job()).toMatchObject({ status: "ready", attempts: 1 });
          continue;
        }
        // Its worker could not renew it, so the attempt does not count.
        const next = await later.claim("one", { session: session(2) });
        expect(later.job()).toMatchObject({ attempts: 1 });
        expect(later.job().refunds).toEqual([
          { lease: held.beat.lease, cause: "outage" },
        ]);
        expect((await later.send(next.finish)).code).toBe(200);
        // A worker that vanishes afterwards is not excused.
        await later.owner({ op: "compile", engine: "pdflatex" });
        await later.claim();
        seconds(31);
        await later.send(poll({ freeMiB: 0 }));
        expect(later.job(1)).toMatchObject({ status: "queued", attempts: 1 });
      }
    });

    it("excuses a worker that gives up because the coordinator was away", async () => {
      clock();
      const first = await setup();
      const held = await first.claim("one", { session: session(1) });
      await first.stop();
      seconds(26); // The worker stops after 25 seconds. The lease lasts 30.
      const later = await first.restart();
      expect((await later.send(held.pause)).code).toBe(200);
      expect(later.job()).toMatchObject({ status: "queued", attempts: 0 });
      expect(later.job().refunds![0].cause).toBe("outage");
      // Without an outage the same request uses the attempt.
      const next = await later.claim("one", { session: session(2) });
      await later.send(next.pause);
      expect(later.job()).toMatchObject({ status: "queued", attempts: 1 });
    });

    it("forgets a result whose coordinator stopped while storing it", async () => {
      const objects = memory();
      const { arrived, pass, open } = gate();
      const put = objects.put;
      objects.put = async (bytes) => (await pass(), put(bytes));
      const first = await setup(1, objects);
      const { finish, beat } = await first.claim();
      const lost = first.send(finish);
      await arrived;
      const later = await first.restart();
      open();
      expect((await lost).code).toBe(500);
      expect(later.job()).toMatchObject({ status: "running" });
      expect((await later.send(beat)).body).toEqual(none);
      expect((await later.send(finish)).code).toBe(200);
      expect((await later.send(beat)).body).toEqual(done);
      expect(later.job()).toMatchObject({ status: "ready", attempts: 1 });
      expect(objects.stored.size).toBe(1);
    });

    it("hands out waiting jobs after a restart", async () => {
      const first = await setup();
      const later = await first.restart();
      expect(await later.status()).toBe("Unknown");
      const { finish } = await later.claim("one", { session: session(1) });
      expect((await later.send(finish)).code).toBe(200);
      expect(await later.status()).toBe("Available");
    });

    it("recovers by itself when a save commits but its answer is lost", async () => {
      const db = await database(kind);
      const backend = await db.open();
      const first = await coordinator(backend);
      await seed(first);
      const { send, claim, job, ready } = first;
      const { beat, finish } = await claim();
      const { save } = backend;
      const spy = vi.spyOn(backend, "save");
      spy.mockImplementationOnce(async (...args) => {
        await save(...args);
        throw Error("Connection lost");
      });
      expect((await send(finish)).code).toBe(500);
      expect(job().status).toBe("running");
      const calls = spy.mock.calls.length;
      expect((await send(beat)).body).toEqual(done);
      expect(job()).toMatchObject({ status: "ready", attempts: 1 });
      expect((await send(finish)).code).toBe(409);
      expect(await ready()).toBe(200);
      // Nothing was saved twice.
      const { data } = await backend.load();
      expect(data.projects[0].jobs).toEqual(first.project().jobs);
      expect(spy.mock.calls.length).toBe(calls + 1);
    });

    it("is not ready while it cannot tell what was saved", async () => {
      const db = await database(kind);
      const backend = await db.open();
      const first = await coordinator(backend);
      await seed(first);
      const { send, claim, ready, job } = first;
      const { beat, finish } = await claim();
      const lost = async () => Promise.reject(Error("Connection lost"));
      vi.spyOn(backend, "save").mockImplementationOnce(lost);
      const load = vi.spyOn(backend, "load").mockImplementation(lost);
      expect((await send(finish)).code).toBe(500);
      expect(await ready()).toBe(503);
      expect((await send(beat)).code).toBe(500);
      load.mockRestore();
      expect(await ready()).toBe(200);
      expect((await send(finish)).code).toBe(200);
      expect(job()).toMatchObject({ status: "ready", attempts: 1 });
    });

    it("excuses leases that ran out while nothing could be saved", async () => {
      clock();
      const db = await database(kind);
      const backend = await db.open();
      const first = await coordinator(backend);
      await seed(first);
      const { send, claim, job } = first;
      const { beat } = await claim();
      seconds(20);
      const down = vi.spyOn(backend, "save").mockRejectedValue(Error("Down"));
      expect((await send(beat)).code).toBe(500);
      seconds(11);
      down.mockRestore();
      await send(poll({ freeMiB: 0 }));
      expect(job()).toMatchObject({ status: "queued", attempts: 0 });
      expect(job().refunds![0].cause).toBe("outage");
      await claim();
      seconds(31);
      await send(poll({ freeMiB: 0 }));
      expect(job()).toMatchObject({ status: "queued", attempts: 1 });
    });

    it("limits what a clock that was set back can hold up", async () => {
      clock();
      const { send, claim, job } = await setup();
      const { beat } = await claim();
      vi.setSystemTime(Date.now() - 3_600_000);
      expect((await send(poll(), "two")).body).toEqual(none);
      expect(job().until).toBe(Date.now() + 30_000);
      expect((await send(beat)).body).toEqual(none);
      seconds(31);
      expect((await send(poll(), "two")).body.job.id).toBe(beat.id);
    });

    it("backs up and restores during a build without any trace of its lease", async () => {
      const objects = memory();
      const { send, claim, state, db, job, project } = await setup(3, objects);
      const ready = await claim("one", { session: session(1) });
      await send(ready.finish);
      const released = await claim("one", { session: session(2) });
      await send({ ...released.pause, reason: "machine" });
      const running = await claim("two", { session: session(3) });
      const before = structuredClone(project());
      const folder = mkdtempSync(tmpdir() + "/krab-");
      onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
      await backup(state, objects, folder + "/archive");
      expect(project()).toEqual(before);
      expect((await send(running.finish, "two")).code).toBe(200);
      const target = await coordinator(await (await database(kind)).open());
      await restore(target.state, memory(), folder + "/archive");
      const statuses = target.project().jobs.map((j) => j.status);
      expect(statuses).toEqual(["ready", "cancelled", "cancelled"]);
      expect(target.job().artifact).toBe(job().artifact);
      const text = JSON.stringify(target.state.read().projects);
      for (const held of [ready, released, running])
        expect(text).not.toContain(held.beat.lease);
      expect(text).not.toMatch(/"(session|until|accepted|refunds)"/);
      expect((await target.send(running.beat, "two")).code).toBe(401);
      expect(db).toBeDefined();
    });

    // Workers

    it("revokes a worker during a build and tells it at every request", async () => {
      const { send, claim, job, owner, project, view } = await setup();
      const held = await claim("one", { session: session(1) });
      await owner({ op: "unpair", id: project().workers[0].id });
      const before = structuredClone(job());
      expect(before).toMatchObject({ status: "queued", attempts: 0 });
      for (const request of [
        held.beat,
        held.finish,
        held.pause,
        { op: "pause" },
        poll(),
      ])
        expect((await send(request)).code).toBe(410);
      expect(job()).toEqual(before);
      expect((await view()).workers.map((w) => w.name)).toEqual(["two"]);
      const next = await claim("two");
      expect((await send(next.finish, "two")).code).toBe(200);
    });

    it("shows what a worker does, from the lease and its latest requests", async () => {
      clock();
      const { send, claim, status, view, restart } = await setup(2);
      const one = { session: session(1) };
      expect(await status()).toBe("Unknown");
      const held = await claim("one", one);
      expect((await view()).workers[0]).toMatchObject({
        status: "Busy",
        engines: ["pdflatex"],
      });
      seconds(29); // Late with its heartbeat, but the lease is valid.
      expect(await status()).toBe("Busy");
      seconds(2);
      expect(await status()).toBe("Offline");
      // A refused request does not make it available.
      expect((await send(held.beat)).code).toBe(409);
      expect(await status()).toBe("Offline");
      const next = await claim("one", one);
      await send(next.finish);
      expect(await status()).toBe("Available");
      await send({ op: "pause", ...one, reason: "user" });
      expect(await status()).toBe("Paused");
      seconds(60);
      expect(await status()).toBe("Paused");
      const again = { session: session(2) };
      const last = await claim("one", again);
      await send({ ...last.pause, reason: "machine" });
      expect(await status()).toBe("Offline");
      await claim("one", again);
      // A new coordinator knows only the lease at first.
      const later = await restart();
      expect((await later.view()).workers.map((w) => w.status)).toEqual([
        "Busy",
        "Unknown",
      ]);
      seconds(31);
      expect(await later.status()).toBe("Unknown");
      seconds(60);
      expect(await later.status()).toBe("Offline");
    });

    it("keeps two sessions with one pairing code apart", async () => {
      clock();
      const { send, claim, status, job, view } = await setup(2);
      const [a, b] = [{ session: session(1) }, { session: session(2) }];
      const held = await claim("one", a);
      // The other computer finds no work, because the worker has a job.
      const xelatex = { versions: { xelatex: "2026" } };
      expect((await send(poll({ ...b, ...xelatex }))).body).toEqual(none);
      expect(await status()).toBe("Busy");
      const before = structuredClone(job());
      await send({ op: "pause", ...b, reason: "user" });
      expect(job()).toEqual(before);
      expect(await status()).toBe("Busy");
      expect((await view()).workers[0].engines).toEqual(["pdflatex"]);
      expect((await send(held.finish)).code).toBe(200);
      // A late pause of the first computer does not hide the second.
      await send(poll({ ...b, session: session(3), freeMiB: 2048 }));
      await send({ op: "pause", ...a, reason: "user" });
      expect(await status()).toBe("Busy");
      expect(job(1)).toMatchObject({ status: "running", session: session(3) });
    });

    it("gives nothing to a session that has ended", async () => {
      const { send, claim, job, status } = await setup();
      const one = { session: session(1) };
      // The poll was lost, handed back, and arrives after all.
      await send({ op: "pause", ...one });
      expect((await send(poll(one))).body).toEqual(none);
      expect(job()).toMatchObject({ status: "queued", attempts: 0 });
      await send({ op: "pause", session: session(2), reason: "user" });
      expect((await send(poll({ session: session(2) }))).body).toEqual(none);
      expect(await status()).toBe("Paused");
      await claim("one", { session: session(3) });
    });

    it("keeps leases and sessions private and checks the key first", async () => {
      const { app, send, claim, view } = await setup();
      const one = { session: session(1) };
      const held = await claim("one", one);
      const text = JSON.stringify(await view());
      for (const secret of [held.beat.lease, session(1), '"attempts"'])
        expect(text).not.toContain(secret);
      const headers = { "content-type": "application/json" };
      const raw = (authorization?: string) =>
        app.inject({
          url: "/api/worker",
          method: "POST",
          payload: "{",
          headers: { ...headers, ...(authorization && { authorization }) },
        });
      expect((await raw()).statusCode).toBe(401);
      expect((await raw("Bearer nobody")).statusCode).toBe(401);
      expect((await raw("Bearer one")).statusCode).toBe(400);
      for (const bad of [
        { op: "pause", id: held.beat.id },
        { op: "pause", lease: held.beat.lease },
        { op: "pause", session: "x" },
        { op: "pause", session: session(1), reason: "other" },
        poll({ session: "../" + session(1) }),
      ])
        expect((await send(bad)).code).toBe(400);
    });

    it("stores no asset for a path that will be refused", async () => {
      const { owner, objects } = await setup();
      const asset = { op: "create", kind: "asset", data: "YQ==" } as const;
      for (const path of ["none/a.png", "a.exe", "main.pdf"])
        expect((await owner({ ...asset, path })).code).toBe(400);
      expect(objects.stored.size).toBe(0);
      expect((await owner({ ...asset, path: "a.png" })).code).toBe(200);
      expect((await owner({ ...asset, path: "A.png" })).code).toBe(409);
      expect(objects.stored.size).toBe(1);
    });
  });
});

it("takes a job back when its worker hangs up, before and while it arrives", async () => {
  const objects = memory();
  const first = await coordinator(
    await (await database("sqlite")).open(),
    objects,
  );
  await seed(first);
  const { app, state, job, claim } = first;
  await state.write((s) => {
    s.projects[0].jobs[0].inputs.push({ path: "a.png", object: "slow" });
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const { port } = app.server.address() as AddressInfo;
  const ask = () => {
    const req = request({
      port,
      host: "127.0.0.1",
      path: "/api/worker",
      method: "POST",
      headers: {
        authorization: "Bearer one",
        "content-type": "application/json",
      },
    });
    req.on("error", () => {});
    req.end(JSON.stringify(poll()));
    return req;
  };
  // While its files are loaded.
  const loading = gate();
  objects.get = async () => (await loading.pass(), Buffer.from("a"));
  const lost = ask();
  await loading.arrived;
  expect(job()).toMatchObject({ status: "running", attempts: 1 });
  lost.destroy();
  await vi.waitFor(() =>
    expect(job()).toMatchObject({ status: "queued", attempts: 0 }),
  );
  expect(job().refunds![0].cause).toBe("undelivered");
  loading.open();
  // While it waits for its turn to write.
  const turn = gate();
  const write = state.write;
  let polled = 0;
  state.write = async (fn) => {
    if (!polled++) await turn.pass();
    return write(fn);
  };
  const early = ask();
  await turn.arrived;
  const closed = new Promise((resolve) =>
    app.server.getConnections(() => early.once("close", resolve)),
  );
  early.destroy();
  await closed;
  await new Promise((resolve) => setTimeout(resolve, 50));
  turn.open();
  await write(() => {});
  await write(() => {});
  expect(job()).toMatchObject({ status: "queued", attempts: 0 });
  expect(job().refunds).toHaveLength(1);
  const held: Job["lease"] = (await claim()).beat.lease;
  expect(job().lease).toBe(held);
});
