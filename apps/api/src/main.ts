import { serve } from "./static";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { api } from "./app";
import { storage } from "./config";
import { openRouter } from "./ai";
import { logging } from "./logging";
import { signInSettings } from "./signin";
import { stopOnSignal } from "./stop";
const env = process.env;
const prod = env.NODE_ENV === "production";
const origin = env.ORIGIN || "http://127.0.0.1:3840";
const { providers, unconfigured, founders, unreachable } = signInSettings(env);
const root = resolve("apps/web/out");
if (!existsSync(root + "/index.html")) throw Error("Run pnpm build first");
let log = (_details: object, message: string) => console.error(message);
const { db, objects, upkeep } = await storage({
  error: (details, message) => log(details, message),
});
const app = await api(
  db,
  objects,
  {
    origin,
    providers,
    founders,
    secret: env.AUTH_SECRET,
    logger: logging(env.LOG_LEVEL || undefined),
    demo: !prod && env.KRAB_DEMO === "1",
    models: env.OPENROUTER_KEY ? env.MODELS?.split(",") : [],
    upkeep,
  },
  env.OPENROUTER_KEY ? openRouter(env.OPENROUTER_KEY) : undefined,
);
log = (details, message) => app.log.error(details, message);
app.log.info({ providers, unconfigured }, "Sign-in providers");
if (unreachable.length)
  app.log.warn(
    { unconfigured: unreachable },
    "FOUNDERS names accounts of a provider that is not configured",
  );
serve(app, root);
if (upkeep) {
  app.log.info(upkeep.configured, "File storage is metered");
  app.addHook("onClose", () => upkeep.stop());
  upkeep.start();
}
await app.listen({
  host: prod ? "0.0.0.0" : "127.0.0.1",
  port: Number(env.PORT || 3840),
});
console.log("KRAB available at " + origin);
stopOnSignal(app);
