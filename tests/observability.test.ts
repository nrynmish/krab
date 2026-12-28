import { afterEach, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { api } from "../apps/api/src/app";
import { createProject } from "../apps/api/src/documents";
import { healthAPI } from "../apps/api/src/health";
import { login } from "../apps/api/src/identity";
import { logging, safeError } from "../apps/api/src/logging";
import { sqlite, store, type Store } from "../apps/api/src/storage";

const origin = "http://127.0.0.1:3840";
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const fn of cleanup.splice(0)) await fn();
});

async function setup() {
  vi.stubEnv("AUTH_GITHUB_ID", "client");
  vi.stubEnv("AUTH_GITHUB_SECRET", "PROVIDER_SECRET");
  const backend = sqlite();
  const db = await store(backend);
  const { key, project } = await db.write((s) => {
    const { key, id } = login(s, "owner", "Owner", true);
    const project = createProject(id, "Paper");
    project.files.push({
      id: "asset",
      kind: "asset",
      path: "plot.png",
      object: "missing",
    });
    s.projects.push(project);
    return { key, project };
  });
  const lines: string[] = [];
  const objects = {
    put: vi.fn(async () => ""),
    get: vi.fn(async (): Promise<Buffer> => Buffer.from("")),
  };
  const app = await api(db, objects, {
    origin,
    providers: ["github"],
    secret: "s".repeat(40),
    logger: logging("info", { write: (line) => lines.push(line) }),
  });
  cleanup.push(() => app.close());
  const logs = () => lines.map((line) => JSON.parse(line));
  return { app, backend, db, key, lines, logs, objects, project };
}

it("logs unexpected failures with context but without credentials or documents", async () => {
  const { app, key, lines, logs, objects, project } = await setup();
  const cause = Object.assign(Error("connection reset"), {
    code: "ECONNRESET",
    detail: "DOCUMENT_TEXT",
  });
  objects.get.mockRejectedValue(
    new DrizzleQueryError(
      "UPDATE krab_workspace SET data=$1",
      ["DOCUMENT_TEXT\n    at DOCUMENT_TEXT"],
      cause,
    ),
  );
  const url = `/api/download/${project.id}/asset/asset`;
  const response = await app.inject({
    url: url + "?key=QUERY_SECRET",
    headers: { cookie: "krab=" + key, authorization: "Bearer BEARER_SECRET" },
  });
  expect(response.statusCode).toBe(500);
  expect(response.json()).toEqual({ error: "Service unavailable" });

  const [entry] = logs().filter((l) => l.level === 50);
  expect(entry).toMatchObject({
    msg: "Unhandled request error",
    reqId: expect.any(String),
    req: { method: "GET", url },
    err: {
      type: "DrizzleQueryError",
      message: "Database query failed",
      stack: expect.stringContaining("observability.test.ts"),
      cause: { message: "connection reset", code: "ECONNRESET" },
    },
  });
  const output = lines.join("");
  for (const secret of ["DOCUMENT_TEXT", "QUERY_SECRET", "BEARER_SECRET", key])
    expect(output).not.toContain(secret);
});

it("does not report expected client errors as failures", async () => {
  const { app, logs } = await setup();
  const response = await app.inject({ url: "/api/projects/unknown" });
  expect(response.statusCode).toBe(401);
  expect(logs().filter((l) => l.level >= 40)).toHaveLength(0);
});

it("keeps OAuth codes, state and form bodies out of the log", async () => {
  const { app, lines, logs } = await setup();
  await app.inject({
    url: "/api/auth/callback/github?code=OAUTH_CODE&state=OAUTH_STATE",
  });
  await app.inject({
    method: "POST",
    url: "/unknown?code=OAUTH_CODE",
    headers: { origin },
  });
  await app.inject({
    method: "POST",
    url: "/api/auth/signin/github",
    headers: { origin, "content-type": "application/x-www-form-urlencoded" },
    payload: "csrfToken=FORM_TOKEN",
  });
  const output = lines.join("");
  expect(output).toContain("/api/auth/callback/github");
  expect(logs().map((l) => l.msg)).toContain("Authentication error");
  for (const secret of [
    "OAUTH_CODE",
    "OAUTH_STATE",
    "FORM_TOKEN",
    "PROVIDER_SECRET",
  ])
    expect(output).not.toContain(secret);
});

it("keeps the reason for an Auth.js failure but not the provider data beside it", () => {
  const err = Error("token endpoint refused");
  const failure = safeError(
    new Error("callback", { cause: { err, access_token: "ACCESS_TOKEN" } }),
  );
  expect(failure.cause).toMatchObject({ message: "token endpoint refused" });
  expect(JSON.stringify(failure)).not.toContain("ACCESS_TOKEN");
});

it("still requires the exact origin and an Auth.js CSRF token to start sign-in", async () => {
  const { app } = await setup();
  const submit = (headers: Record<string, string>) =>
    app.inject({
      method: "POST",
      url: "/api/auth/signin/github",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...headers,
      },
      payload: "csrfToken=forged",
    });
  for (const headers of [
    {},
    { origin: "null" },
    { origin: "https://example.com" },
    { origin: origin + ".example.com" },
    { origin: "http://localhost:3840" },
  ] as Record<string, string>[])
    expect((await submit(headers)).statusCode).toBe(403);

  const forged = await submit({ origin });
  expect(forged.statusCode).toBe(302);
  expect(forged.headers.location).toBe(
    origin + "/api/auth/signin?error=MissingCSRF",
  );
  expect(forged.headers["referrer-policy"]).toBe("same-origin");
});

it("reports a database outage as not ready while the process stays live, then recovers", async () => {
  const { app, backend, logs } = await setup();
  const get = (url: string) => app.inject({ url });
  expect((await get("/api/health")).json()).toEqual({ status: "ok" });
  expect((await get("/api/ready")).json()).toEqual({
    status: "ready",
    database: "ok",
  });

  const outage = vi
    .spyOn(backend, "generation")
    .mockRejectedValue(Error("connection refused"));
  expect((await get("/api/health")).statusCode).toBe(200);
  const unavailable = await get("/api/ready");
  expect(unavailable.statusCode).toBe(503);
  expect(unavailable.json()).toEqual({
    status: "unavailable",
    database: "unavailable",
  });
  expect(logs().at(-1)).toMatchObject({
    level: 40,
    msg: "Not ready",
    err: { message: "connection refused" },
  });

  outage.mockRestore();
  expect((await get("/api/ready")).statusCode).toBe(200);
});

it("is not ready once another writer makes saving impossible", async () => {
  const { app, backend } = await setup();
  const { data, generation } = await backend.load();
  await backend.save(data, generation);
  expect((await app.inject({ url: "/api/ready" })).statusCode).toBe(503);
});

it("does not mistake a save in progress for a stale workspace", async () => {
  const { app, db } = await setup();
  const saves = [1, 2, 3].map(() => db.write(() => {}));
  const ready = app.inject({ url: "/api/ready" });
  saves.push(db.write(() => {}));
  expect((await ready).statusCode).toBe(200);
  await Promise.all(saves);
});

it("times out a stalled database check and shares it between callers", async () => {
  const app = Fastify();
  cleanup.push(() => app.close());
  const verify = vi.fn(() => new Promise<void>(() => {}));
  healthAPI(app, { verify } as unknown as Store, 20);
  for (let i = 0; i < 2; i++)
    expect((await app.inject({ url: "/api/ready" })).statusCode).toBe(503);
  expect(verify).toHaveBeenCalledTimes(1);
  expect((await app.inject({ url: "/api/health" })).statusCode).toBe(200);
});
