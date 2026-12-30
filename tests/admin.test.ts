// Who may see and change what the founders can, and the scheduled work on R2.
import { describe, expect, it, onTestFinished } from "vitest";
import { api } from "../apps/api/src/app";
import { createProject } from "../apps/api/src/documents";
import { login } from "../apps/api/src/identity";
import { ledger } from "../apps/api/src/ledger";
import { migrate } from "../apps/api/src/migrate";
import { ownership, RESERVED } from "../apps/api/src/ownership";
import { metered } from "../apps/api/src/quota";
import { digest, enqueue } from "../apps/api/src/queue";
import { client } from "../apps/api/src/r2";
import { postgresStore, sqlite, store } from "../apps/api/src/storage";
import { upkeep } from "../apps/api/src/upkeep";
import { database, memory, origin, server } from "./coordinator";
import { r2Server } from "./r2-server";

const DAY = 86400000;
type App = Awaited<ReturnType<typeof api>>;
const get = (app: App, cookie = "", url = "/api/admin") =>
  app.inject({ url, headers: { cookie: "krab=" + cookie } });
const post = (app: App, cookie: string, payload: object, from = origin) =>
  app.inject({
    url: "/api/admin",
    method: "POST",
    headers: { cookie: "krab=" + cookie, origin: from },
    payload,
  });
async function people(db: Awaited<ReturnType<typeof store>>) {
  return db.write((s) => {
    const ids = ["founder", "member"].map(
      (name) => login(s, "github:" + name, name, true).id,
    );
    s.sessions.forEach((t, i) => (t.key = digest(["founder", "member"][i])));
    const project = createProject(ids[1], "SECRET_TITLE");
    const job = enqueue(project.id, 1, "pdflatex", [
      { path: "SECRET_PATH.tex", text: "SECRET_SOURCE" },
    ]);
    Object.assign(job, { status: "failed", log: "SECRET_LOG" });
    project.jobs.push(job);
    project.workers.push({
      id: crypto.randomUUID(),
      name: "Laptop",
      user: ids[1],
      key: "SECRET_KEY",
    });
    s.projects.push(project);
    return { ids, project };
  });
}

it("answers everyone but a founder as if administration did not exist", async () => {
  const db = await store(sqlite());
  await people(db);
  const config = { origin, founders: ["github:founder"] };
  const app = await api(db, memory(), config);
  onTestFinished(() => app.close());
  const unknown = await app.inject({ url: "/api/unknown" });
  const proposal = crypto.randomUUID();
  const operations = [
    { op: "hold", on: true },
    { op: "hold", on: false },
    { op: "correct", classA: 1 },
    { op: "reconcile" },
    { op: "approve", proposal },
    { op: "dismiss", proposal },
    { op: "takeover" },
  ];
  for (const cookie of ["", "invalid", "member"]) {
    for (const response of [
      await get(app, cookie),
      ...(await Promise.all(operations.map((op) => post(app, cookie, op)))),
      await post(app, cookie, { op: "invalid" }),
    ]) {
      expect(response.statusCode).toBe(404);
      expect(response.body).toBe(unknown.body);
    }
    const session = await get(app, cookie, "/api/session");
    expect(session.json().admin).toBeUndefined();
  }
  expect((await get(app, "founder", "/api/session")).json().admin).toBe(true);
  expect((await get(app, "founder")).statusCode).toBe(200);
  for (const op of operations) {
    // A founder gets as far as learning that nothing is metered here.
    expect((await post(app, "founder", op)).statusCode).toBe(409);
    for (const from of ["https://example.com", "null", ""])
      expect((await post(app, "founder", op, from)).statusCode).toBe(403);
  }
  // The settings decide, not the session.
  config.founders = [];
  expect((await get(app, "founder")).statusCode).toBe(404);
});

it("shows workers and failed builds without anything from the documents", async () => {
  const db = await store(sqlite());
  const { ids, project } = await people(db);
  const app = await api(db, memory(), {
    origin,
    founders: ["github:founder"],
  });
  onTestFinished(() => app.close());
  const response = await get(app, "founder");
  expect(response.json()).toMatchObject({
    storage: { metered: false },
    people: { [ids[1]]: "member" },
    workers: [{ name: "Laptop", person: ids[1], status: "Unknown" }],
    builds: {
      failed: 1,
      queued: 0,
      recent: [{ project: project.id, status: "failed", attempts: 0 }],
    },
  });
  expect(response.body).not.toContain("SECRET");
  expect(
    (await post(app, "founder", { op: "hold", on: true })).statusCode,
  ).toBe(409);
});

it("lets no other site add or remove computers", async () => {
  const db = await store(sqlite());
  const { ids } = await people(db);
  const id = crypto.randomUUID();
  await db.write((s) => {
    s.devices = [{ id, user: ids[1], key: "k", name: "PC", created: 0 }];
  });
  const app = await api(db, memory(), { origin });
  onTestFinished(() => app.close());
  const send = (url: string, headers: Record<string, string>) =>
    app.inject({
      url,
      method: "POST",
      headers: { cookie: "krab=member", ...headers },
      payload: { id },
    });
  for (const url of ["/api/devices", "/api/devices/remove"])
    for (const headers of [{}, { origin: "null" }, { origin: "https://x.org" }])
      expect(
        (await send(url, headers as Record<string, string>)).statusCode,
      ).toBe(403);
  expect(db.read().devices).toHaveLength(1);
  expect(db.read().codes ?? []).toHaveLength(0);
  expect((await send("/api/devices", { origin })).statusCode).toBe(200);
  expect((await send("/api/devices/remove", { origin })).statusCode).toBe(200);
  expect(db.read().devices).toHaveLength(0);
});

describe.skipIf(!server)("with metered storage", { timeout: 20000 }, () => {
  /** With `owned`, the marker in the bucket decides about deletions. */
  async function setup({ owned = false } = {}) {
    const { url } = await database("postgres");
    await migrate(url);
    const r2 = await r2Server();
    onTestFinished(r2.close);
    let now = Date.UTC(2027, 0, 10);
    const usage = ledger(url, { now: () => new Date(now) });
    const db = await store(postgresStore(url));
    const errors: unknown[] = [];
    const log = { error: (details: object) => void errors.push(details) };
    const bucket = client(r2);
    const objects = metered(bucket, usage, log);
    const owner = ownership(usage, bucket, {
      database: url,
      site: origin,
      bucketName: r2.bucket,
      host: r2.host,
    });
    const options = owned ? { ownership: owner } : {};
    const care = upkeep(usage, bucket, db, log, options);
    const { ids, project } = await people(db);
    const app = await api(db, objects, {
      origin,
      founders: ["github:founder"],
      upkeep: care,
    });
    app.addHook("onClose", () => care.stop());
    onTestFinished(() => app.close());
    const pass = (days: number) => (now += days * DAY);
    const restart = () => upkeep(usage, bucket, db, log, options);
    /** Without KRAB's own notes. */
    const stored = () =>
      [...r2.objects.keys()].filter((key) => !key.startsWith(RESERVED)).sort();
    return {
      app,
      care,
      db,
      errors,
      ids,
      objects,
      pass,
      project,
      r2,
      restart,
      stored,
      usage,
    };
  }

  it("refuses uploads until the bucket has been listed", async () => {
    const { care, objects, r2 } = await setup();
    await expect(objects.put(Buffer.from("early"))).rejects.toMatchObject({
      statusCode: 503,
    });
    expect(r2.log).toHaveLength(0);
    care.start();
    await care.run();
    await objects.put(Buffer.from("later"));
    expect(r2.objects.size).toBe(1);
    // The day's work is remembered and not repeated every minute.
    const listed = r2.counts.list.requests;
    await care.run();
    expect(r2.counts.list.requests).toBe(listed);
  });

  it("deletes what nobody uses after a week and keeps the inputs of waiting builds", async () => {
    const { app, care, db, errors, ids, objects, pass, project, stored } =
      await setup({ owned: true });
    await care.run();
    const keys: string[] = [];
    for (const name of ["file", "version", "input", "artifact", "unused"])
      keys.push(await objects.put(Buffer.from(name), ids[1]));
    await db.write((s) => {
      const p = s.projects.find((p) => p.id === project.id)!;
      const asset = (object: string) => ({
        id: object,
        kind: "asset" as const,
        path: object + ".png",
        object,
      });
      p.files.push(asset(keys[0]));
      p.versions.push({
        id: "v",
        name: "",
        created: 0,
        revision: 0,
        files: [asset(keys[1])],
      });
      const waiting = enqueue(p.id, 1, "pdflatex", []);
      waiting.inputs = [{ path: "a.png", object: keys[2] }];
      const ready = enqueue(p.id, 1, "pdflatex", []);
      Object.assign(ready, { status: "ready", artifact: keys[3] });
      p.jobs.push(waiting, ready);
    });
    for (let day = 0; day < 10; day++) {
      pass(1);
      await care.run();
    }
    expect(stored()).toEqual(keys.slice(0, 4).sort());
    await db.write((s) => {
      s.projects = [];
    });
    for (let day = 0; day < 10; day++) {
      pass(1);
      await care.run();
    }
    // Nothing at all is in use now, which could be a mistake.
    expect(stored()).toHaveLength(4);
    expect(errors).toHaveLength(1);
    const { cleanup } = (await get(app, "founder")).json().storage;
    expect(cleanup).toMatchObject({
      ownership: { standing: { owner: true }, others: [] },
      saved: true,
      failing: false,
      proposals: [{ kind: "large", total: 4 }],
    });
    const [{ id, objects: listed }] = cleanup.proposals;
    expect(listed.map((o: { key: string }) => o.key).sort()).toEqual(stored());
    expect(listed[0]).toEqual({
      key: expect.any(String),
      bytes: expect.any(Number),
      person: ids[1],
      stored: expect.any(String),
    });
    const approve = (proposal: string) =>
      post(app, "founder", { op: "approve", proposal });
    expect((await approve(crypto.randomUUID())).statusCode).toBe(409);
    expect((await approve("")).statusCode).toBe(400);
    expect((await approve(id)).statusCode).toBe(200);
    expect((await approve(id)).statusCode).toBe(409);
    await care.tick();
    expect(stored()).toEqual([]);
    const { storage } = await care.report();
    expect(storage).toMatchObject({ stored: 0, reserved: 0, objects: 0 });
  });

  it("finishes an interrupted deletion the same day, after a restart", async () => {
    const { care, db, errors, objects, pass, r2, restart, stored } =
      await setup({ owned: true });
    await care.run();
    const used = await objects.put(Buffer.from("used"));
    await db.write((s) => {
      const asset = { id: "a", kind: "asset" as const, path: "a.png" };
      s.projects[0].files.push({ ...asset, object: used });
    });
    const data = Buffer.from("unused");
    await objects.put(data);
    pass(1);
    await care.run();
    // Deleted, but nobody learns of it.
    r2.fault("delete", { reset: true, stored: true });
    pass(7);
    await care.run();
    expect(errors).toMatchObject([{ task: "collect" }]);
    const next = restart();
    const listed = r2.counts.list.requests;
    await next.run();
    await expect(objects.put(data)).rejects.toMatchObject({ statusCode: 503 });
    pass(16 / 1440);
    await next.run();
    // Finished, and the bucket was not listed for it. Only the notes were.
    expect((await next.report()).storage).toMatchObject({ stored: 4 });
    expect(r2.counts.list.requests).toBe(listed + 1);
    await objects.put(data);
    expect(stored()).toHaveLength(2);
  });

  it("lets a founder stop and allow the use of R2", async () => {
    const { app, care, ids, objects, r2 } = await setup();
    await care.run();
    const key = await objects.put(Buffer.from("file"), ids[1]);
    const act = async (action: object) =>
      expect((await post(app, "founder", action)).statusCode).toBe(200);
    await act({ op: "hold", on: true });
    const before = r2.log.length;
    for (const run of [
      () => objects.get(key),
      () => objects.put(Buffer.from("new")),
    ])
      await expect(run()).rejects.toMatchObject({ statusCode: 507 });
    await care.run();
    expect(r2.log).toHaveLength(before);
    await act({ op: "hold", on: false });
    expect((await objects.get(key)).toString()).toBe("file");
    await act({ op: "correct", classA: 5000, classB: 6000 });
    await act({ op: "reconcile" });
    const { storage } = (await get(app, "founder")).json();
    expect(storage.usage.usage.classA.used).toBe(5001);
    expect(storage.usage.usage.classB.used).toBe(6000);
    // Not the token, the address or anything else from the settings.
    expect(storage.configured).toEqual({ analytics: false, mail: false });
    for (const secret of [r2.accessKeyId, r2.secretAccessKey, r2.host])
      expect(JSON.stringify(storage)).not.toContain(secret);
  });

  it("leaves the database alone while nothing happens", async () => {
    const { care, objects, pass, r2, usage } = await setup();
    const minute = 1 / 1440;
    const works = async () => {
      const before = usage.calls;
      await care.tick();
      return usage.calls > before;
    };
    expect(await works()).toBe(true);
    pass(minute);
    expect(await works()).toBe(false);
    await objects.put(Buffer.from("file"));
    expect(await works()).toBe(true);
    expect(await works()).toBe(false);
    pass(61 * minute);
    expect(await works()).toBe(true);
    // An upload that broke off is looked up when it is due, not before.
    r2.fault("put", { reset: true, stored: true });
    await expect(objects.put(Buffer.from("lost"))).rejects.toThrow();
    expect(await works()).toBe(true);
    expect(await works()).toBe(false);
    pass(6 * minute);
    expect(await works()).toBe(true);
    expect((await care.report()).storage).toMatchObject({
      stored: 8,
      reserved: 0,
    });
  });

  it("lets a founder decide whose bucket it is", async () => {
    const { app, care, errors, objects, pass, r2, stored } = await setup({
      owned: true,
    });
    await care.run();
    const old = await objects.put(Buffer.from("old"));
    // Another deployment has taken the bucket over.
    const marker = JSON.parse(
      String(r2.objects.get(RESERVED + "owner")!.bytes),
    );
    r2.objects.set(RESERVED + "owner", {
      bytes: Buffer.from(
        JSON.stringify({ ...marker, deployment: crypto.randomUUID() }),
      ),
      modified: new Date(),
    });
    const days = async (count: number) => {
      for (let day = 0; day < count; day++) {
        pass(1);
        await care.run();
      }
    };
    await days(9);
    expect(stored()).toEqual([old]);
    const cleanup = async () =>
      (await get(app, "founder")).json().storage.cleanup;
    expect(await cleanup()).toMatchObject({
      ownership: { standing: { owner: false, reason: "other-deployment" } },
      proposals: [],
    });
    const taken = await post(app, "founder", { op: "takeover" });
    expect(taken.statusCode).toBe(200);
    expect(await cleanup()).toMatchObject({
      ownership: { standing: { owner: true } },
    });
    // That alone deletes nothing. What was known before has to be approved.
    await days(9);
    expect(stored()).toEqual([old]);
    const { proposals } = await cleanup();
    expect(proposals).toMatchObject([
      { kind: "found", objects: [{ key: old }] },
    ]);
    expect(errors).toHaveLength(1);
  });

  it("waits longer after each failed listing", async () => {
    const { care, errors, r2 } = await setup();
    r2.fault("list", { status: 503 }, { times: 5 });
    for (let i = 0; i < 4; i++) await care.run();
    expect(r2.counts.list.requests).toBe(1);
    expect(errors).toMatchObject([{ task: "inventory" }]);
  });
});
