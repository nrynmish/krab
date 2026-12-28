import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { sql } from "drizzle-orm";
import { createRequire } from "node:module";
import type { Workspace } from "./documents";
import { digest } from "./queue";

const initial = (): Workspace => ({ people: [], projects: [], sessions: [] });
export interface Backend {
  load(): Promise<{ generation: number; data: Workspace }>;
  save(data: Workspace, generation: number): Promise<boolean>;
  generation(): Promise<number>;
  close(): Promise<void>;
}
export function sqlite(path = ":memory:"): Backend {
  const db = new DatabaseSync(path);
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
export function postgresStore(url: string): Backend {
  const client = postgres(url, { max: 1, prepare: false }),
    db = drizzle(client);
  return {
    async load() {
      await db.execute(
        sql`CREATE TABLE IF NOT EXISTS krab_workspace(id integer PRIMARY KEY,generation integer NOT NULL,data jsonb NOT NULL)`,
      );
      await db.execute(
        sql`INSERT INTO krab_workspace VALUES(1,0,${JSON.stringify(initial())}::jsonb) ON CONFLICT DO NOTHING`,
      );
      const [r] = await db.execute(
        sql`SELECT * FROM krab_workspace WHERE id=1`,
      );
      return { generation: Number(r.generation), data: r.data as Workspace };
    },
    async save(data, g) {
      const rows = await db.execute(
        sql`UPDATE krab_workspace SET data=${JSON.stringify(data)}::jsonb,generation=generation+1 WHERE id=1 AND generation=${g} RETURNING id`,
      );
      return rows.length === 1;
    },
    async generation() {
      const [r] = await db.execute(
        sql`SELECT generation FROM krab_workspace WHERE id=1`,
      );
      return Number(r.generation);
    },
    async close() {
      await client.end();
    },
  };
}
export async function store(db: Backend) {
  let { data, generation } = await db.load(),
    pending = Promise.resolve();
  return {
    read: () => data,
    close: () => db.close(),
    // Take a turn in the write queue. A commit in progress is never stale.
    verify() {
      const task = pending.then(async () => {
        if ((await db.generation()) !== generation)
          throw Error("Workspace generation changed. Restart coordinator.");
      });
      pending = task.catch(() => {});
      return task;
    },
    write<T>(fn: (s: Workspace) => T) {
      const task = pending.then(async () => {
        const draft = structuredClone(data);
        const result = fn(draft);
        if (!(await db.save(draft, generation)))
          throw Error("Workspace generation changed. Restart coordinator.");
        generation++;
        data = draft;
        return result;
      });
      pending = task.then(
        () => {},
        () => {},
      );
      return task;
    },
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
      writeFileSync(dir + "/" + key, bytes);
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
