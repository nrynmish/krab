import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { z } from "zod";
import {
  action,
  title,
  requireThat,
  can,
} from "../../../packages/core/src/model";
import { identity, principal, type Config } from "./identity";
import {
  createProject,
  access,
  accept,
  card,
  details,
  change,
} from "./documents";
import { setupSockets } from "./sync";
import { workerAPI } from "./workers";
import { aiAPI, type Completion } from "./ai";
import type { Store, Objects } from "./storage";
import { digest, expire } from "./queue";

export async function api(
  store: Store,
  objects: Objects,
  config: Config,
  complete?: Completion,
) {
  const app = Fastify({ bodyLimit: 21000000 });
  await app.register(cookie);
  app.setErrorHandler((error, req, res) => {
    const err = error as Error & { statusCode?: number };
    const status = err instanceof z.ZodError ? 400 : (err.statusCode ?? 500);
    if (status === 500) req.log.error(err);
    res.status(status).send({
      error:
        status === 500
          ? "Service unavailable"
          : err instanceof z.ZodError
            ? "Check your input"
            : err.message,
    });
  });
  app.addHook("onRequest", async (req, res) => {
    res
      .header("X-Content-Type-Options", "nosniff")
      .header("Referrer-Policy", "no-referrer")
      .header("X-Frame-Options", "SAMEORIGIN");
    if (req.url.startsWith("/api/"))
      res.header("Cache-Control", "private, no-store");
    if (req.method === "POST" && req.url !== "/api/worker")
      requireThat(req.headers.origin === config.origin, 403, "Invalid origin");
  });
  identity(app, store, config);
  const workerStatus = workerAPI(app, store, objects);
  aiAPI(app, store, config.models ?? [], complete);
  const room = setupSockets(app, store, config.origin);
  app.get("/api/session", async (req) => {
    const s = store.read();
    const options = {
      providers: config.providers ?? [],
      demo: !!config.demo,
      models: config.models ?? [],
    };
    try {
      const me = principal(s, req.cookies.krab);
      return {
        ...options,
        me,
        projects: s.projects
          .filter((p) => p.members.some((m) => m.id === me.id))
          .map((p) => card(s, p))
          .sort((a, b) => b.updated - a.updated),
      };
    } catch {
      return options;
    }
  });
  app.post("/api/profile", async (req) =>
    store.write((s) => {
      const me = principal(s, req.cookies.krab);
      s.people.find((u) => u.id === me.id)!.name = z
        .object({ name: title })
        .parse(req.body).name;
      return { ok: true };
    }),
  );
  app.post("/api/projects", async (req) =>
    store.write((s) => {
      const me = principal(s, req.cookies.krab);
      const { name, template } = z
        .object({ name: title, template: z.enum(["blank", "article"]) })
        .parse(req.body);
      const p = createProject(me.id, name, template);
      s.projects.push(p);
      return { id: p.id };
    }),
  );
  app.post("/api/accept", async (req) =>
    store.write((s) => ({
      id: accept(
        s,
        principal(s, req.cookies.krab).id,
        z.object({ key: z.string() }).parse(req.body).key,
      ),
    })),
  );
  app.get<{ Params: { id: string } }>("/api/projects/:id", async (req) => {
    const s = store.read(),
      me = principal(s, req.cookies.krab);
    const project = details(s, me.id, req.params.id);
    project.workers = project.workers.map((w) => ({
      ...w,
      ...workerStatus(
        w.id,
        project.builds.some((b) => b.worker === w.id && b.status === "running"),
      ),
    }));
    const stamp = digest(
      JSON.stringify({
        ...project,
        files: undefined,
        excerpt: undefined,
        builds: project.builds.map((b) => [b.id, b.status, b.worker]),
      }),
    );
    if ((req.query as { since?: string }).since === stamp)
      return { unchanged: true };
    return { ...project, stamp };
  });
  app.post<{ Params: { id: string } }>("/api/projects/:id", async (req) => {
    const a = action.parse(req.body),
      id = req.params.id;
    let object: string | undefined;
    const s = store.read(),
      me = principal(s, req.cookies.krab);
    requireThat(can(access(s, me.id, id).role, a.op), 403);
    if (a.op === "create" && a.kind === "asset") {
      requireThat(a.data);
      object = await objects.put(Buffer.from(a.data, "base64"));
    }
    const key = await store.write((s) =>
      change(s, principal(s, req.cookies.krab).id, id, a, object),
    );
    room.refresh();
    return { key };
  });
  app.get<{ Params: { id: string; type: string; item: string } }>(
    "/api/download/:id/:type/:item",
    async (req, res) => {
      const { id, type, item } = req.params,
        s = store.read();
      const { p } = access(s, principal(s, req.cookies.krab).id, id);
      const key =
        type === "pdf"
          ? p.jobs.find((j) => j.id === item)?.artifact
          : p.files.find((f) => f.id === item)?.object;
      requireThat(key, 404);
      res.header(
        "Content-Disposition",
        type === "pdf" ? 'inline; filename="main.pdf"' : "attachment",
      );
      return res
        .type(type === "pdf" ? "application/pdf" : "application/octet-stream")
        .send(await objects.get(key));
    },
  );
  app.get<{ Params: { id: string } }>("/api/export/:id", async (req, res) => {
    const s = store.read(),
      { p } = access(s, principal(s, req.cookies.krab).id, req.params.id);
    res.header(
      "Content-Disposition",
      'attachment; filename="krab-project.json"',
    );
    return {
      name: p.name,
      revision: p.revision,
      files: await Promise.all(
        p.files.map(async (f) => ({
          path: f.path,
          kind: f.kind,
          text: f.text,
          data: f.object
            ? (await objects.get(f.object)).toString("base64")
            : undefined,
        })),
      ),
    };
  });
  const sweep = setInterval(() => {
    if (
      store
        .read()
        .projects.some((p) =>
          p.jobs.some((j) => j.status === "running" && j.until! <= Date.now()),
        )
    )
      void store
        .write((s) => {
          for (const p of s.projects) expire(p.jobs);
        })
        .catch((e) => app.log.error(e));
  }, 5000);
  sweep.unref();
  app.addHook("onClose", async () => {
    clearInterval(sweep);
    await store.close();
  });
  return app;
}
