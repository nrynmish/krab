import { mkdirSync } from "node:fs";
import { local, r2, sqlite, postgresStore, store } from "./storage";
const env = process.env;
const prod = env.NODE_ENV === "production";
function need(key: string) {
  const value = env[key];
  if (!value) throw Error("Missing " + key);
  return value;
}
export async function storage() {
  const dir = env.KRAB_DATA || ".krab";
  if (!prod) mkdirSync(dir, { recursive: true });
  const db = await store(
    prod
      ? postgresStore(need("DATABASE_URL"))
      : sqlite(dir + "/workspace.sqlite"),
  );
  const objects = prod
    ? r2(
        need("R2_HOST"),
        need("R2_BUCKET"),
        need("R2_ACCESS_KEY"),
        need("R2_SECRET_KEY"),
      )
    : local(dir + "/objects");
  return { db, objects };
}
