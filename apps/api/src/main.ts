import { existsSync, mkdirSync, createReadStream, statSync } from "node:fs";
import { resolve, extname, sep } from "node:path";
import { api } from "./app";
import { local, r2, sqlite, postgresStore, store } from "./storage";
import { openRouter } from "./ai";
const env = process.env;
const prod = env.NODE_ENV === "production";
const origin = env.ORIGIN || "http://127.0.0.1:3840";
function need(key: string) {
  const value = env[key];
  if (!value) throw Error("Missing " + key);
  return value;
}
const providers = ["github", "google"].filter(
  (p) =>
    env["AUTH_" + p.toUpperCase() + "_ID"] &&
    env["AUTH_" + p.toUpperCase() + "_SECRET"],
);
if (
  prod &&
  (!origin.startsWith("https://") ||
    need("AUTH_SECRET").length < 32 ||
    !providers.length ||
    !need("FOUNDERS"))
)
  throw Error("Production requires HTTPS, OAuth and founder identities");
const root = resolve("apps/web/out");
if (!existsSync(root + "/index.html")) throw Error("Run pnpm build first");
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
const app = await api(
  db,
  objects,
  {
    origin,
    providers,
    founders: env.FOUNDERS?.split(","),
    secret: env.AUTH_SECRET,
    demo: !prod && env.KRAB_DEMO === "1",
    models: env.OPENROUTER_KEY ? env.MODELS?.split(",") : [],
  },
  env.OPENROUTER_KEY ? openRouter(env.OPENROUTER_KEY) : undefined,
);
const mime: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain",
};
app.get("/*", async (req, res) => {
  const path = resolve(
    root,
    (req.params as { "*": string })["*"] || "index.html",
  );
  if (
    !path.startsWith(root + sep) ||
    !existsSync(path) ||
    !statSync(path).isFile()
  )
    return res.status(404).send();
  return res
    .type(mime[extname(path)] || "application/octet-stream")
    .send(createReadStream(path));
});
await app.listen({
  host: prod ? "0.0.0.0" : "127.0.0.1",
  port: Number(env.PORT || 3840),
});
console.log("KRAB available at " + origin);
