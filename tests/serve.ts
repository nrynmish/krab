// A coordinator process for tests/postgres.test.ts. It stops as main.ts does.
import type { AddressInfo } from "node:net";
import { api } from "../apps/api/src/app";
import { postgresStore, store } from "../apps/api/src/storage";
import { stopOnSignal } from "../apps/api/src/stop";
import { memory, origin } from "./coordinator";

const app = await api(await store(postgresStore(process.argv[2])), memory(), {
  origin,
});
stopOnSignal(app);
process.once("disconnect", () => process.exit());
await app.listen({ host: "127.0.0.1", port: 0 });
process.send!((app.server.address() as AddressInfo).port);
