// Invitations are decided by the person who gets them, and members can leave.
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { WebSocket } from "ws";
import { api } from "../apps/api/src/app";
import { createProject } from "../apps/api/src/documents";
import { login } from "../apps/api/src/identity";
import { logging } from "../apps/api/src/logging";
import { digest } from "../apps/api/src/queue";
import { retired } from "../apps/api/src/revocations";
import { sqlite, store } from "../apps/api/src/storage";
import type { Action, Role } from "../packages/core/src/model";
import {
  coordinator,
  database,
  gate,
  memory,
  none,
  origin,
  poll,
  server,
} from "./coordinator";

afterEach(() => vi.useRealTimers());
const refused = {
  code: 410,
  body: { error: "Invitation expired or revoked" },
};
const names = ["ann", "ben", "eve"] as const;
type Name = (typeof names)[number];

/** Ann owns Paper. Ben and Eve have accounts and nothing else. */
async function setup(kind: "sqlite" | "postgres", objects = memory()) {
  const db = await database(kind);
  const first = await coordinator(await db.open(), objects);
  const { app, state, send } = first;
  const people = {} as Record<Name, string>;
  await state.write((s) => {
    for (const name of names) {
      people[name] = login(s, name, name, true).id;
      s.sessions.at(-1)!.key = digest(name);
    }
    s.projects.push(createProject(people.ann, "Paper", "blank"));
  });
  const { id: paper, files } = state.read().projects[0];
  const call = async (who: string, url: string, payload?: object, on = app) => {
    const response = await on.inject({
      url,
      method: payload ? "POST" : "GET",
      headers: { origin, cookie: "krab=" + who },
      payload,
    });
    return { code: response.statusCode, body: response.json() };
  };
  const act = (who: string, action: Action) =>
    call(who, "/api/projects/" + paper, action);
  const invite = async (role: "Editor" | "Viewer" = "Editor") =>
    (await act("ann", { op: "invite", role })).body.key as string;
  const look = (who: string, key: string) =>
    call(who, "/api/invitation", { key });
  const accept = (who: string, key: string, on = app) =>
    call(who, "/api/accept", { key }, on);
  const project = () => state.read().projects.find((p) => p.id === paper)!;
  const roles = () =>
    Object.fromEntries(
      project().members.map((m) => [
        names.find((name) => people[name] === m.id),
        m.role,
      ]),
    ) as Partial<Record<Name, Role>>;
  const device = async (who: Name) => {
    const { code } = (await call(who, "/api/devices", {})).body;
    const response = await app.inject({
      url: "/api/worker",
      method: "POST",
      payload: { op: "pair", code, name: who + "-pc" },
    });
    return response.json().key as string;
  };
  const compile = (who: Name) =>
    act(who, { op: "compile", engine: "pdflatex" });
  const take = async (key: string) => {
    const { id, lease } = (await send(poll(), key)).body.job;
    return { id, lease };
  };
  let port = 0;
  /** Open the live connection. Resolves with its first message or its end. */
  const live = async (who: string) => {
    if (!port) {
      await app.listen({ host: "127.0.0.1", port: 0 });
      port = (app.server.address() as AddressInfo).port;
    }
    const socket = new WebSocket(
      `ws://127.0.0.1:${port}/api/live?project=${paper}&file=${files[0].id}`,
      { headers: { origin, cookie: "krab=" + who } },
    );
    onTestFinished(() => socket.terminate());
    const closed = new Promise<number>((resolve) =>
      socket.once("close", resolve),
    );
    const init = new Promise<string>((resolve) =>
      socket.once("message", (data) =>
        resolve(JSON.parse(String(data)).type as string),
      ),
    );
    return { closed, first: await Promise.race([init, closed]) };
  };
  /** Every way to the project is shut. */
  const shut = async (who: Name) => {
    const { body } = await call(who, "/api/session");
    expect(body.projects).toEqual([]);
    for (const url of [
      "/api/projects/" + paper,
      "/api/export/" + paper,
      ...project().jobs.map((j) => `/api/download/${paper}/pdf/${j.id}`),
    ])
      expect((await call(who, url)).code).toBe(404);
    expect((await compile(who)).code).toBe(404);
    expect((await live(who)).first).toBe(4003);
  };
  return {
    ...first,
    ...{ db, people, paper, call, act, invite, look, accept, project },
    ...{ roles, device, compile, take, live, shut },
  };
}

describe.each(["sqlite", "postgres"] as const)("on %s", (kind) => {
  describe.runIf(kind === "sqlite" || server)("an invitation", () => {
    it.each(["Editor", "Viewer"] as const)(
      "to be %s can be looked at and declined without any effect",
      async (role) => {
        const all = await setup(kind);
        const { invite, look, state, paper, send, device } = all;
        const { compile, shut, roles, accept } = all;
        // Ann's build is finished, so there is a PDF to protect.
        await compile("ann");
        const computer = await device("ben");
        const key = await invite(role);
        const before = state.read();
        for (let n = 0; n < 2; n++)
          expect(await look("ben", key)).toEqual({
            code: 200,
            body: {
              ...{ id: paper, name: "Paper", role },
              ...{ inviter: "ann", member: false },
            },
          });
        expect((await look("nobody", key)).code).toBe(401);
        expect((await accept("nobody", key)).code).toBe(401);
        expect(await look("ben", "x".repeat(43))).toEqual(refused);
        expect(state.read()).toBe(before);
        await shut("ben");
        expect((await send(poll(), computer)).body).toEqual(none);
        expect(roles()).toEqual({ ann: "Owner" });
        // Still usable by whoever it is for.
        expect((await accept("eve", key)).code).toBe(200);
        expect(roles()).toEqual({ ann: "Owner", eve: role });
      },
    );

    it("is accepted once, and repeating that is harmless", async () => {
      const { invite, look, accept, roles, paper, project } = await setup(kind);
      const key = await invite();
      const done = { code: 200, body: { id: paper } };
      expect(
        await Promise.all([accept("ben", key), accept("ben", key)]),
      ).toEqual([done, done]);
      expect(await accept("ben", key)).toEqual(done);
      expect((await look("ben", key)).body.member).toBe(true);
      expect(roles()).toEqual({ ann: "Owner", ben: "Editor" });
      expect(project().members).toHaveLength(2);
      expect(await look("eve", key)).toEqual(refused);
      expect(await accept("eve", key)).toEqual(refused);
    });

    it("goes to one of two people who accept it at once", async () => {
      const { invite, accept, project } = await setup(kind);
      const key = await invite();
      const replies = await Promise.all([
        accept("ben", key),
        accept("eve", key),
      ]);
      expect(replies.map((r) => r.code).sort()).toEqual([200, 410]);
      expect(project().members).toHaveLength(2);
    });

    it("goes to one person even at two coordinators", async () => {
      const { invite, accept, db } = await setup(kind);
      const key = await invite();
      const second = await coordinator(await db.open());
      const replies = await Promise.all([
        accept("ben", key),
        accept("eve", key, second.app),
      ]);
      expect(replies.filter((r) => r.code === 200)).toHaveLength(1);
      const { data } = await (await db.open()).load();
      expect(data.projects[0].members).toHaveLength(2);
    });

    it("does not change the role of someone who is in the project", async () => {
      const { invite, look, accept, roles, paper } = await setup(kind);
      await accept("ben", await invite("Editor"));
      const key = await invite("Viewer");
      for (const [who, role] of [
        ["ann", "Owner"],
        ["ben", "Editor"],
      ] as const)
        expect((await look(who, key)).body).toMatchObject({
          id: paper,
          role,
          member: true,
        });
      // Opening it did not use it up. Accepting it does.
      expect((await look("eve", key)).body.member).toBe(false);
      expect((await accept("ben", key)).code).toBe(200);
      expect(roles()).toEqual({ ann: "Owner", ben: "Editor" });
      expect(await accept("eve", key)).toEqual(refused);
    });

    it("ends after seven days or when it is revoked", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const { invite, look, accept, act, project, roles } = await setup(kind);
      const [old, revoked] = [await invite(), await invite()];
      const { id } = project().invitations[1];
      await act("ann", { op: "revoke", id });
      vi.advanceTimersByTime(7 * 86400000 - 1000);
      expect(await look("ben", revoked)).toEqual(refused);
      expect(await accept("ben", revoked)).toEqual(refused);
      // Sessions end after seven days too, so ask while this one lasts.
      expect((await look("ben", old)).code).toBe(200);
      vi.setSystemTime(project().invitations[0].expires - 1);
      expect((await look("ben", old)).code).toBe(200);
      expect(roles()).toEqual({ ann: "Owner" });
    });

    it("creates one account, which has not joined, and is kept for it", async () => {
      const { invite, look, accept, state, project, act, call, paper } =
        await setup(kind);
      const key = await invite();
      const enter = (name: string) =>
        state.write((s) => {
          const { id } = login(s, name, name, false, key);
          s.sessions.at(-1)!.key = digest(name);
          return id;
        });
      const zoe = await enter("zoe");
      expect(project().members).toHaveLength(1);
      expect((await call("zoe", "/api/projects/" + paper)).code).toBe(404);
      // The link cannot let in anybody else, but Zoe may sign in again.
      await expect(enter("max")).rejects.toMatchObject({ statusCode: 410 });
      expect(await enter("zoe")).toBe(zoe);
      expect(state.read().people).toHaveLength(4);
      expect(await look("ben", key)).toEqual(refused);
      expect(await accept("ben", key)).toEqual(refused);
      const { invitations } = (await call("ann", "/api/projects/" + paper))
        .body;
      expect(Object.keys(invitations[0]).sort()).toEqual([
        "expires",
        "id",
        "role",
      ]);
      expect((await accept("zoe", key)).code).toBe(200);
      expect(project().members.at(-1)).toEqual({ id: zoe, role: "Editor" });
      await act("ann", { op: "member", id: zoe, role: "Remove" });
      expect(await accept("zoe", key)).toEqual(refused);
    });

    // Leaving

    it("can be left with nothing kept, and not used again", async () => {
      const objects = memory();
      const all = await setup(kind, objects);
      const { invite, accept, look, act, send, state, project, people } = all;
      const { device, compile, take, live, shut, roles, call, paper } = all;
      const key = await invite();
      await accept("ben", key);
      const computer = await device("ben");
      const pairing = { op: "pair", name: "ben's server" } as const;
      const worker = (await act("ben", pairing)).body.key as string;
      const anns = (await act("ann", { ...pairing, name: "lab" })).body
        .key as string;
      for (const who of ["ann", "ann", "ben", "ben"] as const)
        await compile(who);
      // Three builds run: two on Ben's computers and one on Ann's.
      const mine = [await take(computer), await take(worker)];
      const other = await take(anns);
      const { first, closed } = await live("ben");
      expect(first).toBe("init");
      // One result is on its way into storage.
      const { arrived, pass, open } = gate();
      const put = objects.put;
      objects.put = async (bytes) => (await pass(), put(bytes));
      const finish = { op: "finish", log: "", pdf: "JVBERi0=" };
      const result = send({ ...finish, ...mine[0] }, computer);
      await arrived;

      expect((await act("ben", { op: "leave" })).code).toBe(200);
      expect(await closed).toBe(4003);
      open();
      expect((await result).code).toBe(409);
      expect(roles()).toEqual({ ann: "Owner" });
      await shut("ben");
      for (const { id } of mine)
        expect(project().jobs.find((j) => j.id === id)).toMatchObject({
          status: "queued",
          attempts: 0,
          refunds: [{ cause: "revoked" }],
        });
      // Their computer stays paired, for other projects. The project's key does
      // not work any more, and says why.
      expect(await send(poll(), computer)).toEqual({ code: 200, body: none });
      expect((await send(poll(), worker)).code).toBe(410);
      expect(retired(state.read(), digest(worker))).toBe(true);
      expect(retired(state.read(), digest(computer))).toBe(false);
      expect(project().workers.map((w) => w.name)).toEqual(["lab"]);
      // Nobody else is affected, and the builds Ben asked for remain.
      expect((await send({ op: "beat", ...other }, anns)).code).toBe(200);
      expect(
        project().jobs.map((j) => [j.user === people.ben, j.status]),
      ).toEqual([
        [false, "queued"],
        [false, "queued"],
        [true, "running"],
        [true, "queued"],
      ]);

      expect((await act("ben", { op: "leave" })).code).toBe(404);
      expect(await look("ben", key)).toEqual(refused);
      expect(await accept("ben", key)).toEqual(refused);
      // Only a new invitation leads back.
      expect((await accept("ben", await invite("Viewer"))).code).toBe(200);
      expect(roles()).toEqual({ ann: "Owner", ben: "Viewer" });
      expect((await send(poll(), computer)).body).toEqual(none);
      expect((await call("ben", "/api/projects/" + paper)).code).toBe(200);
    });

    it("cannot be used again after a coordinator that does not know of it removed the person", async () => {
      const { invite, look, accept, state, people } = await setup(kind);
      const key = await invite();
      await accept("ben", key);
      await state.write((s) => {
        const [p] = s.projects;
        p.members = p.members.filter((m) => m.id !== people.ben);
      });
      expect(await look("ben", key)).toEqual(refused);
      expect(await accept("ben", key)).toEqual(refused);
    });

    it("lets a viewer leave but never the owner", async () => {
      const { invite, accept, act, roles, people } = await setup(kind);
      await accept("ben", await invite("Viewer"));
      await accept("eve", await invite("Editor"));
      expect(await act("ann", { op: "leave" })).toEqual({
        code: 403,
        body: { error: "The owner cannot leave a project. Delete it instead." },
      });
      for (const role of ["Remove", "Viewer"] as const) {
        const action = { op: "member", id: people.ann, role } as const;
        expect((await act("ann", action)).code).toBe(400);
        expect((await act("eve", action)).code).toBe(403);
      }
      // Nobody can make another person leave.
      const forged = { op: "leave", id: people.eve } as unknown as Action;
      expect((await act("ben", forged)).code).toBe(200);
      expect(roles()).toEqual({ ann: "Owner", eve: "Editor" });
    });

    it.each(["Viewer", "Remove", "unpair", "delete"] as const)(
      "retires the keys of a project, not of computers: %s",
      async (how) => {
        const { invite, accept, act, state, device, people, project, send } =
          await setup(kind);
        await accept("ben", await invite());
        const computer = await device("ben");
        const worker = (await act("ben", { op: "pair", name: "old" })).body.key;
        const { id } = project().workers[0];
        const action: Action =
          how === "delete"
            ? { op: "delete" }
            : how === "unpair"
              ? { op: "unpair", id }
              : { op: "member", id: people.ben, role: how };
        expect((await act("ann", action)).code).toBe(200);
        expect(retired(state.read(), digest(worker))).toBe(true);
        expect(retired(state.read(), digest(computer))).toBe(false);
        expect((await send(poll(), worker)).code).toBe(410);
        expect((await send(poll(), computer)).code).toBe(200);
      },
    );
  });
});

it("does not log the key of an invitation", async () => {
  const db = await store(sqlite());
  let log = "";
  const write = (line: string) => void (log += line);
  const app = await api(db, memory(), {
    origin,
    logger: logging("trace", { write }),
  });
  onTestFinished(() => app.close());
  await db.write((s) => (login(s, "ann", "ann", true), undefined));
  await db.write((s) => void (s.sessions[0].key = digest("ann")));
  const key = "k".repeat(43);
  for (const url of ["/api/invitation", "/api/accept"])
    await app.inject({
      url,
      method: "POST",
      headers: { origin, cookie: "krab=ann" },
      payload: { key },
    });
  expect(log).toContain("/api/invitation");
  expect(log).not.toContain(key);
});
