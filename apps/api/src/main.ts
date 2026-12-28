import { serve } from "./static";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { api } from "./app";
import { storage } from "./config";
import { openRouter } from "./ai";
import { logging } from "./logging";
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
const { db, objects } = await storage();
const app = await api(
  db,
  objects,
  {
    origin,
    providers,
    founders: env.FOUNDERS?.split(","),
    secret: env.AUTH_SECRET,
    logger: logging(env.LOG_LEVEL || undefined),
    demo: !prod && env.KRAB_DEMO === "1",
    models: env.OPENROUTER_KEY ? env.MODELS?.split(",") : [],
  },
  env.OPENROUTER_KEY ? openRouter(env.OPENROUTER_KEY) : undefined,
);
serve(app, root);
await app.listen({
  host: prod ? "0.0.0.0" : "127.0.0.1",
  port: Number(env.PORT || 3840),
});
console.log("KRAB available at " + origin);
