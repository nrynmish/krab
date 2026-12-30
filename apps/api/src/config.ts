import { mkdirSync } from "node:fs";
import { ledger } from "./ledger";
import { migrate } from "./migrate";
import { ownership } from "./ownership";
import { metered } from "./quota";
import { client } from "./r2";
import { local, sqlite, postgresStore, store, type Objects } from "./storage";
import { upkeep, type Upkeep } from "./upkeep";
const env = process.env;
const prod = env.NODE_ENV === "production";
function need(key: string) {
  const value = env[key];
  if (!value) throw Error("Missing " + key);
  return value;
}
/** All three or none. Half a configuration would lose alerts silently. */
function mail() {
  const names = ["RESEND_API_KEY", "ALERT_FROM", "ALERT_TO"];
  if (!names.some((name) => env[name])) return;
  const [key, from, to] = names.map(need);
  return { key, from, to };
}
type Log = { error(details: object, message: string): void };
/** `log` receives failures of R2 and of its accounting, without details. */
export async function storage(log: Log): Promise<{
  db: Awaited<ReturnType<typeof store>>;
  objects: Objects;
  upkeep?: Upkeep;
}> {
  if (!prod) {
    const dir = env.KRAB_DATA || ".krab";
    mkdirSync(dir, { recursive: true });
    return {
      db: await store(sqlite(dir + "/workspace.sqlite")),
      objects: local(dir + "/objects"),
    };
  }
  const url = need("DATABASE_URL"),
    host = need("R2_HOST"),
    bucketName = need("R2_BUCKET");
  const bucket = client({
    host,
    bucket: bucketName,
    accessKeyId: need("R2_ACCESS_KEY"),
    secretAccessKey: need("R2_SECRET_KEY"),
  });
  await migrate(url);
  const usage = ledger(url, {
    onError: (err) => log.error({ err }, "Usage database failed"),
  });
  const db = await store(postgresStore(url));
  return {
    db,
    objects: metered(bucket, usage, log),
    upkeep: upkeep(usage, bucket, db, log, {
      analytics: env.CLOUDFLARE_ANALYTICS_TOKEN
        ? {
            // The host of the S3 endpoint starts with the account ID.
            account: host.split(".")[0],
            token: env.CLOUDFLARE_ANALYTICS_TOKEN,
          }
        : undefined,
      mail: mail(),
      // Without this nothing is ever deleted from the bucket.
      ownership: ownership(usage, bucket, {
        database: url,
        site: env.ORIGIN || "unknown",
        bucketName,
        host,
      }),
    }),
  };
}
