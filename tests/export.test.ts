// Project exports with metered storage: what they read, what they contain, and
// what is left of them when something goes wrong.
import { fork } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readlinkSync } from "node:fs";
import { request } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import cookie from "@fastify/cookie";
import Fastify from "fastify";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { api } from "../apps/api/src/app";
import { createProject, type RecordProject } from "../apps/api/src/documents";
import { exportAPI } from "../apps/api/src/export";
import { login } from "../apps/api/src/identity";
import type { Limits } from "../apps/api/src/ledger";
import { metered } from "../apps/api/src/quota";
import { digest } from "../apps/api/src/queue";
import { client } from "../apps/api/src/r2";
import { postgresStore, store } from "../apps/api/src/storage";
import { gate, origin, server } from "./coordinator";
import { books, plenty } from "./ledgers";
import { r2Server, type Fault } from "./r2-server";

const PREFIX = "krab-export-";
/** Temporary files of exports, by name or still open in this process. */
function leftovers() {
  const named = readdirSync(tmpdir()).filter((name) => name.startsWith(PREFIX));
  if (process.platform !== "linux") return named;
  const open = readdirSync("/proc/self/fd").flatMap((fd) => {
    try {
      return readlinkSync("/proc/self/fd/" + fd);
    } catch {
      return [];
    }
  });
  return [...named, ...open.filter((path) => path.includes(PREFIX))];
}
/** The server cleans up just after its client has seen the end. */
const clean = () =>
  expect.poll(leftovers, { timeout: 5000, interval: 10 }).toEqual([]);
afterEach(clean);

const file = (bytes: number) => randomBytes(bytes);
type Entry = RecordProject["files"][number];
type Content = Buffer | string | null | { bytes: Buffer; sizeBytes?: number };
/** What an export was before it used a file: one string in memory. */
const expected = (p: RecordProject, bytes: Map<string, { bytes: Buffer }>) =>
  JSON.stringify({
    name: p.name,
    revision: p.revision,
    files: p.files.map((f) => ({
      path: f.path,
      kind: f.kind,
      text: f.text,
      data: f.object
        ? bytes.get(f.object)!.bytes.toString("base64")
        : undefined,
    })),
  });

type Settings = { limits?: Partial<Limits>; exports?: object };
/** The API over HTTP, with the people "ada", "bo" and "eve". */
async function site({ limits = {}, exports }: Settings = {}) {
  const book = await books({ limits: { ...plenty, ...limits } });
  const r2 = await r2Server();
  onTestFinished(r2.close);
  const log = { error: () => {} };
  const db = await store(postgresStore(book.url));
  const objects = metered(client(r2), book.open(), log);
  const app = exports
    ? Fastify()
    : await api(db, objects, { origin, founders: [] });
  if (exports) {
    await app.register(cookie);
    exportAPI(app, db, objects, exports);
    // Never answers, and has no limit of its own.
    app.get("/silent", (_req, res) => void res.hijack());
    app.addHook("onClose", () => db.close());
  }
  onTestFinished(() => app.close());
  const ids: Record<string, string> = {};
  await db.write((s) => {
    for (const name of ["ada", "bo", "eve"]) {
      ids[name] = login(s, name, name, true).id;
      s.sessions.at(-1)!.key = digest(name);
    }
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const headers = (who: string) => ({ cookie: "krab=" + who, origin });
  /** A project of these people. Null is a folder, bytes are in the bucket. */
  async function project(
    contents: Record<string, Content>,
    people = ["ada", "bo"],
  ) {
    const files = Object.entries(contents).map(([path, content]): Entry => {
      const id = crypto.randomUUID();
      if (content === null) return { id, path, kind: "folder" };
      if (typeof content === "string")
        return { id, path, kind: "source", text: content };
      const { bytes, sizeBytes } = Buffer.isBuffer(content)
        ? { bytes: content, sizeBytes: content.length }
        : content;
      const object = digest(bytes);
      r2.objects.set(object, { bytes, modified: new Date() });
      return { id, path, kind: "asset", object, sizeBytes };
    });
    return db.write((s) => {
      const p = createProject(ids[people[0]], "Paper", "blank");
      for (const name of people.slice(1))
        p.members.push({ id: ids[name], role: "Viewer" });
      p.files.push(...files);
      s.projects.push(p);
      return p.id;
    });
  }
  const find = (id: string) => db.read().projects.find((p) => p.id === id)!;
  const get = async (who: string, id: string, method = "GET") => {
    const response = await fetch(url + "/api/export/" + id, {
      method,
      headers: headers(who),
    });
    return {
      status: response.status,
      headers: response.headers,
      text: await response.text(),
    };
  };
  return {
    ...{ clock: book.clock, database: book.url, r2, db, ids, url, headers },
    ...{ project, find, get },
    act: async (who: string, id: string, body: object) =>
      fetch(url + "/api/projects/" + id, {
        method: "POST",
        headers: { ...headers(who), "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    /** Class B operations in the database, in total and of one person. */
    async reads(who: string) {
      const rows = await book.rows("r2_person_month");
      const total = (await book.month())?.class_b ?? 0;
      expect(total).toBe(r2.billed().classB);
      return [total, rows.find((r) => r.person === ids[who])?.class_b ?? 0];
    },
    /** Asks for an export and leaves when told to. */
    leaving(who: string, id: string, onData = () => {}) {
      const req = request(url + "/api/export/" + id, { headers: headers(who) });
      const ended = new Promise<void>((resolve) => {
        req.once("error", () => {}).once("close", resolve);
      });
      req.once("response", (res) => {
        res.on("error", () => {});
        res.once("data", () => {
          res.pause();
          onData();
        });
      });
      req.end();
      return { ended, leave: () => void req.destroy() };
    },
  };
}
const many = (count: number, content: (n: number) => Content) =>
  Object.fromEntries(
    Array.from({ length: count }, (_, n) => [`f${n}.png`, content(n)]),
  );

describe.skipIf(!server)("A project export", () => {
  it("reads an object once, however many paths refer to it", async () => {
    const { project, find, get, r2, reads } = await site();
    const bytes = file(50);
    const id = await project(many(190, () => bytes));
    const { status, text, headers } = await get("bo", id);
    expect(status).toBe(200);
    expect(r2.counts.get.requests).toBe(1);
    expect(await reads("bo")).toEqual([1, 1]);
    expect(text).toBe(expected(find(id), r2.objects));
    expect(headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(headers.get("content-disposition")).toBe(
      'attachment; filename="krab-project.json"',
    );
    expect(headers.get("content-length")).toBe(String(Buffer.byteLength(text)));
    // Nothing is kept for the next one.
    expect((await get("ada", id)).text).toBe(text);
    expect(await reads("ada")).toEqual([2, 1]);
  });

  it("is the same document as before, byte for byte", async () => {
    const { project, find, get, r2, db } = await site();
    const [once, twice, large] = [file(100), file(101), file(700_000)];
    const id = await project({
      "first.png": twice,
      figures: null,
      "figures/a.png": once,
      "empty.tex": "",
      "quotes.tex": 'a "b" \\c{}\n\t</script> \u2028 é 漢字 🦀',
      "figures/b.png": twice,
      // From before sizes were stored.
      "old.png": { bytes: large },
      "none.png": Buffer.alloc(0),
      "last.tex": "x".repeat(300_000),
    });
    await db.write((s) => void (s.projects[0].name = 'The "crab" 🦀 \\'));
    const { status, text } = await get("ada", id);
    expect(status).toBe(200);
    expect(text).toBe(expected(find(id), r2.objects));
    const { files } = JSON.parse(text);
    expect(files.map((f: Entry) => f.path)).toEqual(
      find(id).files.map((f) => f.path),
    );
    expect(r2.counts.get.requests).toBe(4);
  });

  it("shares equal uploads within one export, not between people", async () => {
    const { act, get, r2, reads, url, headers } = await site();
    const bytes = file(1000);
    const own = async (who: string) => {
      const response = await fetch(url + "/api/projects", {
        method: "POST",
        headers: { ...headers(who), "content-type": "application/json" },
        body: JSON.stringify({ name: who, template: "blank" }),
      });
      const { id } = await response.json();
      for (const path of ["a.png", "b.png"]) {
        const data = bytes.toString("base64");
        const upload = { op: "create", kind: "asset", path, data };
        expect((await act(who, id, upload)).status).toBe(200);
      }
      return id as string;
    };
    const [ada, eve] = [await own("ada"), await own("eve")];
    expect(r2.objects.size).toBe(1);
    for (const [who, id] of [
      ["ada", ada],
      ["eve", eve],
    ]) {
      const { files } = JSON.parse((await get(who, id)).text);
      expect(files.slice(-2).map((f: { data: string }) => f.data)).toEqual(
        Array(2).fill(bytes.toString("base64")),
      );
    }
    // That Ada has read it gives nothing to Eve, and costs her nothing.
    expect(await reads("ada")).toEqual([2, 1]);
    expect(await reads("eve")).toEqual([2, 1]);
    expect((await get("eve", ada)).status).toBe(404);
    expect((await get("ada", eve)).status).toBe(404);
    expect(await reads("eve")).toEqual([2, 1]);
  });

  it("reads nothing for people without access", async () => {
    const { project, get, r2 } = await site();
    const id = await project({ "a.png": file(10) });
    const refused = async (who: string, id: string, status: number) => {
      const answer = await get(who, id);
      expect(answer.status).toBe(status);
      expect(answer.headers.get("content-disposition")).toBeNull();
      expect(Object.keys(JSON.parse(answer.text))).toEqual(["error"]);
    };
    await refused("eve", id, 404);
    await refused("ada", crypto.randomUUID(), 404);
    await refused("nobody", id, 401);
    // Headers alone are not worth the allowance.
    expect((await get("ada", id, "HEAD")).status).toBe(404);
    expect(r2.log).toHaveLength(0);
  });

  it.each([
    ["was removed", 404, "Project unavailable"],
    ["signed out", 401, "Sign in required"],
    ["lost the project", 404, "Project unavailable"],
  ])(
    "gives nothing to someone who %s meanwhile",
    async (how, status, error) => {
      const { project, get, r2, act, ids, url, headers } = await site();
      const id = await project(many(20, () => file(100)));
      const { arrived, open, pass } = gate();
      r2.fault("get", { wait: pass }, { times: 20 });
      const answer = get("bo", id);
      await arrived;
      const done =
        how === "was removed"
          ? act("ada", id, { op: "member", id: ids.bo, role: "Remove" })
          : how === "signed out"
            ? fetch(url + "/api/logout", {
                method: "POST",
                headers: headers("bo"),
              })
            : act("ada", id, { op: "delete" });
      expect((await done).status).toBe(200);
      open();
      const { text, ...rest } = await answer;
      expect(rest.status).toBe(status);
      expect(JSON.parse(text)).toEqual({ error });
      // Only what was under way is still read.
      expect(r2.counts.get.requests).toBeLessThanOrEqual(8);
    },
  );

  it("is refused if access ends during the last read", async () => {
    const { project, get, r2, act, ids } = await site();
    const id = await project({ "a.png": file(100) });
    const { arrived, open, pass } = gate();
    r2.fault("get", { wait: pass });
    const answer = get("bo", id);
    await arrived;
    await act("ada", id, { op: "member", id: ids.bo, role: "Remove" });
    open();
    expect((await answer).status).toBe(404);
  });

  const unreadable = /^Unable to read deep\/b\.png\. Try the export again/;
  const failures: [string, Fault | "gone" | "damaged", number, RegExp][] = [
    ["is gone", "gone", 409, /^deep\/b\.png is missing from file storage/],
    ["is damaged", "damaged", 409, /^deep\/b\.png is damaged in file storage/],
    ["fails with status 500", { status: 500 }, 503, unreadable],
    ["is refused with 403", { status: 403 }, 503, unreadable],
    ["loses the connection", { reset: true }, 503, unreadable],
    ["is cut off", { cut: true }, 503, unreadable],
  ];
  it.each(failures)(
    "names the file when an object %s",
    async (_, fault, status, message) => {
      const { project, get, r2, reads, find } = await site();
      const bad = file(5000);
      const id = await project({
        "a.png": file(100),
        deep: null,
        "deep/b.png": bad,
        "c.png": bad,
        "d.png": file(100),
      });
      const key = digest(bad);
      if (fault === "gone") r2.objects.delete(key);
      else if (fault === "damaged") {
        const bytes = Buffer.from(bad);
        bytes[4000]++;
        r2.objects.set(key, { bytes, modified: new Date() });
      } else r2.fault("get", fault, { key });
      const failed = await get("ada", id);
      expect(failed.status).toBe(status);
      const { error, ...rest } = JSON.parse(failed.text);
      expect(rest).toEqual({});
      expect(error).toMatch(message);
      expect(error).not.toContain(key);
      expect(failed.headers.get("content-disposition")).toBeNull();
      // The database agrees with the bill.
      await reads("ada");
      // It works again as soon as the object does.
      r2.objects.set(key, { bytes: bad, modified: new Date() });
      const { text } = await get("ada", id);
      expect(text).toBe(expected(find(id), r2.objects));
    },
  );

  it("stops at the limit of reads, and says so", async () => {
    const { project, get, r2, reads } = await site({
      limits: { classB: { warning: 2, hard: 3 } },
    });
    const id = await project(many(30, () => file(10)));
    const { status, text } = await get("ada", id);
    expect(status).toBe(507);
    expect(JSON.parse(text).error).toMatch(/opened until next month/);
    expect(r2.counts.get.requests).toBeLessThanOrEqual(3);
    await reads("ada");
  });

  it("contains the project of one moment", async () => {
    const { project, get, r2, find, act } = await site();
    const id = await project({ "a.png": file(100), "b.png": file(100) });
    const before = expected(find(id), r2.objects);
    const { arrived, open, pass } = gate();
    r2.fault("get", { wait: pass }, { times: 2 });
    const answer = get("ada", id);
    await arrived;
    for (const body of [
      { op: "create", kind: "source", path: "new.tex", data: "New" },
      { op: "remove", id: find(id).files.at(-1)!.id },
      { op: "rename", name: "Renamed" },
    ])
      expect((await act("ada", id, body)).status).toBe(200);
    open();
    expect((await answer).text).toBe(before);
    const after = expected(find(id), r2.objects);
    expect(after).not.toBe(before);
    expect((await get("ada", id)).text).toBe(after);
  });

  it("stops reading when the client leaves", async () => {
    const { project, leaving, r2, reads, get } = await site();
    const id = await project(many(40, () => file(1000)));
    const { arrived, open, pass } = gate();
    r2.fault("get", { wait: pass }, { times: 40 });
    const { ended, leave } = leaving("ada", id);
    await arrived;
    leave();
    await ended;
    // Another connection, so the server has noticed by then.
    expect((await get("eve", id)).status).toBe(404);
    open();
    await clean();
    expect(r2.counts.get.requests).toBeLessThanOrEqual(8);
    await reads("ada");
  });

  it("frees its file when the client leaves during the download", async () => {
    const { project, leaving, get } = await site();
    const bytes = file(1_000_000);
    const id = await project(many(40, () => bytes));
    let seen = () => {};
    const sending = new Promise<void>((resolve) => (seen = resolve));
    const { ended, leave } = leaving("ada", id, () => seen());
    await sending;
    if (process.platform === "linux")
      await expect.poll(leftovers).toHaveLength(1);
    leave();
    await ended;
    await clean();
    expect((await get("ada", id)).status).toBe(200);
  });

  it("gives up on a client that takes nothing", async () => {
    const { project, leaving, get } = await site({
      exports: { stall: 200, runningEach: 1 },
    });
    const bytes = file(1_000_000);
    const id = await project(many(40, () => bytes));
    let seen = () => {};
    const sending = new Promise<void>((resolve) => (seen = resolve));
    const { ended, leave } = leaving("ada", id, () => seen());
    await sending;
    // It keeps its connection, but the server does not.
    await clean();
    expect((await get("ada", id)).status).toBe(200);
    leave();
    await ended;
  });

  it("does not wait forever for an earlier answer on the connection", async () => {
    const { project, get, url } = await site({
      exports: { stall: 300, runningEach: 1 },
    });
    const bytes = file(1_000_000);
    const id = await project(many(40, () => bytes));
    const { port } = new URL(url);
    const socket = connect(Number(port), "127.0.0.1");
    onTestFinished(() => void socket.destroy());
    socket.on("error", () => {}).resume();
    const head = "HTTP/1.1\r\nhost: krab\r\ncookie: krab=ada\r\n\r\n";
    socket.write(`GET /silent ${head}GET /api/export/${id} ${head}`);
    if (process.platform === "linux")
      await expect.poll(leftovers).toHaveLength(1);
    await clean();
    expect((await get("ada", id)).status).toBe(200);
  });

  it("limits exports at a time, for each person and in total", async () => {
    const { project, get, r2 } = await site({
      exports: { running: 3, runningEach: 2 },
    });
    const id = await project({ "a.png": file(100) }, ["ada", "bo", "eve"]);
    const { open, pass } = gate();
    r2.fault("get", { wait: pass }, { times: 3 });
    const running = [get("ada", id), get("ada", id)];
    await expect.poll(() => r2.counts.get.requests).toBe(2);
    expect((await get("ada", id)).status).toBe(429);
    running.push(get("bo", id));
    await expect.poll(() => r2.counts.get.requests).toBe(3);
    expect((await get("eve", id)).status).toBe(503);
    expect(r2.counts.get.requests).toBe(3);
    open();
    for (const { status } of await Promise.all(running))
      expect(status).toBe(200);
    await clean();
    for (const who of ["ada", "bo", "eve"])
      expect((await get(who, id)).status).toBe(200);
  });

  it("reads few objects at a time for all exports together", async () => {
    const { project, get, r2, find } = await site();
    const ids = await Promise.all(
      Array.from({ length: 6 }, () => project(many(8, () => file(20_000)))),
    );
    const turns: (() => void)[] = [];
    let most = 0;
    r2.fault(
      "get",
      {
        // Answers only once no other read can come.
        wait: () =>
          new Promise<void>((resolve) => {
            most = Math.max(most, turns.push(resolve));
            if (turns.length === 1)
              setTimeout(() => turns.splice(0).forEach((go) => go()), 15);
          }),
      },
      { times: 48 },
    );
    const answers = await Promise.all(
      ids.map((id, n) => get(["ada", "bo", "ada", "bo", "ada", "bo"][n], id)),
    );
    const refused = answers.filter((a) => a.status !== 200);
    // Each person may run two.
    expect(refused.map((a) => a.status)).toEqual([429, 429]);
    expect(most).toBeLessThanOrEqual(8);
    expect(r2.counts.get.requests).toBe(32);
    answers.forEach(({ status, text }, n) => {
      if (status === 200) expect(text).toBe(expected(find(ids[n]), r2.objects));
    });
  });

  it("refuses a project above the size limit", async () => {
    const { project, get, r2, find } = await site({
      exports: { bytes: 100_000 },
    });
    const bytes = file(30_000);
    const known = await project(many(3, () => bytes));
    expect((await get("ada", known)).status).toBe(413);
    // Refused before the allowance was used.
    expect(r2.log).toHaveLength(0);
    const unknown = await project(many(3, () => ({ bytes })));
    expect((await get("ada", unknown)).status).toBe(413);
    expect(r2.counts.get.requests).toBe(1);
    const text = await project({ "a.tex": "é".repeat(50_000) });
    expect((await get("ada", text)).status).toBe(413);
    const fits = await project(many(2, () => bytes));
    expect((await get("ada", fits)).text).toBe(
      expected(find(fits), r2.objects),
    );
  });

  it("goes on after the disk has failed", async () => {
    const { project, get, r2 } = await site();
    const id = await project({ "a.png": file(100) });
    const before = process.env.TMPDIR;
    process.env.TMPDIR = tmpdir() + "/krab-not-there";
    try {
      for (let n = 0; n < 3; n++)
        expect(await get("ada", id)).toMatchObject({
          status: 500,
          text: '{"error":"Service unavailable"}',
        });
    } finally {
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
    }
    expect(r2.log).toHaveLength(0);
    expect((await get("ada", id)).status).toBe(200);
  });

  it("needs little memory for large projects, and leaves nothing if it is killed", async () => {
    const { project, find, r2, clock, database } = await site();
    const MiB = 2 ** 20;
    const large = Array.from({ length: 30 }, () => file(5 * MiB));
    const id = await project(many(60, (n) => large[n % 30]));
    // The site has a coordinator already. This one only reads.
    const options = JSON.stringify({ ...r2, database, now: clock.now });
    const child = fork("tests/export-serve.ts", [options], {
      execArgv: ["--import", "tsx", "--no-warnings"],
    });
    onTestFinished(() => void child.kill("SIGKILL"));
    const told = () =>
      new Promise<{ port: number; peak: number }>((resolve, reject) => {
        child.once("message", (value) => resolve(value as never));
        child.once("exit", () => reject(Error("The coordinator ended")));
      });
    const { port } = await told();
    const peak = async () => {
      child.send("peak");
      return (await told()).peak;
    };
    const receive = async (who: string) => {
      const url = `http://127.0.0.1:${port}/api/export/${id}`;
      const response = await fetch(url, { headers: { cookie: "krab=" + who } });
      expect(response.status).toBe(200);
      const hash = createHash("sha256");
      let bytes = 0;
      for await (const chunk of Readable.fromWeb(response.body as never)) {
        hash.update(chunk);
        bytes += chunk.length;
      }
      return { bytes, hash: hash.digest("hex") };
    };
    const before = await peak();
    const start = Date.now();
    const answers = await Promise.all(["ada", "ada", "bo"].map(receive));
    const grown = (await peak()) - before;
    if (process.env.KRAB_TEST_REPORT)
      console.log({
        seconds: (Date.now() - start) / 1000,
        reads: r2.counts.get.requests,
        MiB: Math.round(answers[0].bytes / MiB),
        grown: Math.round(grown / MiB),
      });
    const text = expected(find(id), r2.objects);
    const right = { bytes: text.length, hash: digest(text) };
    expect(answers).toEqual([right, right, right]);
    expect(right.bytes).toBeGreaterThan(400 * MiB);
    expect(r2.counts.get.requests).toBe(90);
    // Less than one of the three. Before, one alone took 1900 MiB.
    expect(grown).toBeLessThan(300 * MiB);
    // A file without a name goes with its process.
    const { arrived, open, pass } = gate();
    r2.fault("get", { wait: pass }, { times: 30 });
    const lost = receive("ada").catch(() => "lost");
    await arrived;
    child.kill("SIGKILL");
    expect(await lost).toBe("lost");
    open();
  }, 60_000);
});
