import type { ServerResponse } from "node:http";
import type { FastifyInstance, FastifyRequest } from "fastify";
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
import type { RecordProject, Workspace } from "./documents";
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
]);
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
function find(s: Workspace, auth?: string) {
  requireThat(auth && auth.startsWith("Bearer "), 401);
  const key = digest(auth.slice(7));
  for (const p of s.projects) {
    const w = p.workers.find((w) => w.key === key);
    if (w) return { p, w };
  }
  requireThat(false, 401, "Worker revoked");
}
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
      const paired = new Set(
        store.read().projects.flatMap((p) => p.workers.map((w) => w.id)),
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
  // Check the key before reading a body of up to 21 MB.
  const onRequest = async (req: FastifyRequest) =>
    void find(store.read(), req.headers.authorization);
  app.post("/api/worker", { onRequest }, async (req, res) => {
    const a = request.parse(req.body);
    const who = (s: Workspace) => find(s, req.headers.authorization);
    const { p, w } = who(store.read());
    const none = { job: null };
    if (a.op === "pause") {
      await store.write((s) => {
        const { p, w } = who(s);
        // An expired lease has ended already, whoever asks first.
        expire(p.jobs, Date.now(), store.since());
        for (const j of p.jobs)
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
      if (!p.jobs.some((j) => j.status === "queued" || overdue(j))) {
        seeking();
        return none;
      }
      const job = await store.write((s) => {
        const { p, w } = who(s);
        // Nobody is left to receive a job, or this session gave it up already.
        if (res.raw.destroyed || ended(w.id, a.session)) return;
        return claim(p.jobs, w.id, a.versions, a.freeMiB, Date.now(), {
          since: store.since(),
          session: a.session,
        });
      });
      if (!ended(w.id, a.session)) seeking();
      return job ? deliver(job, who, res.raw) : none;
    }
    const finished = { job: null, finished: true };
    const j = p.jobs.find((j) => j.id === a.id);
    if (a.op === "beat") {
      if (delivered(j, w.id, a.lease)) return finished;
      authorize(j, w.id, a.lease);
      const settled = await store.write((s) => {
        const { p, w } = who(s);
        const j = p.jobs.find((j) => j.id === a.id);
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
      const done = save(a, who).finally(() => saving.delete(a.lease));
      saving.set(a.lease, (current = { hash, done }));
    }
    await current.done;
    note(w.id, j.session);
    return none;
  });
  type Who = (s: Workspace) => ReturnType<typeof find>;
  async function save(a: Extract<Request, { op: "finish" }>, who: Who) {
    let artifact: string | undefined;
    if (a.pdf) {
      const bytes = Buffer.from(a.pdf, "base64");
      requireThat(
        bytes.subarray(0, 5).toString() === "%PDF-",
        400,
        "Invalid PDF",
      );
      artifact = await objects.put(bytes);
    }
    await store.write((s) => {
      const { p, w } = who(s);
      const j = p.jobs.find((j) => j.id === a.id);
      authorize(j, w.id, a.lease);
      complete(j, sanitize(a.log), artifact);
      j.accepted = a.lease;
    });
  }
  /** Load the files of a job that was just claimed. */
  async function deliver(job: Job, who: Who, response: ServerResponse) {
    const current = (s: Workspace) => {
      const { p, w } = who(s);
      const live = p.jobs.find((j) => j.id === job.id);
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
              ? await objects.get(f.object)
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
          if (error instanceof InputLimitError) complete(live, error.message);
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
  /** The lease decides whether a worker is building, also after a restart. */
  return ({ jobs }: RecordProject, id: string) => {
    const now = Date.now();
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
}
