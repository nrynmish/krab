// Scheduled work around R2: finish interrupted uploads, send alerts, compare
// with the bucket and Cloudflare, and delete what no project uses.
import { deliver } from "./alerts";
import { keys } from "./backup";
import {
  approve,
  collect,
  dismiss,
  free,
  proposals,
  prune,
  recover,
  waiting,
} from "./cleanup";
import { requireThat } from "../../../packages/core/src/model";
import type { Ledger } from "./ledger";
import { correct, hold } from "./quota";
import type { Ownership } from "./ownership";
import { R2Error, type Client } from "./r2";
import { compare, inventory } from "./reconcile";
import type { Store } from "./storage";
import { report } from "./usage";

const MINUTE = 60000,
  HOUR = 60 * MINUTE,
  DAY = 24 * HOUR;
type Log = { error(details: object, message: string): void };
type Options = {
  analytics?: { account: string; token: string };
  mail?: { key: string; from: string; to: string };
  /** Without this, nothing is ever deleted. */
  ownership?: Ownership;
};
export type Upkeep = ReturnType<typeof upkeep>;
export function upkeep(
  ledger: Ledger,
  bucket: Client,
  store: Store,
  log: Log,
  { analytics, mail, ownership }: Options = {},
) {
  let timer: ReturnType<typeof setInterval> | undefined,
    running: Promise<void> | undefined;
  // Upkeep's own transactions are told apart from everybody else's.
  let mine = 0,
    seen = -1,
    wake = 0,
    // Whether to end the work in progress early.
    stopping = false,
    // No cleanup before this, apart from the daily one.
    rest = 0,
    // The last time that cleanup asked whose bucket this is.
    claimed = -Infinity,
    started = false,
    // The workspace that this was confirmed for, if it was.
    confirmed: string | undefined;
  const own: Ledger = {
    ...ledger,
    tx(run) {
      mine++;
      return ledger.tx(run);
    },
  };
  const others = () => ledger.calls - mine;
  const time = () => ledger.now().getTime();
  // Each attempt may cost operations, so wait 1, 2, 4… minutes after failures in
  // a row, and at most 64.
  const failures = new Map<string, { count: number; retry: number }>();
  // One failure must not keep the other tasks from running.
  async function attempt(task: string, run: () => Promise<unknown>) {
    const { count, retry } = failures.get(task) ?? { count: 0, retry: 0 };
    if (time() < retry) return;
    try {
      await run();
      failures.delete(task);
    } catch (err) {
      const minutes = 2 ** Math.min(count, 6);
      failures.set(task, {
        count: count + 1,
        // Just under, so that the run of that minute is not missed.
        retry: time() + minutes * MINUTE - 5000,
      });
      log.error({ err, task }, "Storage upkeep failed");
    }
  }
  /**
   * Everything a project, its history or a build in progress refers to. The
   * workspace has to be the one that ownership was confirmed for: a row that was
   * lost is created again without any project.
   */
  async function references(workspace: string) {
    // Memory may be behind the database after a failed save.
    await store.verify();
    const data = store.read();
    if (data.id !== workspace) throw Error("The workspace has been replaced");
    const used = keys(data);
    for (const p of data.projects)
      for (const j of p.jobs)
        for (const f of j.inputs) if (f.object) used.add(f.object);
    return used;
  }
  const due = (last: Date | null) => !last || time() - last.getTime() >= DAY;
  /** Whose bucket this is, for the workspace as it is now. */
  async function claim() {
    if (!ownership) return;
    claimed = time();
    confirmed = undefined;
    await store.verify();
    const { id } = store.read();
    const standing = await ownership.claim(id);
    if (standing.owner) confirmed = id;
  }
  async function cleanup(workspace: string) {
    const { objects, error, failed, asked } = await collect(own, bucket, {
      references: () => references(workspace),
      verify: () => ownership!.verify(workspace),
      stopped: () => stopping,
    });
    // Nothing more to do soon, if this has changed nothing.
    rest = objects ? 0 : time() + HOUR;
    if (asked)
      log.error({}, "Cleanup is waiting for an administrator to decide");
    if (failed)
      log.error({ err: error, task: "collect", failed }, "Deletions failed");
  }
  const compareNow = async (ledger: Ledger) =>
    analytics && (await compare(ledger, analytics));
  /** When there is something to do, if nobody uses R2 before. */
  async function next() {
    const { state, month, uploads, alerts } = await report(own);
    const times = [time() + HOUR];
    for (const { retry } of failures.values()) times.push(retry);
    if (!state.held) for (const u of uploads) times.push(u.expires.getTime());
    if (mail)
      for (const a of alerts)
        // Those of past months may have been given up, so the hour is enough.
        if (a.status !== "sent" && a.month === month)
          times.push(a.next_attempt.getTime());
    return Math.min(...times);
  }
  async function work() {
    seen = others();
    const state = (await report(own).catch(() => undefined))?.state;
    // An administrator's stop covers upkeep too.
    if (state && !state.held) {
      await attempt("recover", () => recover(own, bucket));
      await attempt("release", () => free(own));
      // The database remembers when the daily work was done, so restarts do not
      // repeat it.
      const daily = due(state.inventoried);
      let early = false;
      if (!daily && time() >= rest)
        await attempt("waiting", async () => void (early = await waiting(own)));
      // A copy of a database, or a restored one, has a recent listing. Its first
      // question does not wait for the next day, because the owner of the
      // bucket learns of a copy only by that.
      let fresh = false;
      if (!started && ownership) fresh = !(await ownership.status()).checked;
      started = true;
      // Before the first listing, so that a new deployment can bind an empty
      // bucket to itself.
      // If the listing keeps failing, the day's work is tried again and again.
      if (early || fresh || (daily && time() - claimed >= HOUR))
        await attempt("claim", claim);
      let listed = !daily;
      if (daily)
        await attempt("inventory", async () => {
          await inventory(own, bucket);
          listed = true;
        });
      // Nothing is deleted while the records may differ from the bucket. Every
      // batch checks again whose bucket it is.
      const workspace = confirmed;
      if (workspace && listed && (early || daily))
        await attempt("collect", () => cleanup(workspace));
      else if (early) rest = time() + HOUR;
      if (daily) await attempt("prune", () => prune(own));
      if (due(state.compared)) await attempt("compare", () => compareNow(own));
    }
    // Last, so that it reports what the work above has found.
    await attempt("alerts", () => deliver(own, mail, log));
    wake = await next().catch(() => 0);
  }
  const run = () =>
    (running ??= work().finally(() => {
      running = undefined;
    }));
  /** Leaves an idle database alone, so that a hosted one can go to sleep. */
  const tick = () =>
    others() !== seen || time() >= wake ? run() : Promise.resolve();
  return {
    report: (month?: string) => report(ledger, month),
    configured: { analytics: !!analytics, mail: !!mail },
    hold: (on: boolean, who: string) => hold(ledger, on, who),
    correct: (totals: { classA?: number; classB?: number }, who: string) =>
      correct(ledger, totals, who),
    /** What cleanup would do next, and why it does not. */
    cleanup: async () => ({
      ownership: (await ownership?.status()) ?? null,
      // Set with the first save.
      saved: !!store.read().id,
      proposals: await proposals(ledger),
      failing: failures.has("collect") || failures.has("claim"),
    }),
    async approve(proposal: string, who: string) {
      await approve(ledger, proposal, who);
      rest = 0;
    },
    dismiss: (proposal: string, who: string) => dismiss(ledger, proposal, who),
    async takeOver(who: string) {
      requireThat(ownership, 409, "Cleanup is not set up here");
      await store.verify();
      try {
        await ownership.takeOver(store.read().id, who);
      } catch (error) {
        if (!(error instanceof R2Error)) throw error;
        throw Object.assign(Error(error.message), { statusCode: 503 });
      }
      rest = 0;
    },
    /** For the archive script: uploads need one listing. Deletes nothing. */
    async prepare() {
      const { state } = await report(own);
      if (!state.inventoried) await inventory(own, bucket);
    },
    async reconcile() {
      await inventory(ledger, bucket);
      await compareNow(ledger);
    },
    /** Uploads are refused until the first run has listed the bucket. */
    start() {
      void run();
      timer = setInterval(tick, MINUTE);
      timer.unref();
    },
    run,
    tick,
    async stop() {
      stopping = true;
      clearInterval(timer);
      await running;
      await ledger.close();
    },
  };
}
