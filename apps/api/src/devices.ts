// Computers that belong to a person instead of a project. A person pairs one
// with a short-lived code and it builds for every project they may edit.
import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireThat, type Device } from "../../../packages/core/src/model";
import { contributes, token, withdraw, type Workspace } from "./documents";
import { caller, principal } from "./identity";
import { digest, sanitize, type Job } from "./queue";
import { retire } from "./revocations";
import type { Store } from "./storage";

export const CODE_MS = 600_000;
const MAX_DEVICES = 20;

/** Jobs that a person's computers may see, in the order to build them. */
export const jobsOf = (s: Workspace, user: string): Job[] =>
  s.projects
    .filter((p) => contributes(p, user))
    .flatMap((p) => p.jobs)
    .sort((a, b) => a.created - b.created);

/** Replaces an earlier code of the same person. */
function invite(s: Workspace, user: string) {
  requireThat(
    (s.devices ?? []).filter((d) => d.user === user).length < MAX_DEVICES,
    409,
    "Remove a computer before you connect another",
  );
  // The app tells this from a permanent key by its prefix and its length.
  const code = "pair_" + randomBytes(16).toString("base64url");
  const expires = Date.now() + CODE_MS;
  s.codes = (s.codes ?? []).filter(
    (c) => c.expires > Date.now() && c.user !== user,
  );
  s.codes.push({ key: digest(code), user, expires });
  return { code, expires };
}
export const opens = (s: Workspace, code: string) =>
  s.codes?.find((c) => c.key === digest(code) && c.expires > Date.now());
/** Use up a code. Undefined if it is unknown, expired or used already. */
export function redeem(s: Workspace, code: string, name: string) {
  const open = opens(s, code);
  if (!open) return;
  s.codes = s.codes!.filter((c) => c !== open);
  const key = token();
  const device = {
    id: randomUUID(),
    user: open.user,
    key: digest(key),
    // Computers have all kinds of names, which must not prevent pairing.
    name: sanitize(name.trim().slice(0, 90)).trim() || "Computer",
    created: Date.now(),
  };
  (s.devices ??= []).push(device);
  return { key, device: { id: device.id, name: device.name } };
}
/** Take a computer off its account for good. It is told so if it asks again. */
export function remove(s: Workspace, id: string) {
  for (const p of s.projects) withdraw(p, id);
  const gone = s.devices?.filter((d) => d.id === id) ?? [];
  retire(
    s,
    gone.map((d) => d.key),
  );
  s.devices = s.devices?.filter((d) => d.id !== id);
}

type Status = (project: undefined, id: string) => Partial<Device>;
export function deviceAPI(app: FastifyInstance, store: Store, status: Status) {
  const small = { bodyLimit: 1000, onRequest: caller(app, store) };
  app.get("/api/devices", async (req): Promise<{ devices: Device[] }> => {
    const s = store.read(),
      me = principal(s, req.cookies.krab);
    return {
      devices: (s.devices ?? [])
        .filter((d) => d.user === me.id)
        .map(({ id, name, created }) => ({
          id,
          name,
          created,
          ...status(undefined, id),
        })),
    };
  });
  app.post("/api/devices", small, async (req) =>
    store.write((s) => invite(s, principal(s, req.cookies.krab).id)),
  );
  app.post("/api/devices/remove", small, async (req) =>
    store.write((s) => {
      const me = principal(s, req.cookies.krab);
      const { id } = z.object({ id: z.uuid() }).parse(req.body);
      requireThat(
        s.devices?.some((d) => d.id === id && d.user === me.id),
        404,
        "Computer not found",
      );
      remove(s, id);
      return { ok: true };
    }),
  );
}
