// A coordinator process with metered storage, whose memory
// tests/export.test.ts measures. Its options are those of a client, and the
// addresses to use.
import type { AddressInfo } from "node:net";
import { api } from "../apps/api/src/app";
import { ledger } from "../apps/api/src/ledger";
import { metered } from "../apps/api/src/quota";
import { client } from "../apps/api/src/r2";
import { postgresStore, store } from "../apps/api/src/storage";
import { origin } from "./coordinator";
import { plenty } from "./ledgers";
import { redirect } from "./r2-server";

const { database, url, now, ...options } = JSON.parse(process.argv[2]);
const usage = ledger(database, { limits: plenty, now: () => new Date(now) });
const bucket = client({ ...options, fetch: redirect(url) });
const app = await api(
  await store(postgresStore(database)),
  metered(bucket, usage, console),
  { origin },
);
process.once("disconnect", () => process.exit());
// The most memory that the process has ever had, in bytes.
process.on("message", () =>
  process.send!({ peak: process.resourceUsage().maxRSS * 1024 }),
);
await app.listen({ host: "127.0.0.1", port: 0 });
process.send!({ port: (app.server.address() as AddressInfo).port });
