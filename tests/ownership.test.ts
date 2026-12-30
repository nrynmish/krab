// Who may delete from the bucket. Copies of a deployment are made as people
// make them: the same bucket and credentials, and every table.
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { describe, expect, it, onTestFinished } from "vitest";
import { createProject } from "../apps/api/src/documents";
import type { Ledger } from "../apps/api/src/ledger";
import { ownership, RESERVED, type Reason } from "../apps/api/src/ownership";
import { metered } from "../apps/api/src/quota";
import { digest } from "../apps/api/src/queue";
import { client } from "../apps/api/src/r2";
import { inventory } from "../apps/api/src/reconcile";
import { postgresStore, store } from "../apps/api/src/storage";
import { upkeep } from "../apps/api/src/upkeep";
import { gate, server } from "./coordinator";
import { books, DAY, plenty } from "./ledgers";
import { r2Server, type R2Server } from "./r2-server";

const MARKER = RESERVED + "owner";
const yes = { owner: true };
const no = (reason: Reason) =>
  expect.objectContaining({ owner: false, reason });
const keyOf = (text: string) => digest(Buffer.from(text));

async function bucket(name?: string) {
  const r2 = await r2Server({ bucket: name });
  onTestFinished(r2.close);
  return r2;
}
const notes = (r2: R2Server) =>
  [...r2.objects.keys()].filter((key) => key.startsWith(RESERVED + "others/"));
const files = (r2: R2Server) =>
  [...r2.objects.keys()].filter((key) => !key.startsWith(RESERVED)).sort();
const marker = (r2: R2Server) =>
  JSON.parse(r2.objects.get(MARKER)!.bytes.toString());
const mark = (r2: R2Server, text: string) =>
  void r2.objects.set(MARKER, {
    bytes: Buffer.from(text),
    modified: new Date(),
  });
const alter = (r2: R2Server, change: object) =>
  mark(r2, JSON.stringify({ ...marker(r2), ...change }));

type Book = Awaited<ReturnType<typeof books>>;
type Settings = { site?: string; database?: string; ledger?: Ledger };
/** One coordinator. `database` is the address that it believes to use. */
async function start(
  book: Book,
  r2: R2Server,
  { site = "https://krab.test", database = book.url, ledger }: Settings = {},
) {
  const errors: string[] = [];
  const log = { error: (_: object, text: string) => void errors.push(text) };
  const usage = ledger ?? book.open();
  const db = await store(postgresStore(book.url));
  onTestFinished(() => db.close());
  const remote = client(r2);
  const place = { bucketName: r2.bucket, host: r2.host };
  const owner = ownership(usage, remote, { database, site, ...place });
  const care = upkeep(usage, remote, db, log, { ownership: owner });
  const objects = metered(remote, usage, log);
  const id = () => db.read().id;
  return {
    book,
    db,
    owner,
    care,
    objects,
    usage,
    remote,
    errors,
    id,
    claim: () => owner.claim(id()),
    verify: () => owner.verify(id()),
    takeOver: () => care.takeOver("admin"),
    /** As the API stores a file, in a project of its own. */
    async upload(text: string) {
      const object = await objects.put(Buffer.from(text), "ada");
      await db.write((s) => {
        const project = createProject("ada", text, "blank");
        const file = { kind: "asset" as const, path: "a.png", object };
        project.files.push({ id: randomUUID(), sizeBytes: 1, ...file });
        s.projects.push(project);
      });
      return object;
    },
    /** People delete the projects with these files. */
    drop: (...names: string[]) =>
      db.write((s) => {
        s.projects = s.projects.filter((p) => !names.includes(p.name));
      }),
    /** Daily work for some days. */
    async days(count: number) {
      for (let n = 0; n < count; n++) {
        book.pass(DAY);
        await care.run();
      }
    },
  };
}
type Site = Awaited<ReturnType<typeof start>>;
const eight = Array.from({ length: 8 }, (_, n) => "file " + n);
/** A deployment with files in use, as it is after its first days. */
async function production(r2?: R2Server) {
  r2 ??= await bucket();
  const book = await books({ limits: plenty, inventoried: false });
  const site = await start(book, r2);
  await site.care.run();
  for (const name of eight) await site.upload(name);
  await site.days(1);
  expect(await site.claim()).toEqual(yes);
  return { r2, book, site };
}
const TABLES = [
  "krab_migrations",
  "krab_workspace",
  "r2_alert",
  "r2_event",
  "r2_month",
  "r2_object",
  "r2_owner",
  "r2_person_month",
  "r2_proposal",
  "r2_proposal_object",
  "r2_state",
  "r2_upload",
];
/** Replace everything in one database by what another one holds. */
async function transfer(from: Book, to: Book) {
  const rows = new Map<string, string>();
  for (const table of TABLES) {
    const [{ all }] = await from.sql`
      SELECT coalesce(json_agg(t), '[]')::text AS all
      FROM ${from.sql(table)} AS t`;
    rows.set(table, all);
  }
  await to.sql.begin(async (sql) => {
    await sql.unsafe("TRUNCATE " + TABLES.join());
    for (const [table, all] of rows)
      await sql`
        INSERT INTO ${sql(table)} OVERRIDING SYSTEM VALUE
        SELECT * FROM json_populate_recordset(NULL::${sql(table)}, ${all}::text::json)`;
    await sql`
      SELECT setval(pg_get_serial_sequence('r2_event', 'id'), max(id))
      FROM r2_event`;
  });
}
/** A second database with every row of every table. */
async function copy(from: Book) {
  const book = await books({ limits: plenty, inventoried: false });
  book.clock.now = new Date(from.clock.now);
  await (await store(postgresStore(book.url))).close();
  const known = await from.sql`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public'`;
  expect(known.map((t) => t.tablename).sort()).toEqual(TABLES);
  await transfer(from, book);
  return book;
}

describe.skipIf(!server)("A copy of production", { timeout: 40000 }, () => {
  it.each(["the original", "the copy"])(
    "deletes nothing when %s runs first",
    async (first) => {
      const { r2, book, site } = await production();
      const before = files(r2);
      expect(before).toHaveLength(8);
      const staging = await start(await copy(book), r2, {
        site: "https://staging.test",
      });
      // So few that cleanup itself would not ask anybody.
      await staging.drop("file 1", "file 2");
      await site.drop("file 0");
      const order = first === "the copy" ? [staging, site] : [site, staging];
      for (let day = 0; day < 10; day++)
        for (const one of order) await one.days(1);
      expect(files(r2)).toEqual(before);
      expect(r2.counts.delete.requests).toBe(0);
      expect(await staging.claim()).toEqual({
        ...{ owner: false, reason: "other-database" },
        detail: expect.stringContaining("Its site is https://krab.test."),
      });
      // The original has learned of the copy, and waits for a person.
      expect(await site.claim()).toEqual(no("conflict"));
      expect(await site.verify()).toEqual(no("conflict"));
      expect((await site.owner.status()).others).toMatchObject([
        { site: "https://staging.test" },
      ]);
      // It left one note, not one each day.
      expect(notes(r2)).toHaveLength(1);

      await site.takeOver();
      expect((await site.owner.status()).standing).toEqual(yes);
      await staging.days(9);
      // The week starts when cleanup may look again.
      await site.days(9);
      expect(files(r2)).toEqual(before.filter((k) => k !== keyOf("file 0")));
      expect(notes(r2)).toEqual([]);
    },
  );

  it("made before anything was bound does not bind by itself", async () => {
    const r2 = await bucket();
    const book = await books({ limits: plenty });
    const site = await start(book, r2);
    for (const name of eight) await site.upload(name);
    const staging = await start(await copy(book), r2);
    await staging.drop("file 1", "file 2");
    await staging.days(9);
    expect(await staging.claim()).toEqual(no("unprovisioned"));
    await site.days(9);
    expect(await site.claim()).toEqual(no("unprovisioned"));
    expect(r2.objects.has(MARKER)).toBe(false);
    expect(files(r2)).toHaveLength(8);

    // The wrong side is chosen by mistake, and then the right one.
    await staging.takeOver();
    expect(await staging.claim()).toEqual(yes);
    await staging.days(9);
    expect(await site.claim()).toEqual(no("other-deployment"));
    await site.takeOver();
    await site.days(9);
    expect(files(r2)).toHaveLength(8);
    expect(await staging.claim()).toEqual(no("other-deployment"));
  });

  it("with the same address is found out by the nonce", async () => {
    const { r2, book, site } = await production();
    // Behind a tunnel, but the server itself tells the databases apart.
    const tunnel = await start(await copy(book), r2, { database: book.url });
    expect(await tunnel.verify()).toEqual(no("other-database"));
    // A copy of the whole server is the same in every respect, so one database
    // plays both parts. Only what each remembers is different.
    const memory = async () => {
      const [{ row }] = await book.sql`
        SELECT to_json(o)::text AS row FROM r2_owner AS o`;
      return row as string;
    };
    async function as(row: string) {
      await book.sql.begin(async (sql) => {
        await sql`DELETE FROM r2_owner`;
        await sql`
          INSERT INTO r2_owner
          SELECT * FROM json_populate_record(NULL::r2_owner, ${row}::text::json)`;
      });
      return { standing: await site.claim(), row: await memory() };
    }
    const both = await memory();
    // The copy is first. For now nothing tells it from the original.
    const staging = await as(both);
    expect(staging.standing).toEqual(yes);
    const original = await as(both);
    expect(original.standing).toEqual(no("stale"));
    // The copy knows of it at its next run, long before a week is over.
    const later = await as(staging.row);
    expect(later.standing).toEqual(no("conflict"));
    expect((await as(original.row)).standing).toEqual(no("stale"));
    expect((await as(later.row)).standing).toEqual(no("conflict"));
    expect(files(r2)).toHaveLength(8);
  });

  it("destroys nothing when somebody takes over in the wrong place", async () => {
    const { r2, book, site } = await production();
    const before = files(r2);
    const staging = await start(await copy(book), r2);
    await staging.drop("file 1", "file 2");
    await staging.days(9);
    await staging.takeOver();
    expect((await staging.owner.status()).standing).toEqual(yes);
    await staging.days(9);
    // It may delete now, but not what it only knows from the original.
    expect(files(r2)).toEqual(before);
    const { proposals } = await staging.care.cleanup();
    expect(proposals.map((p) => p.objects.length)).toEqual([2]);

    // The original speaks up at its next run, and then nobody deletes.
    await staging.upload("same in both");
    await site.upload("same in both");
    await site.days(1);
    expect(await site.claim()).toEqual(no("other-deployment"));
    await staging.drop("same in both");
    await staging.days(9);
    expect(await staging.claim()).toEqual(no("conflict"));
    expect(files(r2)).toHaveLength(9);

    await site.takeOver();
    await staging.days(9);
    expect(await staging.claim()).toEqual(no("other-deployment"));
    await site.days(9);
    expect(files(r2)).toHaveLength(9);
  });
});

describe.skipIf(!server)("Deletion stops", { timeout: 40000 }, () => {
  const cases: [string, Reason, (r2: R2Server, site: Site) => unknown][] = [
    ["is gone", "marker-missing", (r2) => r2.objects.delete(MARKER)],
    ["is empty", "unreachable", (r2) => mark(r2, "")],
    ["is not JSON", "unreachable", (r2) => mark(r2, "<html>")],
    ["is of a later version", "unreachable", (r2) => alter(r2, { version: 2 })],
    ["is too large", "unreachable", (r2) => mark(r2, "x".repeat(20000))],
    [
      "names another deployment",
      "other-deployment",
      (r2) => alter(r2, { deployment: randomUUID() }),
    ],
    [
      "names a database that is not known",
      "other-database",
      (r2) => alter(r2, { database: digest("another") }),
    ],
    [
      "names another workspace",
      "other-workspace",
      (r2) => alter(r2, { workspace: randomUUID() }),
    ],
    [
      "names another bucket",
      "other-bucket",
      (r2) => alter(r2, { bucket: digest("another") }),
    ],
    [
      "has moved on without this database",
      "stale",
      (r2) => alter(r2, { nonce: randomUUID() }),
    ],
    [
      "is right, but the workspace was replaced",
      "other-workspace",
      (_, { db }) => db.write((s) => void (s.id = randomUUID())),
    ],
  ];
  it.each(cases)("when the marker %s", async (_, reason, change) => {
    const { r2, site } = await production();
    await site.drop("file 0");
    await site.days(1);
    await change(r2, site);
    const before = r2.objects.get(MARKER)?.bytes;
    await site.days(9);
    expect(await site.verify()).toEqual(no(reason));
    expect(await site.claim()).toEqual(no(reason));
    expect((await site.owner.status()).standing).toEqual(no(reason));
    expect(files(r2)).toHaveLength(8);
    expect(r2.counts.delete.requests).toBe(0);
    // Nobody but a person repairs it.
    expect(r2.objects.get(MARKER)?.bytes).toEqual(before);
    // People go on using their files.
    const key = await site.upload("new");
    expect(await site.objects.get(key, "ada")).toEqual(Buffer.from("new"));

    if (r2.objects.get(MARKER)?.bytes.length === 20000)
      // Not even read, so somebody has to remove it first.
      r2.objects.delete(MARKER);
    await site.takeOver();
    expect(await site.claim()).toEqual(yes);
    // What was known before is not trusted, so a person decides about it.
    await site.days(9);
    expect(files(r2)).toHaveLength(9);
    const [{ id, objects }] = (await site.care.cleanup()).proposals;
    expect(objects.map((o) => o.key)).toEqual([keyOf("file 0")]);
    await site.care.approve(id, "admin");
    await site.days(1);
    expect(files(r2)).toHaveLength(8);
  });

  it("when the bucket, the database or an allowance does not answer", async () => {
    const { r2, book, site } = await production();
    for (const fault of [{ status: 500 }, { reset: true }, { status: 403 }]) {
      r2.fault("get", fault);
      expect(await site.claim()).toEqual(no("unreachable"));
      r2.fault("get", fault);
      expect(await site.verify()).toEqual(no("unreachable"));
    }
    r2.fault("list", { status: 500 });
    expect(await site.claim()).toEqual(no("unreachable"));
    await site.care.hold(true, "admin");
    expect(await site.claim()).toEqual(no("unreachable"));
    await site.care.hold(false, "admin");
    const line = await book.link();
    const cut = await start(book, r2, { ledger: book.open(line.url, 300) });
    line.cut();
    expect(await cut.claim()).toEqual(no("unreachable"));
    expect(await cut.verify()).toEqual(no("unreachable"));
    const { standing } = await cut.owner.status();
    expect(standing).toEqual(no("unreachable"));
    expect(await site.claim()).toEqual(yes);
  });

  it("when the database was restored in place", async () => {
    const { r2, book, site } = await production();
    const old = await copy(book);
    await site.drop("file 0");
    await site.days(2);
    const later = await site.upload("after the backup");
    // Everything as it was, at the same address.
    await transfer(old, book);
    const restored = await start(book, r2);
    await restored.drop("file 1");
    await restored.days(9);
    expect(await restored.claim()).toEqual(no("stale"));
    expect(files(r2)).toHaveLength(9);
    await restored.takeOver();
    expect(await restored.claim()).toEqual(yes);
    await restored.days(9);
    expect(files(r2)).toContain(later);
    expect(files(r2)).toHaveLength(9);
  });

  it("when the workspace row was lost, also once people use the new one", async () => {
    const { r2, book, site } = await production();
    const before = files(r2);
    const lost = site.id();
    await book.sql`DELETE FROM krab_workspace`;
    // Still running, and it cannot tell what is in use.
    await site.days(9);
    // A restart creates the row again, without any project.
    const next = await start(book, r2);
    expect(next.db.read().projects).toEqual([]);
    await next.days(9);
    await next.upload("new");
    expect(next.id()).not.toBe(lost);
    await next.days(9);
    expect(await next.claim()).toEqual(no("other-workspace"));
    const all = [...before, keyOf("new")].sort();
    expect(files(r2)).toEqual(all);
    expect(r2.counts.delete.requests).toBe(0);

    // Even if a person says that this is right, each old file needs approval.
    await next.takeOver();
    expect(await next.claim()).toEqual(yes);
    await next.days(9);
    expect(files(r2)).toEqual(all);
    const { proposals } = await next.care.cleanup();
    expect(proposals.map((p) => p.objects.map((o) => o.key).sort())).toEqual([
      before,
    ]);
  });

  it("when the database is used with another bucket", async () => {
    const { r2, book, site } = await production();
    const second = await bucket("second");
    const moved = await start(book, second);
    expect(await moved.claim()).toEqual(no("other-bucket"));
    expect(second.objects.size).toBe(0);
    // Its new bucket belongs to somebody, who has to know.
    const other = await production(second);
    expect(await moved.claim()).toEqual(no("other-bucket"));
    expect(await other.site.claim()).toEqual(no("conflict"));
    // The first bucket is not affected by all this.
    expect(await site.claim()).toEqual(yes);
    expect(notes(r2)).toEqual([]);
  });

  it("until a new workspace has an ID", async () => {
    const r2 = await bucket();
    const book = await books({ limits: plenty, inventoried: false });
    const site = await start(book, r2);
    expect(site.id()).toBe(undefined);
    await site.care.run();
    // Bound before the first upload, and before anybody saved anything.
    expect(marker(r2)).toMatchObject({ workspace: null });
    expect(await site.claim()).toEqual(no("unprovisioned"));
    await expect(site.takeOver()).rejects.toMatchObject({ statusCode: 409 });
    await site.upload("first");
    expect(await site.claim()).toEqual(yes);
    expect(marker(r2)).toMatchObject({ workspace: site.id() });
  });
});

describe.skipIf(!server)("The rightful owner", { timeout: 40000 }, () => {
  it("goes on deleting after restarts and through Neon's pooler", async () => {
    const r2 = await bucket();
    const book = await books({ limits: plenty, inventoried: false });
    const at = (host: string) => {
      const address = new URL(book.url);
      address.hostname = host;
      return start(book, r2, { database: address.href });
    };
    let site = await at("ep-cool-1.eu.neon.tech");
    await site.care.run();
    for (const name of eight) await site.upload(name);
    await site.drop("file 0");
    await site.days(4);
    site = await at("ep-cool-1-pooler.EU.neon.tech");
    await site.days(6);
    expect(files(r2)).toHaveLength(7);
    // A branch has an endpoint of its own.
    const branch = await at("ep-warm-2-pooler.eu.neon.tech");
    expect(await branch.verify()).toEqual(no("other-database"));
    expect(site.errors).toEqual([]);
  });

  it("is two coordinators at once during a deployment", async () => {
    const { r2, book, site } = await production();
    const next = await start(book, r2);
    for (let round = 0; round < 15; round++) {
      const both = [site.claim(), next.claim(), next.verify(), site.verify()];
      // Giving up for now is allowed. Taking the other for a stranger is not.
      for (const standing of await Promise.all(both))
        if (!standing.owner) expect(standing).toEqual(no("unreachable"));
      expect(await site.verify()).toEqual(yes);
    }
    expect(await next.claim()).toEqual(yes);
    expect(await site.claim()).toEqual(yes);
    expect(notes(r2)).toEqual([]);
  });

  it("is not taken for old when the other coordinator moves on meanwhile", async () => {
    const { r2, book, site } = await production();
    const remote = client(r2);
    let once = true;
    const place = { bucketName: r2.bucket, host: r2.host };
    const slow = ownership(
      book.open(),
      {
        ...remote,
        // Between its question to the bucket and that to the database.
        async read(key) {
          const seen = await remote.read(key);
          if (once) {
            once = false;
            expect(await site.claim()).toEqual(yes);
          }
          return seen;
        },
      },
      { database: book.url, site: "", ...place },
    );
    expect(await slow.verify(site.id())).toEqual(yes);
    once = true;
    expect(await slow.claim(site.id())).toEqual(yes);
    expect(notes(r2)).toEqual([]);
  });

  it("recognises itself after a crash between database and marker", async () => {
    const { r2, book, site } = await production();
    const place = { bucketName: r2.bucket, host: r2.host };
    const remote = client(r2);
    const crashing = ownership(
      book.open(),
      {
        ...remote,
        // It ends before it can look what became of its request.
        async put(...args) {
          await remote.put(...args).catch(() => {});
          throw Error("Crashed");
        },
      },
      { database: book.url, site: "", ...place },
    );
    for (const fault of [{}, { reset: true }, { reset: true, stored: true }]) {
      r2.fault("put", fault);
      expect(await crashing.claim(site.id())).toEqual(no("unreachable"));
      expect((await book.rows("r2_owner"))[0].next).not.toBe(null);
      expect(await site.verify()).toEqual(yes);
      expect(await site.claim()).toEqual(yes);
    }
    // An answer that was lost does not even need a second run.
    r2.fault("put", { reset: true, stored: true });
    expect(await site.claim()).toEqual(yes);
    expect(notes(r2)).toEqual([]);
  });

  it("finishes a first binding that was interrupted, but a copy does not", async () => {
    const r2 = await bucket();
    const book = await books({ limits: plenty, inventoried: false });
    const site = await start(book, r2);
    r2.fault("put", { status: 500 });
    await site.care.run();
    expect(r2.objects.has(MARKER)).toBe(false);
    for (const name of eight) await site.upload(name);
    const staging = await start(await copy(book), r2);
    expect(await staging.claim()).toEqual(no("unprovisioned"));
    const elsewhere = await start(book, await bucket("second"));
    expect(await elsewhere.claim()).toEqual(no("unprovisioned"));
    expect(await site.claim()).toEqual(yes);
    expect(await staging.claim()).toEqual(no("other-database"));
  });

  it("is one of two new deployments that start at the same moment", async () => {
    for (let round = 0; round < 5; round++) {
      const r2 = await bucket();
      const pair = await Promise.all(
        ["one", "two"].map(async (site) => {
          const book = await books({ limits: plenty, inventoried: false });
          return start(book, r2, { site });
        }),
      );
      for (const { db } of pair) await db.write(() => {});
      const claims = () => Promise.all(pair.map((site) => site.claim()));
      const first = await claims();
      expect(first.filter((s) => s.owner).length).toBeLessThanOrEqual(1);
      // Whoever lost has told the winner.
      expect(await claims()).toContainEqual(no("other-deployment"));
      expect(await claims()).toContainEqual(no("conflict"));
      expect(notes(r2)).toHaveLength(1);
    }
  });

  it("is who came first, also if the other had seen no marker", async () => {
    const r2 = await bucket();
    const open = async () => {
      const book = await books({ limits: plenty, inventoried: false });
      const site = await start(book, r2);
      await site.db.write(() => {});
      return site;
    };
    const [late, early] = [await open(), await open()];
    const held = gate();
    r2.fault("put", { wait: held.pass });
    const claiming = late.claim();
    await held.arrived;
    expect(await early.claim()).toEqual(yes);
    const { deployment } = marker(r2);
    held.open();
    expect(await claiming).toEqual(no("other-deployment"));
    expect(marker(r2).deployment).toBe(deployment);
    // Without uploads too, a marker that is gone is not simply made again.
    r2.objects.delete(MARKER);
    expect(await early.claim()).toEqual(no("marker-missing"));
    expect(r2.objects.has(MARKER)).toBe(false);
  });

  it("is known without the right to read the server's identity", async () => {
    const { r2, book, site } = await production();
    const role = "krab_" + randomUUID().replaceAll("-", "");
    const url = new URL(book.url);
    url.username = role;
    url.password = randomUUID();
    const admin = postgres(book.url, { max: 1, onnotice: () => {} });
    await admin.unsafe(`
      CREATE ROLE ${role} LOGIN PASSWORD '${url.password}';
      REVOKE EXECUTE ON FUNCTION pg_control_system() FROM PUBLIC;
      GRANT ALL ON ALL TABLES IN SCHEMA public TO ${role}`);
    onTestFinished(async () => {
      await admin.unsafe(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
      await admin.end();
    });
    const limited = () => start(book, r2, { ledger: book.open(url.href) });
    // Less is known than before, so it is not taken for the same.
    const one = await limited();
    expect(await one.claim()).toEqual(no("other-database"));
    await one.takeOver();
    expect(await one.claim()).toEqual(yes);
    expect(await (await limited()).claim()).toEqual(yes);
    expect(await site.verify()).toEqual(no("other-database"));
  });
});

describe.skipIf(!server)("KRAB's notes in the bucket", () => {
  it("are paid for, small, without secrets, and no files", async () => {
    const { r2, book, site } = await production();
    const staging = await start(await copy(book), r2);
    const spent = async () => {
      const total = { classA: 0, classB: 0 };
      for (const { book } of [site, staging])
        for (const month of await book.rows("r2_month")) {
          total.classA += month.class_a;
          total.classB += month.class_b;
        }
      return total;
    };
    const [counted, billed] = [await spent(), r2.billed()];
    await staging.claim();
    r2.fault("get", { status: 403 });
    await site.claim();
    await site.claim();
    await site.takeOver();
    await staging.claim();
    const now = await spent();
    expect(r2.billed().classA).toBeGreaterThan(billed.classA + 3);
    expect(now.classA - counted.classA).toBe(
      r2.billed().classA - billed.classA,
    );
    expect(now.classB - counted.classB).toBe(
      r2.billed().classB - billed.classB,
    );

    const text = r2.objects.get(MARKER)!.bytes.toString();
    expect(text.length).toBeLessThan(600);
    const { hostname, pathname } = new URL(book.url);
    for (const secret of [hostname, pathname.slice(1), r2.host, r2.bucket])
      expect(text).not.toContain(secret);
    await inventory(site.usage, site.remote);
    const known = (await book.rows("r2_object")).map((row) => row.key);
    expect(known.sort()).toEqual(files(r2));
    expect((await book.state()).stored_bytes).toBe(r2.size());
  });

  it("are not written by an archive run", async () => {
    const r2 = await bucket();
    const book = await books({ limits: plenty, inventoried: false });
    const site = await start(book, r2);
    await site.care.prepare();
    await site.objects.put(Buffer.from("restored"), "ada");
    expect([...r2.objects.keys()]).toEqual([keyOf("restored")]);
  });

  it("say nothing about a copy to its administrators", async () => {
    const { r2, book, site } = await production();
    expect((await site.owner.status()).standing).toEqual(yes);
    const staging = await start(await copy(book), r2);
    expect(await staging.owner.status()).toEqual({
      standing: null,
      checked: null,
      others: [],
    });
  });
});
