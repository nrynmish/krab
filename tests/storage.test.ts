import { it, expect } from "vitest";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { backup, restore } from "../apps/api/src/backup";
import { store, sqlite, postgresStore, local } from "../apps/api/src/storage";
import { login } from "../apps/api/src/identity";
import { createProject, change } from "../apps/api/src/documents";

it("round-trips historical assets, rejects corruption, excludes credentials and protects an existing workspace", async () => {
  const root = mkdtempSync(tmpdir() + "/krab-"),
    folder = root + "/archive";
  const src = await store(sqlite()),
    dest = await store(sqlite()),
    a = local(root + "/a"),
    b = local(root + "/b");
  try {
    const bytes = Buffer.from("image"),
      object = await a.put(bytes);
    await src.write((s) => {
      const me = login(s, "sub", "author", true);
      const p = createProject(me.id, "Backup");
      s.projects.push(p);
      change(
        s,
        me.id,
        p.id,
        { op: "create", kind: "asset", path: "photo.jpg" },
        object,
      );
      change(s, me.id, p.id, { op: "snapshot", name: "Version" });
      change(s, me.id, p.id, { op: "remove", id: p.files.at(-1)!.id });
      change(s, me.id, p.id, { op: "pair", name: "desktop" });
      change(s, me.id, p.id, { op: "invite", role: "Viewer" });
    });
    await backup(src, a, folder);
    writeFileSync(folder + "/" + object, "invalid");
    await expect(restore(dest, b, folder)).rejects.toThrow("Corrupt");
    writeFileSync(folder + "/" + object, bytes);
    await restore(dest, b, folder);
    expect(await b.get(object)).toEqual(bytes);
    expect(dest.read().sessions).toHaveLength(0);
    expect(dest.read().projects[0]).toMatchObject({
      name: "Backup",
      workers: [],
      invitations: [],
    });
    await expect(restore(dest, b, folder)).rejects.toThrow("empty workspace");
  } finally {
    await src.close();
    await dest.close();
    rmSync(root, { recursive: true, force: true });
  }
});
it("refuses stale writes from another coordinator", async () => {
  const db = sqlite(),
    a = await store(db),
    b = await store(db);
  await a.write((s) => login(s, "a", "author", true));
  await expect(b.write((s) => login(s, "b", "peer", true))).rejects.toThrow(
    "generation changed",
  );
  expect((await db.load()).data.people[0].subject).toBe("a");
  await db.close();
});
it.runIf(process.env.KRAB_TEST_DATABASE_URL)(
  "persists a project through the PostgreSQL adapter",
  async () => {
    const url = process.env.KRAB_TEST_DATABASE_URL!;
    const db = await store(postgresStore(url));
    const name = crypto.randomUUID();
    await db.write((s) => {
      const u = login(s, name, "Postgres", true);
      s.projects.push(createProject(u.id, name));
    });
    await db.close();
    const second = await store(postgresStore(url));
    try {
      expect(second.read().projects.at(-1)?.name).toBe(name);
    } finally {
      await second.close();
    }
  },
);
