// Limits and accounting of R2 on real PostgreSQL. Every ledger has connections
// of its own, like another coordinator.
import { randomBytes } from "node:crypto";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  approve,
  collect,
  free,
  proposals,
  prune,
  recover,
} from "../apps/api/src/cleanup";
import { LIMITS, QuotaError, type Ledger } from "../apps/api/src/ledger";
import { digest } from "../apps/api/src/queue";
import {
  cancel,
  charge,
  correct,
  hold,
  metered,
  refund,
  reserve,
  settle,
  watch,
} from "../apps/api/src/quota";
import { client, type Client } from "../apps/api/src/r2";
import { gate, server } from "./coordinator";
import { books, DAY, MINUTE, plenty, small } from "./ledgers";
import { r2Server } from "./r2-server";

const key = (n: number | string) => digest("object " + n);
const times = <T>(count: number, run: (n: number) => T) =>
  Array.from({ length: count }, (_, n) => run(n));
/** How many succeeded. Everything else must be the refusal expected. */
async function tally(attempts: Promise<unknown>[], refused: object) {
  const results = await Promise.allSettled(attempts);
  const failed = results.filter((r) => r.status === "rejected");
  for (const { reason } of failed) expect(reason).toMatchObject(refused);
  return results.length - failed.length;
}
async function failure(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error as QuotaError;
  }
  throw Error("Nothing was refused");
}
async function bucket() {
  const r2 = await r2Server();
  onTestFinished(r2.close);
  return { r2, bucket: client(r2) };
}
/** Everything needed to use R2 through one coordinator. */
async function setup(options: Parameters<typeof books>[0] = {}) {
  const book = await books({ limits: plenty, ...options });
  const { r2, bucket: requests } = await bucket();
  const errors: string[] = [];
  const log = {
    error: (_: object, message: string) => void errors.push(message),
  };
  const ledger = book.open();
  return {
    ...book,
    r2,
    requests,
    ledger,
    errors,
    /** The objects as one coordinator offers them. */
    through: (l: Ledger) => metered(requests, l, log),
    files: metered(requests, ledger, log),
  };
}
const text = (value: string) => Buffer.from(value);
/** Something is in use, as in every real workspace. */
const others = async () => new Set([key("in use")]);
const clean = (
  ledger: Ledger,
  client: Client,
  references: () => Promise<Set<string>>,
  options: { grace?: number } = {},
) =>
  collect(ledger, client, {
    references,
    verify: async () => ({ owner: true }),
    ...options,
  });

describe.skipIf(!server)("Limits", () => {
  it("are met exactly by operations of several coordinators at once", async () => {
    const { open, month, rows } = await books({ limits: small });
    const ledgers = times(3, () => open());
    const people = ["ann", "bob", "cyd"];
    const reads = times(45, (n) =>
      charge(ledgers[n % 3], n % 2 ? "get" : "head", people[n % 3]),
    );
    expect(await tally(reads, { statusCode: 507, resource: "classB" })).toBe(
      20,
    );
    const lists = times(45, (n) => charge(ledgers[n % 3], "list", people[1]));
    expect(await tally(lists, { statusCode: 507, resource: "classA" })).toBe(
      20,
    );
    expect(await month()).toMatchObject({ class_a: 20, class_b: 20 });
    const alerts = await rows("r2_alert");
    expect(alerts.map((a) => a.resource + " " + a.level).sort()).toEqual([
      "classA hard",
      "classA warning",
      "classB hard",
      "classB warning",
    ]);
  });
  it("are met exactly by uploads at once, for operations and for storage", async () => {
    const limits = { ...small, storage: { warning: 100, hard: 100000 } };
    const first = await books({ limits });
    let ledgers = times(3, () => first.open());
    const some = times(45, (n) => reserve(ledgers[n % 3], key(n), 10, "ann"));
    expect(await tally(some, { statusCode: 507, resource: "classA" })).toBe(20);
    expect(await first.state()).toMatchObject({ reserved_bytes: 200 });

    const second = await books({
      limits: { ...plenty, storage: small.storage },
    });
    ledgers = times(3, () => second.open());
    const large = times(45, (n) => reserve(ledgers[n % 3], key(n), 50, "bob"));
    expect(await tally(large, { statusCode: 507, resource: "storage" })).toBe(
      20,
    );
    expect(await second.state()).toMatchObject({ reserved_bytes: 1000 });
    // A refused upload used no operation.
    expect(await second.month()).toMatchObject({ class_a: 20 });
  });
  it("hold with the real numbers", async () => {
    const { open, sql, clock, month, state } = await books();
    const day = clock.now.toISOString().slice(0, 7) + "-01";
    const stored = LIMITS.storage.hard - 1000;
    await sql`UPDATE r2_state SET stored_bytes = ${stored}`;
    await sql`INSERT INTO r2_object (key, bytes, person, source, stored, touched)
      VALUES ('large', ${stored}, 'ann', 'upload', ${clock.now}, ${clock.now})`;
    await sql`INSERT INTO r2_month (month, class_a, class_b)
      VALUES (${day}, ${799_970}, ${7_999_990})`;
    await sql`INSERT INTO r2_person_month (month, person, class_a, class_b,
      last_bytes) VALUES (${day}, 'ann', ${799_970}, ${7_999_990}, ${stored})`;
    const ledgers = [open(), open()];
    const reads = times(30, (n) => charge(ledgers[n % 2], "get", "ann"));
    expect(await tally(reads, { resource: "classB" })).toBe(10);
    const uploads = times(30, (n) =>
      reserve(ledgers[n % 2], key(n), 100, "bob"),
    );
    expect(await tally(uploads, { resource: "storage" })).toBe(10);
    const lists = times(30, (n) => charge(ledgers[n % 2], "list", "bob"));
    expect(await tally(lists, { resource: "classA" })).toBe(20);
    expect(await month()).toMatchObject({
      class_a: 800_000,
      class_b: 8_000_000,
    });
    const { stored_bytes, reserved_bytes } = await state();
    expect(stored_bytes + reserved_bytes).toBe(8_000_000_000);
  });
  it("stop only what they are about", async () => {
    const limits = {
      storage: { warning: 5, hard: 10 },
      classA: { warning: 3, hard: 3 },
      classB: { warning: 3, hard: 3 },
    };
    const { files, ledger, requests, r2, state } = await setup({ limits });
    const stored = await files.put(text("1234567890"), "ann");
    await expect(files.check("put")).rejects.toMatchObject({
      resource: "storage",
    });
    await expect(files.put(text("x"), "ann")).rejects.toMatchObject({
      resource: "storage",
    });
    await files.check("get");
    // Full storage does not keep people from repairing what they have.
    r2.objects.clear();
    expect(await files.put(text("1234567890"), "ann")).toBe(stored);
    await charge(ledger, "list", "system");
    await expect(charge(ledger, "list", "system")).rejects.toMatchObject({
      resource: "classA",
    });
    for (const _ of times(3, String)) await files.get(stored, "bob");
    await expect(files.check("get")).rejects.toMatchObject({
      resource: "classB",
    });
    await expect(files.get(stored, "bob")).rejects.toMatchObject({
      resource: "classB",
    });
    expect(r2.counts.get.requests).toBe(3);
    // Deleting needs no operation that a limit covers.
    await clean(ledger, requests, others, { grace: 0 });
    expect(await state()).toMatchObject({ stored_bytes: 0 });
    expect(r2.objects.size).toBe(0);
  });
  it("stay quick when PostgreSQL overestimates the usage tables", async () => {
    const { open, sql } = await books();
    // What it believes after many updates. It then compiled the statement for a
    // fifth of a second each time, while everyone else waited for the lock.
    await sql`UPDATE pg_class SET reltuples = 5000, relpages = 1
      WHERE relname IN ('r2_state', 'r2_month')`;
    const ledger = open();
    await charge(ledger, "get", "ann");
    const start = performance.now();
    for (const _ of times(10, String)) await charge(ledger, "get", "ann");
    expect(performance.now() - start).toBeLessThan(1000);
  });
  it("start again with a new month, except for storage", async () => {
    const { files, clock, month, rows } = await setup({
      limits: { ...small, storage: { warning: 5, hard: 10 } },
    });
    const stored = await files.put(text("1234567890"), "ann");
    for (const _ of times(20, String)) await files.get(stored, "ann");
    await expect(files.get(stored, "ann")).rejects.toThrow(QuotaError);
    clock.now = new Date("2027-01-01T00:00:00Z");
    await files.get(stored, "ann");
    await expect(files.put(text("x"), "ann")).rejects.toMatchObject({
      resource: "storage",
    });
    expect(await month("2026-12")).toMatchObject({ class_b: 20 });
    expect(await month("2027-01")).toMatchObject({
      class_a: 0,
      class_b: 1,
      last_bytes: 10,
      peak_bytes: 10,
    });
    const january = (await rows("r2_alert")).filter(
      (a) => a.month.getUTCMonth() === 0,
    );
    expect(january.map((a) => a.resource)).toEqual(["storage", "storage"]);
  });
  it("raise the hard alert when a refusal shows that uploads have stopped", async () => {
    const { files, rows } = await setup({
      limits: { ...plenty, storage: { warning: 8, hard: 10 } },
    });
    await files.put(text("123456789"), "ann");
    expect(await rows("r2_alert")).toMatchObject([{ level: "warning" }]);
    const tries = times(6, (n) => files.put(text("two" + n), "ann"));
    expect(await tally(tries, { resource: "storage" })).toBe(0);
    const alerts = await rows("r2_alert");
    expect(alerts).toHaveLength(2);
    expect(alerts.find((a) => a.level === "hard")).toMatchObject({
      used: 9,
      threshold: 10,
    });
  });
  it("explain themselves to people who only write a document", async () => {
    const { files, ledger, sql } = await setup({
      limits: {
        storage: { warning: 1, hard: 4 },
        classA: { warning: 1, hard: 2 },
        classB: { warning: 1, hard: 1 },
      },
      inventoried: false,
    });
    const errors = [await failure(files.put(text("a")))];
    expect(errors[0].statusCode).toBe(503);
    await sql`UPDATE r2_state SET inventoried = now()`;
    errors.push(await failure(files.put(text("too long"))));
    const stored = await files.put(text("a"));
    await sql`UPDATE r2_object SET deleting = true`;
    errors.push(await failure(files.put(text("a"))));
    expect(errors[2].statusCode).toBe(503);
    await sql`UPDATE r2_object SET deleting = false`;
    await files.get(stored);
    errors.push(await failure(files.get(stored)));
    await files.put(text("b"));
    errors.push(await failure(files.put(text("c"))));
    await hold(ledger, true, "founder");
    errors.push(await failure(files.get(stored)));
    expect(new Set(errors.map((e) => e.message)).size).toBe(6);
    for (const { message } of errors) {
      expect(message).toMatch(/Text editing still works\.$/);
      expect(message).not.toMatch(/\d|R2|Class|quota|bytes|Cloudflare/i);
    }
  });
});

describe.skipIf(!server)("Uploads", () => {
  it("move from reserved to stored once, however often that is reported", async () => {
    const { open, state, month, rows } = await books({ limits: small });
    const [one, two] = [open(), open()];
    const upload = await reserve(one, key(1), 100, "ann");
    expect(await state()).toMatchObject({
      stored_bytes: 0,
      reserved_bytes: 100,
    });
    // Another process knows the upload only from the database.
    const copy = { ...upload };
    await Promise.all([settle(one, upload), settle(two, copy)]);
    await settle(two, { ...upload });
    await cancel(one, upload, { billed: false });
    await cancel(two, { ...upload }, { billed: false });
    expect(await state()).toMatchObject({
      stored_bytes: 100,
      reserved_bytes: 0,
    });
    expect(await month()).toMatchObject({ class_a: 1, uploaded_bytes: 100 });
    expect(await rows("r2_event")).toHaveLength(1);
  });
  it("give back space and operation once when they are cancelled", async () => {
    const { open, state, month } = await books({ limits: small });
    const [one, two] = [open(), open()];
    const kept = await reserve(one, key(0), 10, "ann");
    const upload = await reserve(one, key(1), 100, "ann");
    await Promise.all([
      cancel(one, upload, { billed: false }),
      cancel(two, { ...upload }, { billed: false }),
    ]);
    await cancel(two, { ...upload }, { billed: false });
    await settle(one, upload);
    expect(await state()).toMatchObject({
      stored_bytes: 0,
      reserved_bytes: 10,
    });
    expect(await month()).toMatchObject({ class_a: 1 });
    await cancel(one, kept, { billed: true });
    expect(await month()).toMatchObject({ class_a: 1 });
  });
  it("give an operation back to the month and the person it was counted for", async () => {
    const { open, clock, month, rows } = await books({
      limits: small,
      at: "2026-12-31T23:59:59.999Z",
    });
    const ledger = open();
    const read = await charge(ledger, "get", "ann");
    await charge(ledger, "get", "bob");
    const failed = await reserve(ledger, key(1), 100, "ann");
    const stored = await reserve(ledger, key(2), 50, "bob");
    clock.now = new Date("2027-01-01T00:00:00Z");
    await charge(ledger, "get", "ann");
    await Promise.all(times(3, () => refund(ledger, read)));
    await cancel(ledger, failed, { billed: false });
    await settle(ledger, stored);
    expect(await month("2026-12")).toMatchObject({
      class_a: 1,
      class_b: 1,
      last_bytes: 0,
    });
    expect(await month("2027-01")).toMatchObject({
      class_a: 0,
      class_b: 1,
      uploaded_bytes: 50,
      last_bytes: 50,
    });
    const december = (await rows("r2_person_month")).filter(
      (p) => p.month.getUTCMonth() === 11,
    );
    expect(december).toHaveLength(2);
    for (const p of december)
      expect(p).toMatchObject(
        p.person === "ann"
          ? { class_a: 0, class_b: 0 }
          : { class_a: 1, class_b: 1 },
      );
  });
  it("of the same content at once are stored and counted once", async () => {
    const { r2, open, through, state, rows, month } = await setup();
    const both = gate();
    r2.fault("put", { wait: both.pass }, { times: 2 });
    const content = randomBytes(1000);
    const uploads = [
      through(open()).put(content, "ann"),
      through(open()).put(content, "bob"),
    ];
    await expect
      .poll(async () => (await rows("r2_upload")).length, { timeout: 5000 })
      .toBe(2);
    expect(await state()).toMatchObject({ reserved_bytes: 1000 });
    both.open();
    expect(await Promise.all(uploads)).toEqual(times(2, () => digest(content)));
    expect(await state()).toMatchObject({
      stored_bytes: 1000,
      reserved_bytes: 0,
    });
    expect(await rows("r2_object")).toHaveLength(1);
    expect(await month()).toMatchObject({ class_a: 2, uploaded_bytes: 2000 });
  });
  it("take the space once if R2 keeps failing and they are repeated", async () => {
    const { r2, files, requests, ledger, state, month, rows, pass } =
      await setup({
        limits: { ...plenty, storage: { warning: 90, hard: 100 } },
      });
    r2.fault("put", { status: 503 }, { times: 10 });
    const content = randomBytes(80);
    for (const _ of times(10, String))
      await expect(files.put(content, "ann")).rejects.toMatchObject({
        status: 503,
      });
    expect(await state()).toMatchObject({ reserved_bytes: 80 });
    expect(await month()).toMatchObject({ class_a: 10 });
    expect(await rows("r2_alert")).toHaveLength(0);
    // Different content still finds the rest.
    await files.put(randomBytes(20), "bob");
    await expect(files.put(text("x"), "bob")).rejects.toMatchObject({
      resource: "storage",
    });
    pass(5 * MINUTE);
    expect(await recover(ledger, requests)).toMatchObject({ cancelled: 10 });
    expect(await state()).toMatchObject({
      stored_bytes: 20,
      reserved_bytes: 0,
    });
  });
  it.each([
    ["first", 0],
    ["last", 2],
  ])(
    "keep the space for the others when the %s of the same content ends",
    async (_, index) => {
      const { open, state, consistent } = await books({
        limits: { ...plenty, storage: { warning: 90, hard: 100 } },
      });
      const ledger = open();
      const uploads = [];
      for (const _ of times(3, String))
        uploads.push(await reserve(ledger, key(1), 80, "ann"));
      const [ended] = uploads.splice(index, 1);
      await cancel(ledger, ended, { billed: false });
      await consistent();
      expect(await state()).toMatchObject({ reserved_bytes: 80 });
      await expect(reserve(ledger, key(2), 30, "bob")).rejects.toMatchObject({
        resource: "storage",
      });
      await settle(ledger, uploads[1]);
      expect(await state()).toMatchObject({
        stored_bytes: 80,
        reserved_bytes: 0,
      });
      await consistent();
      await cancel(ledger, uploads[0], { billed: true });
      expect(await state()).toMatchObject({
        stored_bytes: 80,
        reserved_bytes: 0,
      });
    },
  );
  it("send content again that is stored already, which repairs it", async () => {
    const { r2, files, state, month } = await setup();
    const content = randomBytes(500);
    const stored = await files.put(content, "ann");
    r2.objects.clear();
    expect(await files.put(content, "bob")).toBe(stored);
    expect(await files.get(stored, "bob")).toEqual(content);
    expect(await state()).toMatchObject({ stored_bytes: 500 });
    expect(await month()).toMatchObject({ class_a: 2, class_b: 1 });
  });
  it("wait for the first inventory, but reads do not", async () => {
    const { r2, files, ledger } = await setup({ inventoried: false });
    r2.objects.set(key(1), { bytes: text("old"), modified: new Date() });
    await expect(files.put(text("new"))).rejects.toMatchObject({
      statusCode: 503,
    });
    await expect(files.check("put")).rejects.toMatchObject({ statusCode: 503 });
    await files.check("get");
    expect(await files.get(key(1))).toEqual(text("old"));
    await charge(ledger, "list", "system");
    expect(r2.counts.put.requests).toBe(0);
  });
  it("correct the size of an object that belongs to someone else", async () => {
    const { files, sql, clock, state } = await setup();
    const content = randomBytes(100);
    await sql`INSERT INTO r2_object (key, bytes, person, source, stored, touched)
      VALUES (${digest(content)}, 30, 'ann', 'found', ${clock.now},
        ${clock.now})`;
    await sql`UPDATE r2_state SET stored_bytes = 30`;
    await files.get(digest(content), "ann").catch(() => {});
    await files.put(content, "bob");
    expect(await state()).toMatchObject({ stored_bytes: 100 });
  });
});

describe.skipIf(!server)("Failed requests", () => {
  it("are given back only if Cloudflare does not bill them", async () => {
    const { r2, files, month, state } = await setup();
    r2.fault("put", { status: 403 });
    await expect(files.put(text("a"), "ann")).rejects.toThrow();
    r2.fault("get", { status: 401 });
    await expect(files.get(key(1), "ann")).rejects.toThrow();
    expect(await month()).toMatchObject({ class_a: 0, class_b: 0 });
    r2.fault("put", { status: 412 });
    await expect(files.put(text("a"), "ann")).rejects.toThrow();
    // Not found.
    await expect(files.get(key(1), "ann")).rejects.toThrow();
    r2.fault("get", { status: 500 });
    await expect(files.get(key(1), "ann")).rejects.toThrow();
    expect(await month()).toMatchObject({ class_a: 1, class_b: 2 });
    expect(r2.billed()).toEqual({ classA: 1, classB: 2 });
    expect(await state()).toMatchObject({ reserved_bytes: 0 });
  });
  it("are given back if there was no connection", async () => {
    const { ledger, month, state } = await setup();
    const gone = await r2Server();
    await gone.close();
    const files = metered(client(gone), ledger, { error() {} });
    await expect(files.put(text("a"), "ann")).rejects.toThrow();
    await expect(files.get(key(1), "ann")).rejects.toThrow();
    expect(await month()).toMatchObject({ class_a: 0, class_b: 0 });
    expect(await state()).toMatchObject({ reserved_bytes: 0 });
  });
  it.each([
    ["an error of the server", { status: 500 }],
    ["a lost connection", { reset: true }],
  ])("keep the reservation after %s until R2 was asked", async (_, fault) => {
    const { r2, requests, files, ledger, state, month, pass, rows } =
      await setup();
    r2.fault("put", { ...fault, stored: true });
    await expect(files.put(text("arrived"), "ann")).rejects.toThrow();
    r2.fault("put", fault);
    await expect(files.put(text("lost"), "bob")).rejects.toThrow();
    expect(await state()).toMatchObject({
      stored_bytes: 0,
      reserved_bytes: 11,
    });
    // It could still be running.
    expect(await recover(ledger, requests)).toEqual({
      stored: 0,
      cancelled: 0,
    });
    expect(r2.counts.head.requests).toBe(0);
    pass(5 * MINUTE);
    expect(await recover(ledger, requests)).toEqual({
      stored: 1,
      cancelled: 1,
    });
    expect(await state()).toMatchObject({ stored_bytes: 7, reserved_bytes: 0 });
    expect(await rows("r2_object")).toMatchObject([
      { key: digest("arrived"), person: "ann" },
    ]);
    // Both may have been billed.
    expect(await month()).toMatchObject({ class_a: 2, class_b: 2 });
    expect(r2.billed()).toEqual({ classA: 2, classB: 2 });
  });
  it("do not make cleanup ask about every upload while R2 is down", async () => {
    const { r2, requests, ledger, pass, rows } = await setup();
    for (const n of times(5, Number)) {
      await reserve(ledger, key(n), 10, "ann");
      pass(1);
    }
    pass(5 * MINUTE);
    const broken = r2.fault("head", { status: 503 }, { times: 100 });
    await expect(recover(ledger, requests)).rejects.toThrow();
    expect(r2.counts.head.requests).toBe(1);
    // The next run starts with another one.
    await expect(recover(ledger, requests)).rejects.toThrow();
    const asked = r2.log.map((entry) => entry.key);
    expect(new Set(asked).size).toBe(2);
    broken.clear();
    pass(5 * MINUTE);
    expect(await recover(ledger, requests)).toEqual({
      stored: 0,
      cancelled: 5,
    });
    expect(await rows("r2_upload")).toHaveLength(0);
  });
  it("are asked about once by two coordinators", async () => {
    const { r2, requests, open, ledger, pass } = await setup();
    await reserve(ledger, key(1), 10, "ann");
    pass(5 * MINUTE);
    const slow = gate();
    r2.fault("head", { wait: slow.pass });
    const first = recover(open(), requests);
    await slow.arrived;
    expect(await recover(open(), requests)).toEqual({
      stored: 0,
      cancelled: 0,
    });
    slow.open();
    expect(await first).toEqual({ stored: 0, cancelled: 1 });
    expect(r2.counts.head.requests).toBe(1);
  });
  it("count an object that arrives after cleanup gave up on it", async () => {
    const { r2, requests, files, ledger, pass, state } = await setup();
    const slow = gate();
    r2.fault("put", { wait: slow.pass });
    const upload = files.put(text("late"), "ann");
    await slow.arrived;
    pass(5 * MINUTE);
    expect(await recover(ledger, requests)).toMatchObject({ cancelled: 1 });
    slow.open();
    await upload;
    expect(await state()).toMatchObject({ stored_bytes: 4, reserved_bytes: 0 });
  });
  it("are not reported as stored if the object is being deleted", async () => {
    const { r2, requests, files, ledger, pass, sql, state } = await setup();
    const slow = gate();
    r2.fault("put", { wait: slow.pass });
    const late = files.put(text("late"), "ann");
    await slow.arrived;
    const upload = await reserve(ledger, key(1), 6, "ann");
    pass(5 * MINUTE);
    // Cleanup gives up on the first, and then somehow deletes both.
    expect(await recover(ledger, requests)).toMatchObject({ cancelled: 2 });
    const again = await reserve(ledger, key(1), 6, "ann");
    for (const name of [digest("late"), upload.key])
      await sql`INSERT INTO r2_object (key, bytes, person, source, stored,
        touched, deleting) VALUES (${name}, 1, 'ann', 'upload', now(), now(),
        true)`;
    await sql`UPDATE r2_state SET stored_bytes = 2`;
    await sql`UPDATE r2_month SET last_bytes = 2, peak_bytes = 2`;
    await sql`UPDATE r2_person_month SET last_bytes = 2 WHERE person = 'ann'`;
    slow.open();
    await expect(late).rejects.toMatchObject({ statusCode: 503 });
    expect(await settle(ledger, again)).toBe(false);
    expect(await state()).toMatchObject({ stored_bytes: 2, reserved_bytes: 0 });
  });
});

describe.skipIf(!server)("An outage of the database", () => {
  it("before an operation sends nothing to R2", async () => {
    const { r2, open, link, through, files } = await setup();
    const stored = await files.put(text("a"));
    const line = await link();
    const remote = through(open(line.url, 500));
    await remote.get(stored);
    const sent = r2.log.length;
    line.cut();
    const refused = { statusCode: 503 };
    await expect(remote.put(text("b"))).rejects.toMatchObject(refused);
    await expect(remote.get(stored)).rejects.toMatchObject(refused);
    await expect(remote.check("get")).rejects.toMatchObject(refused);
    expect(r2.log).toHaveLength(sent);
    line.restore();
    await expect
      .poll(() => remote.get(stored).catch(String), { timeout: 10000 })
      .toEqual(text("a"));
  });
  it("while an operation is counted sends nothing, and counts too much", async () => {
    const { r2, open, link, through, requests, ledger, month, state, pass } =
      await setup();
    const line = await link();
    const remote = through(open(line.url, 500));
    await remote.check("put");
    line.loseCommit();
    await expect(remote.put(text("b"), "ann")).rejects.toMatchObject({
      statusCode: 503,
    });
    expect(r2.log).toHaveLength(0);
    expect(await month()).toMatchObject({ class_a: 1 });
    expect(await state()).toMatchObject({ reserved_bytes: 1 });
    pass(5 * MINUTE);
    expect(await recover(ledger, requests)).toMatchObject({ cancelled: 1 });
    expect(await state()).toMatchObject({ reserved_bytes: 0 });
  });
  it("after an upload keeps it counted until cleanup settles it", async () => {
    const { r2, open, link, through, requests, ledger, errors, state, pass } =
      await setup();
    const line = await link();
    const remote = through(open(line.url, 500));
    const slow = gate();
    r2.fault("put", { wait: slow.pass });
    const upload = remote.put(text("done"), "ann");
    await slow.arrived;
    line.cut();
    slow.open();
    // It is stored, so the person need not do anything.
    expect(await upload).toBe(digest("done"));
    expect(errors).toEqual(["Unable to record R2 usage"]);
    expect(await state()).toMatchObject({ stored_bytes: 0, reserved_bytes: 4 });
    pass(5 * MINUTE);
    expect(await recover(ledger, requests)).toMatchObject({ stored: 1 });
    expect(await state()).toMatchObject({ stored_bytes: 4, reserved_bytes: 0 });
  });
  it("during a refund never gives back twice", async () => {
    const { open, link, month } = await setup();
    const line = await link();
    const remote = open(line.url, 500);
    const kept = await charge(remote, "get", "ann");
    const read = await charge(remote, "get", "ann");
    expect(kept.month).toBe("2026-12-01");
    line.loseCommit();
    await expect(refund(remote, read)).rejects.toMatchObject({
      statusCode: 503,
    });
    line.restore();
    await refund(remote, read);
    expect(await month()).toMatchObject({ class_b: 1 });
  });
});

describe.skipIf(!server)("Cleanup", () => {
  it("deletes what no project has used for a week, and nothing else", async () => {
    const {
      r2,
      requests,
      files,
      ledger,
      pass,
      state,
      month,
      sql,
      clock,
      rows,
    } = await setup();
    const used = await files.put(text("used"), "ann");
    const old = await files.put(text("unused"), "ann");
    const found = key("from before");
    for (const name of ["foreign", found]) {
      r2.objects.set(name, { bytes: text("123"), modified: clock.now });
      await sql`INSERT INTO r2_object (key, bytes, person, source, stored, touched)
        VALUES (${name}, 3, 'system', 'found', ${clock.now}, ${clock.now})`;
      await sql`UPDATE r2_state SET stored_bytes = stored_bytes + 3`;
    }
    const references = async () => new Set([used]);
    const run = () => clean(ledger, requests, references);
    expect(await run()).toMatchObject({ objects: 0, bytes: 0 });
    pass(7 * DAY - 1);
    expect(await run()).toMatchObject({ objects: 0, bytes: 0 });
    expect(await proposals(ledger)).toEqual([]);
    pass(1);
    expect(await run()).toMatchObject({ objects: 1, bytes: 6, failed: 0 });
    const left = [used, "foreign", found].sort();
    expect([...r2.objects.keys()].sort()).toEqual(left);
    expect((await rows("r2_object")).map((o) => o.key).sort()).toEqual(left);
    expect(await state()).toMatchObject({ stored_bytes: 10 });
    expect(await month()).toMatchObject({ deleted_bytes: 6, last_bytes: 10 });
    // Found objects wait for an approval, and only if KRAB could have made them.
    const [proposal, ...more] = await proposals(ledger);
    expect(more).toEqual([]);
    expect(proposal).toMatchObject({
      kind: "found",
      objects: [{ key: found, bytes: 3, person: "system" }],
    });
    await approve(ledger, proposal.id, "founder");
    expect(await run()).toMatchObject({ objects: 1, bytes: 3 });
    expect([...r2.objects.keys()].sort()).toEqual([used, "foreign"].sort());
    expect(old).not.toBe(used);
  });
  it("starts the week again when an object is used or uploaded", async () => {
    const { requests, files, ledger, pass, rows } = await setup();
    const again = await files.put(text("again"));
    await files.put(text("uploaded"));
    let used = new Set<string>();
    const run = () =>
      clean(ledger, requests, async () => new Set([...used, key("in use")]));
    await run();
    pass(6 * DAY);
    used = new Set([again]);
    await files.put(text("uploaded"));
    await run();
    used = new Set();
    pass(1 * DAY);
    await run();
    pass(6 * DAY - 1);
    expect(await run()).toMatchObject({ objects: 0 });
    expect(await rows("r2_object")).toHaveLength(2);
    pass(1);
    expect(await run()).toMatchObject({ objects: 1, bytes: 8 });
    pass(1 * DAY);
    expect(await run()).toMatchObject({ objects: 1, bytes: 5 });
  });
  it("spares an object that a project uses again at the last moment", async () => {
    const { r2, requests, files, ledger, rows } = await setup();
    const stored = await files.put(text("back"));
    let looks = 0;
    const references = async () => new Set([looks++ ? stored : key("in use")]);
    expect(
      await clean(ledger, requests, references, { grace: 0 }),
    ).toMatchObject({ objects: 0 });
    expect(r2.counts.delete.requests).toBe(0);
    expect(await rows("r2_object")).toMatchObject([
      { deleting: false, unreferenced: null },
    ]);
  });
  it("refuses an upload of what it is deleting, and accepts it afterwards", async () => {
    const { r2, requests, files, ledger, through, open, state } = await setup();
    await files.put(text("same"), "ann");
    const slow = gate();
    r2.fault("delete", { wait: slow.pass });
    const cleaning = clean(ledger, requests, others, { grace: 0 });
    await slow.arrived;
    const other = through(open());
    await expect(other.put(text("same"), "bob")).rejects.toMatchObject({
      statusCode: 503,
    });
    // Nor does a second coordinator delete it, now or later.
    await clean(open(), requests, others, { grace: 0 });
    expect(r2.counts.delete.requests).toBe(1);
    slow.open();
    expect(await cleaning).toMatchObject({ objects: 1 });
    await other.put(text("same"), "bob");
    expect(r2.objects.has(digest("same"))).toBe(true);
    expect(await state()).toMatchObject({ stored_bytes: 4 });
  });
  it("leaves an object alone while its upload is not resolved", async () => {
    const { r2, requests, files, ledger, pass, rows } = await setup();
    await files.put(text("same"), "ann");
    await clean(ledger, requests, others);
    pass(8 * DAY);
    r2.fault("put", { reset: true, stored: true });
    await expect(files.put(text("same"), "ann")).rejects.toThrow();
    pass(8 * DAY);
    await clean(ledger, requests, others, { grace: 0 });
    expect(await rows("r2_object")).toMatchObject([{ deleting: false }]);
    expect(r2.objects.size).toBe(1);
  });
  it.each([
    ["before", false],
    ["after", true],
  ])("finishes a deletion that ended %s the request", async (_, sent) => {
    const { r2, requests, files, link, open, pass, state, rows } =
      await setup();
    await files.put(text("half"), "ann");
    const line = await link();
    const dying = {
      ...requests,
      async remove(key: string) {
        if (sent) await requests.remove(key);
        // Nothing this process does from now on has any effect.
        line.cut();
        throw Error("The process has ended");
      },
    };
    await expect(
      clean(open(line.url, 500), dying, others, { grace: 0 }),
    ).rejects.toThrow();
    expect(r2.objects.size).toBe(sent ? 0 : 1);
    expect(await state()).toMatchObject({ stored_bytes: 4 });
    expect(await rows("r2_object")).toMatchObject([{ deleting: true }]);
    await expect(files.put(text("half"))).rejects.toMatchObject({
      statusCode: 503,
    });
    expect(await free(open())).toBe(0);
    pass(15 * MINUTE);
    expect(await free(open())).toBe(1);
    expect(await clean(open(), requests, others, { grace: 0 })).toMatchObject({
      objects: 1,
    });
    expect(await state()).toMatchObject({ stored_bytes: 0 });
    expect(r2.objects.size).toBe(0);
    await files.put(text("half"));
  });
  it("frees the key again if R2 refuses to delete, and goes on", async () => {
    const { r2, requests, files, ledger, pass, state, rows } = await setup();
    for (const n of times(3, Number)) await files.put(text("file " + n));
    r2.fault("delete", { status: 403 });
    const run = () => clean(ledger, requests, others, { grace: 0 });
    expect(await run()).toMatchObject({ objects: 2, failed: 1 });
    const [left, ...more] = await rows("r2_object");
    expect(more).toEqual([]);
    // It keeps its place, so it goes the next day and not after a week.
    expect(left).toMatchObject({
      deleting: false,
      unreferenced: expect.any(Date),
    });
    expect(await state()).toMatchObject({ stored_bytes: 6 });
    expect(await run()).toMatchObject({ objects: 0, failed: 0 });
    pass(DAY);
    expect(await run()).toMatchObject({ objects: 1 });
  });
  it("does not free the key if the object may be gone", async () => {
    const { r2, requests, files, ledger, pass, rows, state } = await setup();
    await files.put(text("one"));
    await files.put(text("two"));
    r2.fault("delete", { status: 500, stored: true });
    expect(await clean(ledger, requests, others, { grace: 0 })).toMatchObject({
      objects: 1,
      failed: 1,
    });
    expect(await rows("r2_object")).toMatchObject([{ deleting: true }]);
    pass(15 * MINUTE);
    await free(ledger);
    await clean(ledger, requests, others, { grace: 0 });
    expect(await state()).toMatchObject({ stored_bytes: 0 });
    expect(r2.objects.size).toBe(0);
  });
  it("prunes old events but no figures", async () => {
    const { files, ledger, pass, rows } = await setup();
    await files.put(text("old"));
    pass(401 * DAY);
    await files.put(text("new"));
    expect(await prune(ledger)).toBe(1);
    expect(await rows("r2_event")).toHaveLength(1);
    expect(await rows("r2_month")).toHaveLength(2);
    expect(await rows("r2_person_month")).toHaveLength(2);
  });
});

describe.skipIf(!server)("Administrators", () => {
  it("can stop everything and allow it again", async () => {
    const { r2, requests, files, ledger, pass, rows } = await setup();
    const stored = await files.put(text("a"));
    r2.fault("put", { reset: true });
    await expect(files.put(text("b"))).rejects.toThrow();
    pass(5 * MINUTE);
    const sent = r2.log.length;
    await hold(ledger, true, "founder");
    await hold(ledger, true, "founder");
    const held = { statusCode: 507, resource: "held" };
    await expect(files.put(text("c"))).rejects.toMatchObject(held);
    await expect(files.get(stored)).rejects.toMatchObject(held);
    await expect(files.check("put")).rejects.toMatchObject(held);
    await expect(files.check("get")).rejects.toMatchObject(held);
    await expect(charge(ledger, "list", "system")).rejects.toMatchObject(held);
    await recover(ledger, requests);
    await clean(ledger, requests, others, { grace: 0 });
    expect(r2.log).toHaveLength(sent);
    await hold(ledger, false, "founder");
    expect(await files.get(stored)).toEqual(text("a"));
    const events = (await rows("r2_event")).map((e) => [e.kind, e.person]);
    expect(events.slice(-2)).toEqual([
      ["hold", "founder"],
      ["release", "founder"],
    ]);
  });
  it("can set the totals to those of Cloudflare", async () => {
    const { open, month, rows } = await books({ limits: small });
    const ledger = open();
    await correct(ledger, { classB: 12 }, "founder");
    expect(await month()).toMatchObject({ class_b: 0, extra_b: 12 });
    for (const _ of times(4, String)) await charge(ledger, "get", "ann");
    expect(await rows("r2_alert")).toMatchObject([
      { resource: "classB", level: "warning", used: 15 },
    ]);
    // Never below what was counted here, and it may go down.
    await correct(ledger, { classB: 1, classA: 20 }, "founder");
    expect(await month()).toMatchObject({
      class_b: 4,
      extra_b: 0,
      extra_a: 20,
    });
    await expect(reserve(ledger, key(1), 1, "ann")).rejects.toMatchObject({
      resource: "classA",
    });
    await charge(ledger, "get", "ann");
    const events = await rows("r2_event");
    expect(events.map((e) => [e.kind, e.person, e.detail])).toEqual([
      ["correct", "founder", { classB: 12 }],
      ["correct", "founder", { classA: 20, classB: 1 }],
    ]);
    expect(await rows("r2_alert")).toHaveLength(3);
  });
});

it.skipIf(!server)(
  "Usage changed elsewhere reaches the month and the alerts",
  async () => {
    const { open, sql, clock, month, rows } = await books({ limits: small });
    await sql`INSERT INTO r2_object (key, bytes, person, source, stored, touched)
      VALUES ('found', 1200, 'system', 'found', ${clock.now}, ${clock.now})`;
    const ledger = open();
    await ledger.tx(async (tx) => {
      await tx`UPDATE r2_state SET stored_bytes = 1200`;
      await watch(tx, ledger);
      await watch(tx, ledger);
    });
    expect(await month()).toMatchObject({ last_bytes: 1200, peak_bytes: 1200 });
    expect((await rows("r2_alert")).map((a) => a.level).sort()).toEqual([
      "hard",
      "warning",
    ]);
  },
);

describe.skipIf(!server)("Many operations at once", () => {
  it("do not keep anyone waiting when the database is far away", async () => {
    const { r2, files, link, open, through, month } = await setup();
    const stored = await files.put(randomBytes(100), "ann");
    // 20 ms for each round trip, as to another region.
    const ledger = open((await link(10)).url);
    const remote = through(ledger);
    await remote.get(stored, "ann");
    const start = performance.now();
    const project = times(200, () => remote.get(stored, "ann"));
    const other = new Promise((resolve) => setTimeout(resolve, 100)).then(() =>
      remote.get(stored, "bob"),
    );
    await Promise.all([...project, other]);
    expect(performance.now() - start).toBeLessThan(3000);
    expect(await month()).toMatchObject({ class_b: 202 });
    expect(r2.billed()).toMatchObject({ classB: 202 });
    expect(ledger.calls).toBeLessThan(10);
  });
  it("hold up others only briefly when they are uploads", async () => {
    const { link, open, through, state } = await setup();
    const ledger = open((await link(10)).url);
    const files = through(ledger);
    await files.check("put");
    const start = performance.now();
    await Promise.all(times(12, (n) => files.put(text("file " + n), "ann")));
    // One takes 0.2 seconds. Each waits for the lock twice.
    expect(performance.now() - start).toBeLessThan(3000);
    expect(await state()).toMatchObject({
      stored_bytes: 74,
      reserved_bytes: 0,
    });
  });
  it("are admitted in their order up to the limit, and refused after it", async () => {
    const { open, month, rows } = await books({ limits: small });
    const ledger = open();
    const wanted = times(60, (n) => ({
      op: n % 3 ? ("get" as const) : ("list" as const),
      person: ["ann", "bob"][n % 2],
    }));
    const results = await Promise.allSettled(
      wanted.map(({ op, person }) => charge(ledger, op, person)),
    );
    let reads = 0;
    for (const [n, result] of results.entries()) {
      // All 20 listings fit, but only the first 20 of 40 reads.
      const fits = wanted[n].op === "list" || reads++ < 20;
      expect(result.status).toBe(fits ? "fulfilled" : "rejected");
      if (result.status === "fulfilled")
        expect(result.value).toEqual({
          class: wanted[n].op === "list" ? "classA" : "classB",
          person: wanted[n].person,
          month: "2026-12-01",
          refunded: false,
        });
      else
        expect(result.reason).toMatchObject({
          statusCode: 507,
          resource: "classB",
        });
    }
    expect(ledger.calls).toBe(1);
    expect(await month()).toMatchObject({ class_a: 20, class_b: 20 });
    const alerts = await rows("r2_alert");
    expect(alerts.filter((a) => a.level === "hard")).toMatchObject([
      { used: 20 },
      { used: 20 },
    ]);
    const [first] = results;
    if (first.status !== "fulfilled") throw Error("Refused");
    await refund(ledger, first.value);
    expect(await month()).toMatchObject({ class_a: 19, class_b: 20 });
    expect(await rows("r2_person_month")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ person: "ann", class_a: 9 }),
        expect.objectContaining({ person: "bob", class_a: 10 }),
      ]),
    );
  });
  it("all fail if they cannot be counted, and nothing is sent", async () => {
    const { r2, files, link, open, through, month } = await setup();
    const stored = await files.put(text("a"));
    const line = await link();
    const remote = through(open(line.url, 500));
    await remote.get(stored);
    const sent = r2.log.length;
    line.loseCommit();
    const reads = times(30, () => remote.get(stored));
    expect(await tally(reads, { statusCode: 503 })).toBe(0);
    expect(r2.log).toHaveLength(sent);
    // The server had committed all of them, so they stay counted.
    expect(await month()).toMatchObject({ class_b: 31 });
    line.restore();
    await expect
      .poll(() => remote.get(stored).catch(String), { timeout: 10000 })
      .toEqual(text("a"));
  });
  it("are given back together, each once and to its own month", async () => {
    const { open, clock, month } = await books({
      limits: small,
      at: "2026-12-31T23:59:59Z",
    });
    const ledger = open();
    const old = await Promise.all(
      times(6, (n) => charge(ledger, "get", n % 2 ? "ann" : "bob")),
    );
    clock.now = new Date("2027-01-01T00:00:00Z");
    const recent = await Promise.all(
      times(5, () => charge(ledger, "head", "ann")),
    );
    const calls = ledger.calls;
    await Promise.all(
      [...old.slice(1), ...recent.slice(2), ...old.slice(1)].map((c) =>
        refund(ledger, c),
      ),
    );
    expect(ledger.calls).toBe(calls + 1);
    expect(await month("2026-12")).toMatchObject({ class_b: 1 });
    expect(await month("2027-01")).toMatchObject({ class_b: 2 });
  });
});

/** Mulberry32, so that every run makes the same choices. */
function random(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, below: (n: number) => Math.floor(next() * n) };
}
it.skipIf(!server)(
  "Books and bucket agree after any mixture of work, faults and cleanup",
  async () => {
    const hard = 3000;
    const { r2, requests, open, through, consistent, pass, state, sql } =
      await setup({
        limits: { ...plenty, storage: { warning: 2000, hard } },
        at: "2026-12-31T12:00:00Z",
      });
    const { next, below } = random(20261230);
    const coordinators = times(3, () => {
      const ledger = open();
      return { ledger, files: through(ledger) };
    });
    // Few contents, so that the same ones meet often.
    const contents = times(14, (n) => Buffer.alloc(100 + 37 * n, n));
    const used = new Set<string>();
    const faults = [
      { status: 500 },
      { status: 503, stored: true },
      { status: 403 },
      { reset: true },
      { reset: true, stored: true },
    ];
    const outcomes = { stored: 0, refused: 0, failed: 0, deleted: 0 };
    for (let wave = 0; wave < 60; wave++) {
      if (next() < 0.5)
        r2.fault(
          (["put", "get", "head", "delete"] as const)[below(4)],
          faults[below(faults.length)],
        );
      const work = times(12, () => {
        const { ledger, files } = coordinators[below(3)];
        const content = contents[below(contents.length)];
        const person = ["ann", "bob", "cyd"][below(3)];
        const choice = next(),
          keep = next() < 0.6;
        return async () => {
          if (choice < 0.5) {
            const stored = await files.put(content, person);
            outcomes.stored++;
            if (keep) used.add(stored);
          } else if (choice < 0.65) await files.get(digest(content), person);
          else if (choice < 0.8) used.delete(digest(content));
          else if (choice < 0.88) await recover(ledger, requests);
          else {
            // Much is deleted here in a short time, so it is often asked.
            for (const { id } of await proposals(ledger))
              await approve(ledger, id, "founder").catch((error) => {
                // Another one was quicker.
                if (error.statusCode !== 409) throw error;
              });
            await free(ledger);
            const { objects } = await clean(
              ledger,
              requests,
              async () => new Set([...used, key("in use")]),
              { grace: 10 * MINUTE },
            );
            outcomes.deleted += objects;
          }
        };
      });
      for (const result of await Promise.allSettled(work.map((run) => run())))
        if (result.status === "rejected")
          outcomes[
            result.reason instanceof QuotaError ? "refused" : "failed"
          ]++;
      await consistent();
      const { stored_bytes, reserved_bytes } = await state();
      expect(stored_bytes + reserved_bytes).toBeLessThanOrEqual(hard);
      pass(10 * MINUTE + below(10) * MINUTE);
    }
    for (const op of ["put", "get", "head", "delete"] as const)
      r2.fault(op, {}, { times: 1e9 });
    pass(20 * MINUTE);
    const { ledger } = coordinators[0];
    // Faults that are left over come first.
    for (const _ of times(40, String))
      await recover(ledger, requests).catch(() => pass(5 * MINUTE));
    for (const _ of times(40, String)) {
      pass(15 * MINUTE);
      await free(ledger);
      await clean(ledger, requests, async () => new Set([...used, key("x")]));
    }
    const objects = await sql`SELECT key, bytes FROM r2_object`;
    expect(new Map(objects.map((o) => [o.key, o.bytes]))).toEqual(
      new Map([...r2.objects].map(([key, o]) => [key, o.bytes.length])),
    );
    for (const key of used) expect(r2.objects.has(key)).toBe(true);
    expect(await state()).toMatchObject({ reserved_bytes: 0 });
    const [counted] = await sql`
      SELECT sum(class_a)::int AS a, sum(class_b)::int AS b FROM r2_month`;
    // Only faults that hide the answer make KRAB count, and Cloudflare bill.
    expect({ classA: counted.a, classB: counted.b }).toEqual(r2.billed());
    for (const count of Object.values(outcomes))
      expect(count).toBeGreaterThan(9);
  },
  30000,
);
