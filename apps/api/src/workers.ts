import type { ServerResponse } from "node:http";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { engines, requireThat } from "../../../packages/core/src/model";
import {
  authorize,
  claim,
  complete,
  delivered,
  digest,
  expire,
  InputBudget,
  InputLimitError,
  interrupted,
  LEASE_MS,
  overdue,
  release,
  sanitize,
  type Cause,
  type Job,
} from "./queue";
import { turns } from "./bodies";
import { deviceAPI, jobsOf, opens, redeem, remove } from "./devices";
import { lookup } from "./identity";
import { retired } from "./revocations";
import type { RecordProject, Workspace } from "./documents";
import { QuotaError } from "./ledger";
import type { Objects, Store } from "./storage";
const lease = z.object({ id: z.uuid(), lease: z.uuid() });
// Chosen by the worker for one activation, and again after a lost job. It is not
// a credential. It only narrows what the worker's key may do.
const session = z.string().regex(/^[0-9a-f-]{32,36}$/);
const version = z.string().min(1).max(250).transform(sanitize);
const request = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("poll"),
    freeMiB: z.number().nonnegative(),
    versions: z.partialRecord(z.enum(engines), version),
    session: session.optional(),
  }),
  z
    .object({
      op: z.literal("pause"),
      ...lease.partial().shape,
      session: session.optional(),
      reason: z.enum(["user", "machine"]).optional(),
    })
    .refine((a) => !a.id === !a.lease),
  lease.extend({ op: z.literal("beat") }),
  lease.extend({
    op: z.literal("finish"),
    log: z.string().max(100000),
    pdf: z.string().max(20000000).optional(),
  }),
  z.object({ op: z.literal("leave") }),
]);
// The only request without a key.
const pairing = z.object({
  op: z.literal("pair"),
  code: z.string().max(100),
  name: z.string().max(250),
});
type Request = z.infer<typeof request>;
type Pause = Extract<Request, { op: "pause" }>;
/** Whether a pause means the job that its worker is running now. */
function names(a: Pause, j: Job) {
  if (a.lease) return j.id === a.id && j.lease === a.lease;
  // Workers from before sessions release whatever they hold.
  return !a.session || j.session === a.session;
}
function reason(a: Pause, j: Job, since: number): Cause {
  if (!a.lease && !a.session) return "released";
  if (a.reason) return a.reason === "user" ? "paused" : "machine";
  // Without a lease, the worker never learned that it has the job.
  if (!a.lease) return "undelivered";
  return interrupted(j, since) ? "outage" : "released";
}
/**
 * Why a key was refused. The app forgets its pairing for good when it reads
 * "revoked", so say that only about a key that somebody revoked on purpose.
 */
class KeyError extends Error {
  constructor(
    readonly statusCode: 401 | 410,
    readonly code: "unknown" | "revoked",
    message: string,
  ) {
    super(message);
  }
}
/** The worker that a key belongs to, and the jobs it may see. */
function find(s: Workspace, auth?: string) {
  const key = auth?.startsWith("Bearer ") && digest(auth.slice(7));
  if (!key) throw new KeyError(401, "unknown", "Key missing");
  const device = s.devices?.find((d) => d.key === key);
  if (device) return { w: device, jobs: jobsOf(s, device.user), device };
  for (const p of s.projects) {
    const w = p.workers.find((w) => w.key === key);
    if (w) return { w, jobs: p.jobs };
  }
  if (retired(s, key)) throw new KeyError(410, "revoked", "Worker revoked");
  throw new KeyError(401, "unknown", "Worker not recognized");
}
// A limit lasts for days, so repeating the request would not help.
const exhausted = (error: unknown) =>
  error instanceof QuotaError && error.statusCode === 507;
export function workerAPI(
  app: FastifyInstance,
  store: Store,
  objects: Objects,
) {
  // What the sessions of each worker last did, most recent last. Only requests
  // that were carried out count. Workers without sessions share one entry.
  type Session = { at: number; engines: string[]; ended?: "paused" | "closed" };
  const seen = new Map<string, Map<string, Session>>();
  function note(worker: string, id = "", change: Partial<Session> = {}) {
    if (!seen.has(worker)) {
      // Forget workers that have been revoked.
      const { projects, devices = [] } = store.read();
      const paired = new Set(
        [...projects.flatMap((p) => p.workers), ...devices].map((w) => w.id),
      );
      for (const id of seen.keys()) if (!paired.has(id)) seen.delete(id);
      seen.set(worker, new Map());
    }
    const sessions = seen.get(worker)!;
    const next = {
      engines: [],
      ...sessions.get(id),
      at: Date.now(),
      ...change,
    };
    sessions.delete(id);
    sessions.set(id, next);
    if (sessions.size > 20) sessions.delete(sessions.keys().next().value!);
  }
  const ended = (worker: string, id = "") => seen.get(worker)?.get(id)?.ended;

  // Results on their way into storage, by lease.
  const saving = new Map<string, { hash: string; done: Promise<unknown> }>();
  const refresh = lookup(app, store, "a worker key");
  async function admit(auth?: string) {
    try {
      find(store.read(), auth);
    } catch (error) {
      if (!auth || (error as KeyError).code !== "unknown") throw error;
      await refresh();
      find(store.read(), auth);
    }
  }
  // Check the key before reading a body of up to 21 MB. Pairing needs none, but
  // its body has to be small and say so.
  const onRequest = async ({ headers }: FastifyRequest) => {
    const small =
      Number(headers["content-length"]) <= 2000 &&
      !headers["transfer-encoding"];
    if (headers.authorization === undefined && small) return;
    await admit(headers.authorization);
  };
  // Failed pairings of this minute. They only change how the next failure is
  // answered: a valid code always works, so nobody can lock others out.
  let minute = 0,
    failures = 0;
  function refuse(): never {
    const now = Math.floor(Date.now() / 60000);
    if (now !== minute) [minute, failures] = [now, 0];
    requireThat(++failures <= 30, 429, "Too many failed attempts. Try later.");
    requireThat(false, 401, "Pairing code expired or used. Create a new one.");
  }
  async function pair(body: unknown) {
    const { data: a } = pairing.safeParse(body);
    requireThat(a, 401);
    // Saves nothing for a wrong code. The write decides who was first.
    if (!opens(store.read(), a.code)) refuse();
    return (await store.write((s) => redeem(s, a.code, a.name))) ?? refuse();
  }
  // Without a key, a body that makes no sense is refused like a missing key.
  const errorHandler = (
    error: Error & { statusCode?: number },
    { headers }: FastifyRequest,
    res: FastifyReply,
  ) => {
    if (error instanceof KeyError)
      return res
        .status(error.statusCode)
        .send({ error: error.message, code: error.code });
    const unreadable = [400, 415].includes(error.statusCode ?? 500);
    requireThat(headers.authorization !== undefined || !unreadable, 401);
    throw error;
  };
  const turn = turns();
  const options = {
    // A PDF and a log at their limits, with what JSON has to escape.
    bodyLimit: 21000000,
    onRequest,
    preParsing: (req: FastifyRequest, res: FastifyReply) =>
      turn(req.headers.authorization ?? "", req, res),
    errorHandler,
  };
  app.post("/api/worker", options, async (req, res) => {
    if (req.headers.authorization === undefined) return pair(req.body);
    const a = request.parse(req.body);
    const who = (s: Workspace) => find(s, req.headers.authorization);
    const { w, jobs, device } = who(store.read());
    const none = { job: null };
    if (a.op === "leave") {
      // Several computers may share the code of a project.
      requireThat(device, 400, "Revoke this worker in its project");
      await store.write((s) => remove(s, w.id));
      return none;
    }
    if (a.op === "pause") {
      await store.write((s) => {
        const { w, jobs } = who(s);
        // An expired lease has ended already, whoever asks first.
        expire(jobs, Date.now(), store.since());
        for (const j of jobs)
          if (j.status === "running" && j.worker === w.id && names(a, j))
            release(j, reason(a, j, store.since()));
        // A poll of this session may still be on its way. Refuse it from now on.
        if (a.session && (!a.lease || a.reason === "user"))
          note(w.id, a.session, {
            ended: a.reason === "user" ? "paused" : "closed",
          });
      });
      // A computer with a problem, or an older worker, is not available until it
      // asks for work again.
      if (!a.session || (a.lease && a.reason === "machine"))
        note(w.id, a.session, { at: 0 });
      return none;
    }
    if (a.op === "poll") {
      if (ended(w.id, a.session)) return none;
      const seeking = () =>
        note(w.id, a.session, {
          engines: Object.keys(a.versions),
          ...(a.freeMiB < 1024 && { at: 0 }),
        });
      if (!jobs.some((j) => j.status === "queued" || overdue(j))) {
        seeking();
        return none;
      }
      const job = await store.write((s) => {
        const { w, jobs } = who(s);
        // Nobody is left to receive a job, or this session gave it up already.
        if (res.raw.destroyed || ended(w.id, a.session)) return;
        return claim(jobs, w.id, a.versions, a.freeMiB, Date.now(), {
          since: store.since(),
          session: a.session,
        });
      });
      if (!ended(w.id, a.session)) seeking();
      return job ? deliver(job, who, res.raw) : none;
    }
    const finished = { job: null, finished: true };
    const j = jobs.find((j) => j.id === a.id);
    if (a.op === "beat") {
      if (delivered(j, w.id, a.lease)) return finished;
      authorize(j, w.id, a.lease);
      const settled = await store.write((s) => {
        const { w, jobs } = who(s);
        const j = jobs.find((j) => j.id === a.id);
        // A finish may have been accepted while this beat waited its turn.
        if (delivered(j, w.id, a.lease)) return true;
        authorize(j, w.id, a.lease);
        j.until = Date.now() + LEASE_MS;
      });
      note(w.id, j?.session);
      return settled ? finished : none;
    }
    authorize(j, w.id, a.lease);
    // A worker may repeat a result while the first copy is still being saved.
    // They are one result, with one upload and one answer. A different one has
    // to wait until the lease has a verdict.
    const hash = digest(JSON.stringify([a.log, a.pdf]));
    let current = saving.get(a.lease);
    if (current)
      requireThat(
        current.hash === hash,
        503,
        "Another result for this build is being saved",
      );
    else {
      const done = save(a, who, j.user).finally(() => saving.delete(a.lease));
      saving.set(a.lease, (current = { hash, done }));
    }
    await current.done;
    note(w.id, j.session);
    return none;
  });
  type Who = (s: Workspace) => ReturnType<typeof find>;
  async function save(
    a: Extract<Request, { op: "finish" }>,
    who: Who,
    person?: string,
  ) {
    let artifact: string | undefined,
      log = sanitize(a.log);
    if (a.pdf) {
      const bytes = Buffer.from(a.pdf, "base64");
      requireThat(
        bytes.subarray(0, 5).toString() === "%PDF-",
        400,
        "Invalid PDF",
      );
      try {
        artifact = await objects.put(bytes, person);
      } catch (error) {
        if (!exhausted(error)) throw error;
        log += `\n\nThe PDF was not stored. ${(error as Error).message}`;
      }
    }
    await store.write((s) => {
      const { w, jobs } = who(s);
      const j = jobs.find((j) => j.id === a.id);
      authorize(j, w.id, a.lease);
      complete(j, log, artifact);
      j.accepted = a.lease;
    });
  }
  /** Load the files of a job that was just claimed. */
  async function deliver(job: Job, who: Who, response: ServerResponse) {
    const current = (s: Workspace) => {
      const { w, jobs } = who(s);
      const live = jobs.find((j) => j.id === job.id);
      authorize(live, w.id, job.lease!);
      return live;
    };
    // The worker cannot use a job that did not arrive in full.
    const closed = () => {
      if (response.writableFinished) return;
      store
        .write((s) => release(current(s), "undelivered"))
        .catch((err) => {
          // The lease may have ended in the meantime.
          if (!err.statusCode)
            app.log.error({ err }, "Unable to release a job");
        });
    };
    if (response.destroyed) {
      closed();
      return { job: null };
    }
    response.once("close", closed);
    const files: { path: string; data: string }[] = [];
    const budget = new InputBudget();
    // Bound concurrent object reads, including for jobs saved without sizes.
    // Always measure actual data before encoding it for the worker.
    const batch = 4;
    for (let i = 0; i < job.inputs.length; i += batch) {
      try {
        const next = await Promise.all(
          job.inputs.slice(i, i + batch).map(async (f) => {
            const bytes = f.object
              ? await objects.get(f.object, job.user)
              : Buffer.from(f.text ?? "");
            budget.add(f.path, bytes.length);
            return { path: f.path, data: bytes.toString("base64") };
          }),
        );
        files.push(...next);
      } catch (error) {
        await store.write((s) => {
          const live = current(s);
          // Too large stays too large. Storage may recover.
          if (error instanceof InputLimitError || exhausted(error))
            complete(live, (error as Error).message);
          else release(live, "input");
        });
        return { job: null };
      }
      // The lease or credential may have changed during object I/O.
      current(store.read());
    }
    return {
      job: {
        id: job.id,
        lease: job.lease,
        hash: job.hash,
        revision: job.revision,
        engine: job.engine,
        files,
      },
    };
  }
  /**
   * The lease decides whether a worker is building, also after a restart. A
   * device may be building for another project than the one asked about.
   */
  const status = (project: RecordProject | undefined, id: string) => {
    const now = Date.now();
    const { projects, devices } = store.read();
    const jobs = devices?.some((d) => d.id === id)
      ? projects.flatMap((p) => p.jobs)
      : (project?.jobs ?? []);
    const sessions = [...(seen.get(id)?.values() ?? [])];
    const live = sessions.filter((s) => !s.ended && s.at >= now - 20000);
    const engines = [...new Set(live.flatMap((s) => s.engines))];
    const job = jobs.find((j) => j.status === "running" && j.worker === id);
    if (job && !overdue(job, now))
      return {
        status: "Busy" as const,
        engines: engines.length ? engines : [job.engine],
      };
    if (live.length) return { status: "Available" as const, engines };
    if (sessions.at(-1)?.ended === "paused")
      return { status: "Paused" as const };
    // After a restart, workers need up to 75 seconds to ask for work again.
    if (!sessions.length && now - store.since() < 90000)
      return { status: "Unknown" as const };
    return { status: "Offline" as const };
  };
  deviceAPI(app, store, status);
  return status;
}
