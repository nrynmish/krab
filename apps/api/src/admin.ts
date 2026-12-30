// What the founders may see and do beyond their own projects. Nothing here
// contains project names, paths, sources or logs.
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { requireThat } from "../../../packages/core/src/model";
import { notFound } from "./bodies";
import type { RecordProject, Workspace } from "./documents";
import { principal, type Config } from "./identity";
import type { Store } from "./storage";

const count = z.number().int().nonnegative().max(1e12);
const request = z.discriminatedUnion("op", [
  z.object({ op: z.literal("hold"), on: z.boolean() }),
  z.object({
    op: z.literal("correct"),
    classA: count.optional(),
    classB: count.optional(),
  }),
  z.object({ op: z.literal("reconcile") }),
  z.object({ op: z.literal("approve"), proposal: z.uuid() }),
  z.object({ op: z.literal("dismiss"), proposal: z.uuid() }),
  z.object({ op: z.literal("takeover") }),
]);
/** Read from the settings each time, so removing a founder takes effect. */
export function isAdmin(s: Workspace, id: string, { founders }: Config) {
  const person = s.people.find((u) => u.id === id);
  return !!person && !!founders?.includes(person.subject);
}
type Status = (
  p: RecordProject | undefined,
  worker: string,
) => { status: string; engines?: string[] };

export function adminAPI(
  app: FastifyInstance,
  store: Store,
  config: Config,
  status: Status,
) {
  // Others learn nothing, not even that this exists.
  function administrator(cookie?: string) {
    const s = store.read();
    let id: string | undefined;
    try {
      id = principal(s, cookie).id;
    } catch {
      // Not signed in.
    }
    notFound(!id || !isAdmin(s, id, config));
    return id!;
  }
  // Also before anything in the request could be answered differently.
  const hidden = {
    onRequest: async (req: FastifyRequest) =>
      void administrator(req.cookies.krab),
  };
  app.get("/api/admin", hidden, async (req) => {
    administrator(req.cookies.krab);
    const { month } = z
      .object({
        month: z
          .string()
          .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
          .optional(),
      })
      .parse(req.query);
    const s = store.read();
    const jobs = s.projects.flatMap((p) => p.jobs);
    const total = (status: string) =>
      jobs.filter((j) => j.status === status).length;
    return {
      people: Object.fromEntries(s.people.map((u) => [u.id, u.name])),
      storage: await storage(month),
      workers: [
        ...(s.devices ?? []).map((d) => ({
          id: d.id,
          name: d.name,
          person: d.user,
          ...status(undefined, d.id),
        })),
        ...s.projects.flatMap((p) =>
          p.workers.map((w) => ({
            id: w.id,
            name: w.name,
            person: w.user,
            project: p.id,
            ...status(p, w.id),
          })),
        ),
      ],
      builds: {
        queued: total("queued"),
        running: total("running"),
        ready: total("ready"),
        failed: total("failed"),
        cancelled: total("cancelled"),
        // Logs may quote the document, so they stay with its project.
        recent: jobs
          .filter((j) => j.status !== "ready" && j.status !== "cancelled")
          .sort((a, b) => b.created - a.created)
          .slice(0, 50)
          .map(
            ({
              id,
              project,
              engine,
              status,
              created,
              started,
              finished,
              worker,
              attempts,
              refunds,
            }) => ({
              id,
              project,
              engine,
              status,
              created,
              started,
              finished,
              worker,
              attempts,
              released: refunds?.map((r) => r.cause),
            }),
          ),
      },
    };
  });
  async function storage(month?: string) {
    if (!config.upkeep) return { metered: false as const };
    const { configured } = config.upkeep;
    try {
      const usage = await config.upkeep.report(month && month + "-01");
      const cleanup = await config.upkeep.cleanup();
      return { metered: true as const, configured, usage, cleanup };
    } catch {
      // The rest of the page is still useful.
      return { metered: true as const, configured, unavailable: true };
    }
  }
  app.post("/api/admin", hidden, async (req) => {
    const who = administrator(req.cookies.krab);
    const a = request.parse(req.body);
    const { upkeep } = config;
    requireThat(upkeep, 409, "Files are not stored in R2 here");
    if (a.op === "hold") await upkeep.hold(a.on, who);
    else if (a.op === "correct") await upkeep.correct(a, who);
    else if (a.op === "approve") await upkeep.approve(a.proposal, who);
    else if (a.op === "dismiss") await upkeep.dismiss(a.proposal, who);
    else if (a.op === "takeover") await upkeep.takeOver(who);
    else await upkeep.reconcile();
    return { ok: true };
  });
}
