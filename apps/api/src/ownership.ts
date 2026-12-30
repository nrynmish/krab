// Whether this deployment may delete from the bucket. A copy of the database
// has every record of the original, so records alone never allow it.
//
// A marker in the bucket names the database, as its live connection shows it,
// and has a nonce that moves on with every cleanup. A copy has another address.
// Even if it has not, only one of the two can know the latest nonce.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { distrust } from "./cleanup";
import { lock, QuotaError, SYSTEM, type Ledger, type Sql } from "./ledger";
import { charge, event, refund } from "./quota";
import { digest } from "./queue";
import { R2Error, type Client } from "./r2";

/** Keys of KRAB's own notes, a few hundred bytes each. They are not counted. */
export const RESERVED = ".krab/";
const MARKER = RESERVED + "owner";
const OTHERS = RESERVED + "others/";
/** Notes whose text is read. More are only counted. */
const NAMED = 20;

export type Reason =
  /** The marker or the database could not be read. */
  | "unreachable"
  /** Nothing is bound yet, and binding needs a person. */
  | "unprovisioned"
  /** This is a copy: the marker names another database. */
  | "other-database"
  /** The bucket belongs to another deployment. */
  | "other-deployment"
  /** This database is bound to another bucket. */
  | "other-bucket"
  /** The workspace is not the one that was bound. */
  | "other-workspace"
  /** The database is older than the marker, or a copy of it has run. */
  | "stale"
  | "marker-missing"
  /** Another deployment has registered itself at this bucket. */
  | "conflict";
export type Standing =
  | { owner: true }
  /** `detail` is one plain sentence without secrets. */
  | { owner: false; reason: Reason; detail: string };
export type Status = {
  standing: Standing | null;
  checked: Date | null;
  others: { site: string; seen: Date }[];
};
export type Ownership = {
  /** The last known standing. Costs no R2 operation. Never throws. */
  status(): Promise<Status>;
  /**
   * At the start of a cleanup run: verify, bind on first use if that is safe,
   * and advance the marker. Never throws.
   */
  claim(workspace: string | undefined): Promise<Standing>;
  /** Before each batch: read the marker again, change nothing. Never throws. */
  verify(workspace: string | undefined): Promise<Standing>;
  /** An administrator says that this deployment owns the bucket. */
  takeOver(workspace: string | undefined, who: string): Promise<void>;
};
type Options = {
  /** DATABASE_URL. Only a digest of its address is ever stored. */
  database: string;
  /** Shown to the administrators of other deployments. */
  site: string;
  bucketName: string;
  host: string;
};

type Marker = z.infer<typeof marker>;
const marker = z.object({
  version: z.literal(1),
  deployment: z.uuid(),
  database: z.string(),
  workspace: z.string().nullable(),
  bucket: z.string(),
  nonce: z.uuid(),
  // Only for people.
  site: z.string(),
});
const note = z.object({ site: z.string().max(300) });
type Other = { key: string; site: string; seen: string };
type Row = {
  deployment: string | null;
  workspace: string | null;
  bucket: string | null;
  nonce: string | null;
  next: string | null;
  binding: string | null;
  registration: string;
  registered: string | null;
  others: Other[];
  standing: Standing | null;
  checked: Date | null;
  checked_in: string | null;
};
/** What the bucket and the database say at one moment. */
type View = {
  row: Row;
  database: string;
  marker: Marker | null;
  /** Of the marker, also if it cannot be understood. */
  etag: string | null;
  standing: Standing;
  /** Nothing speaks against binding without asking a person. */
  bindable: boolean;
};

const DETAILS: Record<Exclude<Reason, "unreachable">, string> = {
  unprovisioned:
    "This bucket has no owner yet, and this database already has uploaded files. An administrator has to confirm that they belong together.",
  "other-database":
    "This database is a copy, or was moved. The bucket belongs to the other one.",
  "other-deployment": "The bucket belongs to another deployment of KRAB.",
  "other-bucket": "This database belongs to another bucket.",
  "other-workspace": "The workspace is not the one that the bucket belongs to.",
  stale:
    "The database is older than the bucket's marker. It was restored, or a copy of it has run.",
  "marker-missing": "The marker that names the bucket's owner is gone.",
  conflict: "Another deployment uses this bucket too.",
};
const refuse = (
  reason: Exclude<Reason, "unreachable">,
  detail = DETAILS[reason],
): Standing => ({ owner: false, reason, detail });
const unreachable = (detail: string): Standing => ({
  owner: false,
  reason: "unreachable",
  detail,
});
/** The messages of these two contain nothing secret. */
const failed = (error: unknown) =>
  unreachable(
    "Ownership of the bucket could not be checked." +
      (error instanceof R2Error || error instanceof QuotaError
        ? " " + error.message
        : ""),
  );
const NAMELESS =
  "The workspace has no ID yet. It gets one when something is next saved.";
const impossible = (message: string) =>
  Object.assign(Error(message), { statusCode: 409 });

/**
 * The database that a connection really leads to. Never read back from the
 * database, because a copy would repeat the answer.
 */
async function fingerprint(sql: Sql, url: string) {
  const { hostname, port } = new URL(url);
  const [{ name, oid, timeline, allowed }] = await sql<
    { name: string; oid: string; timeline: string | null; allowed: boolean }[]
  >`
    SELECT datname AS name, oid::text,
      -- Should differ between the branches of a Neon project.
      current_setting('neon.timeline_id', true) AS timeline,
      has_function_privilege('pg_control_system()', 'execute') AS allowed
    FROM pg_database WHERE datname = current_database()`;
  let system: string | null = null;
  if (allowed)
    [{ system }] = await sql<{ system: string }[]>`
      SELECT system_identifier::text AS system FROM pg_control_system()`;
  return digest(
    JSON.stringify([
      // Neon's pooler is another way to the same database.
      hostname.toLowerCase().replace(/^(ep-[^.]+)-pooler\./, "$1."),
      port || "5432",
      name,
      oid,
      system,
      timeline || null,
    ]),
  );
}

export function ownership(
  ledger: Ledger,
  client: Client,
  { database: url, site, bucketName, host }: Options,
): Ownership {
  const bucket = digest(host.toLowerCase() + "/" + bucketName);

  /** Count a request, make it, and take the count back if it was free. */
  async function counted<T>(
    op: "get" | "list" | "mark",
    run: () => Promise<T>,
  ): Promise<T> {
    const charged = await charge(ledger, op, SYSTEM);
    try {
      return await run();
    } catch (error) {
      if (error instanceof R2Error && !error.billed)
        await refund(ledger, charged).catch(() => {});
      throw error;
    }
  }
  const json = (value: object) => Buffer.from(JSON.stringify(value));
  function parse<T>(bytes: Buffer, schema: z.ZodType<T>) {
    try {
      return schema.parse(JSON.parse(bytes.toString()));
    } catch {
      return null;
    }
  }
  /** For all changes that decide. Everyone takes the lock of usage first. */
  const change = <T>(run: (sql: Sql, row: Row) => Promise<T>) =>
    ledger.tx(async (sql) => {
      await lock(sql);
      const [row] = await sql<Row[]>`SELECT * FROM r2_owner`;
      return run(sql, row);
    });

  function judge(
    row: Row,
    found: Marker | null,
    database: string,
    workspace: string | undefined,
  ): Standing {
    const bound = row.nonce !== null;
    if (bound && row.bucket !== bucket) return refuse("other-bucket");
    if (!found) return refuse(bound ? "marker-missing" : "unprovisioned");
    if (found.bucket !== bucket)
      return refuse(
        "other-bucket",
        "The marker in this bucket was written for another bucket.",
      );
    if (found.deployment !== row.deployment || found.database !== database) {
      const same = found.deployment === row.deployment;
      const reason = same ? "other-database" : "other-deployment";
      // An administrator has to know who would lose the bucket.
      const owner = found.site.replace(/[^\x20-\x7e]/g, "?").slice(0, 100);
      return refuse(reason, `${DETAILS[reason]} Its site is ${owner}.`);
    }
    if (found.nonce !== row.nonce && found.nonce !== row.next)
      return refuse("stale");
    if (workspace === undefined) return refuse("unprovisioned", NAMELESS);
    // Null if it was bound before the workspace had an ID. It is added later.
    for (const known of [row.workspace, found.workspace])
      if (known !== null && known !== workspace)
        return refuse("other-workspace");
    return { owner: true };
  }
  async function look(workspace: string | undefined): Promise<View> {
    for (let attempt = 1; ; attempt++) {
      const object = await counted("get", () => client.read(MARKER));
      const found = object && parse(object.bytes, marker);
      const { row, database, uploads } = await ledger.tx(async (sql) => {
        const database = await fingerprint(sql, url);
        const [row] = await sql<Row[]>`SELECT * FROM r2_owner`;
        const [{ uploads }] = await sql<{ uploads: boolean }[]>`
          SELECT EXISTS (SELECT FROM r2_object WHERE source = 'upload')
            OR EXISTS (SELECT FROM r2_upload) AS uploads`;
        return { row, database, uploads };
      });
      const standing =
        object && !found
          ? unreachable("The marker in the bucket cannot be understood.")
          : judge(row, found, database, workspace);
      // Another coordinator of this deployment may have moved both on between
      // the two answers.
      const moving =
        !standing.owner &&
        (standing.reason === "stale" || standing.reason === "marker-missing");
      if (moving && attempt < 3) continue;
      return {
        row,
        database,
        marker: found,
        etag: object && object.etag,
        standing,
        bindable:
          !object &&
          row.nonce === null &&
          (resumable(row, database) || !uploads),
      };
    }
  }

  /** A binding that was interrupted goes on, but only in its own database. */
  const resumable = (row: Row, database: string) =>
    row.next !== null && row.binding === database && row.bucket === bucket;
  /** Replace the marker that was seen. False if somebody else has done so. */
  async function write(
    { deployment, workspace, next: nonce }: Row,
    { database, etag }: View,
  ) {
    const names = { deployment, database, workspace, bucket };
    const value = { version: 1, ...names, nonce, site };
    try {
      await counted("mark", () => client.put(MARKER, json(value), { etag }));
      return true;
    } catch (error) {
      if (!(error instanceof R2Error)) throw error;
      // It may be stored all the same, or another coordinator of this
      // deployment was faster.
      const now = await counted("get", () => client.read(MARKER));
      const found = now && parse(now.bytes, marker);
      if (found?.deployment === deployment && found?.nonce === nonce)
        return true;
      if (error.status === 412 || error.status === 404) return false;
      throw error;
    }
  }
  const confirm = async (sql: Sql, { next }: Row) => {
    const { count } = await sql`
      UPDATE r2_owner SET nonce = next, next = NULL, binding = NULL
      WHERE next = ${next}`;
    return count > 0;
  };

  /** The first marker of a deployment, or a new one after a decision. */
  async function bind(
    workspace: string | undefined,
    view: View,
    decided?: (sql: Sql) => Promise<unknown>,
  ) {
    const { database } = view;
    const row = await change(async (sql, row) => {
      if (decided) await decided(sql);
      // Another coordinator has bound it in the meantime.
      else if (row.nonce !== null) return;
      if (!decided && resumable(row, database)) return row;
      const [bound] = await sql<Row[]>`
        UPDATE r2_owner SET deployment = ${randomUUID()},
          workspace = ${workspace ?? null}, bucket = ${bucket}, nonce = NULL,
          next = ${randomUUID()}, binding = ${database}
        RETURNING *`;
      return bound;
    });
    if (!row) return true;
    const written = await write(row, view);
    await change(async (sql) => {
      if (!written)
        // Not to be resumed. The bucket belongs to somebody else.
        await sql`
          UPDATE r2_owner SET next = NULL, binding = NULL
          WHERE next = ${row.next}`;
      else if (await confirm(sql, row))
        await event(sql, ledger, "bound", { person: SYSTEM, detail: { site } });
    });
    return written;
  }
  /** Move both nonces on. The database goes first, so that a crash shows. */
  async function advance(workspace: string, view: View) {
    const { deployment, nonce } = view.marker!;
    const row = await change(async (sql, row) => {
      if (row.deployment !== deployment) return;
      // Written by this deployment, but not confirmed.
      const arrived = nonce === row.next;
      if (!arrived && nonce !== row.nonce) return;
      // The same again after a failure. The first attempt may still arrive.
      const next = arrived || !row.next ? randomUUID() : row.next;
      const [moved] = await sql<Row[]>`
        UPDATE r2_owner SET nonce = ${nonce}, next = ${next}, binding = NULL,
          workspace = ${workspace}
        RETURNING *`;
      return moved;
    });
    if (!row || !(await write(row, view))) return false;
    await change((sql) => confirm(sql, row));
    return true;
  }

  /** Notes that other deployments have left here. */
  async function others(known: Other[]) {
    const { objects } = await counted("list", () =>
      client.list(undefined, OTHERS),
    );
    const found: Other[] = [];
    for (const { key, modified } of objects) {
      let site = known.find((o) => o.key === key)?.site;
      if (site === undefined && found.length < NAMED) {
        const object = await counted("get", () => client.read(key));
        site = (object && parse(object.bytes, note)?.site) ?? undefined;
      }
      const seen = modified.toISOString();
      found.push({ key, site: site ?? "unknown", seen });
    }
    return found;
  }
  /** Tell the owner that this deployment uses the bucket too. Once. */
  async function register({ row, marker: owner }: View) {
    if (!owner || owner.bucket !== bucket) return;
    if (row.registered === owner.deployment) return;
    const key = OTHERS + row.registration;
    try {
      await counted("mark", () =>
        client.put(key, json({ version: 1, site }), { etag: null }),
      );
    } catch (error) {
      // There already.
      if (!(error instanceof R2Error && error.status === 412)) throw error;
    }
    await ledger.tx(
      (sql) => sql`UPDATE r2_owner SET registered = ${owner.deployment}`,
    );
  }

  async function claim(workspace: string | undefined): Promise<Standing> {
    let view = await look(workspace);
    if (view.bindable) {
      await bind(workspace, view);
      view = await look(workspace);
    }
    for (let attempt = 1; ; attempt++) {
      const { standing, row } = view;
      if (!standing.owner) {
        // Without an ID or with another workspace it is still the same
        // deployment, and nobody has to be warned of it.
        const foreign: Reason[] = [
          "other-database",
          "other-deployment",
          "other-bucket",
          "stale",
        ];
        // It is tried again next time.
        if (foreign.includes(standing.reason))
          await register(view).catch(() => {});
        return standing;
      }
      const notes = await others(row.others);
      await ledger.tx(
        (sql) => sql`
          UPDATE r2_owner SET others = ${JSON.stringify(notes)}::text::jsonb`,
      );
      if (notes.length) return refuse("conflict");
      if (await advance(workspace!, view)) return standing;
      // Somebody has changed the marker. Look who it was.
      if (attempt === 3)
        return unreachable("The marker in the bucket keeps changing.");
      view = await look(workspace);
    }
  }
  /** The answer, also for the administration page. */
  async function settled(run: () => Promise<Standing>) {
    const standing = await run().catch(failed);
    await ledger
      .tx(async (sql) => {
        const database = await fingerprint(sql, url);
        await sql`
          UPDATE r2_owner SET checked = ${ledger.now()},
            checked_in = ${database},
            standing = ${JSON.stringify(standing)}::text::jsonb`;
      })
      .catch(() => {});
    return standing;
  }

  return {
    async status() {
      try {
        return await ledger.tx(async (sql) => {
          const database = await fingerprint(sql, url);
          const [row] = await sql<Row[]>`SELECT * FROM r2_owner`;
          // What a copy brought with it does not hold for the copy.
          if (row.checked_in !== database)
            return { standing: null, checked: null, others: [] };
          const { standing, checked } = row;
          const others = row.others.map(({ site, seen }) => ({
            site,
            seen: new Date(seen),
          }));
          return { standing, checked, others };
        });
      } catch (error) {
        return { standing: failed(error), checked: null, others: [] };
      }
    },
    claim: (workspace) => settled(() => claim(workspace)),
    async verify(workspace) {
      try {
        const { standing, row } = await look(workspace);
        const shared = standing.owner && row.others.length;
        return shared ? refuse("conflict") : standing;
      } catch (error) {
        return failed(error);
      }
    },
    async takeOver(workspace, who) {
      if (workspace === undefined) throw impossible(NAMELESS);
      const view = await look(workspace);
      const { row, standing } = view;
      if (standing.owner) {
        // Only those that the administrator could see.
        for (const { key } of row.others) await client.remove(key);
        const detail = { site, dismissed: row.others.length };
        await change(async (sql) => {
          await sql`UPDATE r2_owner SET others = '[]'`;
          await event(sql, ledger, "owner", { person: who, detail });
        });
      } else {
        const detail = { site, was: standing.reason };
        const written = await bind(workspace, view, async (sql) => {
          // Records of a copy, or of an older state, may name files that
          // somebody uses. From now on a person approves each of them.
          await distrust(sql);
          await event(sql, ledger, "owner", { person: who, detail });
        });
        if (!written)
          throw impossible("The marker in the bucket has changed. Look again.");
        // Its own note, from when it was not the owner.
        await client.remove(OTHERS + row.registration);
        await ledger.tx(
          (sql) => sql`
            UPDATE r2_owner SET registered = NULL, others = '[]',
              registration = gen_random_uuid()`,
        );
      }
      await settled(() => claim(workspace));
    },
  };
}
