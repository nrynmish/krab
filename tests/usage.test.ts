// What KRAB knows about its use of R2: the client's verdicts on failures, the
// tables, the comparison with the bucket and with Cloudflare, and the report.
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { approve, collect, proposals, recover } from "../apps/api/src/cleanup";
import { ledger, LIMITS, SYSTEM, type Limits } from "../apps/api/src/ledger";
import { migrate } from "../apps/api/src/migrate";
import { digest } from "../apps/api/src/queue";
import { charge, metered } from "../apps/api/src/quota";
import { client, parseListing, R2Error, type Client } from "../apps/api/src/r2";
import { compare, inventory } from "../apps/api/src/reconcile";
import { store } from "../apps/api/src/storage";
import { report } from "../apps/api/src/usage";
import { database, gate, server } from "./coordinator";
import { r2Server, type Operation } from "./r2-server";

async function bucket(options?: Parameters<typeof r2Server>[0]) {
  const r2 = await r2Server(options);
  onTestFinished(r2.close);
  return r2;
}
const failed = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => undefined,
    (error) => error,
  );
  expect(error).toBeInstanceOf(R2Error);
  return error as R2Error;
};
const KEY = digest("key");
/** Fails to resolve without asking a name server. */
const NOWHERE = "a".repeat(64) + ".invalid";
const owns = async () => ({ owner: true }) as const;
const operations: Record<Operation, (r2: Client) => Promise<unknown>> = {
  put: (r2) => r2.put(KEY, Buffer.from("bytes")),
  get: (r2) => r2.get(KEY),
  head: (r2) => r2.head(KEY),
  delete: (r2) => r2.remove(KEY),
  list: (r2) => r2.list(),
};
const each = Object.entries(operations) as [
  Operation,
  (r2: Client) => Promise<unknown>,
][];

describe("R2 client", () => {
  it("signs every operation, also for keys and tokens with special characters", async () => {
    const r2 = await bucket({ page: 2 });
    const bucketClient = client(r2);
    const keys = [
      KEY,
      "backups/2026 12/ü ✓.txt",
      "a+b&c=d?e#f%20%.pdf",
      `<q>"it's" (1)!*~`,
      "&amp;lt;",
      "two//slashes/",
    ];
    for (const [n, key] of keys.entries()) {
      const bytes = Buffer.alloc(n, 7);
      await bucketClient.put(key, bytes);
      expect(await bucketClient.get(key)).toEqual(bytes);
      expect(await bucketClient.head(key)).toBe(n);
    }
    const listed: string[] = [];
    let next: string | undefined,
      pages = 0;
    do {
      const page = await bucketClient.list(next);
      for (const { key, bytes, modified } of page.objects) {
        expect(bytes).toBe(keys.indexOf(key));
        expect(modified).toEqual(r2.objects.get(key)!.modified);
        listed.push(key);
      }
      next = page.next;
      pages++;
    } while (next);
    expect(pages).toBe(3);
    expect(listed.sort()).toEqual([...keys].sort());
    for (const key of keys) await bucketClient.remove(key);
    expect(r2.size()).toBe(0);
    expect(r2.objects.size).toBe(0);
    expect(await bucketClient.head(KEY)).toBe(null);
    expect((await failed(bucketClient.get(KEY))).status).toBe(404);
    // Not one signature was wrong.
    expect(r2.log.filter((r) => r.status === 403)).toEqual([]);
  });

  it("sends one request for each operation and judges every status", async () => {
    const r2 = await bucket();
    for (const [op, run] of each)
      for (const [status, billed, outcome] of [
        [401, false, "refused"],
        [403, false, "refused"],
        [404, true, "refused"],
        [408, true, "unknown"],
        [412, true, "refused"],
        [500, true, "unknown"],
        [503, true, "unknown"],
      ] as const) {
        if (op === "head" && status === 404) continue;
        const { requests } = r2.counts[op];
        r2.fault(op, { status });
        const error = await failed(run(client(r2)));
        expect({ op, ...error }).toEqual({ op, status, billed, outcome });
        expect(r2.counts[op].requests).toBe(requests + 1);
        // Deletions are free, whatever this says.
        if (op !== "delete") expect(r2.log.at(-1)!.billed).toBe(billed);
      }
  });

  it("reads and replaces a small object only as it was seen", async () => {
    const r2 = await bucket();
    const remote = client(r2);
    const put = (text: string, etag: string | null) =>
      remote.put(KEY, Buffer.from(text), { etag });
    const lost = { status: 412, billed: true, outcome: "refused" };
    expect(await remote.read(KEY)).toBe(null);
    expect({
      ...(await failed(put("one", '"' + "0".repeat(32) + '"'))),
    }).toEqual(lost);
    await put("one", null);
    expect({ ...(await failed(put("two", null))) }).toEqual(lost);
    const first = (await remote.read(KEY))!;
    expect(first.bytes.toString()).toBe("one");
    // Of several that saw the same object, one succeeds.
    const attempts = await Promise.allSettled(
      ["two", "three", "four"].map((text) => put(text, first.etag)),
    );
    expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(1);
    expect((await remote.read(KEY))!.etag).not.toBe(first.etag);
    r2.objects.get(KEY)!.bytes = Buffer.alloc(10001);
    expect(await failed(remote.read(KEY))).toMatchObject({ billed: true });
    expect(r2.log.filter((r) => r.status === 403)).toEqual([]);
  });

  it("lists only what a prefix covers", async () => {
    const r2 = await bucket({ page: 1 });
    const remote = client(r2);
    for (const key of ["a", "b/1", "b/2 &", "c"])
      await remote.put(key, Buffer.from("x"));
    const one = await remote.list(undefined, "b/");
    const two = await remote.list(one.next, "b/");
    const keys = [...one.objects, ...two.objects].map((o) => o.key);
    expect(keys).toEqual(["b/1", "b/2 &"]);
    expect(two.next).toBe(undefined);
  });

  it("does not call a request free unless there was no connection", async () => {
    const r2 = await bucket();
    await client(r2).put(KEY, Buffer.from("bytes"));
    const unknown = { billed: true, outcome: "unknown", status: undefined };
    for (const [op, run] of each) {
      r2.fault(op, { reset: true });
      expect({ ...(await failed(run(client(r2)))) }).toEqual(unknown);
    }
    r2.fault("get", { cut: true });
    expect({ ...(await failed(client(r2).get(KEY))) }).toEqual(unknown);

    const gone = await r2Server();
    await gone.close();
    for (const [, run] of each) {
      const free = { billed: false, outcome: "refused", status: undefined };
      expect({ ...(await failed(run(client(gone)))) }).toEqual(free);
      const nowhere = client({ ...gone, host: NOWHERE, fetch });
      expect({ ...(await failed(run(nowhere))) }).toEqual(free);
    }
  });

  it("gives up on a silent server after 20 seconds and leaves the outcome open", async () => {
    const r2 = await bucket();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation(() => timeout(150));
    onTestFinished(() => spy.mockRestore());
    for (const [op, run] of each) {
      r2.fault(op, { stall: true, stored: true });
      const error = await failed(run(client(r2)));
      expect(error).toMatchObject({ billed: true, outcome: "unknown" });
    }
    expect(spy.mock.calls).toEqual(each.map(() => [20000]));
  });

  it("does not follow redirects", async () => {
    const seen: string[] = [];
    const other = createServer((req, res) => {
      seen.push(req.url!);
      res.writeHead(307, { location: "/elsewhere" }).end();
    });
    await new Promise<void>((done) => other.listen(0, "127.0.0.1", done));
    onTestFinished(() => void other.close());
    const { port } = other.address() as AddressInfo;
    const r2 = client({
      host: "r2.test",
      bucket: "b",
      accessKeyId: "id",
      secretAccessKey: "secret",
      fetch: (url, init) =>
        fetch(`http://127.0.0.1:${port}${new URL(String(url)).pathname}`, init),
    });
    expect(await failed(r2.get(KEY))).toMatchObject({ billed: true });
    expect(seen).toEqual(["/b/" + KEY]);
  });

  it("names no key, host or credential in an error", async () => {
    const r2 = await bucket();
    const wrong = client({ ...r2, secretAccessKey: "wrong-secret" });
    const offline = client({ ...r2, host: NOWHERE, fetch });
    r2.fault("get", { reset: true });
    const errors = [
      await failed(wrong.get(KEY)),
      await failed(client(r2).get(KEY)),
      await failed(offline.get(KEY)),
    ];
    expect(errors[0]).toMatchObject({ status: 403, billed: false });
    for (const error of errors) {
      expect(error.cause).toBe(undefined);
      const text = error.message + JSON.stringify(error);
      for (const secret of [KEY, NOWHERE, "r2.test", "wrong-secret", "test-"])
        expect(text).not.toContain(secret);
    }
  });

  it("refuses a listing that it cannot read in full", () => {
    const item = (key: string, size = "1") =>
      `<Contents><Key>${key}</Key><LastModified>2026-12-01T00:00:00.000Z</LastModified><Size>${size}</Size></Contents>`;
    const page = (body: string) =>
      `<?xml version="1.0"?><ListBucketResult xmlns="x">${body}</ListBucketResult>`;
    const whole = "<IsTruncated>false</IsTruncated>";
    expect(parseListing(page(whole))).toEqual({ objects: [] });
    expect(parseListing(page(whole + item("a&#x2F;&amp;")))).toMatchObject({
      objects: [{ key: "a/&", bytes: 1 }],
    });
    for (const broken of [
      "",
      "<html></html>",
      page(whole).slice(0, -1),
      page(""),
      page("<IsTruncated>true</IsTruncated>"),
      page(whole + item("a", "")),
      page(whole + item("")),
      page(whole + "<KeyCount>2</KeyCount>" + item("a")),
    ])
      expect(() => parseListing(broken)).toThrow("Unreadable listing");
  });
});

const day = (text: string) => new Date(text + "T12:00:00Z");
async function setup({
  at = "2026-12-15",
  limits,
  page,
  listed = true,
}: { at?: string; limits?: Limits; page?: number; listed?: boolean } = {}) {
  const { url } = await database("postgres");
  await migrate(url);
  const sql = postgres(url, {
    max: 2,
    types: { bigint: { to: 20, from: [20], parse: Number, serialize: String } },
  });
  onTestFinished(() => sql.end());
  const clock = { now: day(at) };
  /** Another coordinator, or the same one after a restart. */
  function open() {
    const opened = ledger(url, {
      limits,
      // Time goes on, but only a little.
      now: () => (clock.now = new Date(clock.now.getTime() + 1)),
      onError: (error) => failures.push(error),
    });
    onTestFinished(() => opened.close());
    return opened;
  }
  const failures: unknown[] = [];
  const books = open();
  const r2 = await bucket({ page });
  const remote = client(r2);
  const log = { error: (details: object) => void failures.push(details) };
  if (listed) await inventory(books, remote);
  onTestFinished(() => expect(failures).toEqual([]));
  return {
    url,
    sql,
    clock,
    open,
    books,
    r2,
    remote,
    failures,
    files: metered(remote, books, log),
    log,
    row: async (key: string) =>
      (await sql`SELECT * FROM r2_object WHERE key = ${key}`)[0],
    /** What the tables say, checked against each other and the bucket. */
    async consistent() {
      const [sums] = await sql`
        SELECT stored_bytes, reserved_bytes,
          (SELECT coalesce(sum(bytes), 0)::bigint FROM r2_object) AS objects,
          (SELECT coalesce(sum(reserved), 0)::bigint FROM r2_upload) AS uploads
        FROM r2_state`;
      expect(sums.stored_bytes).toBe(sums.objects);
      expect(sums.reserved_bytes).toBe(sums.uploads);
      expect(sums.stored_bytes).toBe(r2.size());
    },
  };
}
/** Contents whose keys come first and last in a listing. */
function extremes() {
  const all = Array.from({ length: 200 }, (_, n) => Buffer.from("file " + n));
  all.sort((a, b) => (digest(a) < digest(b) ? -1 : 1));
  return { first: all[0], last: all.at(-1)!, middle: all.slice(50, 53) };
}

describe.skipIf(!server)("migrations", { timeout: 20000 }, () => {
  const shipped = fileURLToPath(
    new URL("../apps/api/migrations/", import.meta.url),
  );
  const NAME = "0001_r2_usage.sql",
    ALL = [NAME, "0002_r2_owner.sql", "0003_r2_cleanup.sql"];
  function folder() {
    const dir = mkdtempSync(tmpdir() + "/krab-migrations-");
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    copyFileSync(shipped + NAME, dir + "/" + NAME);
    return dir;
  }
  async function connect() {
    const db = await database("postgres");
    const sql = postgres(db.url, { max: 3 });
    onTestFinished(() => sql.end());
    const tables = async () =>
      (
        await sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`
      ).map((t) => t.tablename as string);
    return { ...db, sql, tables };
  }

  it("sets up an empty database, and changes nothing the second time", async () => {
    const { url, sql, tables } = await connect();
    expect(await migrate(url)).toEqual(ALL);
    expect(await tables()).toContain("r2_object");
    await sql`UPDATE r2_state SET stored_bytes = 5`;
    const applied = await sql`SELECT * FROM krab_migrations`;
    expect(await migrate(url)).toEqual([]);
    expect([...(await sql`SELECT * FROM krab_migrations`)]).toEqual([
      ...applied,
    ]);
    const states = await sql`SELECT stored_bytes FROM r2_state`;
    expect([...states]).toEqual([{ stored_bytes: "5" }]);
  });

  it("leaves an existing workspace as it is", async () => {
    const { url, open, sql } = await connect();
    const old = await store(open());
    await old.write((s) => {
      s.people.push({ id: "p", name: "Ada" } as (typeof s.people)[0]);
    });
    const before = [...(await sql`SELECT * FROM krab_workspace`)];
    expect(await migrate(url)).toEqual(ALL);
    expect([...(await sql`SELECT * FROM krab_workspace`)]).toEqual(before);
    // The coordinator that was running goes on.
    await old.write((s) => void (s.people[0].name = "Grace"));
    await old.close();
    const next = await store(open());
    expect(next.read().people).toMatchObject([{ name: "Grace" }]);
    await next.close();
  });

  it("applies each migration once when several coordinators start together", async () => {
    const { url, sql } = await connect();
    const blocker = await sql.reserve();
    await blocker`BEGIN`;
    // The lock that migrate() takes first.
    await blocker`SELECT pg_advisory_xact_lock(5722042)`;
    const runs = Array.from({ length: 4 }, () => migrate(url));
    await vi.waitFor(async () => {
      const waiting = await sql`
        SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      expect(waiting).toHaveLength(4);
    }, 5000);
    await blocker`COMMIT`;
    blocker.release();
    const applied = await Promise.all(runs);
    expect(applied.flat()).toEqual(ALL);
    expect(await sql`SELECT * FROM r2_state`).toHaveLength(1);
  });

  it("refuses a migration that has changed, and then applies nothing", async () => {
    const { url, tables } = await connect();
    const dir = folder();
    await migrate(url, dir);
    writeFileSync(dir + "/0002_more.sql", "CREATE TABLE more (id integer);");
    writeFileSync(dir + "/" + NAME, "-- Something else");
    await expect(migrate(url, dir)).rejects.toThrow(NAME + " has changed");
    expect(await tables()).not.toContain("more");
    copyFileSync(shipped + NAME, dir + "/" + NAME);
    expect(await migrate(url, dir)).toEqual(["0002_more.sql"]);
    // An older version does not know the second one, and still starts.
    expect(await migrate(url, folder())).toEqual([]);
  });

  it("keeps nothing of a run in which one migration fails", async () => {
    const { url, tables } = await connect();
    const dir = folder();
    writeFileSync(
      dir + "/0002_broken.sql",
      "CREATE TABLE half (id integer); SELECT nonsense;",
    );
    await expect(migrate(url, dir)).rejects.toThrow("nonsense");
    expect(await tables()).toEqual([]);
    expect(await migrate(url)).toEqual(ALL);
  });
});

describe.skipIf(!server)("usage", { timeout: 20000 }, () => {
  it("keeps every figure through a restart", async () => {
    const { files, remote, books, open, log, r2, consistent } = await setup();
    const key = await files.put(Buffer.from("figure"), "ada");
    await files.get(key, "bob");
    r2.fault("put", { reset: true });
    await expect(files.put(Buffer.from("lost"), "ada")).rejects.toThrow();
    const before = await report(books);
    expect(before).toMatchObject({
      usage: {
        storage: { counted: 6, extra: 4 },
        classA: { used: 3 },
        classB: { used: 1 },
      },
      uploads: [{ key: digest("lost"), reserved: 4 }],
    });
    await books.close();

    const again = open();
    expect(await report(again)).toEqual(before);
    await metered(remote, again, log).put(Buffer.from("table"), "ada");
    const after = await report(again);
    expect(after.usage.classA.used).toBe(4);
    expect(after.usage.storage.counted).toBe(11);
    expect(r2.billed()).toEqual({ classA: 4, classB: 1 });
    await consistent();
  });

  it("starts each UTC month at zero and keeps the ones before", async () => {
    const { files, clock, books } = await setup({ at: "2026-11-30" });
    clock.now = new Date("2026-11-30T23:59:59.000Z");
    const key = await files.put(Buffer.from("old"), "ada");
    clock.now = new Date("2026-12-01T00:00:00.000Z");
    expect((await report(books)).usage).toMatchObject({
      storage: { used: 3 },
      classA: { used: 0 },
    });
    await files.get(key, "bob");
    clock.now = day("2027-01-02");
    await files.put(Buffer.from("newer"), "cy");

    const now = await report(books);
    expect(now.month).toBe("2027-01-01");
    expect(now.usage).toMatchObject({
      storage: { used: 8 },
      classA: { used: 1 },
      classB: { used: 0 },
    });
    expect(now.history.months).toMatchObject([
      { month: "2027-01-01", class_a: 1, class_b: 0, last_bytes: 8 },
      { month: "2026-12-01", class_a: 0, class_b: 1, last_bytes: 3 },
      // The listing and the upload.
      { month: "2026-11-01", class_a: 2, class_b: 0, uploaded_bytes: 3 },
    ]);
    expect(now.history.people).toMatchObject([{ person: "cy" }]);
    const { history, people } = await report(books, "2026-12-01");
    expect(history).toMatchObject({
      month: "2026-12-01",
      people: [{ person: "bob", class_b: 1 }],
    });
    // Those who only store something are there too, without operations.
    expect(people).toEqual([
      {
        person: "cy",
        bytes: 5,
        objects: 1,
        class_a: 1,
        class_b: 0,
        uploaded_bytes: 5,
      },
      {
        person: "ada",
        bytes: 3,
        objects: 1,
        class_a: 0,
        class_b: 0,
        uploaded_bytes: 0,
      },
    ]);
  });

  it("reports everything administrators need and nothing secret", async () => {
    const small = {
      storage: { warning: 7, hard: 10 },
      classA: { warning: 2, hard: 4 },
      classB: { warning: 1, hard: 2 },
    };
    const { files, books, r2, url, sql } = await setup({ limits: small });
    const empty = await report(books);
    expect(empty.blocked).toEqual({
      uploads: false,
      reads: false,
      listings: false,
    });
    const key = await files.put(Buffer.from("12345678"), "ada");
    await files.get(key, "ada");
    await files.get(key, "bob");
    await sql`UPDATE r2_month SET extra_a = 2`;
    const result = await report(books);
    const date = expect.any(Date);
    expect(result).toEqual({
      month: "2026-12-01",
      limits: small,
      state: { held: false, inventoried: date, compared: null },
      usage: {
        storage: {
          used: 8,
          counted: 8,
          extra: 0,
          warning: 7,
          hard: 10,
          percent: 80,
          level: "warning",
        },
        classA: {
          used: 4,
          counted: 2,
          extra: 2,
          warning: 2,
          hard: 4,
          percent: 100,
          level: "hard",
        },
        classB: {
          used: 2,
          counted: 2,
          extra: 0,
          warning: 1,
          hard: 2,
          percent: 100,
          level: "hard",
        },
      },
      blocked: { uploads: true, reads: true, listings: true },
      storage: {
        stored: 8,
        reserved: 0,
        objects: 1,
        found: { objects: 0, bytes: 0 },
        unreferenced: { objects: 0, bytes: 0 },
      },
      people: [
        {
          person: "ada",
          bytes: 8,
          objects: 1,
          class_a: 1,
          class_b: 1,
          uploaded_bytes: 8,
        },
        expect.objectContaining({ person: "bob", bytes: 0, class_b: 1 }),
        expect.objectContaining({ person: SYSTEM, bytes: 0, class_a: 1 }),
      ],
      history: {
        months: [
          {
            month: "2026-12-01",
            class_a: 2,
            class_b: 2,
            extra_a: 2,
            extra_b: 0,
            uploaded_bytes: 8,
            deleted_bytes: 0,
            peak_bytes: 8,
            last_bytes: 8,
          },
        ],
        month: "2026-12-01",
        people: expect.any(Array),
      },
      uploads: [],
      events: [
        {
          id: expect.any(Number),
          at: date,
          kind: "upload",
          person: "ada",
          key,
          bytes: 8,
          detail: null,
        },
        expect.objectContaining({ kind: "inventory" }),
      ],
      alerts: expect.any(Array),
    });
    expect(result.alerts.map((a) => `${a.resource} ${a.level}`)).toEqual(
      expect.arrayContaining([
        "storage warning",
        "classA warning",
        "classB hard",
      ]),
    );
    const text = JSON.stringify(result);
    for (const secret of [
      r2.accessKeyId,
      r2.secretAccessKey,
      r2.host,
      r2.bucket,
      url,
    ])
      expect(text).not.toContain(secret);
  });
});

describe.skipIf(!server)("inventory", { timeout: 20000 }, () => {
  it("adopts a bucket that is in use already, page by page", async () => {
    const { r2, remote, books, sql, row, files, consistent } = await setup({
      page: 2,
      listed: false,
    });
    const modified = day("2026-10-01");
    const names = [KEY, "other/app ü+&.bin", "a//b", "it's <here>", "z"];
    for (const [n, name] of names.entries())
      r2.objects.set(name, { bytes: Buffer.alloc(n * 10), modified });
    // Until then nobody knows how much is stored.
    await expect(files.put(Buffer.from("x"), "ada")).rejects.toMatchObject({
      statusCode: 503,
    });
    expect((await report(books)).blocked.uploads).toBe(true);

    expect(await inventory(books, remote)).toEqual({
      pages: 3,
      objects: 5,
      bytes: 100,
      found: 5,
      resized: 0,
      missing: 0,
      skipped: 0,
    });
    await consistent();
    for (const [n, name] of names.entries())
      expect(await row(name)).toMatchObject({
        bytes: n * 10,
        person: SYSTEM,
        source: "found",
        stored: modified,
        deleting: false,
      });
    const { storage, usage, state, people, events } = await report(books);
    expect(storage).toMatchObject({
      stored: 100,
      found: { objects: 5, bytes: 100 },
    });
    expect(usage.classA.counted).toBe(3);
    expect(r2.billed()).toEqual({ classA: 3, classB: 0 });
    expect(state.inventoried).toBeInstanceOf(Date);
    expect(people).toMatchObject([{ person: SYSTEM, bytes: 100, class_a: 3 }]);
    expect(events.map((e) => e.kind)).toEqual([
      "inventory",
      ...Array(5).fill("found"),
    ]);
    // Nothing is different the second time, so nothing is written down.
    expect(await inventory(books, remote)).toMatchObject({ found: 0 });
    expect(await sql`SELECT 1 FROM r2_event`).toHaveLength(6);
    await files.put(Buffer.from("x"), "ada");
    await consistent();

    // Only the one that could be KRAB's is put forward for a deletion.
    const references = async () => new Set([digest("in use")]);
    await collect(books, remote, { references, verify: owns, grace: 0 });
    const [proposal] = await proposals(books);
    expect(proposal.objects.map((o) => o.key)).toEqual([KEY]);
    await approve(books, proposal.id, "admin");
    await collect(books, remote, { references, verify: owns, grace: 0 });
    expect([...r2.objects.keys()].sort()).toEqual(names.slice(1).sort());
    await consistent();
  });

  it("corrects objects that are gone or have another size", async () => {
    const { r2, remote, books, files, row, consistent } = await setup();
    const kept = await files.put(Buffer.from("kept"), "ada");
    const lost = await files.put(Buffer.from("lost one"), "ada");
    const grown = await files.put(Buffer.from("small"), "bob");
    r2.objects.delete(lost);
    r2.objects.get(grown)!.bytes = Buffer.alloc(50);
    expect(await inventory(books, remote)).toMatchObject({
      bytes: 54,
      found: 0,
      resized: 1,
      missing: 1,
      skipped: 0,
    });
    await consistent();
    expect(await row(lost)).toBe(undefined);
    expect(await row(kept)).toMatchObject({ bytes: 4, source: "upload" });
    expect(await row(grown)).toMatchObject({ bytes: 50, person: "bob" });
    const { events, history } = await report(books);
    expect(events.slice(0, 3)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "missing", key: lost, bytes: 8 }),
        expect.objectContaining({
          kind: "resized",
          key: grown,
          bytes: 50,
          detail: { was: 5 },
        }),
      ]),
    );
    expect(history.people).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ person: "ada", last_bytes: 4 }),
        expect.objectContaining({ person: "bob", last_bytes: 50 }),
      ]),
    );
    // The lost one can be uploaded again, and takes space again.
    await files.put(Buffer.from("lost one"), "ada");
    await consistent();
  });

  /** Do something after the first page has been listed. */
  const between = (remote: Client, run: () => Promise<unknown>): Client => {
    let done = false;
    return {
      ...remote,
      async list(after) {
        if (after && !done) {
          done = true;
          await run();
        }
        return remote.list(after);
      },
    };
  };

  it("leaves uploads alone that arrive during the listing", async () => {
    const { r2, remote, books, files, row, consistent } = await setup({
      page: 1,
    });
    const { first, last, middle } = extremes();
    for (const bytes of middle) await files.put(bytes, "ada");
    // One upload is on its way all the time, one starts and ends in between.
    // Their keys lie on both sides of what has been listed.
    const { pass, arrived, open } = gate();
    r2.fault("put", { wait: pass }, { key: digest(first) });
    const slow = files.put(first, "ada");
    await arrived;
    const result = await inventory(
      books,
      between(remote, async () => {
        open();
        await slow;
        await files.put(last, "bob");
      }),
    );
    expect(result).toMatchObject({ found: 0, missing: 0, resized: 0 });
    expect(await row(digest(first))).toMatchObject({ source: "upload" });
    expect(await row(digest(last))).toMatchObject({ person: "bob" });
    await consistent();
  });

  it("does not drop an object that is being uploaded again", async () => {
    const { r2, remote, books, files, row, consistent } = await setup({
      page: 1,
    });
    const { first, middle } = extremes();
    for (const bytes of [first, ...middle]) await files.put(bytes, "ada");
    // Lost, and repaired after the listing has passed its place.
    r2.objects.delete(digest(first));
    const result = await inventory(
      books,
      between(remote, () => files.put(first, "ada")),
    );
    expect(result).toMatchObject({ missing: 0, skipped: 1 });
    expect(await row(digest(first))).toBeTruthy();
    await consistent();
  });

  it("does not decide about an upload whose outcome is unknown", async () => {
    const { r2, remote, books, files, row, consistent, clock } = await setup();
    const bytes = Buffer.from("arrived anyway");
    r2.fault("put", { reset: true, stored: true });
    await expect(files.put(bytes, "ada")).rejects.toThrow();
    expect(await inventory(books, remote)).toMatchObject({
      found: 0,
      skipped: 1,
    });
    expect((await report(books)).usage.storage).toMatchObject({
      counted: 0,
      extra: bytes.length,
    });
    // Cleanup asks, and gives it to the person who uploaded it.
    clock.now = new Date(clock.now.getTime() + 3600000);
    await recover(books, remote);
    expect(await row(digest(bytes))).toMatchObject({ person: "ada" });
    await consistent();
  });

  it("does not bring back or drop objects during their deletion", async () => {
    const { r2, remote, books, files, row, sql, consistent } = await setup({
      page: 1,
    });
    const { first, last, middle } = extremes();
    const unrelated = async () => new Set([digest("in use")]);
    const others = async () => new Set(middle.map((m) => digest(m)));
    for (const bytes of [first, ...middle, last]) await files.put(bytes, "ada");
    // R2 has deleted the first object and not yet the last one.
    const [gone, still] = [gate(), gate()];
    r2.fault(
      "delete",
      { wait: gone.pass, stored: true },
      { key: digest(first) },
    );
    r2.fault("delete", { wait: still.pass }, { key: digest(last) });
    const deletion = collect(books, remote, {
      references: others,
      verify: owns,
      grace: 0,
    });
    await gone.arrived;
    expect(r2.objects.has(digest(first))).toBe(false);
    expect(await inventory(books, remote)).toMatchObject({
      missing: 0,
      found: 0,
      skipped: 1,
    });
    expect(await row(digest(first))).toMatchObject({ deleting: true });
    // This time the first deletion ends while the listing goes on.
    const during = inventory(
      books,
      between(remote, async () => {
        gone.open();
        await still.arrived;
      }),
    );
    expect(await during).toMatchObject({ missing: 0, found: 0 });
    still.open();
    await deletion;
    await consistent();
    expect(await sql`SELECT 1 FROM r2_object`).toHaveLength(3);

    // A listed object that is deleted before the listing ends stays deleted.
    const late = inventory(
      books,
      between(remote, () =>
        collect(books, remote, {
          references: unrelated,
          verify: owns,
          grace: 0,
        }),
      ),
    );
    expect(await late).toMatchObject({ found: 0, objects: 1 });
    expect(await sql`SELECT 1 FROM r2_object`).toHaveLength(0);
    await consistent();
  });

  it("changes nothing if a page fails, and counts what was asked", async () => {
    const { r2, remote, books, files, sql, consistent } = await setup({
      page: 1,
      listed: false,
    });
    for (const name of ["a", "b", "c"])
      r2.objects.set(name, { bytes: Buffer.from(name), modified: new Date() });
    const second = (fault: object) =>
      between(remote, async () => void r2.fault("list", fault));
    await expect(
      inventory(books, second({ status: 503 })),
    ).rejects.toMatchObject({ status: 503 });
    await expect(
      inventory(books, second({ status: 403 })),
    ).rejects.toMatchObject({ status: 403 });
    expect(await sql`SELECT 1 FROM r2_object`).toHaveLength(0);
    await expect(files.put(Buffer.from("x"))).rejects.toMatchObject({
      statusCode: 503,
    });
    const { usage, state } = await report(books);
    expect(state.inventoried).toBe(null);
    // The refused page was free.
    expect(usage.classA.counted).toBe(3);
    expect(r2.billed().classA).toBe(3);
    await inventory(books, remote);
    await consistent();
  });

  it("stops at the limit for Class A and alerts about storage it finds", async () => {
    const limits = {
      ...LIMITS,
      storage: { warning: 5, hard: 10 },
      classA: { warning: 2, hard: 4 },
    };
    const { r2, remote, books } = await setup({
      page: 1,
      listed: false,
      limits,
    });
    for (const name of ["a", "b"])
      r2.objects.set(name, { bytes: Buffer.alloc(4), modified: new Date() });
    await inventory(books, remote);
    expect((await report(books)).alerts).toMatchObject([
      { resource: expect.any(String), level: "warning" },
      { resource: expect.any(String), level: "warning" },
    ]);
    for (const name of ["c", "d", "e"])
      r2.objects.set(name, { bytes: Buffer.alloc(4), modified: new Date() });
    await expect(inventory(books, remote)).rejects.toMatchObject({
      statusCode: 507,
      resource: "classA",
    });
    expect(r2.counts.list.requests).toBe(4);
    expect((await report(books)).storage.objects).toBe(2);
  });

  it("agrees with a second inventory at the same time", async () => {
    const { r2, remote, open, consistent, sql } = await setup({
      listed: false,
      page: 2,
    });
    for (let n = 0; n < 7; n++)
      r2.objects.set("file " + n, {
        bytes: Buffer.alloc(n),
        modified: new Date(),
      });
    const results = await Promise.all(
      [open(), open(), open()].map((books) => inventory(books, remote)),
    );
    expect(results.reduce((sum, r) => sum + r.found, 0)).toBe(7);
    expect(await sql`SELECT 1 FROM r2_object`).toHaveLength(7);
    await consistent();
  });
});

describe.skipIf(!server)("Cloudflare analytics", { timeout: 20000 }, () => {
  type Group = [action: string, requests: number, status?: number];
  type Bucket = { bucketName: string; payloadSize: number };
  const ACCOUNT = "0123456789abcdef",
    TOKEN = "analytics-token";
  /** Answers like the GraphQL API, over HTTP. */
  async function cloudflare() {
    const months: Record<string, Group[]> = {};
    const buckets: Bucket[] = [];
    const asked: { from: string; to: string; recent: string }[] = [];
    let broken: { status: number; body: string } | undefined;
    const api = createServer(async (req, res) => {
      let text = "";
      for await (const chunk of req) text += chunk;
      const answer = (status: number, body: unknown) =>
        res
          .writeHead(status, { "content-type": "application/json" })
          .end(typeof body === "string" ? body : JSON.stringify(body));
      if (broken) return answer(broken.status, broken.body);
      if (req.headers.authorization !== "Bearer " + TOKEN)
        return answer(403, { errors: [{ message: "Forbidden " + TOKEN }] });
      const { query, variables } = JSON.parse(text);
      if (!/r2OperationsAdaptiveGroups/.test(query)) return answer(400, "{}");
      // As for another account, or a token without permission for it.
      if (variables.account !== ACCOUNT)
        return answer(200, {
          data: null,
          errors: [{ message: "not authorized for " + variables.account }],
        });
      const { from, to, recent } = variables;
      asked.push({ from, to, recent });
      const operations = (months[from.slice(0, 7)] ?? []).map(
        ([actionType, requests, responseStatusCode = 200]) => ({
          sum: { requests },
          dimensions: { actionType, responseStatusCode },
        }),
      );
      const storage = buckets.map(({ bucketName, payloadSize }) => ({
        max: { payloadSize, metadataSize: 1, objectCount: 1 },
        dimensions: { bucketName, datetime: to },
      }));
      answer(200, {
        data: { viewer: { accounts: [{ operations, storage }] } },
        errors: null,
      });
    });
    await new Promise<void>((done) => api.listen(0, "127.0.0.1", done));
    onTestFinished(() => {
      api.closeAllConnections();
      api.close();
    });
    const { port } = api.address() as AddressInfo;
    return {
      months,
      buckets,
      asked,
      fail: (status: number, body: string) => (broken = { status, body }),
      stop: () => new Promise((done) => api.close(done)),
      access: {
        account: ACCOUNT,
        token: TOKEN,
        fetch: ((url, init) => {
          expect(url).toBe("https://api.cloudflare.com/client/v4/graphql");
          return fetch("http://127.0.0.1:" + port, init);
        }) as typeof fetch,
      },
    };
  }

  it("raises the totals to Cloudflare's, and never lowers them", async () => {
    const { books, files } = await setup();
    const { months, access, buckets } = await cloudflare();
    const key = await files.put(Buffer.from("12345"), "ada");
    await files.get(key, "ada");
    months["2026-12"] = [
      ["PutObject", 20],
      ["ListObjects", 5],
      ["PutObject", 3, 500],
      ["GetObject", 30],
      ["HeadObject", 2, 404],
      // Free: without permission, or a deletion.
      ["PutObject", 1000, 403],
      ["GetObject", 1000, 401],
      ["DeleteObject", 1000, 204],
      // Not in any list, so taken for the expensive class.
      ["SomethingNew", 7],
    ];
    // Two buckets, the first with an older figure as well.
    buckets.push(
      { bucketName: "one", payloadSize: 100 },
      { bucketName: "two", payloadSize: 40 },
      { bucketName: "one", payloadSize: 900 },
    );
    expect(await compare(books, access)).toEqual({
      raised: ["2026-12-01"],
      bytes: 140,
    });
    const raised = await report(books);
    expect(raised.usage).toMatchObject({
      storage: { used: 5 },
      classA: { used: 35, counted: 2, extra: 33 },
      classB: { used: 32, counted: 1, extra: 31 },
    });
    expect(raised.state.compared).toBeInstanceOf(Date);
    expect(raised.events.slice(0, 2)).toMatchObject([
      { kind: "storage-differs", bytes: 140, detail: { stored: 5 } },
      { kind: "raised", detail: { month: "2026-12-01", classA: 35 } },
    ]);

    // Cloudflare is behind, or estimates less.
    months["2026-12"] = [["PutObject", 3]];
    buckets.splice(0, 3, { bucketName: "one", payloadSize: 5 });
    expect(await compare(books, access)).toMatchObject({ raised: [] });
    // Only the comparison is newer, not a figure.
    const { usage, events } = await report(books);
    expect(usage).toEqual(raised.usage);
    expect(events).toEqual(raised.events);

    // Operations of KRAB count on top of what others have used.
    await files.get(key, "ada");
    expect((await report(books)).usage.classB.used).toBe(33);
  });

  it("alerts when others have used up the allowance, and refuses more", async () => {
    const { books } = await setup();
    const { months, access } = await cloudflare();
    months["2026-12"] = [["GetObject", 8_000_000]];
    await compare(books, access);
    const { alerts, blocked } = await report(books);
    expect(alerts.map((a) => a.resource + " " + a.level).sort()).toEqual([
      "classB hard",
      "classB warning",
    ]);
    expect(blocked).toMatchObject({ uploads: false, reads: true });
    await expect(charge(books, "get", "ada")).rejects.toMatchObject({
      statusCode: 507,
    });
  });

  it("asks for the month before during the first three days", async () => {
    const { books, clock } = await setup({ at: "2026-12-31" });
    const { months, access, asked } = await cloudflare();
    months["2026-12"] = [["PutObject", 50]];
    months["2027-01"] = [["PutObject", 4]];
    clock.now = new Date("2027-01-03T23:59:00.000Z");
    expect(await compare(books, access)).toMatchObject({
      raised: ["2027-01-01", "2026-12-01"],
    });
    expect(asked).toEqual([
      {
        from: "2027-01-01T00:00:00Z",
        to: "2027-01-03T23:59:00Z",
        recent: "2027-01-01T23:59:00Z",
      },
      {
        from: "2026-12-01T00:00:00Z",
        to: "2026-12-31T23:59:59Z",
        recent: "2026-12-29T23:59:59Z",
      },
    ]);
    const { history, usage } = await report(books);
    expect(usage.classA).toMatchObject({ used: 4, extra: 4 });
    expect(history.months).toMatchObject([
      { month: "2027-01-01", class_a: 0, extra_a: 4 },
      { month: "2026-12-01", class_a: 1, extra_a: 49 },
    ]);
    clock.now = day("2027-01-04");
    asked.length = 0;
    await compare(books, access);
    expect(asked).toHaveLength(1);
  });

  it("changes nothing when Cloudflare refuses or fails", async () => {
    const { books, failures } = await setup();
    const { months, access, fail, stop } = await cloudflare();
    months["2026-12"] = [["PutObject", 50]];
    const before = await report(books);
    const refused = async (changed: object, message: string) => {
      const error = await compare(books, { ...access, ...changed }).then(
        () => undefined,
        (error: Error) => error,
      );
      expect(error?.message).toContain(message);
      for (const secret of [TOKEN, "wrong", ACCOUNT, "another"])
        expect(error!.message + error!.cause).not.toContain(secret);
      expect(await report(books)).toEqual(before);
    };
    await refused({ token: "wrong" }, "failed with status 403");
    await refused({ account: "another" }, "refused the query");
    fail(500, "<html>");
    await refused({}, "failed with status 500");
    fail(200, "<html>");
    await refused({}, "refused the query");
    fail(200, '{"data":{"viewer":{"accounts":[]}}}');
    await refused({}, "refused the query");
    await stop();
    await refused({}, "did not answer");
    expect(failures).toEqual([]);
  });
});
