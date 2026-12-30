// The complete API with metered storage: what people see at the limits, and
// whether the figures equal what the object store billed, whatever went wrong.
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { describe, expect, it, onTestFinished } from "vitest";
import { api } from "../apps/api/src/app";
import { login } from "../apps/api/src/identity";
import type { Limits } from "../apps/api/src/ledger";
import { ownership, RESERVED } from "../apps/api/src/ownership";
import { metered } from "../apps/api/src/quota";
import { digest } from "../apps/api/src/queue";
import { client } from "../apps/api/src/r2";
import { postgresStore, store } from "../apps/api/src/storage";
import { upkeep } from "../apps/api/src/upkeep";
import type { Action } from "../packages/core/src/model";
import { gate, origin, poll, server } from "./coordinator";
import { books, DAY, MINUTE, plenty } from "./ledgers";
import { r2Server } from "./r2-server";

type Settings = { limits?: Partial<Limits>; people?: string[]; at?: string };
/** A site that people reach over HTTP. */
async function site({
  limits = {},
  people = ["ada"],
  at = "2027-01-15T12:00:00Z",
}: Settings = {}) {
  const book = await books({ limits: { ...plenty, ...limits }, at });
  const r2 = await r2Server();
  onTestFinished(r2.close);
  const ids: Record<string, string> = {};
  const errors: object[] = [];
  const log = { error: (details: object) => void errors.push(details) };
  /** One coordinator after another, as deployments do it. */
  async function start() {
    const usage = book.open();
    const db = await store(postgresStore(book.url));
    const bucket = client(r2);
    const owner = ownership(usage, bucket, {
      database: book.url,
      site: origin,
      bucketName: r2.bucket,
      host: r2.host,
    });
    const care = upkeep(usage, bucket, db, log, { ownership: owner });
    const app = await api(db, metered(bucket, usage, log), {
      origin,
      founders: ["github:" + people[0]],
      upkeep: care,
    });
    app.addHook("onClose", () => care.stop());
    let closed = false;
    const stop = async () => {
      if (!closed) await app.close();
      closed = true;
    };
    onTestFinished(stop);
    await app.listen({ host: "127.0.0.1", port: 0 });
    const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    return { url, care, db, owner, stop };
  }
  let running = await start();
  await running.db.write((s) => {
    for (const name of people) {
      ids[name] = login(s, "github:" + name, name, true).id;
      s.sessions.at(-1)!.key = digest(name);
    }
  });
  /** What a browser does for this person, at any address. */
  function person(name: string, address = () => running.url) {
    const headers = { cookie: "krab=" + name, origin };
    async function answer(response: Response) {
      const type = response.headers.get("content-type") ?? "";
      const bytes = Buffer.from(await response.arrayBuffer());
      const body = type.includes("json") ? JSON.parse(String(bytes)) : bytes;
      return { status: response.status, body };
    }
    const get = async (path: string) =>
      answer(await fetch(address() + path, { headers }));
    const post = async (path: string, body: object) =>
      answer(
        await fetch(address() + path, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    const act = (project: string, action: Action) =>
      post("/api/projects/" + project, action);
    return {
      get,
      post,
      act,
      async project() {
        const { body } = await post("/api/projects", {
          name: "Paper",
          template: "blank",
        });
        return body.id as string;
      },
      upload: (project: string, path: string, bytes: Buffer) =>
        act(project, {
          op: "create",
          kind: "asset",
          path,
          data: bytes.toString("base64"),
        }),
      async download(project: string, path: string) {
        const { body } = await get("/api/projects/" + project);
        const { id } = body.files.find(
          (f: { path: string }) => f.path === path,
        );
        return get(`/api/download/${project}/asset/${id}`);
      },
      /** What the desktop worker would send for the next build. */
      async worker(project: string) {
        const { body } = await act(project, { op: "pair", name: "Laptop" });
        const send = async (data: object) =>
          answer(
            await fetch(address() + "/api/worker", {
              method: "POST",
              headers: {
                authorization: "Bearer " + body.key,
                "content-type": "application/json",
              },
              body: JSON.stringify(data),
            }),
          );
        return {
          poll: () => send(poll()),
          async build(pdf: Buffer) {
            const { job } = (await send(poll())).body;
            const { id, lease } = job;
            const result = {
              log: "Output written",
              pdf: pdf.toString("base64"),
            };
            return {
              job,
              ...(await send({ op: "finish", id, lease, ...result })),
            };
          },
        };
      },
    };
  }
  /** The database agrees with the bill and with the bucket. */
  async function audit() {
    await book.consistent();
    const months = await book.rows("r2_month");
    const sum = (field: string) =>
      months.reduce((total, month) => total + month[field], 0);
    expect({ classA: sum("class_a"), classB: sum("class_b") }).toEqual(
      r2.billed(),
    );
    const state = await book.state();
    expect(state.stored_bytes).toBe(r2.size());
    return state;
  }
  const used = async (name: string) => {
    const rows = await book.rows("r2_person_month");
    const row = rows.find((r) => r.person === (ids[name] ?? name));
    return row && [row.class_a, row.class_b, row.uploaded_bytes];
  };
  return {
    ...book,
    r2,
    ids,
    errors,
    person,
    audit,
    used,
    upkeep: () => running.care.run(),
    /** What the first start does before anything is uploaded. */
    bind: () => running.owner.claim(running.db.read().id),
    running: () => running,
    async restart() {
      await running.stop();
      running = await start();
    },
  };
}
const file = (bytes: number) => randomBytes(bytes);
const document = (bytes: number) =>
  Buffer.concat([Buffer.from("%PDF-1.5\n"), randomBytes(bytes - 9)]);

describe.skipIf(!server)("Metered file storage", () => {
  it("counts the files and PDFs of each person as they are billed", async () => {
    const { audit, ids, person, r2, restart, used } = await site({
      people: ["ada", "bo", "eve"],
    });
    const [ada, bo, eve] = ["ada", "bo", "eve"].map((name) => person(name));
    const project = await ada.project();
    const { body } = await ada.act(project, { op: "invite", role: "Editor" });
    await bo.post("/api/accept", { key: body.key });
    const [figure, pdf] = [file(3000), document(5000)];
    expect((await ada.upload(project, "a.png", figure)).status).toBe(200);
    expect((await bo.download(project, "a.png")).body).toEqual(figure);
    // The build belongs to whoever asked for it, not to the computer's owner.
    const worker = await ada.worker(project);
    await bo.act(project, { op: "compile", engine: "pdflatex" });
    const { job, status } = await worker.build(pdf);
    expect(status).toBe(200);
    expect(
      job.files.find((f: { path: string }) => f.path === "a.png").data,
    ).toBe(figure.toString("base64"));
    const url = `/api/download/${project}/pdf/${job.id}`;
    expect((await ada.get(url)).body).toEqual(pdf);
    expect((await ada.get("/api/export/" + project)).status).toBe(200);
    // Someone else learns nothing and uses nothing.
    for (const path of [url, "/api/export/" + project])
      expect((await eve.get(path)).status).toBe(404);
    expect((await eve.upload(project, "b.png", file(10))).status).toBe(404);
    const check = async () => {
      await audit();
      expect(await used("ada")).toEqual([1, 2, 3000]);
      expect(await used("bo")).toEqual([1, 2, 5000]);
      expect(await used("eve")).toBeUndefined();
    };
    await check();
    expect(r2.size()).toBe(8000);
    await restart();
    await check();
    // The founder's page shows the same.
    const { usage } = (await ada.get("/api/admin")).body.storage;
    expect(usage.usage).toMatchObject({
      storage: { used: 8000 },
      classA: { used: 2 },
      classB: { used: 4 },
    });
    expect(
      usage.people.map((p: { person: string; bytes: number }) => [
        p.person,
        p.bytes,
      ]),
    ).toEqual([
      [ids.bo, 5000],
      [ids.ada, 3000],
    ]);
    expect((await bo.get("/api/admin")).status).toBe(404);
  });

  it("lets nothing but new files and PDFs wait when storage is full", async () => {
    const { audit, person, r2, state } = await site({
      limits: { storage: { warning: 7000, hard: 10000 } },
    });
    const ada = person("ada");
    const project = await ada.project();
    const worker = await ada.worker(project);
    const first = file(6000);
    await ada.upload(project, "a.png", first);
    const sent = r2.log.length;
    const refused = await ada.upload(project, "b.png", file(4001));
    expect(refused.status).toBe(507);
    expect(refused.body.error).toMatch(/no space left/i);
    expect(r2.log).toHaveLength(sent);
    // A copy needs no space.
    expect((await ada.upload(project, "copy.png", first)).status).toBe(200);
    // There is still room for a small PDF, so builds are accepted.
    const compile: Action = { op: "compile", engine: "pdflatex" };
    expect((await ada.act(project, compile)).status).toBe(200);
    const { job, status } = await worker.build(document(4001));
    expect(status).toBe(200);
    const { body } = await ada.get("/api/projects/" + project);
    expect(body.builds[0]).toMatchObject({ id: job.id, status: "failed" });
    expect(body.builds[0].log).toMatch(/Output written[^]*PDF was not stored/);
    expect(body.builds[0].artifact).toBeFalsy();
    // A PDF that fits exactly is stored. After that nothing is.
    await ada.act(project, compile);
    expect((await worker.build(document(4000))).status).toBe(200);
    expect((await state()).stored_bytes).toBe(10000);
    expect((await ada.act(project, compile)).status).toBe(507);
    // Everything else goes on.
    expect((await ada.get("/api/session")).body.projects).toHaveLength(1);
    expect((await ada.download(project, "a.png")).body).toEqual(first);
    const text: Action = {
      op: "create",
      kind: "source",
      path: "b.tex",
      data: "Text",
    };
    expect((await ada.act(project, text)).status).toBe(200);
    await ada.project();
    await audit();
    expect(r2.size()).toBe(10000);
  });

  it("goes on with text when an allowance of operations is used up", async () => {
    const { audit, pass, person, r2 } = await site({
      limits: {
        classA: { warning: 1, hard: 2 },
        classB: { warning: 1, hard: 2 },
      },
    });
    const ada = person("ada");
    const [figures, text] = [await ada.project(), await ada.project()];
    const compile: Action = { op: "compile", engine: "pdflatex" };
    await ada.upload(figures, "a.png", file(100));
    for (const status of [200, 200, 507])
      expect((await ada.download(figures, "a.png")).status).toBe(status);
    // A build needs to read the figure, but one without figures does not.
    expect((await ada.act(figures, compile)).status).toBe(507);
    expect((await ada.act(text, compile)).status).toBe(200);
    expect((await ada.upload(text, "b.png", file(100))).status).toBe(200);
    const refused = await ada.upload(text, "c.png", file(100));
    expect(refused.status).toBe(507);
    expect(refused.body.error).toMatch(/next month/);
    expect((await ada.act(text, compile)).status).toBe(507);
    expect(r2.billed()).toEqual({ classA: 2, classB: 2 });
    await audit();
    // The next month brings a new allowance and forgets nothing.
    pass(20 * DAY);
    expect((await ada.download(figures, "a.png")).status).toBe(200);
    expect((await ada.upload(text, "c.png", file(100))).status).toBe(200);
    const { months } = (await ada.get("/api/admin")).body.storage.usage.history;
    expect(
      months.map((m: Record<string, unknown>) => [
        m.month,
        m.class_a,
        m.class_b,
      ]),
    ).toEqual([
      ["2027-02-01", 1, 1],
      ["2027-01-01", 2, 2],
    ]);
    await audit();
  });

  it("does not pass the storage limit when several people upload at once", async () => {
    const people = ["ada", "bo", "cy", "di"];
    const { audit, person, r2 } = await site({
      people,
      limits: { storage: { warning: 7000, hard: 7500 } },
    });
    const uploads = await Promise.all(
      people.map(async (name) => {
        const user = person(name);
        const project = await user.project();
        return Array.from(
          { length: 5 },
          (_, n) => () => user.upload(project, n + ".png", file(1000)),
        );
      }),
    );
    const results = await Promise.all(uploads.flat().map((run) => run()));
    const total = (status: number) =>
      results.filter((r) => r.status === status).length;
    expect([total(200), total(507)]).toEqual([7, 13]);
    expect(r2.counts.put.requests).toBe(7);
    expect((await audit()).reserved_bytes).toBe(0);
  });

  it("finds out what became of uploads that failed", async () => {
    const { audit, pass, person, r2, state, upkeep, used } = await site();
    const ada = person("ada");
    const project = await ada.project();
    const [lost, kept, denied] = [file(1000), file(2000), file(3000)];
    r2.fault("put", { reset: true });
    r2.fault("put", { reset: true, stored: true });
    r2.fault("put", { status: 403 });
    for (const bytes of [lost, kept, denied]) {
      const { status, body } = await ada.upload(project, "a.png", bytes);
      expect(status).toBe(500);
      expect(body).toEqual({ error: "Service unavailable" });
    }
    // The refused one is neither billed nor reserved.
    expect(await state()).toMatchObject({
      stored_bytes: 0,
      reserved_bytes: 3000,
    });
    expect(await used("ada")).toEqual([2, 0, 0]);
    // The person tries again and does not have to wait for cleanup.
    expect((await ada.upload(project, "a.png", kept)).status).toBe(200);
    pass(6 * MINUTE);
    await upkeep();
    expect((await audit()).reserved_bytes).toBe(0);
    expect(r2.size()).toBe(2000);
    expect((await ada.download(project, "a.png")).body).toEqual(kept);
  });

  it("accounts for uploads whose coordinator was killed", async () => {
    const { clock, audit, bind, errors, pass, person, r2, state, upkeep, url } =
      await site();
    expect(await bind()).toEqual({ owner: true });
    const project = await person("ada").project();
    // Without any file in use, cleanup would ask first.
    await person("ada").upload(project, "used.png", file(100));
    const child = fork(
      "tests/r2-serve.ts",
      [
        JSON.stringify({
          ...r2,
          database: url,
          now: clock.now,
          limits: plenty,
        }),
      ],
      { execArgv: ["--import", "tsx", "--no-warnings"] },
    );
    onTestFinished(() => void child.kill("SIGKILL"));
    const port = await new Promise<number>((resolve, reject) => {
      child.once("message", (value) => resolve(value as number));
      child.once("exit", () => reject(Error("The coordinator ended")));
    });
    const ada = person("ada", () => "http://127.0.0.1:" + port);
    // One has reached the bucket, the other has not.
    const [stored, missing] = [file(1000), file(2000)];
    const gates = [stored, missing].map((bytes) => {
      const { arrived, open, pass: wait } = gate();
      const key = digest(bytes);
      const fault = { wait, stored: bytes === stored, reset: true };
      r2.fault("put", fault, { key });
      return { arrived, open };
    });
    const uploads = [stored, missing].map((bytes, n) =>
      ada.upload(project, n + ".png", bytes).catch(() => "lost"),
    );
    await Promise.all(gates.map((g) => g.arrived));
    child.kill("SIGKILL");
    expect(await Promise.all(uploads)).toEqual(["lost", "lost"]);
    for (const { open } of gates) open();
    expect(await state()).toMatchObject({
      stored_bytes: 100,
      reserved_bytes: 3000,
    });
    // Too early to tell, because the request might still be on its way.
    await upkeep();
    expect((await state()).reserved_bytes).toBe(3000);
    pass(6 * MINUTE);
    await upkeep();
    expect(await audit()).toMatchObject({
      stored_bytes: 1100,
      reserved_bytes: 0,
    });
    // No project got the file, so it goes after a week.
    for (const days of [1, 8]) {
      pass(days * DAY);
      await upkeep();
    }
    expect(r2.size()).toBe(100);
    expect((await audit()).stored_bytes).toBe(100);
    expect(errors).toEqual([]);
  });

  it("follows the bucket when it was changed from outside", async () => {
    const { audit, person, r2, upkeep, used } = await site({
      people: ["ada", "bo"],
    });
    const [ada, bo] = [person("ada"), person("bo")];
    const project = await ada.project();
    const [gone, here] = [file(1000), file(500)];
    await ada.upload(project, "gone.png", gone);
    await ada.upload(project, "here.png", here);
    r2.objects.delete(digest(gone));
    const foreign = { bytes: file(700), modified: new Date() };
    r2.objects.set("backup/2026.tar", foreign);
    const reconcile = { op: "reconcile" };
    expect((await bo.post("/api/admin", reconcile)).status).toBe(404);
    expect((await ada.post("/api/admin", reconcile)).status).toBe(200);
    const { usage } = (await ada.get("/api/admin")).body.storage;
    expect(usage.storage).toMatchObject({
      stored: 1200,
      found: { objects: 1, bytes: 700 },
    });
    // The read of a file that is gone is billed, and so counted.
    expect((await ada.download(project, "gone.png")).status).toBe(500);
    expect(await used("ada")).toEqual([2, 1, 1500]);
    // Uploading it again repairs the project.
    await ada.upload(project, "again.png", gone);
    expect((await ada.download(project, "gone.png")).body).toEqual(gone);
    await upkeep();
    await audit();
    expect(r2.objects.has("backup/2026.tar")).toBe(true);
  });

  it("deletes the files of a deleted project unless another one has them", async () => {
    const { audit, bind, pass, person, r2, upkeep } = await site({
      people: ["ada", "bo"],
    });
    expect(await bind()).toEqual({ owner: true });
    const [ada, bo] = [person("ada"), person("bo")];
    const [mine, theirs] = [await ada.project(), await bo.project()];
    const [shared, own, versioned] = [file(1000), file(2000), file(3000)];
    await ada.upload(mine, "shared.png", shared);
    await ada.upload(mine, "own.png", own);
    await bo.upload(theirs, "shared.png", shared);
    await bo.upload(theirs, "old.png", versioned);
    await bo.act(theirs, { op: "snapshot", name: "Before" });
    const { body } = await bo.get("/api/projects/" + theirs);
    const old = body.files.find((f: { path: string }) => f.path === "old.png");
    await bo.act(theirs, { op: "remove", id: old.id });
    const worker = await ada.worker(mine);
    await ada.act(mine, { op: "compile", engine: "pdflatex" });
    expect((await worker.build(document(4000))).status).toBe(200);
    expect(r2.size()).toBe(10000);
    expect((await ada.act(mine, { op: "delete" })).status).toBe(200);
    // Deleting a project does not touch R2. Upkeep does, a week later.
    expect(r2.counts.delete.requests).toBe(0);
    for (const days of [1, 6]) {
      pass(days * DAY);
      await upkeep();
      expect(r2.size()).toBe(10000);
    }
    pass(2 * DAY);
    await upkeep();
    const files = [...r2.objects.keys()].filter((k) => !k.startsWith(RESERVED));
    expect(files.sort()).toEqual([shared, versioned].map(digest).sort());
    expect((await bo.download(theirs, "shared.png")).body).toEqual(shared);
    await audit();
  });
});
