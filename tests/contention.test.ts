// Many uploads at once, on real PostgreSQL behind a slow line and a server that
// speaks S3. Nobody else may have to wait for them, and every figure must agree
// with what that server received.
import { fork } from "node:child_process";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { recover } from "../apps/api/src/cleanup";
import type { Ledger, Limits } from "../apps/api/src/ledger";
import { digest } from "../apps/api/src/queue";
import {
  cancel,
  charge,
  metered,
  refund,
  reserve,
  settle,
  type Upload,
} from "../apps/api/src/quota";
import { client } from "../apps/api/src/r2";
import type { Result, Work } from "./contention-worker";
import { gate, server } from "./coordinator";
import { books, MINUTE, plenty } from "./ledgers";
import { r2Server } from "./r2-server";

const text = (value: string) => Buffer.from(value);
const times = <T>(count: number, run: (n: number) => T) =>
  Array.from({ length: count }, (_, n) => run(n));
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Milliseconds in each direction, so 20 for each round trip. */
const FAR = 10;
/** Far above what was measured, and below the first timeout of the database. */
const BRIEF = 3000;

async function setup(options: Parameters<typeof books>[0] = {}) {
  const book = await books({ limits: plenty, ...options });
  const { limits = plenty } = options;
  const r2 = await r2Server();
  onTestFinished(r2.close);
  const bucket = client(r2),
    errors: string[] = [];
  const log = {
    error: (_: object, message: string) => void errors.push(message),
  };
  const through = (ledger: Ledger) => metered(bucket, ledger, log);
  /** One more process with connections of its own. */
  async function start() {
    const { url } = await book.link(FAR);
    const settings = { ...r2, database: url, now: book.clock.now, limits };
    const child = fork(
      "tests/contention-worker.ts",
      [JSON.stringify(settings)],
      { execArgv: ["--import", "tsx", "--no-warnings"] },
    );
    onTestFinished(() => void child.kill("SIGKILL"));
    const answer = <T>() =>
      new Promise<T>((resolve, reject) => {
        const ended = () => reject(Error("The process has ended"));
        child.once("exit", ended);
        child.once("message", (value) => {
          child.off("exit", ended);
          resolve(value as T);
        });
      });
    await answer();
    return {
      run(work: Work[]) {
        const results = answer<Result[]>();
        child.send(work);
        return results;
      },
      kill: () => child.kill("SIGKILL"),
    };
  }
  /** The books agree with the bucket, object by object. */
  async function stored() {
    await book.consistent();
    const rows = await book.rows("r2_object");
    expect(new Map(rows.map((o) => [o.key, o.bytes]))).toEqual(
      new Map([...r2.objects].map(([key, o]) => [key, o.bytes.length])),
    );
    const state = await book.state();
    expect(state.stored_bytes).toBe(r2.size());
    return state;
  }
  /** And with the bill, which only a process that was killed can pass. */
  async function audit() {
    const { class_a, class_b } = (await book.month())!;
    expect({ classA: class_a, classB: class_b }).toEqual(r2.billed());
    return stored();
  }
  return { ...book, r2, bucket, errors, through, start, stored, audit };
}
/** Read again and again, as somebody else does, until `work` has ended. */
async function meanwhile(work: Promise<unknown>, read: () => Promise<unknown>) {
  let running = true;
  const end = () => void (running = false);
  work.then(end, end);
  const waits: Promise<number>[] = [];
  while (running) {
    const start = performance.now();
    waits.push(read().then(() => performance.now() - start));
    await pause(50);
  }
  return Promise.all(waits);
}

describe.skipIf(!server)("200 uploads at once", { timeout: 30000 }, () => {
  it.each([
    ["one person", 1],
    ["fifty people", 50],
  ])("by %s all succeed, and others can read meanwhile", async (_, people) => {
    const { open, link, through, audit, errors, sql, r2 } = await setup();
    const ledger = open((await link(FAR)).url);
    const files = through(ledger);
    const known = await files.put(text("known"), "reader");
    const before = ledger.calls;
    const uploads = Promise.all(
      times(200, (n) => files.put(text("file " + n), "p" + (n % people))),
    );
    const waits = await meanwhile(uploads, () => files.get(known, "reader"));
    await uploads;
    expect(Math.max(...waits)).toBeLessThan(BRIEF);
    // Two for each upload would be 400.
    expect(ledger.calls - before - waits.length).toBeLessThan(40);
    expect(errors).toEqual([]);
    expect(r2.counts.put.requests).toBe(201);
    expect(await audit()).toMatchObject({ reserved_bytes: 0 });
    const persons = await sql`
        SELECT count(*)::int AS people, min(class_a)::int AS least,
          max(class_a)::int AS most
        FROM r2_person_month WHERE person <> 'reader'`;
    const each = 200 / people;
    expect(persons).toMatchObject([{ people, least: each, most: each }]);
    const [events] = await sql`
        SELECT count(DISTINCT key)::int AS uploads FROM r2_event
        WHERE kind = 'upload'`;
    expect(events.uploads).toBe(201);
  });

  it("in four processes all succeed, and each can read meanwhile", async () => {
    const { start, open, through, audit } = await setup();
    const known = await through(open()).put(text("known"), "reader");
    const processes = await Promise.all(times(4, start));
    const work = processes.map(({ run }, p) =>
      run([
        ...times(50, (n) => ({
          op: "put" as const,
          person: "p" + p,
          value: `file ${p} ${n}`,
        })),
        ...times(5, () => ({
          op: "get" as const,
          person: "reader",
          value: known,
        })),
      ]),
    );
    const results = (await Promise.all(work)).flat();
    expect(results.filter((r) => r.error)).toEqual([]);
    const reads = results.filter((_, n) => n % 55 >= 50);
    expect(Math.max(...reads.map((r) => r.ms))).toBeLessThan(BRIEF);
    expect(await audit()).toMatchObject({ reserved_bytes: 0 });
  });

  it("are each accounted for as they end", async () => {
    const { open, link, through, r2, bucket, audit, month, state, sql, pass } =
      await setup();
    const ledger = open((await link(FAR)).url);
    const files = through(ledger);
    // Of every ten uploads, what R2 does with the first ones.
    const faults = [
      { status: 403 },
      { status: 412 },
      { status: 503 },
      { status: 500, stored: true },
      { reset: true },
      { reset: true, stored: true },
    ];
    const contents = times(200, (n) => text(`${n}`.padStart(100)));
    for (const [n, content] of contents.entries())
      if (faults[n % 10])
        r2.fault("put", faults[n % 10], { key: digest(content) });
    const known = await files.put(text("known"), "reader");
    const uploads = Promise.allSettled(
      contents.map((content, n) => files.put(content, "p" + (n % 7))),
    );
    await meanwhile(uploads, () => files.get(known, "reader"));
    const failed = (await uploads).map((r) => r.status === "rejected");
    expect(failed).toEqual(times(200, (n) => n % 10 < 6));
    // 80 are known to be stored and 80 may be. 20 were not billed.
    expect(await state()).toMatchObject({
      stored_bytes: 8005,
      reserved_bytes: 8000,
    });
    expect(await month()).toMatchObject({ class_a: 181 });
    pass(5 * MINUTE);
    expect(await recover(open(), bucket)).toEqual({
      stored: 40,
      cancelled: 40,
    });
    expect(await audit()).toMatchObject({
      stored_bytes: 12005,
      reserved_bytes: 0,
    });
    const persons = await sql`
      SELECT person, class_a FROM r2_person_month
      WHERE person LIKE 'p%' ORDER BY person`;
    const counted = (p: number) =>
      times(200, Number).filter((n) => n % 7 === p && n % 10 > 0).length;
    expect(persons.map((p) => p.class_a)).toEqual(times(7, counted));
  });
});

describe.skipIf(!server)("Processes together", { timeout: 30000 }, () => {
  it.each<[string, Partial<Limits>, string]>([
    [
      "storage",
      // The rest of 50 bytes is too small for another file.
      { storage: { warning: 9000, hard: 12050 } },
      "storage",
    ],
    ["operations", { classA: { warning: 100, hard: 120 } }, "classA"],
  ])("use up what is left of %s, and not more", async (_, some, resource) => {
    const limits = { ...plenty, ...some };
    const { start, sql, r2, audit, rows } = await setup({ limits });
    const processes = await Promise.all(times(4, start));
    const work = Promise.all(
      processes.map(({ run }, p) =>
        run(
          times(50, (n) => ({
            op: "put",
            person: "p" + p,
            value: `${p} ${n}`.padStart(100),
          })),
        ),
      ),
    );
    // What anyone could see at any time.
    await meanwhile(work, async () => {
      const [seen] = await sql`
          SELECT stored_bytes + reserved_bytes AS used,
            coalesce((SELECT max(class_a) FROM r2_month), 0) AS class_a
          FROM r2_state`;
      expect(seen.used).toBeLessThanOrEqual(limits.storage.hard);
      expect(seen.class_a).toBeLessThanOrEqual(limits.classA.hard);
    });
    const errors = (await work).flat().map((r) => r.error);
    expect(errors.filter((e) => !e)).toHaveLength(120);
    expect(errors.filter((e) => e === resource)).toHaveLength(80);
    // Nothing was sent that had been refused.
    expect(r2.counts.put.requests).toBe(120);
    expect(await audit()).toMatchObject({
      stored_bytes: 12000,
      reserved_bytes: 0,
    });
    const alerts = (await rows("r2_alert")).map(
      (a) => a.resource + " " + a.level,
    );
    expect(alerts.sort()).toEqual([resource + " hard", resource + " warning"]);
  });

  it("lose nothing when one is killed", async () => {
    const { start, r2, rows, state, month, pass, open, bucket, stored } =
      await setup();
    const [dying, other] = await Promise.all(times(2, start));
    // Nothing is answered, so that all of them are under way.
    const { open: answer, pass: wait } = gate();
    const contents = times(60, (n) => `dying ${n}`.padStart(100));
    for (const [n, value] of contents.entries())
      r2.fault(
        "put",
        { wait, stored: n % 2 === 0, reset: true },
        { key: digest(value) },
      );
    const put = (person: string) => (value: string) => ({
      op: "put" as const,
      person,
      value,
    });
    const lost = dying.run(contents.map(put("ann"))).catch(String);
    await expect
      .poll(() => r2.counts.put.requests, { timeout: 10000 })
      .toBe(60);
    dying.kill();
    expect(await lost).toContain("ended");
    answer();
    const others = times(60, (n) => `other ${n}`.padStart(100));
    const results = await other.run(others.map(put("bob")));
    expect(results.filter((r) => r.error)).toEqual([]);
    expect(await state()).toMatchObject({
      stored_bytes: 6000,
      reserved_bytes: 6000,
    });
    expect(await rows("r2_upload")).toHaveLength(60);
    pass(5 * MINUTE);
    expect(await recover(open(), bucket)).toEqual({
      stored: 30,
      cancelled: 30,
    });
    expect(await stored()).toMatchObject({
      stored_bytes: 9000,
      reserved_bytes: 0,
    });
    expect(await month()).toMatchObject({ class_a: 120, class_b: 60 });
  });

  it("recover from one that is killed at any moment", async () => {
    const { start, sql, r2, month, pass, open, bucket, stored } = await setup();
    const processes = await Promise.all(times(3, start));
    const running = processes.map(({ run }, p) =>
      run(
        times(100, (n) => ({
          op: "put",
          person: "p" + p,
          value: `file ${p} ${n}`,
        })),
      ).catch(() => []),
    );
    // One while the first reservations are made, one when uploads arrive.
    await expect
      .poll(async () => (await sql`SELECT FROM r2_upload`).length, {
        timeout: 10000,
        interval: 5,
      })
      .toBeGreaterThan(0);
    processes[0].kill();
    await expect
      .poll(() => r2.counts.put.requests, { timeout: 10000, interval: 1 })
      .toBeGreaterThan(20);
    processes[1].kill();
    const [, , survivor] = await Promise.all(running);
    expect(survivor).toHaveLength(100);
    expect(survivor.filter((r) => r.error)).toEqual([]);
    // Wait until PostgreSQL has noticed, and the last requests have ended.
    await pause(200);
    pass(5 * MINUTE);
    await recover(open(), bucket);
    expect(await stored()).toMatchObject({ reserved_bytes: 0 });
    // Some may have been counted that were never sent.
    const { class_a } = (await month())!;
    expect(class_a).toBeGreaterThanOrEqual(r2.billed().classA);
    expect(class_a).toBeLessThanOrEqual(300);
  });
});

describe.skipIf(!server)(
  "Somebody with very many uploads",
  { timeout: 30000 },
  () => {
    it("delays others by one transaction", async () => {
      const { open, link } = await books({ limits: plenty });
      const ledger = open((await link(FAR)).url);
      const order: string[] = [];
      const ask = (person: string, n: number) =>
        reserve(ledger, digest(person + n), 1, person).then((upload) => {
          order.push(person);
          return upload;
        });
      // Connected already.
      await Promise.all([ask("ann", -1), charge(ledger, "get", "dan")]);
      order.length = 0;
      const many = times(1000, (n) => ask("ann", n));
      const few = ["bob", "cyd"].map((person) => ask(person, 0));
      const read = charge(ledger, "get", "dan").then(() => order.push("dan"));
      const uploads = await Promise.all([...many, ...few]);
      await read;
      // The first transaction may have been full before they came.
      for (const person of ["bob", "cyd", "dan"])
        expect(order.indexOf(person)).toBeLessThan(400);
      // The same for what comes after an upload.
      order.length = 0;
      const end = (upload: Upload) =>
        settle(ledger, upload).then(() => order.push(upload.person));
      await Promise.all(uploads.map(end));
      expect(order.indexOf("bob")).toBeLessThan(400);
    });
    it("gets everything in the end, as do people who come later", async () => {
      const { open } = await books({ limits: plenty });
      const ledger = open();
      // More people than fit in one transaction, and one of them never stops.
      const crowd = times(450, (n) =>
        reserve(ledger, digest("c" + n), 1, "c" + n),
      );
      let last = false;
      const endless = (async () => {
        const all: Promise<Upload>[] = [];
        for (let n = 0; !last; n++) {
          all.push(reserve(ledger, digest("ann" + n), 1, "ann"));
          await pause(0);
        }
        return Promise.all(all);
      })();
      await Promise.all(crowd);
      last = true;
      expect((await endless).length).toBeGreaterThan(0);
    });
    it("is refused what has waited too long, but not what has ended", async () => {
      const { open, state } = await books({ limits: plenty });
      const ledger = open();
      const [known, first] = [1, 2].map((n) =>
        reserve(ledger, digest("file " + n), 10, "ann"),
      );
      const upload = await known;
      await first;
      const running = reserve(ledger, digest("running"), 10, "ann");
      // Taken from the queue now. The others wait for it.
      await null;
      await null;
      const waiting = reserve(ledger, digest("waiting"), 10, "bob");
      const ended = settle(ledger, upload);
      const now = performance.now.bind(performance);
      const clock = vi
        .spyOn(performance, "now")
        .mockImplementation(() => now() + 11000);
      onTestFinished(() => clock.mockRestore());
      await expect(waiting).rejects.toMatchObject({ statusCode: 503 });
      await running;
      expect(await ended).toBe(true);
      expect(await state()).toMatchObject({
        stored_bytes: 10,
        reserved_bytes: 20,
      });
    });
  },
);

describe.skipIf(!server)(
  "Uploads in one transaction",
  { timeout: 30000 },
  () => {
    it("are granted one by one, as far as each fits", async () => {
      const limits = {
        ...plenty,
        storage: { warning: 900, hard: 1000 },
        classA: { warning: 7, hard: 8 },
      };
      const { open, sql, state, month, rows, clock } = await books({ limits });
      const [stored, going] = ["stored", "going"].map(digest);
      for (const [key, deleting] of [
        [stored, false],
        [going, true],
      ] as const)
        await sql`INSERT INTO r2_object (key, bytes, person, source, stored,
          touched, unreferenced, deleting)
        VALUES (${key}, 50, 'ann', 'upload', ${new Date(0)}, ${new Date(0)},
          ${new Date(0)}, ${deleting})`;
      await sql`UPDATE r2_state SET stored_bytes = 100`;
      await sql`INSERT INTO r2_month (month, last_bytes, peak_bytes)
      VALUES ('2026-12-01', 100, 100)`;
      const ledger = open();
      const wanted: [string, number, string][] = [
        ["a", 500, "ok"],
        ["b", 500, "storage"],
        ["a", 500, "ok"],
        ["c", 300, "ok"],
        ["d", 101, "storage"],
        ["d", 100, "ok"],
        ["e", 1, "storage"],
        ["c", 300, "ok"],
        ["stored", 50, "ok"],
        ["going", 50, "busy"],
        ["a", 500, "ok"],
        ["d", 100, "ok"],
        ["a", 500, "classA"],
      ];
      const results = await Promise.all(
        wanted.map(([name, bytes], n) =>
          reserve(ledger, digest(name), bytes, n % 2 ? "ann" : "bob").then(
            () => "ok",
            (error) => error.resource ?? (error.statusCode === 503 && "busy"),
          ),
        ),
      );
      expect(results).toEqual(wanted.map(([, , result]) => result));
      expect(ledger.calls).toBe(1);
      // Each content takes its space once.
      expect(await state()).toMatchObject({
        stored_bytes: 100,
        reserved_bytes: 900,
      });
      expect(await month()).toMatchObject({ class_a: 8 });
      const objects = await rows("r2_object");
      expect(objects.find((o) => o.key === stored)).toMatchObject({
        touched: clock.now,
        unreferenced: null,
      });
      expect(objects.find((o) => o.key === going)).toMatchObject({
        touched: new Date(0),
        deleting: true,
      });
      const alerts = await rows("r2_alert");
      expect(alerts.map((a) => a.resource + " " + a.level).sort()).toEqual([
        "classA hard",
        "classA warning",
        "storage hard",
        "storage warning",
      ]);
    });
    it("raise the hard alert also when all are refused", async () => {
      const limits = { ...plenty, storage: { warning: 900, hard: 1000 } };
      const { open, rows } = await books({ limits });
      const ledger = open();
      const tries = times(5, (n) =>
        reserve(ledger, digest("" + n), 1001, "ann"),
      );
      for (const { status } of await Promise.allSettled(tries))
        expect(status).toBe("rejected");
      expect(await rows("r2_alert")).toMatchObject([
        { resource: "storage", level: "hard", used: 0 },
      ]);
    });
    it("change the books as they would one after the other", async () => {
      const limits = {
        ...plenty,
        storage: { warning: 1500, hard: 2300 },
        classA: { warning: 25, hard: 35 },
      };
      // The same choices each time, by a small generator of random numbers.
      const play = async (together: boolean) => {
        const { open, sql, clock, consistent } = await books({
          limits,
          at: "2026-12-31T23:50:00Z",
        });
        const ledger = open();
        let seed = 7;
        const below = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
        const uploads: Upload[] = [],
          log: string[] = [];
        for (let round = 0; round < 30; round++) {
          const steps = times(12, () => {
            const [choice, content, who] = [below(10), below(12), below(3)];
            const upload = uploads[below(uploads.length || 1)];
            if (choice < 5 || !upload)
              return async () => {
                const key = digest("content " + content);
                uploads.push(
                  await reserve(ledger, key, 100 + 20 * content, "p" + who),
                );
                return "reserved";
              };
            // As another process, which does not know what has been done.
            const copy = { ...upload, closed: false };
            if (choice < 7) return () => settle(ledger, copy);
            return () => cancel(ledger, copy, { billed: choice === 7 });
          });
          const results: string[] = [];
          const outcome = async (step: () => Promise<unknown>, n: number) => {
            results[n] = await step().then(String, (e) => e.resource);
          };
          if (together) await Promise.all(steps.map(outcome));
          else for (const [n, step] of steps.entries()) await outcome(step, n);
          log.push(results.join());
          await consistent();
          clock.now = new Date(clock.now.getTime() + MINUTE);
        }
        return {
          log,
          calls: ledger.calls,
          books: [
            await sql`SELECT stored_bytes, reserved_bytes FROM r2_state`,
            await sql`SELECT * FROM r2_month ORDER BY month`,
            await sql`SELECT * FROM r2_person_month ORDER BY month, person`,
            await sql`SELECT * FROM r2_object ORDER BY key`,
            await sql`SELECT key, count(*), sum(reserved) FROM r2_upload
            GROUP BY key ORDER BY key`,
            await sql`SELECT at, kind, person, key, bytes FROM r2_event
            ORDER BY id`,
            await sql`SELECT month, resource, level FROM r2_alert
            ORDER BY month, resource, level`,
          ].map((rows) => [...rows]),
        };
      };
      const [one, all] = [await play(false), await play(true)];
      expect(all.log).toEqual(one.log);
      expect(all.books).toEqual(one.books);
      expect(all.calls).toBe(30);
      expect(one.calls).toBe(360);
      for (const result of [
        "reserved",
        "true",
        "undefined",
        "storage",
        "classA",
      ])
        expect(all.log.join()).toContain(result);
    });
  },
);

describe.skipIf(!server)("Without the database", { timeout: 30000 }, () => {
  it("200 uploads all fail and send nothing", async () => {
    const { open, link, through, r2, state, audit } = await setup();
    const line = await link(FAR);
    const files = through(open(line.url, 500));
    await files.check("put");
    line.cut();
    const start = performance.now();
    const uploads = times(200, (n) => files.put(text("file " + n), "ann"));
    for (const result of await Promise.allSettled(uploads))
      expect(result).toMatchObject({ reason: { statusCode: 503 } });
    expect(performance.now() - start).toBeLessThan(BRIEF);
    expect(r2.log).toHaveLength(0);
    expect(await state()).toMatchObject({ reserved_bytes: 0 });
    line.restore();
    await expect
      .poll(() => files.put(text("back"), "ann").catch(String), {
        timeout: 10000,
      })
      .toBe(digest("back"));
    await audit();
  });
  it("reservations that may have been made are given back", async () => {
    const { open, link, through, r2, state, month, audit, rows } =
      await setup();
    const line = await link(FAR);
    const files = through(open(line.url));
    await files.check("put");
    line.loseCommit();
    const uploads = times(50, (n) => files.put(text("file " + n), "ann"));
    const ended = Promise.allSettled(uploads);
    await uploads[0].catch(() => {});
    // The server has committed them, although nobody was told.
    expect(await rows("r2_upload")).toHaveLength(50);
    line.restore();
    for (const result of await ended)
      expect(result).toMatchObject({ reason: { statusCode: 503 } });
    expect(r2.log).toHaveLength(0);
    await expect
      .poll(async () => (await state()).reserved_bytes, { timeout: 10000 })
      .toBe(0);
    expect(await month()).toMatchObject({ class_a: 0 });
    await files.put(text("file 1"), "ann");
    expect(await audit()).toMatchObject({ stored_bytes: 6 });
  });
  it("reservations are not made after they were refused", async () => {
    const { open, link, rows, month } = await books({ limits: plenty });
    const line = await link();
    const usage = open(line.url, 500);
    // Connects, so that only the transaction itself is slow.
    await charge(usage, "get", "ada");
    // The client gives up after a second, while it reads the books. The
    // server never waits for long enough to end the transaction by itself.
    line.slow(200);
    const made = await Promise.allSettled(
      Array.from({ length: 20 }, (_, n) =>
        reserve(usage, digest("late" + n), 10, "ada"),
      ),
    );
    line.slow(0);
    expect(made.map((r) => r.status)).toEqual(Array(20).fill("rejected"));
    // Time for the rest of the transaction, if there was any.
    await new Promise((resolve) => setTimeout(resolve, 2000));
    expect(await rows("r2_upload")).toHaveLength(0);
    expect(await month()).toMatchObject({ class_a: 0, class_b: 1 });
  });
  it("uploads that were running stay counted until R2 was asked", async () => {
    const { open, link, through, r2, state, pass, bucket, audit, errors } =
      await setup();
    const line = await link(FAR);
    const files = through(open(line.url, 500));
    const slow = gate();
    r2.fault("put", { wait: slow.pass }, { times: 100 });
    const uploads = times(100, (n) =>
      files.put(text(`${n}`.padStart(10)), "ann"),
    );
    await expect
      .poll(() => r2.counts.put.requests, { timeout: 10000 })
      .toBe(100);
    line.cut();
    slow.open();
    // They are stored, whatever the books say.
    await Promise.all(uploads);
    expect(errors).toHaveLength(100);
    expect(await state()).toMatchObject({
      stored_bytes: 0,
      reserved_bytes: 1000,
    });
    pass(5 * MINUTE);
    expect(await recover(open(), bucket)).toMatchObject({ stored: 100 });
    expect(await audit()).toMatchObject({
      stored_bytes: 1000,
      reserved_bytes: 0,
    });
  });
});

it.skipIf(!server)(
  "Many failures of reads and uploads are given back in few transactions",
  { timeout: 30000 },
  async () => {
    const { open, link, month, state } = await books({ limits: plenty });
    const ledger = open((await link(FAR)).url);
    const reads = await Promise.all(
      times(100, (n) => charge(ledger, "get", "p" + n)),
    );
    const uploads = await Promise.all(
      times(100, (n) => reserve(ledger, digest("" + n), 10, "p" + n)),
    );
    const before = ledger.calls,
      start = performance.now();
    await Promise.all([
      ...reads.map((read) => refund(ledger, read)),
      ...uploads.map((upload) => cancel(ledger, upload, { billed: false })),
    ]);
    // One statement for each person would hold the lock for seconds.
    expect(performance.now() - start).toBeLessThan(BRIEF);
    expect(ledger.calls - before).toBe(2);
    expect(await month()).toMatchObject({ class_a: 0, class_b: 0 });
    expect(await state()).toMatchObject({ reserved_bytes: 0 });
  },
);
