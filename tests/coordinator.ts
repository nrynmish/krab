// Coordinators, workers and databases for the protocol tests.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import postgres from "postgres";
import { onTestFinished } from "vitest";
import { api } from "../apps/api/src/app";
import { createProject, details } from "../apps/api/src/documents";
import { login } from "../apps/api/src/identity";
import { digest, enqueue, type Job } from "../apps/api/src/queue";
import {
  postgresStore,
  sqlite,
  store,
  type Backend,
  type Objects,
} from "../apps/api/src/storage";
import type { Action } from "../packages/core/src/model";

export const origin = "http://127.0.0.1:3840";
export const server = process.env.KRAB_TEST_DATABASE_URL;
export const pdf = Buffer.from("%PDF-1.4").toString("base64");
export const none = { job: null };
export const done = { job: null, finished: true };
/** As the desktop worker names its sessions. */
export const session = (n: number) => String(n).padStart(32, "0");
export const poll = (extra: object = {}) => ({
  op: "poll",
  freeMiB: 2048,
  versions: { pdflatex: "2026" },
  ...extra,
});

/** A database of its own, which several coordinators can open. */
export async function database(kind: "sqlite" | "postgres") {
  if (kind === "sqlite") {
    const dir = mkdtempSync(tmpdir() + "/krab-");
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    return { open: () => sqlite(dir + "/krab.db"), url: "" };
  }
  const name = "krab_" + crypto.randomUUID().replaceAll("-", "");
  const admin = postgres(server!, { max: 1 });
  await admin.unsafe("create database " + name);
  onTestFinished(async () => {
    await admin.unsafe(`drop database ${name} with (force)`);
    await admin.end();
  });
  const url = new URL(server!);
  url.pathname = "/" + name;
  return { open: () => postgresStore(url.href), url: url.href };
}

export function memory(): Objects & { stored: Map<string, Buffer> } {
  const stored = new Map<string, Buffer>();
  return {
    stored,
    async put(bytes) {
      stored.set(digest(bytes), bytes);
      return digest(bytes);
    },
    async get(key) {
      const bytes = stored.get(key);
      if (!bytes) throw Error("Missing object");
      return bytes;
    },
  };
}

/** The complete API on one connection to the database. */
export async function coordinator(
  backend: Backend,
  objects: Objects = memory(),
) {
  const state = await store(backend);
  const app = await api(state, objects, { origin });
  let closed = false;
  const stop = async () => {
    if (!closed) await app.close();
    closed = true;
  };
  onTestFinished(stop);
  const send = async (payload: object, key = "one") => {
    const response = await app.inject({
      url: "/api/worker",
      method: "POST",
      headers: { authorization: "Bearer " + key },
      payload,
    });
    return { code: response.statusCode, body: response.json() };
  };
  const project = (n = 0) => state.read().projects[n];
  const job = (n = 0): Job => project().jobs[n];
  const claim = async (key?: string, extra?: object) => {
    const { body } = await send(poll(extra), key);
    if (!body.job) throw Error("Nothing was assigned");
    const { id, lease } = body.job;
    return {
      beat: { op: "beat", id, lease },
      finish: { op: "finish", id, lease, log: "ok", pdf },
      pause: { op: "pause", id, lease, ...extra },
    };
  };
  const cookie = "krab=owner";
  const owner = async (action: Action, n = 0) => {
    const response = await app.inject({
      url: "/api/projects/" + project(n).id,
      method: "POST",
      headers: { origin, cookie },
      payload: action,
    });
    return { code: response.statusCode, body: response.json() };
  };
  /** What the browser gets. */
  const view = async (): Promise<ReturnType<typeof details>> => {
    const url = "/api/projects/" + project().id;
    return (await app.inject({ url, headers: { cookie } })).json();
  };
  const status = async (n = 0) => (await view()).workers[n].status;
  const ready = async () =>
    (await app.inject({ url: "/api/ready" })).statusCode;
  return {
    app,
    state,
    stop,
    send,
    project,
    job,
    claim,
    owner,
    view,
    status,
    ready,
  };
}
export type Coordinator = Awaited<ReturnType<typeof coordinator>>;

/** One project with the workers "one" and "two", and one with "other". */
export async function seed({ state }: Coordinator, jobs = 1) {
  await state.write((s) => {
    const me = login(s, "owner", "Owner", true);
    s.sessions[0].key = digest("owner");
    for (const [name, workers] of [
      ["Paper", ["one", "two"]],
      ["Other", ["other"]],
    ] as const) {
      const p = createProject(me.id, name, "blank");
      for (const key of workers)
        p.workers.push({
          id: crypto.randomUUID(),
          name: key,
          user: me.id,
          key: digest(key),
        });
      for (let n = 0; n < jobs; n++)
        p.jobs.push(
          enqueue(p.id, p.revision, "pdflatex", [
            { path: "main.tex", text: "" },
          ]),
        );
      s.projects.push(p);
    }
  });
}

/** Holds something until told to go on. */
export function gate() {
  let open = () => {},
    arrive = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  return {
    open,
    arrived,
    pass: () => {
      arrive();
      return opened;
    },
  };
}
