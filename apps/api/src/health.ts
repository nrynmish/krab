import type { FastifyInstance } from "fastify";
import type { Store } from "./storage";

export function healthAPI(app: FastifyInstance, store: Store, timeout = 3000) {
  // Probes are frequent. Log only the failures reported below.
  const quiet = { logLevel: "warn" } as const;
  // Liveness: the process answers. It never touches the database, so an outage
  // there does not look like a crash and trigger restarts.
  app.get("/api/health", quiet, async () => ({ status: "ok" }));

  // Share one check between callers so a stalled database cannot pile them up.
  let check: Promise<void> | undefined;
  app.get("/api/ready", quiet, async (req, res) => {
    check ??= store.verify().finally(() => (check = undefined));
    let timer: ReturnType<typeof setTimeout>;
    try {
      await Promise.race([
        check,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(Error("Database check timed out")),
            timeout,
          );
        }),
      ]);
      return { status: "ready", database: "ok" };
    } catch (err) {
      req.log.warn({ err }, "Not ready");
      return res
        .status(503)
        .send({ status: "unavailable", database: "unavailable" });
    } finally {
      clearTimeout(timer!);
    }
  });
}
