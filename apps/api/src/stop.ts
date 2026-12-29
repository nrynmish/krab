import type { FastifyInstance } from "fastify";

/** Finish the save in progress before a deployment replaces this process. */
export function stopOnSignal(app: FastifyInstance, limit = 15000) {
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.once(signal, () => {
      setTimeout(() => process.exit(1), limit).unref();
      // A request in progress keeps its connection open after it is answered.
      setInterval(() => app.server.closeIdleConnections(), 100).unref();
      void app.close().then(
        () => process.exit(0),
        () => process.exit(1),
      );
    });
}
