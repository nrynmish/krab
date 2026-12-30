// What administrators see of R2 usage. Reads only the database, never R2.
import {
  monthOf,
  type Ledger,
  type Limits,
  type Resource,
  type Sql,
} from "./ledger";

/** One UTC calendar month, named by its first day. */
export type Month = {
  month: string;
  class_a: number;
  class_b: number;
  /** Operations beyond those counted here. They count towards the limits. */
  extra_a: number;
  extra_b: number;
  uploaded_bytes: number;
  deleted_bytes: number;
  peak_bytes: number;
  last_bytes: number;
};
export type PersonMonth = {
  person: string;
  class_a: number;
  class_b: number;
  uploaded_bytes: number;
  last_bytes: number;
};
/** A person now, with this month's operations. */
export type PersonUsage = {
  person: string;
  bytes: number;
  objects: number;
  class_a: number;
  class_b: number;
  uploaded_bytes: number;
};
export type Pending = {
  id: string;
  key: string;
  bytes: number;
  reserved: number;
  person: string;
  created: Date;
  expires: Date;
};
export type Event = {
  id: number;
  at: Date;
  kind: string;
  person: string | null;
  key: string | null;
  bytes: number | null;
  detail: unknown;
};
export type Alert = {
  month: string;
  resource: Resource;
  level: "warning" | "hard";
  used: number;
  threshold: number;
  created: Date;
  status: "pending" | "sent" | "failed";
  attempts: number;
  next_attempt: Date;
  sent: Date | null;
  error: string | null;
};
/** Against the limits. For storage, `extra` is what uploads have reserved. */
export type Meter = {
  used: number;
  counted: number;
  extra: number;
  warning: number;
  hard: number;
  /** Of the hard limit, with one decimal. */
  percent: number;
  level: "ok" | "warning" | "hard";
};
type Group = { objects: number; bytes: number };
export type Report = {
  /** The current month. */
  month: string;
  limits: Limits;
  state: { held: boolean; inventoried: Date | null; compared: Date | null };
  usage: Record<Resource, Meter>;
  /** Whether requests are refused now. Uploads: those of new content. */
  blocked: { uploads: boolean; reads: boolean; listings: boolean };
  storage: {
    stored: number;
    reserved: number;
    objects: number;
    /** Came from a listing instead of an upload. */
    found: Group;
    /** Used by no project when last checked. */
    unreferenced: Group;
  };
  people: PersonUsage[];
  /** All months, newest first, and the people of `history.month`. */
  history: { months: Month[]; month: string; people: PersonMonth[] };
  uploads: Pending[];
  events: Event[];
  alerts: Alert[];
};

function meter(
  counted: number,
  extra: number,
  { warning, hard }: Limits[Resource],
): Meter {
  const used = counted + extra;
  return {
    used,
    counted,
    extra,
    warning,
    hard,
    percent: Math.round((used / hard) * 1000) / 10,
    level: used >= hard ? "hard" : used >= warning ? "warning" : "ok",
  };
}

/** `month` ("YYYY-MM-01") selects the people in the history. */
export const report = (ledger: Ledger, month?: string): Promise<Report> =>
  ledger.tx(async (sql) => {
    // All figures from one moment, without making uploads wait.
    await sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`;
    return read(sql, ledger, month);
  });

async function read(sql: Sql, ledger: Ledger, chosen?: string) {
  const { limits } = ledger;
  const month = monthOf(ledger.now());
  const [state] = await sql<
    (Report["state"] & { stored_bytes: number; reserved_bytes: number })[]
  >`SELECT * FROM r2_state`;
  const months = await sql<Month[]>`
    SELECT to_char(month, 'YYYY-MM-DD') AS month, class_a, class_b, extra_a,
      extra_b, uploaded_bytes, deleted_bytes, peak_bytes, last_bytes
    FROM r2_month ORDER BY r2_month.month DESC`;
  const [objects] = await sql<Record<string, number>[]>`
    SELECT count(*) AS objects,
      count(*) FILTER (WHERE source = 'found') AS found,
      coalesce(sum(bytes) FILTER (WHERE source = 'found'), 0)::bigint
        AS found_bytes,
      count(unreferenced) AS unreferenced,
      coalesce(sum(bytes) FILTER (WHERE unreferenced IS NOT NULL), 0)::bigint
        AS unreferenced_bytes
    FROM r2_object`;
  const people = await sql<PersonUsage[]>`
    SELECT person, coalesce(bytes, 0) AS bytes, coalesce(objects, 0) AS objects,
      coalesce(class_a, 0) AS class_a, coalesce(class_b, 0) AS class_b,
      coalesce(uploaded_bytes, 0) AS uploaded_bytes
    FROM (
      SELECT person, sum(bytes)::bigint AS bytes, count(*) AS objects
      FROM r2_object GROUP BY person
    ) AS stored
    FULL JOIN (
      SELECT * FROM r2_person_month WHERE month = ${month}
    ) AS used USING (person)
    ORDER BY coalesce(bytes, 0) DESC, person`;
  const then = await sql<PersonMonth[]>`
    SELECT person, class_a, class_b, uploaded_bytes, last_bytes
    FROM r2_person_month WHERE month = ${chosen ?? month}
    ORDER BY r2_person_month.last_bytes DESC, person`;
  const uploads = await sql<Pending[]>`
    SELECT id, key, bytes, reserved, person, created, expires
    FROM r2_upload ORDER BY created DESC LIMIT 100`;
  const events = await sql<Event[]>`
    SELECT id, at, kind, person, key, bytes, detail
    FROM r2_event ORDER BY id DESC LIMIT 50`;
  const alerts = await sql<Alert[]>`
    SELECT to_char(month, 'YYYY-MM-DD') AS month, resource, level, used,
      threshold, created, status, attempts, next_attempt, sent, error
    FROM r2_alert ORDER BY created DESC LIMIT 50`;

  const now = months.find((m) => m.month === month);
  const usage = {
    storage: meter(state.stored_bytes, state.reserved_bytes, limits.storage),
    classA: meter(now?.class_a ?? 0, now?.extra_a ?? 0, limits.classA),
    classB: meter(now?.class_b ?? 0, now?.extra_b ?? 0, limits.classB),
  };
  const { held, inventoried, compared } = state;
  const full = (resource: Resource) => usage[resource].level === "hard";
  return {
    month,
    limits,
    state: { held, inventoried, compared },
    usage,
    blocked: {
      uploads: held || !inventoried || full("storage") || full("classA"),
      reads: held || full("classB"),
      listings: held || full("classA"),
    },
    storage: {
      stored: state.stored_bytes,
      reserved: state.reserved_bytes,
      objects: objects.objects,
      found: { objects: objects.found, bytes: objects.found_bytes },
      unreferenced: {
        objects: objects.unreferenced,
        bytes: objects.unreferenced_bytes,
      },
    },
    people: [...people],
    history: {
      months: [...months],
      month: chosen ?? month,
      people: [...then],
    },
    uploads: [...uploads],
    events: [...events],
    alerts: [...alerts],
  };
}
