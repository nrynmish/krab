// Finds out what became of interrupted uploads, and deletes objects that no
// project uses any more. What looks like a mistake waits for an administrator.
import { randomUUID } from "node:crypto";
import { requireThat } from "../../../packages/core/src/model";
import { lock, QuotaError, SYSTEM, type Ledger, type Sql } from "./ledger";
import {
  cancel,
  charge,
  event,
  record,
  refund,
  settle,
  type Upload,
} from "./quota";
import type { Standing } from "./ownership";
import { R2Error, type Client } from "./r2";

const MINUTE = 60000,
  HOUR = 60 * MINUTE,
  DAY = 24 * HOUR;
const before = (ledger: Ledger, ms: number) =>
  new Date(ledger.now().getTime() - ms);

/** Another coordinator leaves the upload alone while this one asks R2. */
const RETRY = 5 * MINUTE;
const expired = (ledger: Ledger) =>
  ledger.tx(async (sql) => {
    await lock(sql);
    const [upload] = await sql<Upload[]>`
      UPDATE r2_upload SET expires = ${before(ledger, -RETRY)}
      WHERE id = (
        SELECT id FROM r2_upload WHERE expires <= ${ledger.now()}
        ORDER BY expires LIMIT 1
      ) RETURNING id, key, bytes, person, month::text`;
    // The driver returns rows with a prototype of its own.
    return upload && { ...upload };
  });
/** Settle or cancel uploads whose outcome was never learned. */
export async function recover(ledger: Ledger, client: Client) {
  const resolved = { stored: 0, cancelled: 0 };
  for (;;) {
    const upload = await expired(ledger);
    if (!upload) return resolved;
    let charged;
    try {
      charged = await charge(ledger, "head", SYSTEM);
    } catch (error) {
      // At a limit or on hold. The reservation stays, which is safe.
      if (error instanceof QuotaError && error.statusCode === 507)
        return resolved;
      throw error;
    }
    let bytes;
    try {
      bytes = await client.head(upload.key);
    } catch (error) {
      // R2 has a problem. Do not spend an operation on every other upload.
      if (error instanceof R2Error && !error.billed)
        await refund(ledger, charged);
      throw error;
    }
    if (bytes === null) {
      await cancel(ledger, upload, { billed: true });
      resolved.cancelled++;
    } else {
      await settle(ledger, upload, bytes);
      resolved.stored++;
    }
  }
}

const BATCH = 20,
  BATCH_TIME = 5 * MINUTE,
  RUN_TIME = 10 * MINUTE;
/** Longer than one batch can take, so that nobody else is deleting it. */
const ABANDONED = 15 * MINUTE;
/** A failed deletion waits for the work of the next day. */
const LATER = 20 * HOUR;
/** After this many failures in a row the problem is not a single object. */
const FAILURES = 5;
/** More than this is not deleted without approval. */
const MOST = 100,
  FEW = 5,
  SHARE = 1 / 4;
/** Longest list that a person is asked to look at. */
const LISTED = 500;
/** Dismissed objects are proposed again after this. */
const DISMISSED = 30 * DAY;

export type Proposal = {
  id: string;
  kind: "large" | "found";
  created: Date;
  total: number;
  objects: { key: string; bytes: number; person: string; stored: Date }[];
};

/** A decision about exactly this object, unused since then. */
const decided = (sql: Sql, status: "approved" | "dismissed", since: Date) =>
  sql`EXISTS (
    SELECT FROM r2_proposal_object AS i JOIN r2_proposal AS p ON p.id = i.proposal
    WHERE i.key = o.key AND i.unreferenced = o.unreferenced
      AND i.touched = o.touched AND p.status = ${status} AND p.decided > ${since})`;
/**
 * What may go, as far as time is concerned. Only keys as KRAB makes them: other
 * objects belong to something else.
 */
const eligible = (sql: Sql, ledger: Ledger, grace: number) => sql`
  SELECT o.*, ${decided(sql, "approved", new Date(0))} AS approved
  FROM r2_object AS o
  WHERE NOT deleting AND unreferenced <= ${before(ledger, grace)}
    AND touched <= ${before(ledger, grace)}
    AND (retry IS NULL OR retry <= ${ledger.now()})
    AND key ~ '^[0-9a-f]{64}$'
    AND NOT EXISTS (SELECT FROM r2_upload WHERE key = o.key)
    AND NOT ${decided(sql, "dismissed", before(ledger, DISMISSED))}`;

type Sum = { objects: number; bytes: number };
/**
 * Whether what is about to go without approval looks like a mistake. Counts
 * what went before, so that many small runs are judged like a large one.
 */
async function suspicious(
  sql: Sql,
  ledger: Ledger,
  grace: number,
  used: number,
) {
  const sum = sql`count(*) AS objects, coalesce(sum(bytes), 0)::bigint AS bytes`;
  const [going] = await sql<Sum[]>`
    SELECT ${sum} FROM (${eligible(sql, ledger, grace)}) AS e
    WHERE source = 'upload' AND NOT approved`;
  if (!going.objects) return false;
  if (!used) return true;
  const [stored] = await sql<Sum[]>`
    SELECT ${sum} FROM r2_object WHERE key ~ '^[0-9a-f]{64}$'`;
  const [running] = await sql<Sum[]>`
    SELECT ${sum} FROM r2_object AS o
    WHERE deleting AND NOT ${decided(sql, "approved", new Date(0))}`;
  // Approved deletions carry their proposal. Somebody has judged those.
  const [week] = await sql<(Sum & { today: number })[]>`
    SELECT ${sum}, count(*) FILTER (WHERE at > ${before(ledger, DAY)}) AS today
    FROM r2_event WHERE kind = 'delete' AND at > ${before(ledger, 7 * DAY)}
      AND detail->>'proposal' IS NULL`;
  const now = going.objects + running.objects,
    objects = now + week.objects,
    bytes = going.bytes + running.bytes + week.bytes;
  return (
    now + week.today > MOST ||
    (objects > FEW &&
      (objects > SHARE * (stored.objects + week.objects) ||
        bytes > SHARE * (stored.bytes + week.bytes)))
  );
}

/** Ask an administrator about these objects, unless exactly that is asked. */
async function propose(
  sql: Sql,
  ledger: Ledger,
  grace: number,
  kind: Proposal["kind"],
  wanted: boolean,
) {
  const source = kind === "found" ? "found" : "upload";
  const items = wanted
    ? await sql<{ key: string; unreferenced: Date; touched: Date }[]>`
        SELECT key, unreferenced, touched
        FROM (${eligible(sql, ledger, grace)}) AS e
        WHERE source = ${source} AND NOT approved ORDER BY key LIMIT ${LISTED}`
    : [];
  const [open] = await sql<{ id: string }[]>`
    SELECT id FROM r2_proposal WHERE kind = ${kind} AND status = 'open'`;
  if (open) {
    const asked = await sql`
      SELECT key, unreferenced, touched FROM r2_proposal_object
      WHERE proposal = ${open.id} ORDER BY key`;
    if (JSON.stringify(asked) === JSON.stringify(items)) return false;
    await sql`UPDATE r2_proposal SET status = 'replaced',
      decided = ${ledger.now()} WHERE id = ${open.id}`;
  }
  if (!items.length) return false;
  const id = randomUUID();
  const [{ total }] = await sql<{ total: number }[]>`
    SELECT count(*) AS total FROM (${eligible(sql, ledger, grace)}) AS e
    WHERE source = ${source} AND NOT approved`;
  await sql`
    INSERT INTO r2_proposal (id, kind, total, created)
    VALUES (${id}, ${kind}, ${total}, ${ledger.now()})`;
  const [{ bytes }] = await sql<{ bytes: number }[]>`
    WITH listed AS (
      INSERT INTO r2_proposal_object (proposal, key, bytes, person, stored,
        unreferenced, touched)
      SELECT ${id}::uuid, key, bytes, person, stored, unreferenced, touched
      FROM r2_object WHERE key = ANY(${items.map((i) => i.key)}::text[])
      RETURNING bytes
    ) SELECT sum(bytes)::bigint AS bytes FROM listed`;
  await event(sql, ledger, "propose", {
    bytes,
    detail: { proposal: id, kind, objects: items.length },
  });
  return true;
}
/** Whether cleanup may go on by itself, after asking about everything else. */
const judge = (ledger: Ledger, grace: number, used: number) =>
  ledger.tx(async (sql) => {
    await lock(sql);
    const paused = await suspicious(sql, ledger, grace, used);
    const large = await propose(sql, ledger, grace, "large", paused);
    const found = await propose(sql, ledger, grace, "found", true);
    return { paused, asked: large || found };
  });

type Doomed = { key: string; bytes: number; retry: Date | null };
/** Take objects to delete. Their keys cannot be uploaded from now on. */
const take = (ledger: Ledger, grace: number, used: number, batch: string) =>
  ledger.tx(async (sql) => {
    const { held } = await lock(sql);
    if (held) return [];
    // Judged each time, as another coordinator may have deleted some as well.
    const alone = !(await suspicious(sql, ledger, grace, used));
    const batched = await sql<Doomed[]>`
      UPDATE r2_object SET deleting = true, batch = ${batch},
        batched = ${ledger.now()}
      WHERE key IN (
        SELECT key FROM (${eligible(sql, ledger, grace)}) AS e
        WHERE approved OR (${alone} AND source = 'upload')
        ORDER BY retry NULLS FIRST, key LIMIT ${BATCH}
      ) RETURNING key, bytes, retry`;
    // An UPDATE answers in any order. Those that failed before go last.
    const last = (o: Doomed) => o.retry?.getTime() ?? 0;
    return [...batched].sort(
      (a, b) => last(a) - last(b) || (a.key < b.key ? -1 : 1),
    );
  });

const change = (ledger: Ledger, run: (sql: Sql) => Promise<unknown>) =>
  ledger.tx(async (sql) => {
    await lock(sql);
    await run(sql);
  });
/**
 * Whether this batch still may delete the object. Another coordinator may have
 * taken over, or an administrator stopped it.
 */
async function confirm(ledger: Ledger, batch: string, key: string) {
  const asked = ledger.now().getTime();
  const rows = await ledger.tx(
    (sql) => sql`
      UPDATE r2_object SET batched = ${ledger.now()}
      WHERE key = ${key} AND deleting AND batch = ${batch}
        AND NOT (SELECT held FROM r2_state) RETURNING key`,
  );
  // The answer is old if this process was suspended while it waited.
  return rows.length > 0 && ledger.now().getTime() - asked < MINUTE;
}
/** Nothing happened to these. Their week is over already. */
const release = (ledger: Ledger, batch: string, keys: string[]) =>
  change(
    ledger,
    (sql) => sql`
      UPDATE r2_object SET deleting = false, batch = NULL
      WHERE batch = ${batch} AND deleting AND key = ANY(${keys}::text[])`,
  );
const spare = (ledger: Ledger, batch: string, keys: string[]) =>
  change(
    ledger,
    (sql) => sql`
      UPDATE r2_object SET deleting = false, batch = NULL, unreferenced = NULL
      WHERE batch = ${batch} AND deleting AND key = ANY(${keys}::text[])`,
  );
/**
 * Try a failed deletion again later. If the object may be gone, its key stays
 * blocked for a while, and the first repetition need not wait for a day.
 */
const postpone = (ledger: Ledger, batch: string, key: string, gone: boolean) =>
  change(
    ledger,
    (sql) => sql`
      UPDATE r2_object SET deleting = ${gone},
        batch = CASE WHEN ${gone} THEN batch END,
        retry = CASE WHEN ${gone} AND retry IS NULL THEN ${ledger.now()}::timestamptz
          ELSE ${before(ledger, -LATER)} END
      WHERE key = ${key} AND batch = ${batch} AND deleting`,
  );
const forget = (ledger: Ledger, batch: string, key: string) =>
  change(ledger, async (sql) => {
    const [approval] = await sql<{ id: string }[]>`
      SELECT p.id FROM r2_object AS o
      JOIN r2_proposal_object AS i USING (key, unreferenced, touched)
      JOIN r2_proposal AS p ON p.id = i.proposal
      WHERE o.key = ${key} AND p.status = 'approved' LIMIT 1`;
    const [object] = await sql<{ bytes: number; person: string }[]>`
      DELETE FROM r2_object WHERE key = ${key} AND deleting AND batch = ${batch}
      RETURNING bytes, person`;
    if (!object) return;
    const { bytes, person } = object;
    await sql`UPDATE r2_state SET stored_bytes = stored_bytes - ${bytes}`;
    await record(sql, ledger, person, { deleted: bytes, objects: true });
    await event(sql, ledger, "delete", {
      person,
      key,
      bytes,
      detail: approval && { proposal: approval.id },
    });
  });

/**
 * Give back keys of a batch whose coordinator stopped halfway, so that they can
 * be uploaded again. Needs no permission to delete.
 */
export const free = (ledger: Ledger) =>
  ledger.tx(async (sql) => {
    await lock(sql);
    const { count } = await sql`
      UPDATE r2_object SET deleting = false, batch = NULL,
        retry = coalesce(retry, ${ledger.now()})
      WHERE deleting AND (batched IS NULL
        OR batched <= ${before(ledger, ABANDONED)})`;
    return count;
  });
/** Whether something can be deleted before the next daily run. */
export const waiting = (ledger: Ledger, grace = 7 * DAY) =>
  ledger.tx(async (sql) => {
    const found = await sql`
      SELECT FROM (${eligible(sql, ledger, grace)}) AS e
      WHERE approved OR retry IS NOT NULL LIMIT 1`;
    return found.length > 0;
  });

type Options = {
  /** Everything in use. Throws if that cannot be known for certain. */
  references: () => Promise<Set<string>>;
  /** Whether the bucket still belongs to this deployment. */
  verify: () => Promise<Standing>;
  grace?: number;
  stopped?: () => boolean;
};
/**
 * Delete objects that nothing has used or uploaded for `grace` milliseconds,
 * and those that an administrator has approved. A failed deletion does not keep
 * the others from being deleted.
 */
export async function collect(
  ledger: Ledger,
  client: Client,
  { references, verify, grace = 7 * DAY, stopped = () => false }: Options,
) {
  const started = ledger.now().getTime();
  const over = (since: number, limit: number) =>
    stopped() || ledger.now().getTime() - since >= limit;
  const used = [...(await references())];
  await change(ledger, async (sql) => {
    await sql`
      UPDATE r2_object SET unreferenced = NULL, retry = NULL
      WHERE unreferenced IS NOT NULL AND NOT deleting
        AND key = ANY(${used}::text[])`;
    await sql`
      UPDATE r2_object SET unreferenced = ${ledger.now()}, retry = NULL
      WHERE unreferenced IS NULL AND NOT deleting
        AND NOT EXISTS (SELECT FROM unnest(${used}::text[]) AS u WHERE u = key)`;
  });
  const { paused, asked } = await judge(ledger, grace, used.length);
  const result = {
    objects: 0,
    bytes: 0,
    failed: 0,
    /** The last failure. */
    error: undefined as unknown,
    /** Too much would go, so an administrator has to decide. */
    paused,
    /** Something new was put to the administrators. */
    asked,
  };
  let failures = 0;
  while (!over(started, RUN_TIME) && failures < FAILURES) {
    if (!(await verify()).owner) break;
    const id = randomUUID(),
      taken = ledger.now().getTime();
    const batch = await take(ledger, grace, used.length, id);
    if (!batch.length) break;
    let left = batch.map((o) => o.key);
    try {
      // Look again, now that no upload can bring an object back.
      const current = await references();
      const wanted = left.filter((key) => current.has(key));
      if (wanted.length) await spare(ledger, id, wanted);
      left = left.filter((key) => !current.has(key));
      for (const { key, bytes } of batch) {
        if (current.has(key)) continue;
        if (over(taken, BATCH_TIME) || failures >= FAILURES) break;
        if (!(await confirm(ledger, id, key))) break;
        // Whatever happens from here on is recorded for this object alone.
        left = left.filter((other) => other !== key);
        try {
          await client.remove(key);
        } catch (error) {
          failures++;
          result.failed++;
          result.error = error;
          const refused =
            error instanceof R2Error && error.outcome === "refused";
          await postpone(ledger, id, key, !refused);
          continue;
        }
        failures = 0;
        await forget(ledger, id, key);
        result.objects++;
        result.bytes += bytes;
      }
    } catch (error) {
      if (left.length) await release(ledger, id, left).catch(() => {});
      throw error;
    }
    if (left.length) {
      // Stopped, held, out of time or taken over.
      await release(ledger, id, left);
      break;
    }
  }
  return result;
}

/** What administrators have to decide. */
export const proposals = (ledger: Ledger): Promise<Proposal[]> =>
  ledger.tx(async (sql) => {
    const open = await sql<Omit<Proposal, "objects">[]>`
      SELECT id, kind, created, total FROM r2_proposal WHERE status = 'open'
      ORDER BY kind DESC`;
    const items = await sql<(Proposal["objects"][number] & { id: string })[]>`
      SELECT proposal AS id, key, bytes, person, stored
      FROM r2_proposal_object
      WHERE proposal = ANY(${open.map((p) => p.id)}::uuid[])
      ORDER BY bytes DESC, key`;
    return open.map((p) => ({
      ...p,
      objects: items
        .filter((i) => i.id === p.id)
        .map(({ id: _, ...object }) => object),
    }));
  });
async function decide(
  ledger: Ledger,
  id: string,
  who: string,
  status: "approved" | "dismissed",
) {
  const known = await ledger.tx(async (sql) => {
    await lock(sql);
    const [proposal] = await sql<{ kind: string }[]>`
      UPDATE r2_proposal SET status = ${status}, decided = ${ledger.now()}
      WHERE id = ${id} AND status = 'open' RETURNING kind`;
    if (!proposal) return false;
    const [{ bytes, objects }] = await sql<Sum[]>`
      SELECT count(*) AS objects, sum(bytes)::bigint AS bytes
      FROM r2_proposal_object WHERE proposal = ${id}`;
    // What a person wanted to keep never goes without a person again.
    if (status === "dismissed")
      await sql`
        UPDATE r2_object SET source = 'found' WHERE key IN (
          SELECT key FROM r2_proposal_object WHERE proposal = ${id})`;
    await event(sql, ledger, status === "approved" ? "approve" : "dismiss", {
      person: who,
      bytes,
      detail: { proposal: id, kind: proposal.kind, objects },
    });
    return true;
  });
  requireThat(
    known,
    409,
    "This list is no longer current. Look at the new one before you decide.",
  );
}
/**
 * Let cleanup delete the objects of this proposal, each only while it stays
 * unused. Nothing else, however similar.
 */
export const approve = (ledger: Ledger, id: string, who: string) =>
  decide(ledger, id, who, "approved");
/** Keep the objects of this proposal, and ask again in a month. */
export const dismiss = (ledger: Ledger, id: string, who: string) =>
  decide(ledger, id, who, "dismissed");

/**
 * Believe no record of the past: nothing that is known now can be deleted
 * without a new approval. Call this with the lock held.
 */
export async function distrust(sql: Sql) {
  await sql`
    UPDATE r2_object SET source = 'found', unreferenced = NULL, retry = NULL,
      deleting = false, batch = NULL`;
  await sql`
    UPDATE r2_proposal SET status = 'replaced', decided = coalesce(decided, now())
    WHERE status <> 'replaced'`;
}

/** Figures of past months are kept for good, single events are not. */
export const prune = (ledger: Ledger) =>
  ledger.tx(async (sql) => {
    const old = before(ledger, 400 * DAY);
    const { count } = await sql`DELETE FROM r2_event WHERE at < ${old}`;
    await sql`DELETE FROM r2_proposal WHERE decided < ${old}`;
    return count;
  });
