import Fastify from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { change, createProject } from "../apps/api/src/documents";
import { digest, enqueue, publicBuild, type Job } from "../apps/api/src/queue";
import {
  sqlite,
  store,
  type Backend,
  type Objects,
} from "../apps/api/src/storage";
import { workerAPI } from "../apps/api/src/workers";

// What a worker can rely on when requests or responses are lost.
const poll = { op: "poll", freeMiB: 2048, versions: { pdflatex: "2026" } };
const pdf = Buffer.from("%PDF-1.4").toString("base64");
const minutes = (n: number) => n * 60_000;
const none = { job: null };
const done = { job: null, finished: true };

/** Several coordinators, one after another, can share a database. */
async function coordinator(
  db: Backend,
  put: Objects["put"] = async (bytes) => digest(bytes),
) {
  const app = Fastify();
  const state = await store(db);
  workerAPI(app, state, { put, get: async () => Buffer.from("") });
  const send = async (payload: object, key = "one") => {
    const response = await app.inject({
      url: "/api/worker",
      method: "POST",
      headers: { authorization: "Bearer " + key },
      payload,
    });
    return { code: response.statusCode, body: response.json() };
  };
  const project = () => state.read().projects[0];
  const job = (): Job => project().jobs[0];
  const claim = async (key?: string) => {
    const { id, lease } = (await send(poll, key)).body.job;
    return {
      beat: { op: "beat", id, lease },
      finish: { op: "finish", id, lease, log: "ok", pdf },
    };
  };
  const act = (action: Parameters<typeof change>[3]) =>
    state.write((s) => change(s, "owner", project().id, action));
  return { state, send, job, claim, act };
}
async function setup(put?: Objects["put"]) {
  const db = sqlite();
  const server = await coordinator(db, put);
  await server.state.write((s) => {
    const p = createProject("owner", "test");
    for (const id of ["one", "two"])
      p.workers.push({ id, name: id, user: "owner", key: digest(id) });
    p.jobs.push(enqueue(p.id, 1, "pdflatex", [{ path: "main.tex", text: "" }]));
    s.projects.push(p);
  });
  return { db, ...server };
}
afterEach(() => vi.useRealTimers());

it("tells the worker that its result was accepted, and still refuses a second one", async () => {
  const { send, claim, job, state } = await setup();
  const { beat, finish } = await claim();
  expect(await send(beat)).toEqual({ code: 200, body: none });
  expect(await send(finish)).toEqual({ code: 200, body: none });
  const accepted = structuredClone(job());
  expect(accepted).toMatchObject({ status: "ready", accepted: beat.lease });
  const generation = vi.spyOn(state, "write");
  expect(await send(beat)).toEqual({ code: 200, body: done });
  expect(generation).not.toHaveBeenCalled();
  expect((await send(finish)).code).toBe(409);
  expect((await send({ ...finish, log: "other" })).code).toBe(409);
  // Asking neither reopens the lease nor changes the build.
  expect(job()).toEqual(accepted);
  expect((await send(poll)).body).toEqual(none);
});

it("does not tell anyone else, or anything about a lease that ended otherwise", async () => {
  const { send, claim, act, job } = await setup();
  const first = await claim();
  await send({ op: "pause" });
  expect((await send(first.beat)).code).toBe(409);
  const second = await claim("two");
  expect((await send(second.finish, "two")).code).toBe(200);
  // The old lease, another worker, a guessed lease and a revoked worker.
  expect((await send(first.beat)).code).toBe(409);
  expect((await send(second.beat)).code).toBe(409);
  const guess = { ...second.beat, lease: crypto.randomUUID() };
  expect((await send(guess, "two")).code).toBe(409);
  expect((await send(second.beat, "two")).body).toEqual(done);
  await act({ op: "unpair", id: "two" });
  expect((await send(second.beat, "two")).code).toBe(410);
  expect(job().status).toBe("ready");
});

it("refuses heartbeats of cancelled builds and of builds finished before the upgrade", async () => {
  const { send, claim, act, job, state } = await setup();
  const { beat, finish } = await claim();
  await act({ op: "cancel", id: beat.id });
  expect((await send(beat)).code).toBe(409);
  expect((await send(finish)).code).toBe(409);
  expect(job()).toMatchObject({ status: "cancelled" });
  await state.write((s) => {
    const j = s.projects[0].jobs[0];
    j.status = "ready";
    delete j.accepted;
  });
  expect((await send(beat)).code).toBe(409);
});

it("answers a heartbeat that waited behind the finish it overlaps", async () => {
  const { send, claim, state } = await setup();
  const { beat, finish } = await claim();
  // The heartbeat is authorized while the lease is open. The finish is then
  // saved before the heartbeat gets its turn to write.
  const write = state.write;
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let waiting = () => {};
  const arrived = new Promise<void>((resolve) => (waiting = resolve));
  state.write = async (fn) => {
    state.write = write;
    waiting();
    await held;
    return write(fn);
  };
  const late = send(beat);
  await arrived;
  expect((await send(finish)).code).toBe(200);
  release();
  expect(await late).toEqual({ code: 200, body: done });
});

it("keeps a lease renewed while a PDF is stored, and refuses it once expired", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  for (const renew of [true, false]) {
    const { send, claim, job } = await setup(async (bytes) => {
      vi.advanceTimersByTime(20_000);
      if (renew) expect((await send(beat)).body).toEqual(none);
      vi.advanceTimersByTime(20_000);
      return digest(bytes);
    });
    const { beat, finish } = await claim();
    expect((await send(finish)).code).toBe(renew ? 200 : 409);
    expect(job().status).toBe(renew ? "ready" : "running");
    expect(!!job().artifact).toBe(renew);
  }
});

it("accepts nothing from a worker that is revoked while its PDF is stored", async () => {
  const { send, claim, act, job } = await setup(async (bytes) => {
    await act({ op: "unpair", id: "one" });
    return digest(bytes);
  });
  const { finish } = await claim();
  expect((await send(finish)).code).toBe(410);
  expect(job()).toMatchObject({ status: "queued" });
  expect(job().artifact).toBeUndefined();
});

it("accepts a repeated result after storing the PDF failed", async () => {
  let failures = 1;
  const { send, claim, job } = await setup(async (bytes) => {
    if (failures-- > 0) throw Error("Object transfer failed");
    return digest(bytes);
  });
  const { beat, finish } = await claim();
  expect((await send(finish)).code).toBe(500);
  expect((await send(beat)).body).toEqual(none);
  expect((await send(finish)).code).toBe(200);
  expect(job()).toMatchObject({ status: "ready", attempts: 1 });
});

it("continues a lease after a restart, but not an expired one", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { db, claim } = await setup();
  const { beat, finish } = await claim();
  const restarted = await coordinator(db);
  expect((await restarted.send(beat)).body).toEqual(none);
  vi.advanceTimersByTime(minutes(1));
  const later = await coordinator(db);
  expect((await later.send(beat)).code).toBe(409);
  expect((await later.send(finish)).code).toBe(409);
  // The job goes to another worker, whose result the old lease cannot replace.
  const next = await later.claim("two");
  expect((await later.send(finish)).code).toBe(409);
  expect((await later.send(next.finish, "two")).code).toBe(200);
  expect((await later.send(finish)).code).toBe(409);
  expect(later.job()).toMatchObject({ status: "ready", worker: "two" });
});

it("reports a result that was saved although the coordinator failed", async () => {
  const { db, claim, send } = await setup();
  const { beat, finish } = await claim();
  // The database commits, but its confirmation never arrives.
  const save = db.save;
  db.save = async (...args) => {
    db.save = save;
    await save(...args);
    throw Error("Connection lost");
  };
  expect((await send(finish)).code).toBe(500);
  const restarted = await coordinator(db);
  expect((await restarted.send(beat)).body).toEqual(done);
  expect(restarted.job().status).toBe("ready");
});

it("frees a job whose poll response was lost as soon as the worker pauses", async () => {
  const { send, claim, job } = await setup();
  await claim(); // The worker never sees this response.
  expect((await send(poll)).body).toEqual(none);
  await send({ op: "pause" });
  const { finish } = await claim();
  expect((await send(finish)).code).toBe(200);
  expect(job().attempts).toBe(2);
});

it("does not publish the lease of a finished build", async () => {
  const { send, claim, job } = await setup();
  const { beat, finish } = await claim();
  await send(finish);
  const shown = JSON.stringify(publicBuild(job()));
  expect(shown).toContain(beat.id);
  expect(shown).not.toContain(beat.lease);
});
