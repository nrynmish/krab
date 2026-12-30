import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { digest } from "./queue";

const migrations = fileURLToPath(new URL("../migrations/", import.meta.url));
// Any number, the same for every coordinator.
const LOCK = 5722042;

/**
 * Apply every new migration in the order of their names and return those names.
 * All of them are applied, or none. Migrations that only a newer version knows
 * are left alone, so an older one can still start.
 */
export async function migrate(url: string, folder = migrations) {
  const files = (await readdir(folder)).filter((f) => f.endsWith(".sql"));
  const known = await Promise.all(
    files.sort().map(async (name) => {
      const text = await readFile(folder + "/" + name, "utf8");
      return { name, text, sha256: digest(text) };
    }),
  );
  const client = postgres(url, {
    max: 1,
    // Transaction poolers cannot keep prepared statements.
    prepare: false,
    onnotice: () => {},
  });
  try {
    return await client.begin(async (sql) => {
      // Another coordinator may be doing the same. Wait for it, but not forever.
      await sql`SET LOCAL statement_timeout = '60s'`;
      await sql`SELECT pg_advisory_xact_lock(${LOCK}::bigint)`;
      await sql`
        CREATE TABLE IF NOT EXISTS krab_migrations (
          name text PRIMARY KEY,
          sha256 text NOT NULL,
          applied timestamptz NOT NULL DEFAULT now()
        )`;
      const rows = await sql<{ name: string; sha256: string }[]>`
        SELECT name, sha256 FROM krab_migrations`;
      const applied = new Map(rows.map((r) => [r.name, r.sha256]));
      for (const { name, sha256 } of known)
        if (applied.has(name) && applied.get(name) !== sha256)
          throw Error(`Migration ${name} has changed since it was applied`);
      const added = known.filter(({ name }) => !applied.has(name));
      for (const { name, text, sha256 } of added) {
        await sql.unsafe(text).simple();
        await sql`
          INSERT INTO krab_migrations (name, sha256)
          VALUES (${name}, ${sha256})`;
      }
      return added.map(({ name }) => name);
    });
  } finally {
    await client.end({ timeout: 5 });
  }
}
