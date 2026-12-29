import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { sql } from "drizzle-orm";
import { createRequire } from "node:module";
import type { Workspace } from "./documents";
import { digest } from "./queue";

const initial = (): Workspace => ({ people: [], projects: [], sessions: [] });
export interface Backend {
  load(): Promise<{ generation: number; data: Workspace }>;
  /** False if another generation is stored. An error leaves the outcome open. */
  save(data: Workspace, generation: number): Promise<boolean>;
  generation(): Promise<number>;
  close(): Promise<void>;
}
export function sqlite(path = ":memory:"): Backend {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout=2000");
  db.exec(
    "CREATE TABLE IF NOT EXISTS workspace (id INTEGER PRIMARY KEY,generation INTEGER,data TEXT)",
  );
  db.prepare("INSERT OR IGNORE INTO workspace VALUES(1,0,?)").run(
    JSON.stringify(initial()),
  );
  return {
    async load() {
      const row = db.prepare("SELECT * FROM workspace WHERE id=1").get()!;
      return {
        generation: Number(row.generation),
        data: JSON.parse(String(row.data)),
      };
    },
    async save(data, g) {
      return (
        db
          .prepare(
            "UPDATE workspace SET data=?,generation=generation+1 WHERE id=1 AND generation=?",
          )
          .run(JSON.stringify(data), g).changes === 1
      );
    },
    async generation() {
      const row = db.prepare("SELECT generation FROM workspace WHERE id=1");
      return Number(row.get()!.generation);
    },
    async close() {
      db.close();
    },
  };
}
// Two coordinators that start together may both try to create the table.
function created(error: unknown) {
  const { code } = (error as { cause?: { code?: string } }).cause ?? {};
  // The type or the table exists already, or was committed first.
  if (!["23505", "42710", "42P07"].includes(code ?? "")) throw error;
}
/**
 * A query that gets no answer within `limit` milliseconds closes the connection,
 * because every write waits for the one before it. Loading may take three times
 * as long.
 */
export function postgresStore(url: string, limit = 10000): Backend {
  const connect = () => {
    const client = postgres(url, {
      max: 1,
      prepare: false,
      // Every load reports that the table exists.
      onnotice: () => {},
    });
    return { client, db: drizzle(client) };
  };
  type Connection = ReturnType<typeof connect>;
  let connection = connect();
  async function within<T>(
    limit: number,
    query: (db: Connection["db"]) => Promise<T>,
  ) {
    const { client, db } = connection;
    let timer: ReturnType<typeof setTimeout>;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // The statement may still commit. The store finds out.
        connection = connect();
        void client.end({ timeout: 0 }).catch(() => {});
        reject(Error("Database timed out"));
      }, limit);
    });
    try {
      return await Promise.race([query(db), expired]);
    } finally {
      clearTimeout(timer!);
    }
  }
  return {
    load: () =>
      within(3 * limit, async (db) => {
        await db
          .execute(
            sql`CREATE TABLE IF NOT EXISTS krab_workspace(id integer PRIMARY KEY,generation integer NOT NULL,data jsonb NOT NULL)`,
          )
          .catch(created);
        await db.execute(
          sql`INSERT INTO krab_workspace VALUES(1,0,${JSON.stringify(initial())}::jsonb) ON CONFLICT DO NOTHING`,
        );
        const [r] = await db.execute(
          sql`SELECT * FROM krab_workspace WHERE id=1`,
        );
        return { generation: Number(r.generation), data: r.data as Workspace };
      }),
    save: (data, g) =>
      within(limit, async (db) => {
        const rows = await db.execute(
          sql`UPDATE krab_workspace SET data=${JSON.stringify(data)}::jsonb,generation=generation+1 WHERE id=1 AND generation=${g} RETURNING id`,
        );
        return rows.length === 1;
      }),
    generation: () =>
      within(limit, async (db) => {
        const [r] = await db.execute(
          sql`SELECT generation FROM krab_workspace WHERE id=1`,
        );
        return Number(r.generation);
      }),
    async close() {
      await connection.client.end();
    },
  };
}
const STOPPED = "Workspace generation changed. Restart coordinator.";
export async function store(db: Backend) {
  let { data, generation } = await db.load(),
    pending = Promise.resolve();
  // Whether memory may differ from the database.
  let uncertain = false,
    // Whether this process has saved anything.
    wrote = false,
    // Another coordinator has taken over.
    stopped = false,
    since = Date.now(),
    failing = false;
  // Writes of this generation that failed without a verdict. Each may still
  // commit, even after its connection is gone.
  const unresolved = new Set<string>();
  const listeners = new Set<() => void>();

  function committed() {
    generation++;
    wrote = true;
    unresolved.clear();
  }
  // Find out what the database holds. Never repeats a write: its caller has been
  // told that it failed, and asks again if it still matters.
  async function settle() {
    if (stopped) throw Error(STOPPED);
    if (!uncertain) return;
    const stored = await db.load();
    if (stored.generation !== generation) {
      const own =
        stored.generation === generation + 1 &&
        unresolved.has(stored.data.writer ?? "");
      // Another coordinator is writing. Give way for good, unless this one has
      // only just started and the other is the one it replaces.
      stopped = !own && wrote;
      if (stopped) throw Error(STOPPED);
      if (own) committed();
      else unresolved.clear();
      ({ data, generation } = stored);
      for (const reloaded of listeners) reloaded();
    }
    uncertain = false;
  }
  function turn<T>(run: () => Promise<T>) {
    const task = pending.then(run);
    pending = task.then(
      () => {},
      () => {},
    );
    return task;
  }
  return {
    read: () => data,
    close: () => turn(() => db.close()),
    /**
     * When the coordinator last became able to save. It could not renew leases
     * before that. During a failure this is the current time.
     */
    since: () => (failing ? Date.now() : since),
    /** Run when the state was replaced by one that others may not know. */
    onReload: (reloaded: () => void) => void listeners.add(reloaded),
    // Take a turn in the write queue. A commit in progress is never stale.
    verify: () =>
      turn(async () => {
        if ((await db.generation()) !== generation) uncertain = true;
        await settle();
      }),
    write: <T>(fn: (s: Workspace) => T) =>
      turn(async () => {
        await settle();
        const start = Date.now();
        const draft = structuredClone(data);
        const result = fn(draft);
        const writer = (draft.writer = randomUUID());
        let saved = false;
        unresolved.add(writer);
        try {
          saved = await db.save(draft, generation);
          unresolved.delete(writer);
        } finally {
          if (!saved) uncertain = failing = true;
        }
        if (!saved) throw Error(STOPPED);
        committed();
        data = draft;
        if (failing) since = start;
        failing = false;
        return result;
      }),
  };
}
export type Store = Awaited<ReturnType<typeof store>>;
export interface Objects {
  put(bytes: Buffer): Promise<string>;
  get(key: string): Promise<Buffer>;
}
export function local(dir: string): Objects {
  mkdirSync(dir, { recursive: true });
  return {
    async put(bytes) {
      const key = digest(bytes);
      // Never expose a partial object, or damage the one already there.
      const part = dir + "/" + randomUUID() + ".part";
      writeFileSync(part, bytes);
      renameSync(part, dir + "/" + key);
      return key;
    },
    async get(key) {
      return readFileSync(dir + "/" + key);
    },
  };
}
export function r2(
  host: string,
  bucket: string,
  accessKeyId: string,
  secretAccessKey: string,
): Objects {
  const aws = createRequire(import.meta.url)("aws4");
  async function request(key: string, bytes?: Buffer) {
    const path = "/" + bucket + "/" + key;
    const { method, headers } = aws.sign(
      {
        host,
        path,
        service: "s3",
        region: "auto",
        method: bytes ? "PUT" : "GET",
        body: bytes,
      },
      { accessKeyId, secretAccessKey },
    );
    const response = await fetch("https://" + host + path, {
      method,
      headers,
      body: bytes ? new Uint8Array(bytes) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) throw Error("Object transfer failed");
    return Buffer.from(await response.arrayBuffer());
  }
  return {
    async put(bytes) {
      const key = digest(bytes);
      await request(key, bytes);
      return key;
    },
    get: (key) => request(key),
  };
}
