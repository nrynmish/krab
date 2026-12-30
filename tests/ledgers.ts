// Usage databases for the tests of quota, cleanup and alerts.
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import postgres from "postgres";
import { expect, onTestFinished } from "vitest";
import { ledger, LIMITS, type Limits } from "../apps/api/src/ledger";
import { migrate } from "../apps/api/src/migrate";
import { database } from "./coordinator";

export const MINUTE = 60000,
  DAY = 1440 * MINUTE;
export const small: Limits = {
  storage: { warning: 700, hard: 1000 },
  classA: { warning: 15, hard: 20 },
  classB: { warning: 15, hard: 20 },
};
export const plenty: Limits = {
  storage: { warning: 1e9, hard: 1e9 },
  classA: { warning: 1e6, hard: 1e6 },
  classB: { warning: 1e6, hard: 1e6 },
};

/**
 * Forwards to the database, and can lose the connection. Each packet takes
 * `delay` milliseconds longer in both directions.
 */
async function link(url: string, delay = 0) {
  const target = new URL(url);
  const { hostname, port } = target;
  const sockets = new Set<Socket>();
  let down = false,
    losing = false;
  const cut = () => {
    down = true;
    for (const socket of sockets) socket.destroy();
  };
  const proxy = createServer((client) => {
    if (down) return client.destroy();
    const upstream = connect(Number(port), hostname);
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      // As the driver does. Otherwise some packets wait for 40 ms.
      socket.setNoDelay(true);
      socket.on("error", () => {});
    }
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
    const forward = (to: Socket, bytes: Buffer) =>
      delay ? setTimeout(() => to.write(bytes), delay) : to.write(bytes);
    client.on("data", (bytes) => void forward(upstream, bytes));
    upstream.on("data", (bytes) => {
      // The server says that it has committed.
      if (losing && bytes.toString("latin1").includes("COMMIT\0")) cut();
      else forward(client, bytes);
    });
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => {
    cut();
    proxy.close();
  });
  target.port = String((proxy.address() as AddressInfo).port);
  return {
    url: target.href,
    cut,
    /** From now on packets take so many milliseconds longer. */
    slow: (ms: number) => void (delay = ms),
    /** Lose the answer to the next commit, and everything after it. */
    loseCommit: () => void (losing = true),
    restore() {
      down = losing = false;
    },
  };
}

type Options = { limits?: Limits; at?: string; inventoried?: boolean };
/**
 * A migrated database with its own clock. The figures in it are compared with
 * each other when the test ends.
 */
export async function books({
  limits = LIMITS,
  at = "2026-12-15T12:00:00Z",
  inventoried = true,
}: Options = {}) {
  const { url } = await database("postgres");
  await migrate(url);
  const sql = postgres(url, {
    max: 2,
    types: {
      bigint: { to: 20, from: [20], parse: Number, serialize: String },
    },
  });
  onTestFinished(() => sql.end());
  const clock = { now: new Date(at) };
  if (inventoried) await sql`UPDATE r2_state SET inventoried = ${clock.now}`;
  /** One more coordinator, with connections of its own. */
  const open = (through = url, limit?: number) => {
    const opened = ledger(through, { limits, limit, now: () => clock.now });
    onTestFinished(() => opened.close());
    return opened;
  };
  const state = async () => (await sql`SELECT * FROM r2_state`)[0];
  const month = async (name = clock.now.toISOString().slice(0, 7)) =>
    (await sql`SELECT * FROM r2_month WHERE month = ${name + "-01"}`)[0];
  const rows = (table: string) => sql`SELECT * FROM ${sql(table)}`;
  /** Everything that must hold after any sequence of operations. */
  async function consistent() {
    const [sums] = await sql`
      SELECT stored_bytes, reserved_bytes,
        (SELECT coalesce(sum(bytes), 0)::bigint FROM r2_object) AS objects,
        (SELECT coalesce(sum(reserved), 0)::bigint FROM r2_upload) AS uploads
      FROM r2_state`;
    expect(sums.stored_bytes).toBe(sums.objects);
    expect(sums.reserved_bytes).toBe(sums.uploads);
    // Several uploads of the same content reserve its space once.
    const keys = await sql`
      SELECT key FROM r2_upload LEFT JOIN r2_object USING (key)
      GROUP BY key, r2_object.bytes
      HAVING sum(reserved) <>
        greatest(0, max(r2_upload.bytes) - coalesce(r2_object.bytes, 0))`;
    expect(keys).toHaveLength(0);
    const months = await sql`
      SELECT month::text, class_a, class_b, uploaded_bytes, last_bytes,
        peak_bytes
      FROM r2_month ORDER BY month`;
    const people = await sql`
      SELECT month::text, sum(class_a)::bigint AS class_a,
        sum(class_b)::bigint AS class_b,
        sum(uploaded_bytes)::bigint AS uploaded_bytes
      FROM r2_person_month GROUP BY month`;
    for (const { last_bytes, peak_bytes, ...total } of months) {
      expect(
        people.find((p) => p.month === total.month) ?? {
          month: total.month,
          class_a: 0,
          class_b: 0,
          uploaded_bytes: 0,
        },
      ).toEqual(total);
      expect(peak_bytes).toBeGreaterThanOrEqual(last_bytes);
    }
    if (!months.length) return;
    expect(months.at(-1)!.last_bytes).toBe(sums.stored_bytes);
    const wrong = await sql`
      SELECT person FROM r2_person_month AS p
      WHERE month = ${months.at(-1)!.month} AND last_bytes <> (
        SELECT coalesce(sum(bytes), 0) FROM r2_object WHERE person = p.person)`;
    expect(wrong).toHaveLength(0);
  }
  onTestFinished(consistent);
  return {
    url,
    sql,
    clock,
    open,
    state,
    month,
    rows,
    consistent,
    pass: (ms: number) => {
      clock.now = new Date(clock.now.getTime() + ms);
    },
    link: (delay?: number) => link(url, delay),
  };
}
