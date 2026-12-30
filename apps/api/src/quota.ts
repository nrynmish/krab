// Counts what is asked of R2, before it is asked, and refuses what would pass
// a limit.
import { randomUUID } from "node:crypto";
import {
  lock,
  monthOf,
  QuotaError,
  SYSTEM,
  type Ledger,
  type Resource,
  type Sql,
  type State,
} from "./ledger";
import { digest } from "./queue";
import { R2Error, type Client } from "./r2";

const FINE = " Text editing still works.";
const REFUSALS: Record<Resource | "held", string> = {
  held:
    "An administrator has paused file storage, so files and PDFs cannot be uploaded or opened for now." +
    FINE,
  storage:
    "There is no space left for uploaded files and PDFs. Ask an administrator to make room." +
    FINE,
  classA:
    "Files and new PDFs cannot be saved until next month, because this month's allowance is used up." +
    FINE,
  classB:
    "Files and PDFs cannot be opened until next month, because this month's allowance is used up." +
    FINE,
};
const refusal = (resource: Resource | "held") =>
  new QuotaError(REFUSALS[resource], 507, resource);
const later = (reason: string) =>
  new QuotaError(reason + " Try again later." + FINE, 503);

// For statements that run while others wait. The driver has to ask the server
// for the types of plain values, which takes one more round trip.
const text = (sql: Sql, value: string | null) => sql.typed(value as string, 25);
const int = (sql: Sql, value: number | null) =>
  sql.types.bigint(value as number);
const at = (sql: Sql, value: Date) => sql.typed(value, 1184);
/** Any number of rows in one value, so that they need only one statement. */
const json = (sql: Sql, value: object) => text(sql, JSON.stringify(value));
type Class = "classA" | "classB";
type Used = Record<Resource, number>;
/** What somebody has used. Without a person it only counts for the month. */
type Entry = {
  person: string | null;
  classA?: number;
  classB?: number;
  uploaded?: number;
  /** The person's objects have changed. */
  objects?: boolean;
};
type Moment = {
  deleted?: number;
  /** One moment for everything in a transaction, also when a month ends. */
  now?: Date;
};
/**
 * Add to the figures of this month, and bring its storage in line with
 * r2_state. Creates the alerts for all thresholds that are now reached, and the
 * hard ones of `refused`. The caller holds the lock, and has changed r2_state
 * and r2_object before. Returns what is used now.
 */
async function post(
  sql: Sql,
  ledger: Ledger,
  entries: Entry[],
  { deleted = 0, now = ledger.now() }: Moment = {},
  refused: Resource[] = [],
) {
  const month = monthOf(now);
  const thresholds = Object.entries(ledger.limits).flatMap(
    ([resource, { warning, hard }]) => [
      { resource, level: "warning", threshold: warning },
      { resource, level: "hard", threshold: hard },
    ],
  );
  const changed = entries.filter((e) => e.objects).map((e) => e.person);
  // One statement, because everyone else waits for the lock meanwhile.
  const [used] = await sql<(Used & { month: string })[]>`
    WITH state AS (
      -- There is one row, but its old versions make PostgreSQL expect thousands
      -- and spend longer on compiling this statement than on running it.
      SELECT stored_bytes, stored_bytes + reserved_bytes AS used FROM r2_state
      LIMIT 1
    ), entry AS (
      SELECT person, coalesce(sum("classA"), 0)::bigint AS class_a,
        coalesce(sum("classB"), 0)::bigint AS class_b,
        coalesce(sum(uploaded), 0)::bigint AS uploaded
      FROM jsonb_to_recordset(${json(sql, entries)}::jsonb)
        AS e (person text, "classA" bigint, "classB" bigint, uploaded bigint)
      GROUP BY person
    ), month AS (
      INSERT INTO r2_month AS m (month, class_a, class_b, uploaded_bytes,
        deleted_bytes, peak_bytes, last_bytes)
      SELECT ${text(sql, month)}::date, a, b, uploaded, ${int(sql, deleted)},
        stored_bytes, stored_bytes
      FROM state, (
        SELECT coalesce(sum(class_a), 0) AS a, coalesce(sum(class_b), 0) AS b,
          coalesce(sum(uploaded), 0) AS uploaded
        FROM entry
      ) AS total
      ON CONFLICT (month) DO UPDATE SET
        class_a = m.class_a + excluded.class_a,
        class_b = m.class_b + excluded.class_b,
        uploaded_bytes = m.uploaded_bytes + excluded.uploaded_bytes,
        deleted_bytes = m.deleted_bytes + excluded.deleted_bytes,
        peak_bytes = greatest(m.peak_bytes, excluded.peak_bytes),
        last_bytes = excluded.last_bytes
      RETURNING *
    ), person AS (
      INSERT INTO r2_person_month AS p (month, person, class_a, class_b,
        uploaded_bytes, last_bytes)
      SELECT month.month, e.person, e.class_a, e.class_b, e.uploaded,
        -- Only added up when it is needed.
        CASE WHEN ${json(sql, changed)}::jsonb ? e.person OR NOT EXISTS (
          SELECT FROM r2_person_month AS known
          WHERE known.month = ${text(sql, month)}::date
            AND known.person = e.person
        ) THEN (
          SELECT coalesce(sum(bytes), 0) FROM r2_object AS o
          WHERE o.person = e.person
        ) ELSE 0 END
      FROM month, entry AS e WHERE e.person IS NOT NULL
      ON CONFLICT (month, person) DO UPDATE SET
        class_a = p.class_a + excluded.class_a,
        class_b = p.class_b + excluded.class_b,
        uploaded_bytes = p.uploaded_bytes + excluded.uploaded_bytes,
        last_bytes = CASE WHEN ${json(sql, changed)}::jsonb ? excluded.person
          THEN excluded.last_bytes ELSE p.last_bytes END
    ), used (resource, used) AS (
      SELECT 'storage', used FROM state
      UNION ALL SELECT 'classA', class_a + extra_a FROM month
      UNION ALL SELECT 'classB', class_b + extra_b FROM month
    ), alert AS (
      INSERT INTO r2_alert (month, resource, level, used, threshold, created,
        next_attempt)
      SELECT ${text(sql, month)}::date, resource, level, used, threshold, ${at(sql, now)}, ${at(sql, now)}
      FROM used JOIN jsonb_to_recordset(${json(sql, thresholds)}::jsonb)
        AS t (resource text, level text, threshold bigint) USING (resource)
      WHERE used >= threshold
        OR (level = 'hard' AND ${json(sql, refused)}::jsonb ? resource)
      ON CONFLICT DO NOTHING
    )
    SELECT month::text, used AS storage, class_a + extra_a AS "classA",
      class_b + extra_b AS "classB"
    FROM month, state`.execute();
  return used;
}
/** The same for one person, or for nobody. */
export const record = (
  sql: Sql,
  ledger: Ledger,
  person: string | null,
  { deleted, now, ...entry }: Omit<Entry, "person"> & Moment = {},
  refused: Resource | null = null,
) =>
  post(
    sql,
    ledger,
    [{ person, ...entry }],
    { deleted, now },
    refused ? [refused] : [],
  );
/**
 * Call this after usage has changed in other ways, with the lock held. Updates
 * the month and creates the alerts that are due.
 */
export async function watch(sql: Sql, ledger: Ledger) {
  await record(sql, ledger, null);
}

export async function event(
  sql: Sql,
  ledger: Ledger,
  kind: string,
  {
    person = null,
    key = null,
    bytes = null,
    detail,
  }: {
    person?: string | null;
    key?: string | null;
    bytes?: number | null;
    detail?: Record<string, number | string>;
  },
) {
  await sql`
    INSERT INTO r2_event (at, kind, person, key, bytes, detail)
    VALUES (${at(sql, ledger.now())}, ${text(sql, kind)}, ${text(sql, person)},
      ${text(sql, key)}, ${int(sql, bytes)},
      ${text(sql, detail ? JSON.stringify(detail) : null)}::jsonb)`;
}

const busy = () => later("This file is just being removed from storage.");
function allow({ held, inventoried }: State, upload: boolean) {
  if (held) throw refusal("held");
  if (upload && !inventoried)
    throw later("Files cannot be uploaded yet, because storage is starting.");
}
/** `used` includes the operation that is asked for. */
function limit({ limits }: Ledger, used: Used, resources: readonly Resource[]) {
  for (const resource of resources)
    if (used[resource] > limits[resource].hard) throw refusal(resource);
}
const UPLOAD = ["storage", "classA"] as const;

/** Create the hard alert for a refusal in a transaction that changes nothing. */
async function report(ledger: Ledger, resource: Resource) {
  await ledger.tx(async (sql) => {
    // There may be many refusals. Only the first has to wait for the lock.
    const [known] = await sql`
      SELECT 1 FROM r2_alert WHERE month = ${monthOf(ledger.now())}
        AND resource = ${resource} AND level = 'hard'`;
    if (known) return;
    await lock(sql);
    await record(sql, ledger, null, {}, resource);
  });
}

/** `mark` writes a small object of KRAB's own, see ownership.ts. */
export type Operation = "get" | "head" | "list" | "mark";
export type Charge = {
  readonly class: Class;
  readonly person: string;
  readonly month: string;
  refunded: boolean;
};
type Waiting<T, R> = {
  item: T;
  since: number;
  resolve: (result: R) => void;
  reject: (error: unknown) => void;
};
/**
 * Combine what waits for the lock into one transaction. A request may ask for
 * hundreds of files, and one after the other they would keep everyone waiting.
 * `run` answers each item with its result or its refusal. `choose` removes the
 * next batch from the queue.
 */
function combined<T, R>(
  run: (ledger: Ledger, items: T[]) => Promise<(R | QuotaError)[]>,
  choose = (queue: Waiting<T, R>[]) => queue.splice(0),
) {
  const queues = new WeakMap<Ledger, Waiting<T, R>[]>();
  async function drain(ledger: Ledger, queue: Waiting<T, R>[]) {
    // Whatever the same request asks for is in the queue after this.
    await null;
    while (queue.length) {
      const batch = choose(queue);
      if (!batch.length) continue;
      try {
        const items = batch.map((w) => w.item);
        for (const [n, result] of (await run(ledger, items)).entries())
          if (result instanceof QuotaError) batch[n].reject(result);
          else batch[n].resolve(result);
      } catch (error) {
        for (const { reject } of batch) reject(error);
      }
    }
    queues.delete(ledger);
  }
  return (ledger: Ledger, item: T) =>
    new Promise<R>((resolve, reject) => {
      const waiting = { item, since: performance.now(), resolve, reject };
      const queue = queues.get(ledger);
      if (queue) return void queue.push(waiting);
      const started = [waiting];
      queues.set(ledger, started);
      void drain(ledger, started);
    });
}
/** One entry for each kind, however many operations there are of it. */
function sums(charges: { class: Class; person: string }[]): Entry[] {
  const entries = new Map<string, Entry & Record<Class, number>>();
  for (const { class: kind, person } of charges) {
    const entry = entries.get(person) ?? { person, classA: 0, classB: 0 };
    entry[kind]++;
    entries.set(person, entry);
  }
  return [...entries.values()];
}

const count = combined<{ class: Class; person: string }, Charge>(
  (ledger, requests) =>
    ledger.tx(async (sql) => {
      const now = ledger.now();
      // Sent together, because everyone else waits for this transaction. The
      // server runs them one after the other.
      const [state, { month, ...used }] = await Promise.all([
        lock(sql),
        record(sql, ledger, null, { now }),
      ]);
      allow(state, false);
      // Whoever came first gets what is left.
      const granted = new Set(
        requests.filter(
          ({ class: kind }) => used[kind]++ < ledger.limits[kind].hard,
        ),
      );
      if (granted.size) await post(sql, ledger, sums([...granted]), { now });
      return requests.map((r) =>
        granted.has(r) ? { ...r, month, refunded: false } : refusal(r.class),
      );
    }),
);
/** Count an operation. Send it only after this has succeeded. */
export const charge = (
  ledger: Ledger,
  op: Operation,
  person: string,
): Promise<Charge> =>
  count(ledger, {
    class: op === "list" || op === "mark" ? "classA" : "classB",
    person,
  });

/** Take back operations that were counted, each from its own month. */
const uncount = (sql: Sql, charges: Omit<Charge, "refunded">[]) =>
  // One statement for all, because the lock is held.
  sql`
    WITH back AS (
      SELECT month, person, count(*) FILTER (WHERE class = 'classA') AS a,
        count(*) FILTER (WHERE class = 'classB') AS b
      FROM jsonb_to_recordset(${json(sql, charges)}::jsonb)
        AS c (class text, person text, month date)
      GROUP BY month, person
    ), person AS (
      UPDATE r2_person_month AS p
      SET class_a = p.class_a - a, class_b = p.class_b - b
      FROM back WHERE p.month = back.month AND p.person = back.person
    )
    UPDATE r2_month AS m SET class_a = m.class_a - a, class_b = m.class_b - b
    FROM (
      SELECT month, sum(a)::bigint AS a, sum(b)::bigint AS b
      FROM back GROUP BY month
    ) AS total WHERE m.month = total.month`.execute();
const giveBack = combined<Charge, void>((ledger, charges) =>
  ledger.tx(async (sql) => {
    await Promise.all([lock(sql), uncount(sql, charges)]);
    return charges.map(() => {});
  }),
);
/** Give back an operation that was certainly not billed. Works once. */
export async function refund(ledger: Ledger, charge: Charge) {
  if (charge.refunded) return;
  // Never again, not even after a failure: it may have been committed.
  charge.refunded = true;
  await giveBack(ledger, charge);
}

export type Upload = {
  readonly id: string;
  readonly key: string;
  readonly bytes: number;
  readonly person: string;
  /** The month whose Class A operation this used. */
  readonly month: string;
  /** Settled or cancelled by this process. */
  closed?: boolean;
};
/** Far longer than a request to R2 may take. */
const EXPIRY = 5 * 60000;

type Stored = { bytes: number; person: string; deleting: boolean };
type Open = Omit<Upload, "closed"> & { reserved: number };
/**
 * What the uploads of one batch are about, read with the lock held. They change
 * this one after the other, and then all changes are written at once. So every
 * limit holds after each of them, as if each had a transaction of its own.
 */
type Books = {
  ledger: Ledger;
  now: Date;
  month: string;
  state: State;
  /** Class A operations of this month. */
  classA: number;
  objects: Map<string, Stored>;
  uploads: Map<string, Open>;
  /** Keys of objects that were stored now, or are stored again soon. */
  touched: Set<string>;
  entries: Entry[];
  back: Omit<Charge, "refunded">[];
  events: { kind: string; person: string; key: string; bytes: number }[];
};
type Step = {
  key: string;
  person: string;
  /** Can be refused instead of waiting for long. */
  impatient?: boolean;
  /** Throws a QuotaError as a refusal, and has changed nothing then. */
  apply(books: Books): unknown;
};
const openOf = ({ uploads }: Books, key: string) =>
  [...uploads.values()].filter((u) => u.key === key);

async function read(sql: Sql, ledger: Ledger, steps: Step[]) {
  const now = ledger.now(),
    month = monthOf(now);
  const keys = json(sql, [...new Set(steps.map((s) => s.key))]);
  // Sent together, because everyone else waits for this transaction. The
  // server runs them one after the other, so all of them see what the last
  // holder of the lock has left.
  const [state, objects, uploads, [{ used }]] = await Promise.all([
    lock(sql),
    sql<(Stored & { key: string })[]>`
      SELECT key, bytes, person, deleting FROM r2_object
      WHERE key IN (SELECT jsonb_array_elements_text(${keys}::jsonb))
    `.execute(),
    sql<Open[]>`
      SELECT id, key, bytes, reserved, person, month::text FROM r2_upload
      WHERE key IN (SELECT jsonb_array_elements_text(${keys}::jsonb))
    `.execute(),
    sql<{ used: number }[]>`
      SELECT coalesce(sum(class_a + extra_a), 0)::bigint AS used FROM r2_month
      WHERE month = ${text(sql, month)}::date`.execute(),
  ]);
  const books: Books = {
    ledger,
    now,
    month,
    state: { ...state },
    classA: used,
    objects: new Map(objects.map(({ key, ...o }) => [key, o])),
    uploads: new Map(uploads.map((u) => [u.id, { ...u }])),
    touched: new Set(),
    entries: [],
    back: [],
    events: [],
  };
  return { books, was: { state, uploads } };
}
/** `was` is what the books said before the steps. */
async function write(
  sql: Sql,
  books: Books,
  was: { state: State; uploads: readonly Open[] },
  opened: Open[],
  refused: Set<Resource>,
) {
  const { ledger, now, state, objects, uploads, touched, back } = books;
  const known = new Map(was.uploads.map((u) => [u.id, u]));
  const closed = [...known.keys()].filter((id) => !uploads.has(id));
  const changed = [...uploads.values()].filter(
    (u) => known.has(u.id) && known.get(u.id)!.reserved !== u.reserved,
  );
  const stored = [...touched].map((key) => ({ key, ...objects.get(key)! }));
  const statements: Promise<unknown>[] = [];
  const send = (statement: { execute(): Promise<unknown> }) =>
    // Now, in this order. Otherwise it would be sent when it is awaited.
    void statements.push(statement.execute());
  if (closed.length)
    send(sql`
      DELETE FROM r2_upload WHERE id IN (
        SELECT jsonb_array_elements_text(${json(sql, closed)}::jsonb)::uuid)`);
  if (changed.length)
    send(sql`
      UPDATE r2_upload AS u SET reserved = c.reserved
      FROM jsonb_to_recordset(${json(sql, changed)}::jsonb)
        AS c (id uuid, reserved bigint)
      WHERE u.id = c.id`);
  const grown = state.stored_bytes - was.state.stored_bytes,
    reserved = state.reserved_bytes - was.state.reserved_bytes;
  if (grown || reserved)
    send(sql`
      UPDATE r2_state SET stored_bytes = stored_bytes + ${int(sql, grown)},
        reserved_bytes = reserved_bytes + ${int(sql, reserved)}`);
  if (stored.length)
    // Touching keeps cleanup away from an object that is there already.
    send(sql`
      INSERT INTO r2_object (key, bytes, person, source, stored, touched)
      SELECT key, bytes, person, 'upload', ${at(sql, now)}, ${at(sql, now)}
      FROM jsonb_to_recordset(${json(sql, stored)}::jsonb)
        AS s (key text, bytes bigint, person text)
      ON CONFLICT (key) DO UPDATE SET bytes = excluded.bytes,
        touched = excluded.touched, unreferenced = NULL`);
  // Before the thresholds are looked at.
  if (back.length) statements.push(uncount(sql, back));
  if (books.entries.length || refused.size)
    statements.push(post(sql, ledger, books.entries, { now }, [...refused]));
  if (opened.length)
    // After the month that they refer to.
    send(sql`
      INSERT INTO r2_upload (id, key, bytes, reserved, person, month, created,
        expires)
      SELECT id, key, bytes, reserved, person, month, ${at(sql, now)},
        ${at(sql, new Date(now.getTime() + EXPIRY))}
      FROM jsonb_to_recordset(${json(sql, opened)}::jsonb)
        AS o (id uuid, key text, bytes bigint, reserved bigint, person text,
          month date)`);
  if (books.events.length)
    send(sql`
      INSERT INTO r2_event (at, kind, person, key, bytes)
      SELECT ${at(sql, now)}, kind, person, key, bytes
      FROM jsonb_to_recordset(${json(sql, books.events)}::jsonb)
        AS e (kind text, person text, key text, bytes bigint)`);
  await Promise.all(statements);
}

/** Most uploads in one transaction, so that it holds the lock only briefly. */
const MOST = 200;
/**
 * A new upload that has waited for this long is refused. It keeps its bytes in
 * memory, and whoever sent it will have given up soon.
 */
const PATIENCE = 10000;
/**
 * The next batch, in the order of arrival. If not all fit, everyone's first
 * upload comes before anyone's second. So a person with hundreds of them delays
 * the others by one transaction, and nobody waits forever.
 */
function turns(queue: Waiting<Step, unknown>[]) {
  const now = performance.now();
  const late = (w: Waiting<Step, unknown>) =>
    !!w.item.impatient && now - w.since > PATIENCE;
  const seen = new Map<string, number>();
  const waiting = queue
    .filter((w) => !late(w))
    .map((w) => {
      const turn = seen.get(w.item.person) ?? 0;
      seen.set(w.item.person, turn + 1);
      return { w, turn };
    });
  const next = new Set(
    waiting
      .sort((a, b) => a.turn - b.turn)
      .slice(0, MOST)
      .map(({ w }) => w),
  );
  const all = queue.splice(0);
  for (const w of all)
    if (late(w)) w.reject(later("Too many files are waiting to be uploaded."));
    else if (!next.has(w)) queue.push(w);
  return all.filter((w) => next.has(w));
}
/**
 * Changes of uploads that arrive together take the lock once. Each is granted
 * or refused by itself.
 */
const change = combined<Step, unknown>(async (ledger, steps) => {
  let opened: Open[] = [],
    over = false;
  try {
    return await ledger.tx(async (sql) => {
      const { books, was } = await read(sql, ledger, steps);
      // The callers were refused meanwhile. Later the handler below knows what
      // to give back.
      if (over) throw Error("Given up");
      const refused = new Set<Resource>();
      const results = steps.map((step) => {
        try {
          return step.apply(books);
        } catch (error) {
          if (!(error instanceof QuotaError)) throw error;
          const { resource } = error;
          if (resource && resource !== "held") refused.add(resource);
          return error;
        }
      });
      const known = new Set(was.uploads.map((u) => u.id));
      opened = [...books.uploads.values()].filter((u) => !known.has(u.id));
      await write(sql, books, was, opened, refused);
      return results;
    });
  } catch (error) {
    over = true;
    // All of them fail, but the reservations may have been committed. Nothing
    // was sent, so give back what is there. If that fails too, they expire.
    for (const upload of opened)
      cancel(ledger, upload, { billed: false }).catch(() => {});
    throw error;
  }
}, turns);

/** Count an upload and reserve its space. Send it only after this succeeded. */
export const reserve = (
  ledger: Ledger,
  key: string,
  bytes: number,
  person: string,
) =>
  change(ledger, {
    key,
    person,
    impatient: true,
    apply(books): Upload {
      const { state, month, objects, uploads } = books;
      allow(state, true);
      const object = objects.get(key);
      if (object?.deleting) throw busy();
      // Whatever becomes of several uploads of the same content, it is stored
      // once. Repeating one that failed must not take more space each time.
      const covered = openOf(books, key).reduce(
        (sum, u) => sum + u.reserved,
        0,
      );
      const reserved = Math.max(0, bytes - (object?.bytes ?? 0) - covered);
      const used = {
        storage: state.stored_bytes + state.reserved_bytes + reserved,
        classA: books.classA + 1,
        classB: 0,
      };
      limit(ledger, used, UPLOAD);
      state.reserved_bytes += reserved;
      books.classA++;
      if (object) books.touched.add(key);
      const upload = { id: randomUUID(), key, bytes, person, month };
      uploads.set(upload.id, { ...upload, reserved });
      books.entries.push({ person, classA: 1 });
      return upload;
    },
  }) as Promise<Upload>;
/**
 * The object is certainly stored, with this many bytes. False if it is being
 * deleted at the same time, so that it cannot be relied on.
 */
export async function settle(
  ledger: Ledger,
  upload: Upload,
  bytes = upload.bytes,
) {
  if (upload.closed) return true;
  const { id, key, person } = upload;
  const kept = await change(ledger, {
    key,
    person,
    apply(books): boolean {
      const { state, objects, uploads } = books;
      const object = objects.get(key),
        own = uploads.get(id);
      // No upload of the same content needs space any more.
      for (const open of openOf(books, key)) {
        state.reserved_bytes -= open.reserved;
        open.reserved = 0;
      }
      uploads.delete(id);
      if (object?.deleting) return false;
      // Cleanup may have given up on an upload that arrived after all. Then its
      // object is not known, and has to be counted now.
      if (!own && object) return true;
      const grown = bytes - (object?.bytes ?? 0);
      state.stored_bytes += grown;
      objects.set(key, { person, deleting: false, ...object, bytes });
      books.touched.add(key);
      books.entries.push({ person, uploaded: bytes, objects: true });
      if (object && object.person !== person && grown)
        books.entries.push({ person: object.person, objects: true });
      books.events.push({ kind: "upload", person, key, bytes });
      return true;
    },
  });
  upload.closed = true;
  return kept as boolean;
}
/** The object was certainly not stored by this upload. */
export async function cancel(
  ledger: Ledger,
  upload: Upload,
  { billed }: { billed: boolean },
) {
  if (upload.closed) return;
  const { id, key, person, month, bytes } = upload;
  await change(ledger, {
    key,
    person,
    apply(books) {
      const open = books.uploads.get(id);
      if (!open) return;
      books.uploads.delete(id);
      // Another upload may still store the same content, and takes the space over.
      const [heir] = openOf(books, key);
      if (heir) heir.reserved += open.reserved;
      else books.state.reserved_bytes -= open.reserved;
      if (!billed) {
        books.back.push({ class: "classA", person, month });
        if (month === books.month) books.classA--;
      }
      books.events.push({ kind: "cancel", person, key, bytes });
    },
  });
  upload.closed = true;
}

/** What an operation would get now. Many builds may ask at once. */
const ask = combined<"put" | "get", void>(async (ledger, ops) => {
  const results = await ledger.tx(async (sql) => {
    const [state] = await sql<(State & Used)[]>`
      SELECT r2_state.*, stored_bytes + reserved_bytes AS storage,
        coalesce(class_a + extra_a, 0) AS "classA",
        coalesce(class_b + extra_b, 0) AS "classB"
      FROM r2_state
      LEFT JOIN r2_month ON month = ${text(sql, monthOf(ledger.now()))}::date`;
    const next = {
      storage: state.storage + 1,
      classA: state.classA + 1,
      classB: state.classB + 1,
    };
    return ops.map((op) => {
      try {
        allow(state, op === "put");
        limit(ledger, next, op === "put" ? UPLOAD : ["classB"]);
      } catch (error) {
        return error as QuotaError;
      }
    });
  });
  const refused = new Set(results.map((error) => error?.resource));
  for (const resource of refused)
    if (resource && resource !== "held")
      await report(ledger, resource).catch(() => {});
  return results;
});

type Log = { error(details: object, message: string): void };
export type Metered = {
  put(bytes: Buffer, person?: string): Promise<string>;
  get(key: string, person?: string): Promise<Buffer>;
  /** Throws what this operation would get now. Counts nothing. */
  check(op: "put" | "get"): Promise<void>;
};
export function metered(client: Client, ledger: Ledger, log: Log): Metered {
  // The caller learns how its request ended, not that the books are open.
  const attempt = (run: Promise<unknown>) =>
    run.catch((err) => log.error({ err }, "Unable to record R2 usage"));
  return {
    async put(bytes, person = SYSTEM) {
      const key = digest(bytes);
      const upload = await reserve(ledger, key, bytes.length, person);
      try {
        // Also if it is stored already, which repairs an object that is lost.
        await client.put(key, bytes);
      } catch (error) {
        // Otherwise it may be stored. The reservation stays until cleanup
        // has asked.
        if (error instanceof R2Error && error.outcome === "refused")
          await attempt(cancel(ledger, upload, error));
        throw error;
      }
      // If this fails the reservation stays, which counts the same.
      if ((await attempt(settle(ledger, upload))) === false) throw busy();
      return key;
    },
    async get(key, person = SYSTEM) {
      const charged = await charge(ledger, "get", person);
      try {
        return await client.get(key);
      } catch (error) {
        if (error instanceof R2Error && !error.billed)
          await attempt(refund(ledger, charged));
        throw error;
      }
    },
    check: (op) => ask(ledger, op),
  };
}

/** Stop all use of R2, or allow it again. */
export function hold(ledger: Ledger, on: boolean, who: string) {
  return ledger.tx(async (sql) => {
    const { held } = await lock(sql);
    if (held === on) return;
    await sql`UPDATE r2_state SET held = ${on}`;
    await event(sql, ledger, on ? "hold" : "release", { person: who });
  });
}
/**
 * Set the totals of this month to what Cloudflare's dashboard shows. What was
 * counted here is the least they can be.
 */
export function correct(
  ledger: Ledger,
  { classA, classB }: { classA?: number; classB?: number },
  who: string,
) {
  return ledger.tx(async (sql) => {
    await lock(sql);
    // Creates the month if nothing has happened in it.
    const { month } = await record(sql, ledger, null);
    if (classA !== undefined)
      await sql`
        UPDATE r2_month SET extra_a = greatest(0, ${classA}::bigint - class_a)
        WHERE month = ${month}`;
    if (classB !== undefined)
      await sql`
        UPDATE r2_month SET extra_b = greatest(0, ${classB}::bigint - class_b)
        WHERE month = ${month}`;
    await watch(sql, ledger);
    const detail: Record<string, number> = {};
    if (classA !== undefined) detail.classA = classA;
    if (classB !== undefined) detail.classB = classB;
    await event(sql, ledger, "correct", { person: who, detail });
  });
}
