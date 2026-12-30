// Compare what the database says about R2 with the bucket itself and with
// Cloudflare's own figures.
import { z } from "zod";
import { lock, monthOf, SYSTEM, type Ledger, type Sql } from "./ledger";
import { charge, event, record, refund, watch } from "./quota";
import { RESERVED } from "./ownership";
import { R2Error, type Client } from "./r2";

// Objects named in the audit trail by one inventory. The summary counts all.
const NAMED = 100;

type Row = { bytes: number; person: string; touched: Date; deleting: boolean };
async function snapshot(sql: Sql) {
  const rows = await sql<(Row & { key: string })[]>`
    SELECT key, bytes, person, touched, deleting FROM r2_object`;
  const uploads = await sql<{ key: string }[]>`SELECT key FROM r2_upload`;
  return {
    rows: new Map<string, Row>(rows.map((r) => [r.key, r])),
    pending: new Set(uploads.map((u) => u.key)),
  };
}
type Snapshot = Awaited<ReturnType<typeof snapshot>>;
/** Whether nothing happened to a key, so that a listing in between is right. */
function quiet(key: string, before: Snapshot, after: Snapshot) {
  if (before.pending.has(key) || after.pending.has(key)) return false;
  const [a, b] = [before.rows.get(key), after.rows.get(key)];
  if (!a || !b) return a === b;
  return (
    !a.deleting &&
    !b.deleting &&
    a.bytes === b.bytes &&
    a.touched.getTime() === b.touched.getTime()
  );
}

async function listAll(ledger: Ledger, client: Client) {
  const listed = new Map<string, { bytes: number; modified: Date }>();
  let pages = 0,
    after: string | undefined;
  do {
    const charged = await charge(ledger, "list", SYSTEM);
    try {
      const page = await client.list(after);
      for (const { key, ...object } of page.objects)
        // KRAB's own notes are not files, and cleanup must not know them.
        if (!key.startsWith(RESERVED)) listed.set(key, object);
      if (page.next && page.next === after)
        throw Error("The listing does not advance");
      after = page.next;
      pages++;
    } catch (error) {
      if (error instanceof R2Error && !error.billed)
        await refund(ledger, charged);
      throw error;
    }
  } while (after);
  return { listed, pages };
}

type Difference = {
  kind: "found" | "resized" | "missing";
  key: string;
  bytes: number;
  person: string;
  detail: { was: number } | null;
  stored: Date | null;
};
/**
 * List the whole bucket and correct the database where it differs. Keys that
 * were in use in the meantime are left for the next time.
 */
export async function inventory(ledger: Ledger, client: Client) {
  const before = await ledger.tx(snapshot);
  const { listed, pages } = await listAll(ledger, client);
  return ledger.tx(async (sql) => {
    const state = await lock(sql);
    const after = await snapshot(sql);
    const at = ledger.now();
    const differences: Difference[] = [];
    let skipped = 0;
    for (const key of new Set([...listed.keys(), ...after.rows.keys()])) {
      const object = listed.get(key);
      const row = after.rows.get(key);
      if (object && row && object.bytes === row.bytes) continue;
      if (!quiet(key, before, after)) {
        skipped++;
        continue;
      }
      differences.push({
        kind: !row ? "found" : object ? "resized" : "missing",
        key,
        bytes: object?.bytes ?? row!.bytes,
        person: row?.person ?? SYSTEM,
        detail: object && row ? { was: row.bytes } : null,
        stored: object?.modified ?? null,
      });
    }
    const of = (kind: Difference["kind"]) =>
      differences.filter((d) => d.kind === kind);
    const found = of("found"),
      resized = of("resized"),
      missing = of("missing");
    if (found.length)
      await sql`
        INSERT INTO r2_object (key, bytes, person, source, stored, touched)
        SELECT key, bytes, person, 'found', stored, stored
        FROM jsonb_to_recordset(${sql.json(found)}::jsonb)
          AS d (key text, bytes bigint, person text, stored timestamptz)`;
    if (resized.length)
      await sql`
        UPDATE r2_object SET bytes = d.bytes
        FROM jsonb_to_recordset(${sql.json(resized)}::jsonb)
          AS d (key text, bytes bigint)
        WHERE r2_object.key = d.key`;
    if (missing.length)
      await sql`
        DELETE FROM r2_object
        USING jsonb_to_recordset(${sql.json(missing)}::jsonb) AS d (key text)
        WHERE r2_object.key = d.key`;
    const [{ bytes }] = await sql<{ bytes: number }[]>`
      SELECT coalesce(sum(bytes), 0)::bigint AS bytes FROM r2_object`;
    await sql`UPDATE r2_state SET stored_bytes = ${bytes}, inventoried = ${at}`;
    for (const person of new Set(differences.map((d) => d.person)))
      await record(sql, ledger, person, { objects: true });
    await watch(sql, ledger);
    const result = {
      pages,
      objects: listed.size,
      found: found.length,
      resized: resized.length,
      missing: missing.length,
      skipped,
    };
    if (differences.length || !state.inventoried) {
      await sql`
        INSERT INTO r2_event (at, kind, person, key, bytes, detail)
        SELECT ${at}::timestamptz, kind, person, key, bytes, detail
        FROM jsonb_to_recordset(
          ${sql.json(differences.slice(0, NAMED))}::jsonb
        ) AS d (kind text, person text, key text, bytes bigint, detail jsonb)`;
      await event(sql, ledger, "inventory", {
        person: SYSTEM,
        bytes,
        detail: { ...result, was: state.stored_bytes },
      });
    }
    return { ...result, bytes };
  });
}

const CLASS_B = new Set([
  "HeadBucket",
  "HeadObject",
  "GetObject",
  "UsageSummary",
  "GetBucketEncryption",
  "GetBucketLocation",
  "GetBucketCors",
  "GetBucketLifecycleConfiguration",
]);
const FREE = new Set(["DeleteObject", "DeleteBucket", "AbortMultipartUpload"]);
/** What is not known is taken for the more expensive class. */
const classOf = (action: string) =>
  FREE.has(action) ? undefined : CLASS_B.has(action) ? "classB" : "classA";

const ROWS = 10000;
const count = z.number().nonnegative();
const answer = z.object({
  data: z.object({
    viewer: z.object({
      accounts: z.tuple([
        z.object({
          operations: z
            .object({
              sum: z.object({ requests: count }),
              dimensions: z.object({
                actionType: z.string(),
                responseStatusCode: z.coerce.number(),
              }),
            })
            .array()
            // More would have been cut off.
            .max(ROWS - 1),
          storage: z
            .object({
              max: z.object({
                payloadSize: count,
                metadataSize: count,
                objectCount: count,
              }),
              dimensions: z.object({ bucketName: z.string() }),
            })
            .array(),
        }),
      ]),
    }),
  }),
});
const QUERY = `query ($account: string!, $from: Time!, $to: Time!, $recent: Time!) {
  viewer {
    accounts(filter: { accountTag: $account }) {
      operations: r2OperationsAdaptiveGroups(
        limit: ${ROWS}
        filter: { datetime_geq: $from, datetime_leq: $to }
      ) {
        sum { requests }
        dimensions { actionType responseStatusCode }
      }
      storage: r2StorageAdaptiveGroups(
        limit: ${ROWS}
        filter: { datetime_geq: $recent, datetime_leq: $to }
        orderBy: [datetime_DESC]
      ) {
        max { payloadSize metadataSize objectCount }
        dimensions { bucketName datetime }
      }
    }
  }
}`;
type Access = { account: string; token: string; fetch?: typeof fetch };

/** Cloudflare's figures for the whole account in one UTC month. */
async function analytics(
  { account, token, fetch: send = fetch }: Access,
  from: Date,
  to: Date,
) {
  const time = (at: number) => new Date(at).toISOString().slice(0, 19) + "Z";
  let response: Response, body: unknown;
  try {
    response = await send("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        query: QUERY,
        variables: {
          account,
          from: time(from.getTime()),
          to: time(to.getTime()),
          recent: time(to.getTime() - 2 * 86400000),
        },
      }),
      redirect: "error",
      signal: AbortSignal.timeout(20000),
    });
    body = await response.json().catch(() => undefined);
  } catch {
    throw Error("Cloudflare analytics did not answer");
  }
  if (!response.ok)
    throw Error(`Cloudflare analytics failed with status ${response.status}`);
  // A refused query has status 200 and a list of errors. They may name the
  // account, so they are not repeated.
  const parsed = answer.safeParse(body);
  if (!parsed.success || (body as { errors?: unknown[] }).errors?.length)
    throw Error("Cloudflare analytics refused the query");
  const [{ operations, storage }] = parsed.data.data.viewer.accounts;
  const totals = { classA: 0, classB: 0 };
  for (const { sum, dimensions } of operations) {
    const kind = classOf(dimensions.actionType);
    // Requests without permission are free.
    if (kind && ![401, 403].includes(dimensions.responseStatusCode))
      totals[kind] += sum.requests;
  }
  // The latest figures of each bucket.
  const buckets = new Map<string, (typeof storage)[number]["max"]>();
  for (const { max, dimensions } of storage)
    if (!buckets.has(dimensions.bucketName))
      buckets.set(dimensions.bucketName, max);
  return {
    classA: Math.ceil(totals.classA),
    classB: Math.ceil(totals.classB),
    buckets: [...buckets.values()],
  };
}

/**
 * Raise the totals of the month to Cloudflare's if those are higher, because
 * other tools may use the account. Never lowers them: Cloudflare's figures are
 * late and may be estimates.
 */
export async function compare(ledger: Ledger, access: Access) {
  const at = ledger.now();
  const start = new Date(monthOf(at));
  const current = await analytics(access, start, at);
  const months = [{ month: monthOf(at), ...current }];
  // The last operations of a month may show up in the next one.
  if (at.getUTCDate() <= 3) {
    const end = new Date(start.getTime() - 1000);
    const month = monthOf(end);
    const last = await analytics(access, new Date(month), end);
    months.push({ month, ...last });
  }
  return ledger.tx(async (sql) => {
    const { stored_bytes } = await lock(sql);
    const raised: string[] = [];
    for (const { month, classA, classB } of months) {
      const [row] = await sql<Record<string, number>[]>`
        SELECT class_a, class_b, extra_a, extra_b
        FROM r2_month WHERE month = ${month}`;
      const { class_a = 0, class_b = 0, extra_a = 0, extra_b = 0 } = row ?? {};
      const extraA = Math.max(extra_a, classA - class_a),
        extraB = Math.max(extra_b, classB - class_b);
      if (extraA === extra_a && extraB === extra_b) continue;
      await sql`
        INSERT INTO r2_month (month, extra_a, extra_b)
        VALUES (${month}, ${extraA}, ${extraB})
        ON CONFLICT (month) DO UPDATE
          SET extra_a = excluded.extra_a, extra_b = excluded.extra_b`;
      await event(sql, ledger, "raised", {
        person: SYSTEM,
        detail: { month, classA, classB, extraA, extraB },
      });
      raised.push(month);
    }
    const sum = (field: "payloadSize" | "metadataSize" | "objectCount") =>
      current.buckets.reduce((sum, bucket) => sum + bucket[field], 0);
    const bytes = sum("payloadSize");
    // Only a note. The listing is exact, and Cloudflare's figure may be old.
    if (current.buckets.length && bytes !== stored_bytes)
      await event(sql, ledger, "storage-differs", {
        person: SYSTEM,
        bytes,
        detail: {
          stored: stored_bytes,
          metadata: sum("metadataSize"),
          objects: sum("objectCount"),
          buckets: current.buckets.length,
        },
      });
    await sql`UPDATE r2_state SET compared = ${at}`;
    await watch(sql, ledger);
    return { raised, bytes };
  });
}
