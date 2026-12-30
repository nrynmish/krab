import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { backup } from "../apps/api/src/backup";
import { createProject, type Workspace } from "../apps/api/src/documents";
import { login } from "../apps/api/src/identity";
import { QuotaError } from "../apps/api/src/ledger";
import { digest, enqueue } from "../apps/api/src/queue";
import { retire, retired } from "../apps/api/src/revocations";
import type { Action } from "../packages/core/src/model";
import {
  coordinator,
  database,
  done,
  gate,
  memory,
  none,
  origin,
  poll,
  server,
  session,
} from "./coordinator";

// Computers that belong to a person, through the whole API and on both
// databases.
afterEach(() => vi.useRealTimers());
const clock = () => vi.useFakeTimers({ toFake: ["Date"] });
const minutes = (n: number) => vi.advanceTimersByTime(n * 60_000);
const expired = {
  code: 401,
  body: { error: "Pairing code expired or used. Create a new one." },
};

// The app deletes its pairing after the first of these and only then.
const revoked = {
  code: 410,
  body: { error: "Worker revoked", code: "revoked" },
};
const unknown = {
  code: 401,
  body: { error: "Worker not recognized", code: "unknown" },
};

type Person = "ann" | "ben" | "eve";
describe.each(["sqlite", "postgres"] as const)("on %s", (kind) => {
  describe.runIf(kind === "sqlite" || server)("a computer", () => {
    /** Ann owns Paper, which Ben edits, and Notes. Eve owns Other. */
    async function setup(objects = memory()) {
      const db = await database(kind);
      const first = await coordinator(await db.open(), objects);
      const { app, state, send } = first;
      const people = {} as Record<Person, string>;
      await state.write((s) => {
        for (const name of ["ann", "ben", "eve"] as const) {
          people[name] = login(s, name, name, true).id;
          s.sessions.at(-1)!.key = digest(name);
        }
        for (const [owner, name] of [
          ["ann", "Paper"],
          ["eve", "Other"],
          ["ann", "Notes"],
        ] as const)
          s.projects.push(createProject(people[owner], name, "blank"));
        s.projects[0].members.push({ id: people.ben, role: "Editor" });
      });
      const [paper, other, notes] = state.read().projects.map((p) => p.id);
      const call = async (who: string, url: string, payload?: object) => {
        const response = await app.inject({
          url,
          method: payload ? "POST" : "GET",
          headers: { origin, cookie: "krab=" + who },
          payload,
        });
        return { code: response.statusCode, body: response.json() };
      };
      const act = (who: Person, project: string, action: Action) =>
        call(who, "/api/projects/" + project, action);
      const code = async (who: Person): Promise<string> =>
        (await call(who, "/api/devices", {})).body.code;
      const redeem = async (code: string, name = "laptop") => {
        const response = await app.inject({
          url: "/api/worker",
          method: "POST",
          payload: { op: "pair", code, name },
        });
        return { code: response.statusCode, body: response.json() };
      };
      const pair = async (who: Person, name?: string) => {
        const { body } = await redeem(await code(who), name);
        return { key: body.key as string, id: body.device.id as string };
      };
      const devices = async (who: Person) =>
        (await call(who, "/api/devices")).body.devices;
      /** Ask for work, and name the project it came from. */
      const take = async (key: string, extra?: object) => {
        const { body } = await send(poll(extra), key);
        if (!body.job) return;
        const { id, lease } = body.job;
        const found = state
          .read()
          .projects.find((p) => p.jobs.some((j) => j.id === id))!;
        return {
          project: found.id,
          beat: { op: "beat", id, lease },
          finish: { op: "finish", id, lease, log: "ok", pdf: "JVBERi0=" },
          pause: { op: "pause", id, lease },
        };
      };
      const compile = (who: Person, project: string) =>
        act(who, project, { op: "compile", engine: "pdflatex" });
      const jobs = (project: string) =>
        state.read().projects.find((p) => p.id === project)!.jobs;
      const view = async (who: Person, project: string) =>
        (await call(who, "/api/projects/" + project)).body;
      return {
        ...first,
        ...{ db, people, paper, other, notes, call, act, code, redeem, pair },
        ...{ devices, take, compile, jobs, view },
      };
    }

    // Codes

    it("is paired once with a code of which only the digest is kept", async () => {
      const { state, code, redeem, devices, db, call, send } = await setup();
      const given = await code("ann");
      expect(given).toMatch(/^pair_[\w-]{22}$/);
      const { code: status, body } = await redeem(given, "  Lab\0 \ud800 PC ");
      expect(status).toBe(200);
      expect(body.key).toMatch(/^[\w-]{43}$/);
      expect(body.device.name).toBe("Lab\ufffd \ufffd PC");
      expect(await redeem(given)).toEqual(expired);
      const saved = JSON.stringify((await (await db.open()).load()).data);
      for (const secret of [given, body.key]) {
        expect(saved).not.toContain(secret);
        expect(saved).not.toContain(secret.replace("pair_", ""));
      }
      expect(state.read().codes).toEqual([]);
      const [device, ...rest] = await devices("ann");
      expect(rest).toEqual([]);
      expect(device).toEqual({
        ...body.device,
        created: expect.any(Number),
        status: "Unknown",
      });
      expect((await send(poll(), body.key)).body).toEqual(none);
      expect((await devices("ann"))[0].status).toBe("Available");
      // Nobody else sees it, and strangers cannot make codes.
      expect(await devices("eve")).toEqual([]);
      expect((await call("nobody", "/api/devices", {})).code).toBe(401);
      expect((await call("nobody", "/api/devices")).code).toBe(401);
    });

    it("cannot use a code after ten minutes or once there is a newer one", async () => {
      clock();
      const { state, code, redeem } = await setup();
      const late = await code("ann");
      minutes(10);
      expect(await redeem(late)).toEqual(expired);
      const last = await code("ann");
      minutes(9.9);
      expect((await redeem(last)).code).toBe(200);
      const [old, bens, current] = [
        await code("ann"),
        await code("ben"),
        await code("ann"),
      ];
      expect(state.read().codes).toHaveLength(2);
      expect(await redeem(old)).toEqual(expired);
      expect((await redeem(current)).code).toBe(200);
      // Making a code affects nobody else's.
      expect((await redeem(bens)).code).toBe(200);
    });

    it("wins a code alone when many try it at once", async () => {
      const { state, code, redeem } = await setup();
      const given = await code("ann");
      const replies = await Promise.all(
        Array.from({ length: 8 }, () => redeem(given)),
      );
      const won = replies.filter((r) => r.code === 200);
      expect(won).toHaveLength(1);
      for (const lost of replies.filter((r) => r !== won[0]))
        expect(lost).toEqual(expired);
      expect(state.read().devices).toHaveLength(1);
    });

    it("can still be paired while others guess", async () => {
      clock();
      const { state, code, redeem, app } = await setup();
      const given = await code("ann");
      const saved = state.read();
      const guesses = [];
      for (let n = 0; n < 40; n++)
        guesses.push((await redeem("pair_" + "x".repeat(22))).code);
      expect(guesses.indexOf(429)).toBe(30);
      expect(new Set(guesses)).toEqual(new Set([401, 429]));
      // Wrong codes save nothing.
      expect(state.read()).toBe(saved);
      expect((await redeem(given)).code).toBe(200);
      minutes(1);
      expect(await redeem(given)).toEqual(expired);
      // Without a key nothing else is told apart either.
      for (const payload of [poll(), { op: "leave" }, { op: "pair" }, "{"])
        expect(
          (
            await app.inject({
              url: "/api/worker",
              method: "POST",
              headers: { "content-type": "application/json" },
              payload,
            })
          ).statusCode,
        ).toBe(401);
    });

    it("needs a new code when nothing could be saved", async () => {
      const db = await database(kind);
      const backend = await db.open();
      const { state, app } = await coordinator(backend);
      let code = "";
      await state.write((s) => {
        login(s, "ann", "ann", true);
        s.sessions[0].key = digest("ann");
      });
      const post = (url: string, payload: object) =>
        app.inject({
          url,
          method: "POST",
          headers: { origin, cookie: "krab=ann" },
          payload,
        });
      code = (await post("/api/devices", {})).json().code;
      const redeem = () =>
        post("/api/worker", { op: "pair", code, name: "laptop" });
      vi.spyOn(backend, "save").mockRejectedValueOnce(Error("Down"));
      expect((await redeem()).statusCode).toBe(500);
      expect(state.read().devices ?? []).toEqual([]);
      // The failed attempt did not use it up.
      expect((await redeem()).statusCode).toBe(200);
    });

    // Projects

    it("builds only where its person is owner or editor, oldest first", async () => {
      clock();
      const all = await setup();
      const { pair, take, compile, send, paper, notes, other, act } = all;
      const [ann, ben, eve] = [
        await pair("ann"),
        await pair("ben"),
        await pair("eve"),
      ];
      for (const [who, project] of [
        ["ann", notes],
        ["eve", other],
        ["ben", paper],
        ["ann", notes],
      ] as const) {
        expect((await compile(who, project)).code).toBe(200);
        vi.advanceTimersByTime(1000);
      }
      const order = [];
      for (;;) {
        const job = await take(ann.key);
        if (!job) break;
        // One job at a time, whatever the project.
        expect(await take(ann.key)).toBeUndefined();
        order.push(job.project);
        expect((await send(job.finish, ann.key)).code).toBe(200);
      }
      expect(order).toEqual([notes, paper, notes]);
      expect(await take(ben.key)).toBeUndefined();
      expect((await take(eve.key))!.project).toBe(other);
      // A viewer's computer gets nothing.
      await act("ann", paper, {
        op: "member",
        id: all.people.ben,
        role: "Viewer",
      });
      await compile("ann", paper);
      expect(await take(ben.key)).toBeUndefined();
      expect((await take(ann.key))!.project).toBe(paper);
    });

    it("cannot touch a job of a project it has no part in", async () => {
      const { pair, take, compile, send, other, jobs, state } = await setup();
      const [ann, eve] = [await pair("ann"), await pair("eve")];
      await compile("eve", other);
      const job = (await take(eve.key))!;
      const before = structuredClone(state.read().projects);
      expect((await send(job.beat, ann.key)).code).toBe(409);
      expect((await send(job.finish, ann.key)).code).toBe(409);
      expect((await send(job.pause, ann.key)).code).toBe(200);
      expect((await send({ op: "pause" }, ann.key)).code).toBe(200);
      expect(state.read().projects).toEqual(before);
      expect((await send(job.finish, eve.key)).code).toBe(200);
      expect((await send(job.beat, eve.key)).body).toEqual(done);
      expect(jobs(other)[0].status).toBe("ready");
    });

    it("shares the jobs of a project with others, one each", async () => {
      const { pair, compile, send, paper, notes, jobs, state } = await setup();
      const keys = [
        (await pair("ann")).key,
        (await pair("ann")).key,
        (await pair("ben")).key,
      ];
      await state.write((s) => {
        s.projects[0].workers.push({
          id: crypto.randomUUID(),
          name: "old",
          user: s.people[0].id,
          key: digest("project"),
        });
      });
      keys.push("project");
      for (let n = 0; n < 3; n++) await compile("ann", paper);
      await compile("ann", notes);
      const replies = await Promise.all(
        Array.from({ length: 16 }, (_, n) => send(poll(), keys[n % 4])),
      );
      const given = replies.map((r) => r.body.job).filter(Boolean);
      expect(new Set(given.map((j) => j.id)).size).toBe(given.length);
      const running = [...jobs(paper), ...jobs(notes)].filter((j) => j.worker);
      expect(running).toHaveLength(given.length);
      expect(new Set(running.map((j) => j.worker)).size).toBe(given.length);
      // Only Ann's own computers can build her notes.
      const [note] = jobs(notes);
      const { devices } = state.read();
      if (note.worker)
        expect(devices!.find((d) => d.id === note.worker)?.user).toBe(
          state.read().people[0].id,
        );
      expect(jobs(paper).every((j) => j.status === "running")).toBe(true);
    });

    it.each(["Viewer", "Remove", "delete"] as const)(
      "loses its build at once when its person loses the role: %s",
      async (change) => {
        const { pair, take, compile, send, act, ...all } = await setup();
        const { paper, people, jobs, state } = all;
        const ben = await pair("ben");
        await compile("ann", paper);
        const job = (await take(ben.key))!;
        await act(
          "ann",
          paper,
          change === "delete"
            ? { op: "delete" }
            : { op: "member", id: people.ben, role: change },
        );
        // Still paired, but the lease is gone.
        expect((await send(job.beat, ben.key)).code).toBe(409);
        expect((await send(job.finish, ben.key)).code).toBe(409);
        expect(await take(ben.key)).toBeUndefined();
        expect(state.read().devices).toHaveLength(1);
        if (change === "delete") return;
        expect(jobs(paper)[0]).toMatchObject({ status: "queued", attempts: 0 });
        expect(jobs(paper)[0].refunds![0].cause).toBe("revoked");
        const ann = await pair("ann");
        expect((await take(ann.key))!.project).toBe(paper);
      },
    );

    it("gets nothing if its person loses the role while files are loaded", async () => {
      const objects = memory();
      const all = await setup(objects);
      const { pair, send, act, paper, people, jobs, state } = all;
      await state.write((s) => {
        s.projects[0].jobs.push(
          enqueue(paper, 1, "pdflatex", [
            { path: "a.png", object: "slow", sizeBytes: 1 },
          ]),
        );
      });
      const { arrived, pass, open } = gate();
      objects.get = async () => (await pass(), Buffer.from("a"));
      const ben = await pair("ben");
      const reply = send(poll(), ben.key);
      await arrived;
      const role = { op: "member", id: people.ben, role: "Remove" } as const;
      expect((await act("ann", paper, role)).code).toBe(200);
      open();
      expect(await reply).toMatchObject({ code: 409 });
      expect(jobs(paper)[0]).toMatchObject({ status: "queued", attempts: 0 });
    });

    // Removing

    it("is listed and removed by its person only", async () => {
      const { pair, take, compile, call, send, ...all } = await setup();
      const { paper, jobs, devices, view, act } = all;
      const [ann, ben] = [
        await pair("ann", "desk"),
        await pair("ben", "laptop"),
      ];
      await compile("ann", paper);
      const job = (await take(ben.key))!;
      const seen = async (who: Person) =>
        (await view(who, paper)).workers.map(
          (w: { name: string; member?: string; status: string }) => [
            w.name,
            w.member,
            w.status,
          ],
        );
      expect(await seen("ann")).toEqual([
        ["desk", all.people.ann, "Unknown"],
        ["laptop", all.people.ben, "Busy"],
      ]);
      expect(await seen("ben")).toEqual([["laptop", all.people.ben, "Busy"]]);
      // The owner of the project cannot remove it.
      const remove = { id: ben.id };
      const refused = await call("ann", "/api/devices/remove", remove);
      expect(refused.code).toBe(404);
      await act("ann", paper, { op: "unpair", id: ben.id });
      expect((await send(job.beat, ben.key)).body).toEqual(none);

      expect((await call("ben", "/api/devices/remove", remove)).code).toBe(200);
      expect(jobs(paper)[0]).toMatchObject({ status: "queued", attempts: 0 });
      for (const request of [job.beat, job.finish, poll(), { op: "leave" }])
        expect(await send(request, ben.key)).toEqual(revoked);
      expect(await devices("ben")).toEqual([]);
      expect(await devices("ann")).toHaveLength(1);
      expect((await take(ann.key))!.project).toBe(paper);
    });

    it("leaves by itself, releasing its build and nobody else's", async () => {
      const { pair, take, compile, send, paper, notes, jobs, state } =
        await setup();
      const [first, second] = [await pair("ann"), await pair("ann")];
      await compile("ann", paper);
      await compile("ann", notes);
      expect((await take(first.key))!.project).toBe(paper);
      const other = (await take(second.key))!;
      const leave = () => send({ op: "leave" }, first.key);
      const [a, b] = await Promise.all([leave(), leave()]);
      expect(a.code).toBe(200);
      // A copy that comes later learns that the key has stopped working.
      expect([200, 410]).toContain(b.code);
      expect(await leave()).toEqual(revoked);
      expect(jobs(paper)[0]).toMatchObject({ status: "queued", attempts: 0 });
      expect((await send(other.beat, second.key)).body).toEqual(none);
      expect(state.read().devices!.map((d) => d.id)).toEqual([second.id]);
    });

    it("can be connected at most twenty times by one person", async () => {
      const { state, pair, call, people } = await setup();
      await state.write((s) => {
        s.devices = Array.from({ length: 19 }, (_, n) => ({
          id: crypto.randomUUID(),
          user: people.ann,
          key: digest("device" + n),
          name: "one of many",
          created: 0,
        }));
      });
      const { id } = await pair("ann");
      expect((await call("ann", "/api/devices", {})).code).toBe(409);
      expect((await call("ben", "/api/devices", {})).code).toBe(200);
      await call("ann", "/api/devices/remove", { id });
      expect((await call("ann", "/api/devices", {})).code).toBe(200);
    });

    // Keys that are not known

    it("is recognized by a coordinator that started before it was paired", async () => {
      const { db, pair, compile, paper } = await setup();
      // The next version is running already when the computer is paired.
      const next = await coordinator(await db.open());
      const ann = await pair("ann");
      await compile("ann", paper);
      expect(next.state.read().devices ?? []).toEqual([]);
      const { code, body } = await next.send(poll(), ann.key);
      expect(code).toBe(200);
      expect(body.job).toMatchObject({ engine: "pdflatex" });

      // It learns of a removal in the same way.
      const third = await coordinator(await db.open());
      await next.stop();
      await third.state.verify();
      const url = "/api/devices/remove";
      const response = await third.app.inject({
        url,
        method: "POST",
        headers: { origin, cookie: "krab=ann" },
        payload: { id: ann.id },
      });
      expect(response.statusCode).toBe(200);
      expect(await third.send(poll(), ann.key)).toEqual(revoked);
      // The computer keeps being told, also after a restart.
      await third.stop();
      const last = await coordinator(await db.open());
      expect(await last.send(poll(), ann.key)).toEqual(revoked);
    });

    it("looks an unknown key up once and not once for each stranger", async () => {
      clock();
      const { state, send, pair } = await setup();
      const ann = await pair("ann");
      const verify = vi.spyOn(state, "verify");
      const strangers = (n: number) =>
        Promise.all(
          Array.from({ length: n }, (_, i) => send(poll(), "stranger" + i)),
        );
      for (const reply of await strangers(50)) expect(reply).toEqual(unknown);
      await strangers(50);
      expect(verify).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(5000);
      await strangers(50);
      expect(verify).toHaveBeenCalledTimes(2);
      // A clock that is set back does not stop it.
      vi.setSystemTime(Date.now() - 3600_000);
      await strangers(1);
      expect(verify).toHaveBeenCalledTimes(3);
      // Neither a known key nor a revoked one needs the database.
      vi.advanceTimersByTime(60_000);
      expect((await send(poll(), ann.key)).code).toBe(200);
      await send({ op: "leave" }, ann.key);
      expect(await send(poll(), ann.key)).toEqual(revoked);
      expect(verify).toHaveBeenCalledTimes(3);
    });

    it("is not refused while the database cannot be asked", async () => {
      clock();
      const { state, send, pair } = await setup();
      const ann = await pair("ann");
      vi.spyOn(state, "verify").mockRejectedValueOnce(Error("Down"));
      const failed = { code: 503, body: { error: "Service unavailable" } };
      expect(await send(poll(), "new")).toEqual(failed);
      expect(await send(poll(), "new")).toEqual(failed);
      expect((await send(poll(), ann.key)).code).toBe(200);
      vi.advanceTimersByTime(5000);
      expect(await send(poll(), "new")).toEqual(unknown);
    });

    it("can be paired again after it was removed", async () => {
      const { pair, call, send, state, take, compile, paper } = await setup();
      const old = await pair("ann");
      await call("ann", "/api/devices/remove", { id: old.id });
      const next = await pair("ann");
      await compile("ann", paper);
      expect((await take(next.key))!.project).toBe(paper);
      expect(await send(poll(), old.key)).toEqual(revoked);
      expect(state.read().revoked).toEqual([
        { key: digest(old.key), at: expect.any(Number) },
      ]);
    });

    // Workers of a project, storage and archives

    it("does not change workers that were paired with a project", async () => {
      const { act, take, compile, send, paper, notes, view, state } =
        await setup();
      const pairing = { op: "pair", name: "old" } as const;
      const { key } = (await act("ben", paper, pairing)).body;
      expect(key).toMatch(/^[\w-]{43}$/);
      await compile("ann", notes);
      expect(await take(key)).toBeUndefined();
      await compile("ann", paper);
      const job = (await take(key))!;
      expect(job.project).toBe(paper);
      // Other computers may use the same code, so it cannot remove itself.
      expect((await send({ op: "leave" }, key)).code).toBe(400);
      expect((await send(job.finish, key)).code).toBe(200);
      const [worker] = (await view("ann", paper)).workers;
      expect(worker).toEqual({
        id: state.read().projects[0].workers[0].id,
        name: "old",
        status: "Available",
        engines: ["pdflatex"],
      });
      await act("ann", paper, { op: "unpair", id: worker.id });
      expect(await send(poll(), key)).toEqual(revoked);
    });

    it("keeps the log but not the PDF when storage is full", async () => {
      const objects = memory();
      const { pair, take, compile, send, paper, jobs, people, view } =
        await setup(objects);
      const ann = await pair("ann");
      await compile("ben", paper);
      const job = (await take(ann.key))!;
      const put = vi.spyOn(objects, "put");
      put.mockRejectedValueOnce(new QuotaError("Usage unknown.", 503));
      expect((await send(job.finish, ann.key)).code).toBe(503);
      expect(jobs(paper)[0].status).toBe("running");
      put.mockRejectedValueOnce(new QuotaError("Storage is full.", 507));
      expect((await send(job.finish, ann.key)).code).toBe(200);
      // It counts for whoever asked for the build.
      expect(put).toHaveBeenLastCalledWith(expect.any(Buffer), people.ben);
      expect((await send(job.beat, ann.key)).body).toEqual(done);
      expect(jobs(paper)[0]).toMatchObject({
        status: "failed",
        log: "ok\n\nThe PDF was not stored. Storage is full.",
      });
      expect((await view("ann", paper)).builds[0]).not.toHaveProperty("user");
    });

    it("fails a build whose files may not be read until a limit is reset", async () => {
      const objects = memory();
      const { pair, send, paper, jobs, state, people } = await setup(objects);
      const ann = await pair("ann");
      await state.write((s) => {
        const input = { path: "a.png", object: "a", sizeBytes: 1 };
        s.projects[0].jobs.push(
          enqueue(paper, 1, "pdflatex", [input], people.ben),
        );
      });
      const get = vi.spyOn(objects, "get");
      get.mockRejectedValueOnce(new QuotaError("Usage unknown.", 503));
      expect((await send(poll(), ann.key)).body).toEqual(none);
      expect(jobs(paper)[0]).toMatchObject({ status: "queued", attempts: 0 });
      get.mockRejectedValueOnce(new QuotaError("Reads are used up.", 507));
      expect((await send(poll(), ann.key)).body).toEqual(none);
      expect(get).toHaveBeenLastCalledWith("a", people.ben);
      expect(jobs(paper)[0]).toMatchObject({
        status: "failed",
        log: "Reads are used up.",
      });
    });

    it("survives a restart, but is left out of archives", async () => {
      const { pair, code, db, stop, compile, notes } = await setup();
      const ann = await pair("ann");
      const open = await code("ann");
      await compile("ann", notes);
      await stop();
      const later = await coordinator(await db.open());
      const claimed = { session: session(1) };
      const { body } = await later.send(poll(claimed), ann.key);
      expect(body.job).toMatchObject({ engine: "pdflatex" });
      const folder = mkdtempSync(tmpdir() + "/krab-");
      onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
      await backup(later.state, memory(), folder + "/archive");
      const text = readFileSync(folder + "/archive/workspace.json", "utf8");
      for (const secret of [ann.key, open]) {
        expect(JSON.stringify(later.state.read())).toContain(digest(secret));
        expect(text.includes(digest(secret))).toBe(false);
      }
      expect(/"(devices|codes)"/.test(text)).toBe(false);
    });
  });
});

it("remembers revoked keys for a year, the latest thousand", () => {
  const s = { people: [], projects: [], sessions: [] } as Workspace;
  const day = 86400_000;
  retire(s, [], day);
  expect(s).not.toHaveProperty("revoked");
  retire(s, ["old"], day);
  retire(s, ["a", "b"], 200 * day);
  expect(retired(s, "old") && retired(s, "b")).toBe(true);
  retire(s, ["c"], 366 * day + 1);
  expect(["old", "a", "b", "c"].map((key) => retired(s, key))).toEqual([
    false,
    true,
    true,
    true,
  ]);
  const many = Array.from({ length: 1500 }, (_, n) => "key" + n);
  retire(s, many, 367 * day);
  expect(s.revoked).toHaveLength(1000);
  expect([retired(s, "c"), retired(s, "key1499")]).toEqual([false, true]);
});

it("reads no large body from someone without a key", async () => {
  const first = await coordinator(await (await database("sqlite")).open());
  await first.app.listen({ host: "127.0.0.1", port: 0 });
  const { port } = first.app.server.address() as AddressInfo;
  for (const length of [
    "content-length: 20000000",
    "transfer-encoding: chunked",
    "content-length: 20000000\r\nauthorization: Bearer nobody",
  ]) {
    const socket = connect(port, "127.0.0.1");
    onTestFinished(() => void socket.destroy());
    socket.write(
      `POST /api/worker HTTP/1.1\r\nhost: krab\r\ncontent-type: application/json\r\n${length}\r\n\r\n`,
    );
    // Answered although the body never comes.
    const reply = await new Promise((resolve) =>
      socket.once("data", (data) => resolve(String(data).split("\r\n")[0])),
    );
    expect(reply).toBe("HTTP/1.1 401 Unauthorized");
  }
});
