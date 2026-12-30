import { randomUUID } from "node:crypto";
import type {
  FastifyInstance,
  FastifyRequest,
  FastifyServerOptions,
} from "fastify";
import { requireThat } from "../../../packages/core/src/model";
import {
  entry,
  createProject,
  reserve,
  token,
  type Workspace,
} from "./documents";
import { digest } from "./queue";
import { classify, type Category } from "./signin";
import type { Store } from "./storage";
import type { Upkeep } from "./upkeep";
export type Config = {
  origin: string;
  demo?: boolean;
  founders?: string[];
  secret?: string;
  providers?: string[];
  models?: string[];
  logger?: FastifyServerOptions["logger"];
  /** Usage of R2. Absent when files are on the local disk. */
  upkeep?: Upkeep;
};
const invitation = /^[\w-]{43}$/;
export function principal(s: Workspace, cookie?: string) {
  const session = s.sessions.find(
    (t) => t.key === digest(cookie || "") && t.expires > Date.now(),
  );
  const me = s.people.find((u) => u.id === session?.id);
  requireThat(me, 401, "Sign in required");
  return { id: me.id, name: me.name };
}
// How long an answer from the database is good enough for keys that are unknown.
const LOOK_MS = 5000;
/**
 * Memory is behind while another coordinator is saving, as during a deployment,
 * and may not know a key that was created there. All unknown keys share one look
 * at the database, so strangers cannot keep it busy.
 */
export function lookup(app: FastifyInstance, store: Store, what: string) {
  let looked = 0,
    look: Promise<void> | undefined;
  return () => {
    const age = Date.now() - looked;
    // The clock may have been set back.
    if (!look || age >= LOOK_MS || age < 0) {
      looked = Date.now();
      look = store.verify().catch((err) => {
        app.log.warn({ err }, "Unable to look up " + what);
        // Not knowing is not a refusal.
        throw Object.assign(Error("Service unavailable"), { statusCode: 503 });
      });
    }
    return look;
  };
}
/** Refuse who is not signed in, before reading what they send. */
export function caller(app: FastifyInstance, store: Store) {
  const refresh = lookup(app, store, "a session");
  return async ({ cookies }: Pick<FastifyRequest, "cookies">) => {
    try {
      principal(store.read(), cookies.krab);
    } catch (error) {
      if (!cookies.krab) throw error;
      await refresh();
      principal(store.read(), cookies.krab);
    }
  };
}
/** An invitation lets someone create an account. Joining is up to them. */
export function login(
  s: Workspace,
  subject: string,
  name: string,
  allowed: boolean,
  invite?: string,
) {
  let person = s.people.find((u) => u.subject === subject);
  const fresh = !person;
  if (!person) {
    requireThat(allowed || invite, 403, "An invitation is required");
    person = { id: randomUUID(), name: name.slice(0, 80), subject };
    if (!allowed) reserve(s, person.id, invite!);
    s.people.push(person);
  }
  const { id } = person;
  const key = token();
  s.sessions = s.sessions.filter((t) => t.expires > Date.now());
  s.sessions.push({ id, key: digest(key), expires: Date.now() + 7 * 86400000 });
  return { key, id, fresh };
}
/** Say why someone could not sign in, without saying who. */
function report(
  req: FastifyRequest,
  category: Category,
  provider?: string,
  code?: string,
  err?: unknown,
) {
  const details = { category, provider, code };
  if (category === "cancelled") req.log.info(details, "Sign-in cancelled");
  else if (category === "rejected") req.log.warn(details, "Sign-in rejected");
  else if (category === "callback")
    req.log.warn(details, "Authentication error");
  // Only these need an operator, who then needs the error as well.
  else req.log.error({ ...details, err }, "Authentication error");
}
export function identity(app: FastifyInstance, store: Store, config: Config) {
  const secure = config.origin.startsWith("https:");
  const options = {
    secure,
    httpOnly: true,
    path: "/",
    sameSite: "lax" as const,
    maxAge: 604800,
  };
  app.post("/api/logout", async (req, res) => {
    await store.write((s) => {
      s.sessions = s.sessions.filter(
        (t) => t.key !== digest(req.cookies.krab || ""),
      );
    });
    for (const key of Object.keys(req.cookies))
      if (key === "krab" || key.includes("authjs.session-token"))
        res.clearCookie(key, { path: "/", secure });
    return { ok: true };
  });
  if (config.demo) {
    requireThat(
      process.env.NODE_ENV !== "production" &&
        ["localhost", "127.0.0.1"].includes(new URL(config.origin).hostname),
    );
    app.post("/api/demo", async (req, res) => {
      const { key } = await store.write((s) => {
        const result = login(s, "demo", "Alex Morgan", true);
        if (result.fresh) {
          const names = [
            "Coupled Oscillator Networks",
            "A Survey of Graph Neural Networks",
            "Quantum Error Correction",
            "Topology and Geometry",
            "Statistical Learning Theory",
            "Research Notes",
          ];
          names.forEach((name, i) => {
            const p = createProject(
              result.id,
              name,
              i === 5 ? "blank" : "article",
            );
            p.updated -= [3, 42, 180, 1440, 4320, 10080][i] * 60000;
            if (i > 0 && i < 5) {
              const subjects = [
                "",
                "graph representations",
                "quantum codes",
                "geometric structures",
                "statistical estimators",
              ];
              const text = p.files[0]
                .text!.replace(
                  "local interactions shape collective behaviour",
                  subjects[i] + " provide insight",
                )
                .replace(
                  /The dynamics.*oscillators\./,
                  "In this paper we develop a general framework for " +
                    subjects[i] +
                    ". We discuss the key constructions, assumptions and open questions.",
                )
                .replace(
                  /For each node[^]*?\\end\{equation\}/,
                  String.raw`The underlying structure can be described by a family of maps between spaces.`,
                );
              p.files[0] = entry("main.tex", text);
            }
            if (i < 5)
              p.files[0] = entry(
                "main.tex",
                p.files[0].text + "\n% diagram " + i + "\n",
              );
            s.projects.push(p);
          });
        }
        return result;
      });
      res.setCookie("krab", key, options);
      return { ok: true };
    });
  }
  if (!config.providers?.length) return;
  const auth = async (req: FastifyRequest, path = req.url) => {
    const mod = await import("@auth/core");
    const providers = [];
    if (config.providers?.includes("google"))
      providers.push(
        (await import("@auth/core/providers/google")).default({
          clientId: process.env.AUTH_GOOGLE_ID!,
          clientSecret: process.env.AUTH_GOOGLE_SECRET!,
        }),
      );
    if (config.providers?.includes("github"))
      providers.push(
        (await import("@auth/core/providers/github")).default({
          clientId: process.env.AUTH_GITHUB_ID!,
          clientSecret: process.env.AUTH_GITHUB_SECRET!,
        }),
      );
    const url = new URL(config.origin + path);
    const headers = new Headers({
      cookie: req.headers.cookie ?? "",
      host: url.host,
      "content-type": req.headers["content-type"] ?? "application/json",
    });
    return mod.Auth(
      new Request(url, {
        method: req.method,
        headers,
        body: req.method === "POST" ? String(req.body) : undefined,
      }),
      {
        providers,
        trustHost: true,
        basePath: "/api/auth",
        secret: config.secret,
        // The default logger prints provider responses to the console.
        logger: {
          error: (err) => {
            const { category, code } = classify(
              err,
              (req.query as { error?: unknown }).error,
            );
            const provider = config.providers?.find((name) =>
              url.pathname.endsWith("/" + name),
            );
            report(req, category, provider, code, err);
          },
          warn: (code) => req.log.warn({ code }, "Authentication warning"),
        },
        callbacks: {
          async jwt({ token, account }) {
            if (account)
              token.subject =
                account.provider + ":" + account.providerAccountId;
            return token;
          },
          async session({ session, token }) {
            return { ...session, subject: token.subject };
          },
        },
      },
    );
  };
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_req, body, done) => done(null, body),
  );
  app.route({
    method: ["GET", "POST"],
    url: "/api/auth/*",
    handler: async (req, res) => {
      const result = await auth(req);
      res.status(result.status);
      for (const [k, v] of result.headers)
        if (!["set-cookie", "content-length"].includes(k)) res.header(k, v);
      res.header("set-cookie", result.headers.getSetCookie());
      return res.send(Buffer.from(await result.arrayBuffer()));
    },
  });
  app.get("/api/finish", async (req, res) => {
    const result = await auth(req, "/api/auth/session");
    const session = (await result.json()) as {
      subject?: string;
      user?: { name?: string };
    } | null;
    if (!session?.subject) report(req, "callback", undefined, "no_session");
    requireThat(session?.subject, 401, "Authentication failed");
    const { invite } = req.cookies;
    const { key } = await store
      .write((s) =>
        login(
          s,
          session.subject!,
          session.user?.name || "Researcher",
          config.founders?.includes(session.subject!) ?? false,
          invite,
        ),
      )
      .catch((error) => {
        const code = { 403: "invitation_required", 410: "invitation_invalid" }[
          error.statusCode as number
        ];
        const [provider] = session.subject!.split(":");
        if (code) report(req, "rejected", provider, code);
        throw error;
      });
    res.clearCookie("invite", { path: "/" });
    res.setCookie("krab", key, options);
    // The page asks whether to join. No server sees or logs a fragment.
    return res.redirect(
      invite && invitation.test(invite) ? "/#invite=" + invite : "/",
    );
  });
  app.post("/api/begin", async (req, res) => {
    const invite = (req.body as { invite?: string })?.invite;
    if (invite && invitation.test(invite))
      res.setCookie("invite", invite, { ...options, maxAge: 600 });
    else res.clearCookie("invite", { path: "/" });
    return { ok: true };
  });
}
