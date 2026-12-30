// A coordinator process with metered storage, for tests/r2-integration.test.ts
// to kill. Its options are those of a client, and the addresses to use.
import type { AddressInfo } from "node:net";
import { api } from "../apps/api/src/app";
import { ledger } from "../apps/api/src/ledger";
import { metered } from "../apps/api/src/quota";
import { client } from "../apps/api/src/r2";
import { postgresStore, store } from "../apps/api/src/storage";
import { origin } from "./coordinator";
import { redirect } from "./r2-server";

const { database, url, now, limits, ...options } = JSON.parse(process.argv[2]);
const usage = ledger(database, { limits, now: () => new Date(now) });
const bucket = client({ ...options, fetch: redirect(url) });
const app = await api(
  await store(postgresStore(database)),
  metered(bucket, usage, console),
  { origin },
);
process.once("disconnect", () => process.exit());
await app.listen({ host: "127.0.0.1", port: 0 });
process.send!((app.server.address() as AddressInfo).port);
