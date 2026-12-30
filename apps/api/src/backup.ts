import { mkdir, readFile, writeFile } from "node:fs/promises";
import type { Objects, Store } from "./storage";
import type { Workspace } from "./documents";
import { close, digest } from "./queue";

/** Objects that projects and their history refer to. */
export function keys(data: Workspace) {
  const keys = new Set<string>();
  for (const p of data.projects) {
    for (const f of [...p.files, ...p.versions.flatMap((v) => v.files)])
      if (f.object) keys.add(f.object);
    for (const j of p.jobs) if (j.artifact) keys.add(j.artifact);
  }
  for (const key of keys)
    if (!/^[0-9a-f]{64}$/.test(key)) throw Error("Invalid object key");
  return keys;
}

export async function backup(db: Store, objects: Objects, folder: string) {
  const data = structuredClone(db.read());
  data.sessions = [];
  delete data.writer;
  delete data.devices;
  delete data.codes;
  delete data.revoked;
  // A restored copy is another workspace.
  delete data.id;
  for (const p of data.projects) {
    p.invitations = [];
    delete p.joined;
    p.workers = [];
    for (const j of p.jobs) {
      if (j.status === "running" || j.status === "queued") {
        j.status = "cancelled";
        j.log = "Cancelled during backup";
      }
      j.inputs = [];
      close(j);
      delete j.accepted;
      delete j.refunds;
    }
  }
  await mkdir(folder, { mode: 0o700 });
  for (const key of keys(data)) {
    const bytes = await objects.get(key);
    if (digest(bytes) !== key) throw Error("Corrupt object " + key);
    await writeFile(folder + "/" + key, bytes, { mode: 0o600, flag: "wx" });
  }
  await writeFile(
    folder + "/workspace.json",
    JSON.stringify({ version: 1, data }),
    { mode: 0o600, flag: "wx" },
  );
}
export async function restore(db: Store, objects: Objects, folder: string) {
  const { version, data } = JSON.parse(
    await readFile(folder + "/workspace.json", "utf8"),
  ) as { version: number; data: Workspace };
  if (
    version !== 1 ||
    data.sessions.length ||
    data.devices?.length ||
    data.codes?.length ||
    data.projects.some((p) => p.workers.length || p.invitations.length)
  )
    throw Error("Unsupported archive");
  function empty(s: Workspace) {
    if (s.projects.length || s.people.length || s.sessions.length)
      throw Error("Restore requires an empty workspace");
  }
  empty(db.read());
  for (const key of keys(data)) {
    const bytes = await readFile(folder + "/" + key);
    if (digest(bytes) !== key) throw Error("Corrupt object " + key);
    if ((await objects.put(bytes)) !== key)
      throw Error("Storage rejected object");
  }
  await db.write((s) => {
    empty(s);
    s.people = data.people;
    s.projects = data.projects;
  });
}
