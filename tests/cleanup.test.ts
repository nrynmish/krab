// What cleanup may delete by itself, what waits for an administrator, and what
// happens when the workspace, the bucket or another coordinator is not as
// expected. On real PostgreSQL and a server that speaks S3.
import postgres from "postgres";
import { describe, expect, it, onTestFinished } from "vitest";
import { keys } from "../apps/api/src/backup";
import { createProject } from "../apps/api/src/documents";
import { ledger } from "../apps/api/src/ledger";
import { migrate } from "../apps/api/src/migrate";
import {
  ownership as real,
  RESERVED,
  type Ownership,
  type Standing,
} from "../apps/api/src/ownership";
import { digest, enqueue } from "../apps/api/src/queue";
import { metered } from "../apps/api/src/quota";
import { client, type Client } from "../apps/api/src/r2";
import { postgresStore, store } from "../apps/api/src/storage";
import { upkeep } from "../apps/api/src/upkeep";
import { database, gate, server } from "./coordinator";
import { r2Server } from "./r2-server";

const MINUTE = 60000,
  DAY = 1440 * MINUTE;
const refusal: Standing = {
  owner: false,
  reason: "other-workspace",
  detail: "Another workspace.",
};
const asset = (object: string) => ({
  id: crypto.randomUUID(),
  kind: "asset" as const,
  path: object + ".png",
  object,
});

async function site(options: Parameters<typeof r2Server>[0] = {}) {
  const { url } = await database("postgres");
  await migrate(url);
  const r2 = await r2Server(options);
  onTestFinished(r2.close);
  const sql = postgres(url, { max: 2 });
  onTestFinished(() => sql.end());
  const clock = { now: Date.UTC(2027, 0, 10) };
  // Belongs to the first workspace that asks, as in production.
  const bound: { workspace?: string; lost?: boolean; checks: number } = {
    checks: 0,
  };
  const check = async (workspace?: string): Promise<Standing> => {
    bound.checks++;
    if (!workspace || bound.lost) return refusal;
    bound.workspace ??= workspace;
    return bound.workspace === workspace ? { owner: true } : refusal;
  };
  const ownership: Ownership = {
    claim: check,
    verify: check,
    status: async () => ({ standing: null, checked: null, others: [] }),
    takeOver: async (workspace) => void (bound.workspace = workspace),
  };
  const errors: { task?: string; err?: Error }[] = [];
  /** One more coordinator, or the same one after a restart. */
  async function open({
    change = (c: Client) => c,
    now = () => clock.now,
    owns = ownership as Ownership | null,
  } = {}) {
    const usage = ledger(url, { now: () => new Date(now()) });
    const db = await store(postgresStore(url));
    const bucket = change(client(r2));
    const log = { error: (details: object) => void errors.push(details) };
    const care = upkeep(usage, bucket, db, log, {
      ownership: owns ?? undefined,
    });
    onTestFinished(async () => {
      await care.stop();
      await db.close();
    });
    return { care, db, files: metered(bucket, usage, log), usage };
  }
  type Coordinator = Awaited<ReturnType<typeof open>>;
  const days = async ({ care }: Coordinator, count: number) => {
    for (let day = 0; day < count; day++) {
      clock.now += DAY;
      await care.run();
    }
  };
  /** Store files, and use them in a project of the workspace. */
  async function keep(c: Coordinator, names: string[], project = "main") {
    const stored: string[] = [];
    for (const name of names)
      stored.push(await c.files.put(Buffer.from(name), "ann"));
    await c.db.write((s) => {
      let p = s.projects.find((p) => p.name === project);
      if (!p) s.projects.push((p = createProject("ann", project, "blank")));
      p.files.push(...stored.map(asset));
    });
    return stored;
  }
  const remove = ({ db }: Coordinator, gone: string[]) =>
    db.write((s) => {
      for (const p of s.projects)
        p.files = p.files.filter((f) => !gone.includes(f.object ?? ""));
    });
  const first = await open();
  await first.care.run();
  return {
    ...first,
    first,
    bound,
    clock,
    days: (count: number, c = first) => days(c, count),
    errors,
    open,
    pass: (ms: number) => void (clock.now += ms),
    r2,
    remove: (gone: string[], c = first) => remove(c, gone),
    row: async (key: string) =>
      (await sql`SELECT * FROM r2_object WHERE key = ${key}`)[0],
    sql,
    use: (names: string[], project?: string, c = first) =>
      keep(c, names, project),
    pending: async () => (await first.care.cleanup()).proposals,
  };
}
const names = (count: number, prefix = "file") =>
  Array.from({ length: count }, (_, n) => `${prefix} ${n}`);

describe.skipIf(!server)("Cleanup by itself", { timeout: 30000 }, () => {
  it("deletes a few unused files after a week, and asks nobody", async () => {
    const s = await site();
    const kept = await s.use(names(10));
    const gone = await s.use(names(3, "old"));
    await s.remove(gone);
    await s.days(7);
    expect(s.r2.objects.size).toBe(13);
    await s.days(1);
    expect([...s.r2.objects.keys()].sort()).toEqual(kept.sort());
    expect(await s.pending()).toEqual([]);
    expect(s.errors).toEqual([]);
  });

  it("deletes nothing without knowing whose bucket it is", async () => {
    const s = await site();
    await s.use(names(10));
    await s.remove(await s.use(names(1, "old")));
    const alone = await s.open({ owns: null });
    await s.days(9, alone);
    s.bound.lost = true;
    await s.days(2);
    expect(s.r2.objects.size).toBe(11);
    // Neither does it keep the key of an interrupted deletion blocked.
    await s.sql`UPDATE r2_object SET deleting = true WHERE key = ${digest("old 0")}`;
    s.pass(MINUTE);
    await s.care.run();
    await s.files.put(Buffer.from("old 0"), "ann");
  });

  it("stops when the bucket is lost between two batches", async () => {
    const s = await site();
    await s.use(names(90));
    await s.remove(await s.use(names(25, "old")));
    await s.days(7);
    const check = s.r2.fault("delete", {
      wait: async () => void (s.bound.lost = true),
    });
    await s.days(1);
    expect(check.left()).toBe(0);
    expect(s.r2.objects.size).toBe(95);
  });
});

describe.skipIf(!server)("A workspace that is", { timeout: 30000 }, () => {
  it("missing deletes nothing, also after a restart and when used again", async () => {
    const s = await site();
    await s.use(names(8));
    await s.days(1);
    await s.sql`DELETE FROM krab_workspace`;
    await s.days(9);
    const next = await s.open();
    await s.days(9, next);
    // Somebody signs in, so the new row is saved and gets an ID of its own.
    await next.db.write((w) => {
      w.projects.push(createProject("ann", "New", "blank"));
    });
    await s.days(9, next);
    expect(s.r2.objects.size).toBe(8);
    expect(await s.pending()).toEqual([]);
  });

  it("empty deletes nothing until exactly that is approved", async () => {
    const s = await site();
    const stored = await s.use(names(3));
    await s.db.write((w) => void (w.projects = []));
    await s.days(20);
    expect(s.r2.objects.size).toBe(3);
    const [proposal, ...more] = await s.pending();
    expect(more).toEqual([]);
    expect(proposal).toMatchObject({ kind: "large", total: 3 });
    expect(proposal.objects.map((o) => o.key).sort()).toEqual(stored.sort());
    // Said once, not every day.
    expect(s.errors).toHaveLength(1);
    await s.care.approve(proposal.id, "founder");
    await s.care.tick();
    expect(s.r2.objects.size).toBe(0);
    expect(await s.pending()).toEqual([]);
  });

  it("not readable deletes nothing", async () => {
    const s = await site();
    await s.use(names(10));
    await s.remove(await s.use(names(2, "old")));
    await s.days(7);
    // The database answers everything but the question about the workspace.
    await s.sql`ALTER TABLE krab_workspace RENAME TO elsewhere`;
    await s.days(1);
    expect(s.errors.length).toBeGreaterThan(0);
    await s.sql`ALTER TABLE elsewhere RENAME TO krab_workspace`;
    s.errors.length = 0;
    // A reference that is no key: the list cannot be complete.
    await s.db.write((w) => void w.projects[0].files.push(asset("damaged")));
    await s.days(2);
    expect(s.errors.map((e) => e.err?.message)).toContain("Invalid object key");
    expect(s.r2.objects.size).toBe(12);
    await s.remove(["damaged"]);
    await s.days(1);
    expect(s.r2.objects.size).toBe(10);
  });

  it("replaced during a batch keeps the rest", async () => {
    const s = await site();
    await s.use(names(90));
    await s.remove(await s.use(names(25, "old")));
    await s.days(7);
    // One that has saved nothing yet loads whatever is there.
    const next = await s.open();
    // The first batch has 20. Before the second the row is another one.
    let left = 20;
    s.r2.fault(
      "delete",
      {
        wait: async () => {
          if (--left) return;
          await s.sql`UPDATE krab_workspace SET generation = generation + 1,
            data = jsonb_set(data, '{id}', '"other"')`;
        },
      },
      { times: 20 },
    );
    await s.days(1, next);
    expect(s.r2.objects.size).toBe(95);
    expect(await s.sql`SELECT 1 FROM r2_object WHERE deleting`).toHaveLength(0);
  });
});

describe.skipIf(!server)("A listing that fails half way", () => {
  it("deletes nothing until a listing is complete", async () => {
    const s = await site({ page: 4 });
    const kept = await s.use(names(10));
    const old = await s.use(names(2, "old"));
    await s.remove(old);
    await s.days(7);
    const listed = s.r2.counts.list.requests;
    s.r2.fault("list", {}, { times: 1 });
    s.r2.fault("list", { status: 503 });
    await s.days(1);
    expect(s.r2.counts.list.requests).toBe(listed + 2);
    expect(s.errors).toMatchObject([{ task: "inventory" }]);
    for (const key of [...kept, ...old]) expect(await s.row(key)).toBeTruthy();
    expect(s.r2.objects.size).toBe(12);
    expect(s.r2.counts.delete.requests).toBe(0);
    // Tried again soon, and cleanup need not wait for the next day.
    s.pass(MINUTE);
    await s.care.run();
    expect([...s.r2.objects.keys()].sort()).toEqual(kept.sort());
  });
});

describe.skipIf(!server)("Large deletions", { timeout: 60000 }, () => {
  /** As if they had been uploaded a month ago, and never used. */
  async function fill(s: Awaited<ReturnType<typeof site>>, all: string[]) {
    const at = new Date(s.clock.now - 30 * DAY);
    for (const name of all)
      s.r2.objects.set(digest(name), {
        bytes: Buffer.from(name),
        modified: at,
      });
    await s.sql`
      INSERT INTO r2_object (key, bytes, person, source, stored, touched)
      SELECT key, bytes, 'ann', 'upload', ${at}, ${at}
      FROM unnest(${all.map((n) => digest(n))}::text[],
        ${all.map((n) => n.length)}::bigint[]) AS t (key, bytes)`;
  }

  it("wait, and are approved list by list", async () => {
    const s = await site();
    await s.use(names(5));
    await fill(s, names(620, "old"));
    await s.days(8);
    expect(s.r2.objects.size).toBe(625);
    expect(s.r2.counts.delete.requests).toBe(0);
    const [first] = await s.pending();
    expect(first).toMatchObject({ kind: "large", total: 620 });
    expect(first.objects).toHaveLength(500);
    await s.care.approve(first.id, "founder");
    // The administrator decided about these and about no others.
    while (s.r2.objects.size > 125) {
      const before = s.r2.objects.size;
      s.pass(MINUTE);
      await s.care.run();
      expect(s.r2.objects.size).toBeLessThan(before);
    }
    for (const { key } of first.objects)
      expect(s.r2.objects.has(key)).toBe(false);
    await s.days(2);
    expect(s.r2.objects.size).toBe(125);
    expect((await s.pending())[0]).toMatchObject({ total: 120 });
  });

  it("of more than a hundred wait, though they are a small share", async () => {
    const s = await site();
    await s.use(["used"]);
    await fill(s, names(700, "big"));
    // Most of them are in use.
    await s.db.write((w) => {
      w.projects[0].files.push(
        ...names(599, "big").map((n) => asset(digest(n))),
      );
    });
    await s.days(8);
    expect(s.r2.objects.size).toBe(701);
    expect((await s.pending())[0]).toMatchObject({ kind: "large", total: 101 });
    // One less is ordinary.
    await s.db.write((w) => {
      w.projects[0].files.push(asset(digest("big 699")));
    });
    await s.days(1);
    expect(s.r2.objects.size).toBe(601);
    expect(await s.pending()).toEqual([]);
  });

  it("cannot be split into small steps", async () => {
    const s = await site();
    const stored = await s.use(names(60));
    for (let day = 0; day < 20; day++) {
      await s.remove(stored.splice(0, 3));
      await s.days(1);
    }
    // A quarter within a week is where it stops.
    expect(s.r2.objects.size).toBeGreaterThan(40);
    expect((await s.pending())[0]).toMatchObject({ kind: "large" });
    for (const { object } of s.db.read().projects[0].files)
      if (object) expect(s.r2.objects.has(object)).toBe(true);
  });
});

describe.skipIf(!server)("An approval", { timeout: 30000 }, () => {
  /** Ten files that nobody uses, waiting for a decision. */
  async function waiting() {
    const s = await site();
    await s.use(names(4));
    const old = await s.use(names(10, "old"));
    await s.remove(old);
    await s.days(8);
    const [proposal] = await s.pending();
    return { ...s, old, proposal };
  }

  it("covers nothing that is found or freed later", async () => {
    const s = await waiting();
    const later = digest("later");
    s.r2.objects.set(later, {
      bytes: Buffer.from("later"),
      modified: new Date(s.clock.now - 90 * DAY),
    });
    s.r2.objects.set("backups/database.sql", {
      bytes: Buffer.from("1"),
      modified: new Date(s.clock.now - 90 * DAY),
    });
    await s.care.reconcile();
    await s.care.approve(s.proposal.id, "founder");
    const more = await s.use(names(6, "more"));
    await s.remove(more);
    await s.days(1);
    for (const key of s.old) expect(s.r2.objects.has(key)).toBe(false);
    await s.days(8);
    for (const key of [later, "backups/database.sql", ...more])
      expect(s.r2.objects.has(key)).toBe(true);
    // Each has to be decided on its own. What KRAB cannot have made is no
    // question at all.
    const open = await s.pending();
    expect(open.map((p) => p.kind).sort()).toEqual(["found", "large"]);
    const found = open.find((p) => p.kind === "found")!;
    expect(found.objects.map((o) => o.key)).toEqual([later]);
    await s.care.approve(found.id, "founder");
    await s.care.tick();
    expect(s.r2.objects.has(later)).toBe(false);
    for (const key of more) expect(s.r2.objects.has(key)).toBe(true);
  });

  it("ends for a file that is uploaded or used again", async () => {
    const s = await waiting();
    const [again, used, ...rest] = s.old;
    await s.care.approve(s.proposal.id, "founder");
    const index = names(10, "old").findIndex((n) => digest(n) === again);
    await s.files.put(Buffer.from(names(10, "old")[index]), "bob");
    await s.db.write((w) => void w.projects[0].files.push(asset(used)));
    await s.days(1);
    expect(s.r2.objects.has(again)).toBe(true);
    expect(s.r2.objects.has(used)).toBe(true);
    for (const key of rest) expect(s.r2.objects.has(key)).toBe(false);
    // Unused again, they need a new week, and a new decision.
    await s.remove([used]);
    await s.days(6);
    expect(s.r2.objects.size).toBe(6);
  });

  it("does not come back to life when a file is unused again", async () => {
    const s = await site();
    await s.use(names(4));
    const found = [digest("one"), digest("two")];
    for (const [n, name] of ["one", "two"].entries())
      s.r2.objects.set(found[n], {
        bytes: Buffer.from(name),
        modified: new Date(s.clock.now - 90 * DAY),
      });
    await s.days(9);
    const [first] = await s.pending();
    expect(first.objects.map((o) => o.key).sort()).toEqual(found.sort());
    // One is used in a project, the other one is uploaded.
    await s.care.approve(first.id, "founder");
    await s.db.write((w) => {
      w.projects[0].files.push(asset(digest("one")));
    });
    await s.files.put(Buffer.from("two"), "ann");
    await s.days(1);
    await s.remove(found);
    await s.days(9);
    for (const key of found) expect(s.r2.objects.has(key)).toBe(true);
    const [second] = await s.pending();
    expect(second.id).not.toBe(first.id);
    expect(second.total).toBe(2);
  });

  it("is refused once the list has been replaced or decided", async () => {
    const s = await waiting();
    const more = await s.use(names(3, "more"));
    await s.remove(more);
    await s.days(8);
    const [current] = await s.pending();
    expect(current.id).not.toBe(s.proposal.id);
    for (const id of [s.proposal.id, crypto.randomUUID()])
      for (const decide of [s.care.approve, s.care.dismiss])
        await expect(decide(id, "founder")).rejects.toMatchObject({
          statusCode: 409,
        });
    await s.care.dismiss(current.id, "founder");
    await expect(s.care.approve(current.id, "founder")).rejects.toMatchObject({
      statusCode: 409,
    });
    // Kept, and asked about again after a month. Never deleted without that.
    await s.days(29);
    expect(await s.pending()).toEqual([]);
    await s.days(3);
    expect((await s.pending())[0]).toMatchObject({ kind: "found", total: 13 });
    expect(s.r2.objects.size).toBe(17);
  });
});

describe.skipIf(!server)("A deletion that fails", { timeout: 30000 }, () => {
  it.each([
    ["refused", { status: 403 }],
    ["without an answer", { reset: true }],
  ])("for good, %s, holds up nothing else", async (_, fault) => {
    const s = await site();
    await s.use(names(90));
    const old = (await s.use(names(21, "old"))).sort();
    s.r2.fault("delete", fault, { times: 1e9, key: old[0] });
    await s.remove(old);
    await s.days(8);
    expect(s.r2.objects.size).toBe(91);
    // The next ones do not wait behind it either.
    await s.remove(await s.use(names(2, "next")));
    await s.days(8);
    expect(s.r2.objects.size).toBe(91);
    expect(s.r2.objects.has(old[0])).toBe(true);
  });

  it("because R2 is down costs a few attempts, not one for each", async () => {
    const s = await site();
    await s.use(names(90));
    await s.remove(await s.use(names(18, "old")));
    await s.days(7);
    const down = s.r2.fault("delete", { status: 503 }, { times: 1e9 });
    await s.days(1);
    expect(s.r2.counts.delete.requests).toBe(5);
    down.clear();
    await s.days(1);
    s.pass(16 * MINUTE);
    await s.care.run();
    expect(s.r2.objects.size).toBe(90);
  });
});

describe.skipIf(!server)("Coordinators", { timeout: 30000 }, () => {
  /** Ten used files and three that can go. */
  async function due() {
    const s = await site();
    await s.use(names(20));
    const old = await s.use(names(3, "old"));
    await s.remove(old);
    await s.days(7);
    s.pass(DAY);
    return { ...s, old };
  }

  it.each([
    ["", false],
    [", also if their clock stood still", true],
  ])("that were frozen delete nothing given back since%s", async (_, still) => {
    const s = await due();
    const asleepAt = s.clock.now;
    // Suspended after it has marked its batch, just before a deletion.
    const sleep = gate();
    let asleep = false;
    const frozen = await s.open({
      now: () => (still ? asleepAt : s.clock.now),
      change: (c) => ({
        ...c,
        async remove(key) {
          if (!asleep) {
            asleep = true;
            await c.remove(key);
            // The next one is confirmed only after waking up.
            await sleep.pass();
            return;
          }
          return c.remove(key);
        },
      }),
    });
    const batch = frozen.care.run();
    await sleep.arrived;
    s.pass(16 * MINUTE);
    await s.care.run();
    // Now another coordinator is done, and all files are uploaded and used.
    await s.use(names(3, "old"));
    const deleted = s.r2.counts.delete.requests;
    sleep.open();
    await batch;
    expect(s.r2.counts.delete.requests).toBe(deleted);
    for (const key of s.old) expect(s.r2.objects.has(key)).toBe(true);
    for (const key of keys(s.db.read()))
      expect(await s.row(key)).toMatchObject({ deleting: false });
  });

  it("at the same time delete each object once", async () => {
    const s = await due();
    const other = await s.open();
    await Promise.all([s.care.run(), other.care.run()]);
    expect(s.r2.objects.size).toBe(20);
    expect(s.r2.counts.delete.requests).toBe(3);
    expect(s.errors).toEqual([]);
  });

  it.each(["hold", "stop"] as const)(
    "end a batch at once on %s, and free the keys",
    async (how) => {
      const s = await due();
      const slow = gate();
      s.r2.fault("delete", { wait: slow.pass });
      const batch = s.care.run();
      await slow.arrived;
      const ended =
        how === "hold" ? s.care.hold(true, "founder") : s.care.stop();
      if (how === "hold") await ended;
      slow.open();
      await Promise.all([ended, batch]);
      expect(s.r2.counts.delete.requests).toBe(1);
      expect(s.r2.objects.size).toBe(22);
      const left = await s.sql`SELECT deleting FROM r2_object`;
      expect(left.filter((o) => o.deleting)).toEqual([]);
      expect(left).toHaveLength(22);
    },
  );

  it("race uploads of the same old files without losing one", async () => {
    const s = await site();
    const other = await s.open();
    await s.use(names(60));
    const old = names(8, "old");
    const sleep = (ms: number) =>
      new Promise<void>((done) => setTimeout(done, Math.random() * ms));
    s.r2.fault("delete", { wait: () => sleep(15) }, { times: 1e9 });
    let refused = 0;
    for (let round = 0; round < 25; round++) {
      for (const name of old) await s.files.put(Buffer.from(name), "ann");
      await s.remove(old.map((n) => digest(n)));
      const past = new Date(s.clock.now - 8 * DAY);
      await s.sql`UPDATE r2_object SET unreferenced = ${past}, touched = ${past}
        WHERE key = ANY(${old.map((n) => digest(n))}::text[])`;
      // What went in earlier rounds must not make this one look large.
      await s.sql`DELETE FROM r2_event`;
      await s.sql`UPDATE r2_state SET inventoried = ${new Date(s.clock.now - 2 * DAY)}`;
      s.pass(61 * MINUTE);
      await Promise.all([
        s.care.run(),
        other.care.run(),
        ...old.map(async (name, n) => {
          await sleep(120);
          try {
            const { files } = n % 2 ? s : other;
            const key = await files.put(Buffer.from(name), "ann");
            await sleep(20);
            await s.db.write((w) => void w.projects[0].files.push(asset(key)));
          } catch (error) {
            expect(error).toMatchObject({ statusCode: 503 });
            refused++;
          }
        }),
      ]);
      for (const key of keys(s.db.read()))
        expect(s.r2.objects.has(key)).toBe(true);
    }
    // Both happened: files that came back in time, and files that did not.
    expect(refused).toBeGreaterThan(0);
    expect(refused).toBeLessThan(25 * old.length);
  });
});

describe.skipIf(!server)("A copy of a database listed today", () => {
  it("asks whose bucket it is at its first run, and deletes nothing", async () => {
    const r2 = await r2Server();
    onTestFinished(r2.close);
    const now = Date.UTC(2027, 0, 10);
    async function start() {
      const { url } = await database("postgres");
      await migrate(url);
      const sql = postgres(url, { max: 1 });
      const usage = ledger(url, { now: () => new Date(now) });
      const bucket = client(r2);
      const place = { bucketName: r2.bucket, host: r2.host };
      const owner = real(usage, bucket, { database: url, site: url, ...place });
      const open = async () => {
        const db = await store(postgresStore(url));
        const log = { error: () => {} };
        const care = upkeep(usage, bucket, db, log, { ownership: owner });
        onTestFinished(() => db.close());
        return { care, db };
      };
      onTestFinished(async () => {
        await sql.end();
        await usage.close();
      });
      return { open, owner, sql };
    }
    const notes = () =>
      [...r2.objects.keys()].filter((k) => k.startsWith(RESERVED + "others/"));
    const original = await start();
    const { care, db } = await original.open();
    await db.write((w) => void w.projects.push(createProject("a", "A")));
    await care.run();
    const copy = await start();
    await (await copy.open()).db.write(() => {});
    for (const table of ["krab_workspace", "r2_state", "r2_owner"]) {
      const [{ rows }] = await original.sql.unsafe(
        `SELECT json_agg(t)::text AS rows FROM ${table} AS t`,
      );
      await copy.sql.unsafe(`DELETE FROM ${table}`);
      await copy.sql.unsafe(
        `INSERT INTO ${table} SELECT * FROM json_populate_recordset(NULL::${table}, $1::text::json)`,
        [rows],
      );
    }
    const staging = (await copy.open()).care;
    await staging.run();
    expect(notes()).toHaveLength(1);
    expect((await copy.owner.status()).standing).toMatchObject({
      owner: false,
      reason: "other-database",
    });
    // It is known now, so neither the next run nor a restart asks again.
    const asked = r2.log.length;
    await staging.run();
    await (await copy.open()).care.run();
    await (await original.open()).care.run();
    expect(r2.log).toHaveLength(asked);
    expect(r2.counts.delete.requests).toBe(0);
  });
});

describe.skipIf(!server)("Files in use", () => {
  it("are those of projects, versions, builds and their inputs", async () => {
    const s = await site();
    const [file, version, input, artifact, unused] = await s.use(
      ["file", "version", "input", "artifact", "unused"],
      "main",
    );
    await s.db.write((w) => {
      const p = w.projects[0];
      p.files = p.files.filter((f) => !f.object || f.object === file);
      p.versions.push({
        id: "v",
        name: "",
        created: 0,
        revision: 0,
        files: [asset(version)],
      });
      const queued = enqueue(p.id, 1, "pdflatex", []);
      queued.inputs = [{ path: "a.png", object: input }];
      const ready = enqueue(p.id, 1, "pdflatex", []);
      Object.assign(ready, { status: "ready", artifact });
      p.jobs.push(queued, ready);
    });
    await s.days(9);
    expect([...s.r2.objects.keys()].sort()).toEqual(
      [file, version, input, artifact].sort(),
    );
    expect(s.r2.objects.has(unused)).toBe(false);
  });
});
