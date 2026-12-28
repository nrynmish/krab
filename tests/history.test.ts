import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import * as Y from "yjs";
import {
  append,
  change,
  createProject,
  readDoc,
  type RecordProject,
  type Workspace,
} from "../apps/api/src/documents";
import { sqlite, store } from "../apps/api/src/storage";

function edit(p: RecordProject, path: string, prefix: string) {
  const file = p.files.find((f) => f.path === path)!;
  const doc = readDoc(file);
  const before = Y.encodeStateVector(doc);
  doc.getText("source").insert(0, prefix);
  const update = Buffer.from(Y.encodeStateAsUpdate(doc, before));
  expect(append(p, file, update.toString("base64"))).toBe(true);
}

function restore(s: Workspace, id: string) {
  const p = s.projects[0];
  change(s, "owner", p.id, { op: "restore", id, revision: p.revision });
}

function checkSources(files: RecordProject["files"]) {
  for (const f of files) {
    if (f.kind === "source")
      expect(readDoc(f).getText("source").toString()).toBe(f.text);
  }
}

it("keeps named and recovery versions immutable through repeated restores, compaction and SQLite reopening", async () => {
  const dir = mkdtempSync(tmpdir() + "/krab-history-");
  const path = dir + "/db";
  let db = await store(sqlite(path));
  const current = () => db.read().projects[0];
  try {
    await db.write((s) => {
      const p = createProject("owner", "Paper");
      s.projects.push(p);
      change(
        s,
        "owner",
        p.id,
        { op: "create", kind: "asset", path: "figures/graph.png" },
        "a".repeat(64),
      );
      edit(p, "main.tex", "% Original\n");
      change(s, "owner", p.id, { op: "snapshot", name: "Original" });
      edit(p, "main.tex", "% Later\n");
      edit(p, "references.bib", "% Extra reference\n");
    });
    const original = structuredClone(current().versions[0]);
    const later = structuredClone(current().files);
    await db.write((s) => restore(s, original.id));
    const recovery = structuredClone(current().versions[0]);
    expect(recovery).toMatchObject({ name: "Before restore", files: later });
    const restoredIds = current().files.map((f) => f.id);
    for (const f of original.files) expect(restoredIds).not.toContain(f.id);
    expect(current().files.at(-1)?.object).toBe("a".repeat(64));

    // The restored file already has one update. Compact twice.
    for (const count of [31, 32]) {
      await db.write((s) => {
        for (let i = 0; i < count; i++) edit(s.projects[0], "main.tex", "x");
      });
      expect(current().files[0].updates).toHaveLength(0);
      checkSources(current().files);
    }
    await db.write((s) => edit(s.projects[0], "references.bib", "% New\n"));
    expect(current().files[0].text).toBe(
      "x".repeat(63) + original.files[0].text,
    );
    checkSources(current().files);
    const compacted = structuredClone(current().files);
    await db.close();
    db = await store(sqlite(path));
    expect(current().files).toEqual(compacted);
    checkSources(current().files);
    for (const v of current().versions) checkSources(v.files);
    expect(current().versions).toEqual([recovery, original]);

    await db.write((s) => restore(s, original.id));
    expect(current().versions[0].files).toEqual(compacted);
    for (const [i, file] of current().files.entries()) {
      expect(file.id).not.toBe(restoredIds[i]);
      expect(file.text).toBe(original.files[i].text);
    }
    checkSources(current().files);
    await db.write((s) => edit(s.projects[0], "main.tex", "second edit"));
    await db.write((s) => restore(s, recovery.id));
    expect(current().files.map((f) => f.text)).toEqual(
      later.map((f) => f.text),
    );
    checkSources(current().files);
    const versions = structuredClone(current().versions);
    await db.write((s) => edit(s.projects[0], "main.tex", "third edit"));
    expect(current().versions).toEqual(versions);
    expect(current().versions.slice(-2)).toEqual([recovery, original]);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("restores a base-only source without adding an update log to its saved version", () => {
  const p = createProject("owner", "Paper", "blank");
  const s: Workspace = { people: [], sessions: [], projects: [p] };
  change(s, "owner", p.id, { op: "snapshot", name: "Original" });
  const version = p.versions[0];
  delete version.files[0].updates;
  const saved = structuredClone(version);
  restore(s, version.id);
  edit(p, "main.tex", "% New\n");
  checkSources(p.files);
  expect(p.versions[1]).toEqual(saved);
  expect(p.versions[1].files[0]).not.toHaveProperty("updates");
});

it("refuses a legacy snapshot with updates from a later revision without changing the project", () => {
  const p = createProject("owner", "Paper");
  const s: Workspace = { people: [], sessions: [], projects: [p] };
  change(s, "owner", p.id, { op: "snapshot", name: "Original" });
  edit(p, "main.tex", "later edit");
  const version = p.versions[0];
  version.files[0].updates = structuredClone(p.files[0].updates);
  const before = structuredClone(p);
  expect(() => restore(s, version.id)).toThrow(
    expect.objectContaining({
      statusCode: 409,
      message: expect.stringMatching(/inconsistent.*main\.tex/i),
    }),
  );
  expect(p).toEqual(before);
});

it("keeps the workspace intact when a historical Yjs checkpoint is unreadable", () => {
  const p = createProject("owner", "Paper", "blank");
  const s: Workspace = { people: [], sessions: [], projects: [p] };
  change(s, "owner", p.id, { op: "snapshot", name: "Original" });
  const version = p.versions[0];
  version.files[0].base = version.files[0].base!.slice(0, 4);
  const before = structuredClone(p);
  expect(() => restore(s, version.id)).toThrow(
    expect.objectContaining({ statusCode: 409 }),
  );
  expect(p).toEqual(before);
});
