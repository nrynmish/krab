// Uploads, exports, builds and strangers at the same time, through the complete
// API over HTTP, with PostgreSQL behind a slow line and a server that speaks S3.
// What each of these does alone is tested in contention, export and bodies.
import { randomBytes } from "node:crypto";
import { readdirSync, readlinkSync } from "node:fs";
import { connect, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { api } from "../apps/api/src/app";
import { recover } from "../apps/api/src/cleanup";
import { createProject } from "../apps/api/src/documents";
import { login } from "../apps/api/src/identity";
import type { Limits } from "../apps/api/src/ledger";
import { metered } from "../apps/api/src/quota";
import { digest, enqueue } from "../apps/api/src/queue";
import { client } from "../apps/api/src/r2";
import { retire } from "../apps/api/src/revocations";
import { postgresStore, store } from "../apps/api/src/storage";
import { origin, poll, server } from "./coordinator";
import { books, MINUTE, plenty } from "./ledgers";
import { r2Server } from "./r2-server";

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
afterEach(() =>
  expect.poll(leftovers, { timeout: 5000, interval: 10 }).toEqual([]),
);

const times = <T>(count: number, run: (n: number) => T) =>
  Array.from({ length: count }, (_, n) => run(n));
/** Milliseconds in each direction, so 20 for each round trip. */
const FAR = 10;
/** Far above what was measured, and below the first timeout of the database. */
const BRIEF = 4000;

/** A site with these people. Everyone's session is their name. */
async function site(
  people: string[],
  limits: Partial<Limits> = {},
  /** Milliseconds until the database is given up. */
  patience?: number,
) {
  const book = await books({ limits: { ...plenty, ...limits } });
  const line = await book.link(FAR);
  const r2 = await r2Server();
  onTestFinished(r2.close);
  const bucket = client(r2),
    errors: object[] = [];
  const log = { error: (details: object) => void errors.push(details) };
  const db = await store(postgresStore(line.url, patience));
  const app = await api(
    db,
    metered(bucket, book.open(line.url, patience), log),
    { origin, models: ["model"] },
    // An answer that never ends.
    async () => new Response(new ReadableStream({ start() {} })),
  );
  onTestFinished(() => app.close());
  /** Each person's own project, which has a computer with the same key. */
  const projects = await db.write((s) =>
    Object.fromEntries(
      people.map((name) => {
        const { id } = login(s, name, name, true);
        s.sessions.at(-1)!.key = digest(name);
        const p = createProject(id, name, "blank");
        p.workers.push({
          id: crypto.randomUUID(),
          name: "Laptop",
          user: id,
          key: digest(name),
        });
        s.projects.push(p);
        return [name, p.id];
      }),
    ),
  );
  await app.listen({ host: "127.0.0.1", port: 0 });
  const { port } = app.server.address() as AddressInfo;
  const url = "http://127.0.0.1:" + port;
  const headers = (who: string) => ({ cookie: "krab=" + who, origin });
  const post = (path: string, body: object, extra: Record<string, string>) =>
    fetch(url + path, {
      method: "POST",
      headers: { "content-type": "application/json", ...extra },
      body: JSON.stringify(body),
    });
  const find = (who: string) =>
    db.read().projects.find((p) => p.id === projects[who])!;
  /** The books agree with the bill and with the bucket, object by object. */
  async function audit() {
    await book.consistent();
    const { class_a = 0, class_b = 0 } = (await book.month()) ?? {};
    expect({ classA: class_a, classB: class_b }).toEqual(r2.billed());
    const rows = await book.rows("r2_object");
    expect(new Map(rows.map((o) => [o.key, o.bytes]))).toEqual(
      new Map([...r2.objects].map(([key, o]) => [key, o.bytes.length])),
    );
    const state = await book.state();
    expect(state.stored_bytes).toBe(r2.size());
    return state;
  }
  return {
    ...{ book, line, r2, bucket, db, errors, port, find, audit },
    upload: (who: string, path: string, bytes: Buffer) =>
      post(
        "/api/projects/" + projects[who],
        {
          op: "create",
          kind: "asset",
          path,
          data: bytes.toString("base64"),
        },
        headers(who),
      ),
    exported: (who: string) =>
      fetch(url + "/api/export/" + projects[who], { headers: headers(who) }),
    download(who: string, path: string) {
      const { id } = find(who).files.find((f) => f.path === path)!;
      const address = `/api/download/${projects[who]}/asset/${id}`;
      return fetch(url + address, { headers: headers(who) });
    },
    async work(key: string, body: object) {
      const response = await post("/api/worker", body, {
        authorization: "Bearer " + key,
      });
      return { status: response.status, body: await response.json() };
    },
  };
}
/** Announce 20 MB, send some of it and then nothing, and read the answer. */
function stranger(port: number, path: string, chunked: boolean) {
  return new Promise<number>((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    const piece = "x".repeat(100_000);
    let text = "";
    socket.on("error", () => {});
    socket.on("data", (data) => {
      text += data;
      if (text.includes("\r\n\r\n")) socket.destroy();
    });
    socket.on("close", () =>
      text ? resolve(Number(text.split(" ")[1])) : reject(Error("No answer")),
    );
    const size = chunked
      ? "transfer-encoding: chunked"
      : "content-length: 20000000";
    socket.write(
      `POST ${path} HTTP/1.1\r\nhost: krab\r\norigin: ${origin}\r\n` +
        `authorization: Bearer nobody\r\ncookie: krab=nobody\r\n` +
        `content-type: application/json\r\n${size}\r\n\r\n` +
        (chunked ? piece.length.toString(16) + "\r\n" : "") +
        piece,
    );
  });
}

describe.skipIf(!server)("All at once", { timeout: 30000 }, () => {
  it("nobody is kept from their work by the uploads of others or by strangers", async () => {
    const authors = ["ada", "bo", "cy", "di"];
    const { upload, download, exported, find, port, r2, ...rest } = await site([
      ...authors,
      "reader",
    ]);
    const known = times(3, (n) => randomBytes(20_000 + n));
    for (const [n, bytes] of known.entries())
      expect((await upload("reader", `k${n}.png`, bytes)).status).toBe(200);
    // Two of each person are so large that they take turns. Everyone has one
    // file that the others have as well.
    const shared = randomBytes(5000);
    const files = authors.flatMap((who) =>
      times(20, (n) => ({
        who,
        path: `f${n}.png`,
        bytes: n ? randomBytes(n < 3 ? 900_000 : 3000) : shared,
      })),
    );
    let running = true;
    const uploads = Promise.all(
      files.map(({ who, path, bytes }) => upload(who, path, bytes)),
    ).finally(() => (running = false));

    const waits: number[] = [];
    let exports = 0;
    const timed = async (run: () => Promise<Response>) => {
      const start = performance.now();
      const response = await run();
      const bytes = Buffer.from(await response.arrayBuffer());
      waits.push(performance.now() - start);
      expect(response.status, String(bytes.subarray(0, 200))).toBe(200);
      return bytes;
    };
    async function read() {
      do {
        const n = waits.length % 3;
        const bytes = await timed(() => download("reader", `k${n}.png`));
        expect(bytes.equals(known[n])).toBe(true);
      } while (running);
    }
    async function save() {
      do {
        const text = await timed(() => exported("reader"));
        exports++;
        const data = JSON.parse(String(text)).files.flatMap(
          (f: { data?: string }) => f.data ?? [],
        );
        expect(data).toEqual(known.map((bytes) => bytes.toString("base64")));
      } while (running);
    }
    const answers: number[] = [];
    async function intrude(path: string, chunked: boolean) {
      do answers.push(await stranger(port, path, chunked));
      while (running);
    }
    const project = "/api/projects/" + find("reader").id;
    const [responses] = await Promise.all([
      uploads,
      read(),
      read(),
      save(),
      ...["/api/worker", project].flatMap((path) =>
        [true, false].map((chunked) => intrude(path, chunked)),
      ),
    ]);
    for (const response of responses)
      expect(response.status, await response.text()).toBe(200);
    expect(Math.max(...waits)).toBeLessThan(BRIEF);
    expect(exports).toBeGreaterThan(0);
    expect(new Set(answers)).toEqual(new Set([401]));
    // Everything has arrived where it belongs.
    for (const { who, path, bytes } of files)
      expect(find(who).files.find((f) => f.path === path)?.object).toBe(
        digest(bytes),
      );
    expect(rest.errors).toEqual([]);
    expect(r2.counts.put.requests).toBe(3 + files.length);
    expect(await rest.audit()).toMatchObject({ reserved_bytes: 0 });
  });

  it("uploads and results stop at the limit, but reads and builds go on", async () => {
    // 40 files of 1000 bytes fit, and a rest that is too small for another.
    const limits = { storage: { warning: 20_000, hard: 40_500 } };
    const { upload, exported, work, db, find, r2, audit } = await site(
      ["ada", "bo"],
      limits,
    );
    await db.write((s) => {
      for (const p of s.projects)
        p.jobs.push(
          enqueue(p.id, p.revision, "pdflatex", [
            { path: "main.tex", text: "" },
          ]),
        );
    });
    expect((await upload("ada", "known.png", randomBytes(1000))).status).toBe(
      200,
    );
    const { job } = (await work("bo", poll())).body;
    const responses = await Promise.all(
      ["ada", "bo"].flatMap((who) =>
        times(35, async (n) => ({
          who,
          status: (await upload(who, `f${n}.png`, randomBytes(1000))).status,
        })),
      ),
    );
    const count = (status: number) =>
      responses.filter((r) => r.status === status).length;
    expect([count(200), count(507)]).toEqual([39, 31]);
    for (const who of ["ada", "bo"])
      expect(find(who).files.filter((f) => f.object)).toHaveLength(
        responses.filter((r) => r.who === who && r.status === 200).length +
          (who === "ada" ? 1 : 0),
      );
    // The PDF does not fit any more. The build ends and says so.
    const pdf = Buffer.concat([Buffer.from("%PDF-"), randomBytes(1000)]);
    const { id, lease } = job;
    const finish = { op: "finish", id, lease, log: "ok" };
    const ended = await work("bo", { ...finish, pdf: pdf.toString("base64") });
    expect(ended.status).toBe(200);
    const [build] = find("bo").jobs;
    expect(build.artifact).toBeUndefined();
    expect(build.log).toContain("The PDF was not stored");
    const response = await exported("ada");
    expect(response.status).toBe(200);
    const { files } = await response.json();
    expect(
      files.filter((f: { data?: string }) => f.data).length,
    ).toBeGreaterThan(1);
    expect(r2.counts.put.requests).toBe(40);
    expect(await audit()).toMatchObject({
      stored_bytes: 40_000,
      reserved_bytes: 0,
    });
  });

  it("a worker with a large result learns the truth about its key", async () => {
    const { work, db, find, line, book, bucket, r2, audit } = await site(
      ["ada", "bo"],
      {},
      1000,
    );
    await db.write((s) => {
      const p = s.projects[0];
      p.jobs.push(
        enqueue(p.id, p.revision, "pdflatex", [{ path: "main.tex", text: "" }]),
      );
    });
    const { job } = (await work("ada", poll())).body;
    const pdf = Buffer.concat([Buffer.from("%PDF-"), randomBytes(3_000_000)]);
    const { id, lease } = job;
    const finish = {
      ...{ op: "finish", id, lease, log: "ok" },
      pdf: pdf.toString("base64"),
    };
    line.cut();
    // Nobody can say now whether this key exists, or save the result.
    expect((await work("new", finish)).status).toBe(503);
    expect((await work("ada", finish)).status).toBe(503);
    expect(r2.log).toHaveLength(0);
    line.restore();
    await expect
      .poll(async () => (await work("ada", finish)).status, { timeout: 15000 })
      .toBe(200);
    expect(find("ada").jobs[0]).toMatchObject({
      status: "ready",
      artifact: digest(pdf),
    });
    await db.write((s) => {
      s.projects[0].workers = [];
      retire(s, [digest("ada")]);
    });
    // Sent in full, as the desktop app does before it reads an answer.
    expect(await work("ada", finish)).toMatchObject({
      status: 410,
      body: { code: "revoked" },
    });
    expect((await work("bo", poll())).status).toBe(200);
    await expect
      .poll(async () => (await work("new", finish)).status, { timeout: 10000 })
      .toBe(401);
    expect((await work("new", finish)).body.code).toBe("unknown");
    // Whatever was left open while the database was away.
    book.pass(5 * MINUTE);
    await recover(book.open(), bucket);
    expect(await audit()).toMatchObject({
      stored_bytes: pdf.length,
      reserved_bytes: 0,
    });
  });

  it("someone who leaves while answers wait for an earlier one keeps nothing", async () => {
    const { port, upload, exported, find } = await site(["ada", "bo"]);
    const bytes = randomBytes(900_000);
    expect((await upload("ada", "a.png", bytes)).status).toBe(200);
    const { id, revision, files } = find("ada");
    const question = JSON.stringify({
      ...{ project: id, file: files[0].id, revision, model: "model" },
      ...{ prompt: "x", from: 0, to: 0, edit: false, logs: false, turns: [] },
    });
    const head = (line: string, length?: number) =>
      `${line} HTTP/1.1\r\nhost: krab\r\norigin: ${origin}\r\ncookie: krab=ada\r\n` +
      (length
        ? `content-type: application/json\r\ncontent-length: ${length}\r\n`
        : "") +
      "\r\n";
    // The answer to this never ends, so those after it cannot begin.
    const endless = head("POST /api/assist", question.length) + question;
    const connections: Socket[] = [];
    function behind(request: string) {
      const socket = connect(port, "127.0.0.1");
      connections.push(socket);
      onTestFinished(() => void socket.destroy());
      socket.on("error", () => {}).resume();
      socket.write(endless + request);
    }
    const save = head("GET /api/export/" + id);
    for (const _ of [1, 2]) behind(save);
    // Three more hold every turn for large uploads.
    for (const _ of [1, 2, 3])
      behind(head("POST /api/projects/" + id, 2_000_000) + "{");
    await expect.poll(async () => (await exported("ada")).status).toBe(429);
    if (process.platform === "linux")
      await expect.poll(leftovers).toHaveLength(2);
    let waited = true;
    const large = upload("ada", "b.png", randomBytes(900_000)).finally(
      () => (waited = false),
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(waited).toBe(true);
    for (const socket of connections) socket.destroy();
    expect((await large).status).toBe(200);
    await expect.poll(leftovers).toEqual([]);
    for (const _ of [1, 2, 3]) {
      const response = await exported("ada");
      expect(response.status).toBe(200);
      await response.arrayBuffer();
    }
  });
});
