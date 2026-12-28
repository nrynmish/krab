import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { engines, requireThat } from "../../../packages/core/src/model";
import { authorize, claim, digest, expire } from "./queue";
import type { Workspace } from "./documents";
import type { Objects, Store } from "./storage";
const lease = z.object({ id: z.uuid(), lease: z.uuid() });
const request = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("poll"),
    freeMiB: z.number().nonnegative(),
    versions: z.partialRecord(z.enum(engines), z.string().min(1).max(250)),
  }),
  z.object({ op: z.literal("pause") }),
  lease.extend({ op: z.literal("beat") }),
  lease.extend({
    op: z.literal("finish"),
    log: z.string().max(100000),
    pdf: z.string().max(20000000).optional(),
  }),
]);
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
  const seen = new Map<string, { at: number; engines: string[] }>();
  app.post("/api/worker", async (req) => {
    const a = request.parse(req.body);
    const who = (s: Workspace) => find(s, req.headers.authorization);
    const { p, w } = who(store.read());
    if (a.op === "pause") seen.delete(w.id);
    else if (a.op === "poll") {
      if (a.freeMiB >= 1024)
        seen.set(w.id, { at: Date.now(), engines: Object.keys(a.versions) });
      else seen.delete(w.id);
    } else {
      const info = seen.get(w.id);
      if (info) info.at = Date.now();
    }
    if (
      a.op === "poll" &&
      !p.jobs.some(
        (j) =>
          j.status === "queued" ||
          (j.status === "running" && j.until! <= Date.now()),
      )
    )
      return { job: null };
    if (a.op === "finish" || a.op === "beat")
      authorize(
        p.jobs.find((j) => j.id === a.id),
        w.id,
        a.lease,
      );
    let artifact: string | undefined;
    if (a.op === "finish" && a.pdf) {
      const bytes = Buffer.from(a.pdf, "base64");
      requireThat(
        bytes.subarray(0, 5).toString() === "%PDF-",
        400,
        "Invalid PDF",
      );
      artifact = await objects.put(bytes);
    }
    const job = await store.write((s) => {
      const { p, w } = who(s);
      if (a.op === "pause") {
        expire(p.jobs, Date.now(), w.id);
        return;
      }
      if (a.op === "poll") return claim(p.jobs, w.id, a.versions, a.freeMiB);
      const j = p.jobs.find((j) => j.id === a.id);
      authorize(j, w.id, a.lease);
      if (a.op === "beat") j.until = Date.now() + 30000;
      else {
        j.log = a.log;
        j.status = artifact ? "ready" : "failed";
        j.artifact = artifact;
        j.inputs = [];
        delete j.lease;
        delete j.until;
      }
    });
    if (!job) return { job: null };
    const files = await Promise.all(
      job.inputs.map(async (f) => ({
        path: f.path,
        data: (f.object
          ? await objects.get(f.object)
          : Buffer.from(f.text ?? "")
        ).toString("base64"),
      })),
    );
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
  });
  return (id: string, running: boolean) => {
    const info = seen.get(id);
    if (!info || info.at < Date.now() - 20000) {
      seen.delete(id);
      return { status: "Offline" as const };
    }
    return {
      status: running ? ("Busy" as const) : ("Available" as const),
      engines: info.engines,
    };
  };
}
