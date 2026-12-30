// A process that uses R2 through quota.ts, for tests/contention.test.ts. It
// does all the work of a message at once and answers with each result.
import { ledger } from "../apps/api/src/ledger";
import { metered } from "../apps/api/src/quota";
import { client } from "../apps/api/src/r2";
import { redirect } from "./r2-server";

export type Work = { op: "put" | "get"; person: string; value: string };
export type Result = {
  /** What was refused, or the message of any other failure. */
  error?: string;
  ms: number;
};

const { database, url, now, limits, ...options } = JSON.parse(process.argv[2]);
const usage = ledger(database, { limits, now: () => new Date(now) });
const files = metered(
  client({ ...options, fetch: redirect(url) }),
  usage,
  console,
);
async function run({ op, person, value }: Work): Promise<Result> {
  const start = performance.now();
  const took = () => performance.now() - start;
  try {
    if (op === "put") await files.put(Buffer.from(value), person);
    else await files.get(value, person);
    return { ms: took() };
  } catch (error) {
    const { resource, message } = error as Error & { resource?: string };
    return { error: resource ?? message, ms: took() };
  }
}
process.once("disconnect", () => process.exit());
process.on("message", async (work: Work[]) => {
  process.send!(await Promise.all(work.map(run)));
});
// Connected already, so that all processes start together.
await files.check("get");
process.send!("ready");
