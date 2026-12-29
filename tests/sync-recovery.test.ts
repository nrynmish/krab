import { EventEmitter } from "node:events";
import type { WebSocket } from "ws";
import { expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createProject, readDoc } from "../apps/api/src/documents";
import { login } from "../apps/api/src/identity";
import { sqlite, store } from "../apps/api/src/storage";
import { hub } from "../apps/api/src/sync";

class Channel extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  messages: { type: string; seq?: number; data?: string; user?: string }[] = [];
  code?: number;
  send(json: string) {
    this.messages.push(JSON.parse(json));
  }
  submit(data: string, seq: number) {
    this.emit("message", JSON.stringify({ type: "edit", seq, data }));
  }
  close(code: number) {
    this.code = code;
    this.readyState = 3;
    this.emit("close");
  }
}

async function setup() {
  const backend = sqlite();
  const db = await store(backend);
  const { owner, viewer, project, file } = await db.write((s) => {
    const owner = login(s, "owner", "Owner", true);
    const viewer = login(s, "viewer", "Viewer", true);
    const project = createProject(owner.id, "Draft", "blank");
    project.members.push({ id: viewer.id, role: "Viewer" });
    s.projects.push(project);
    return { owner, viewer, project, file: project.files[0] };
  });
  const report = vi.fn();
  const room = hub(db, report);
  function join(key = owner.key) {
    const c = new Channel();
    room.join(c as unknown as WebSocket, project.id, file.id, key);
    return c;
  }
  const client = readDoc(file);
  const edits: string[] = [];
  client.on("update", (b: Uint8Array) =>
    edits.push(Buffer.from(b).toString("base64")),
  );
  client.getText("source").insert(0, "A");
  client.getText("source").insert(1, "B");
  const current = () => db.read().projects[0];
  return { backend, db, room, join, owner, viewer, current, edits, report };
}

it("does not ack or broadcast a failed save or dependent frames queued behind it, then commits replay exactly once", async () => {
  const { backend, db, join, owner, viewer, current, edits, report } =
    await setup();
  try {
    const a = join(),
      b = join(viewer.key);
    expect(a.messages[0]).toMatchObject({ type: "init", user: owner.id });
    const original = structuredClone(current());
    vi.spyOn(backend, "save").mockRejectedValueOnce(
      Error("temporary storage outage"),
    );
    a.submit(edits[0], 1);
    a.submit(edits[1], 2);
    await db.write(() => {});
    expect(a.code).toBe(1013);
    // One failed save is one report, not one per dependent frame.
    expect(report).toHaveBeenCalledTimes(1);
    expect(b.code).toBeUndefined();
    expect(a.messages.some((m) => m.type === "ack")).toBe(false);
    expect(b.messages.some((m) => m.type === "edit")).toBe(false);
    expect(current()).toEqual(original);

    for (let reconnect = 0; reconnect < 2; reconnect++) {
      const c = join();
      c.submit(edits[0], 1);
      c.submit(edits[1], 2);
      await db.write(() => {});
      expect(
        c.messages.filter((m) => m.type === "ack").map((m) => m.seq),
      ).toEqual([1, 2]);
      expect(current().revision).toBe(original.revision + 2);
      expect(current().files[0].text).toBe("AB" + original.files[0].text);
      c.close(1006); // repeat the same updates as if both acknowledgements were lost
    }
    const durable = (await backend.load()).data.projects[0].files[0];
    expect(readDoc(durable).getText("source").toString()).toBe(
      current().files[0].text,
    );
  } finally {
    await db.close();
  }
});

it("reconnects every editor when a save turns out to have been committed, and keeps one copy of the edit", async () => {
  const { backend, db, join, viewer, current, edits } = await setup();
  try {
    const a = join(),
      b = join(viewer.key);
    const original = current().files[0].text;
    const { save } = backend;
    vi.spyOn(backend, "save").mockImplementationOnce(async (...args) => {
      await save(...args);
      throw Error("Connection lost");
    });
    a.submit(edits[0], 1);
    await db.write(() => {});
    // The author was told to try again. The reader never got the edit.
    expect(a.code).toBe(1013);
    expect(b.messages.some((m) => m.type === "edit")).toBe(false);
    expect(b.code).toBe(1012);
    const { revision } = current();
    const again = join();
    again.submit(edits[0], 1);
    again.submit(edits[1], 2);
    await db.write(() => {});
    expect(
      again.messages.filter((m) => m.type === "ack").map((m) => m.seq),
    ).toEqual([1, 2]);
    expect(current().revision).toBe(revision + 1);
    expect(current().files[0].text).toBe("AB" + original);
  } finally {
    await db.close();
  }
});

it("refuses text that the database cannot store without losing the document", async () => {
  const { db, join, current } = await setup();
  try {
    const client = readDoc(current().files[0]);
    let update = "";
    client.on(
      "update",
      (b: Uint8Array) => (update = Buffer.from(b).toString("base64")),
    );
    client.getText("source").insert(0, "a\0b");
    const before = structuredClone(current());
    const a = join();
    a.submit(update, 1);
    await db.write(() => {});
    expect(a.code).toBe(4003);
    expect(current()).toEqual(before);
  } finally {
    await db.close();
  }
});

it("keeps invalid frames, viewer edits and revoked membership terminal, distinguishing replaced files only for authorized users", async () => {
  const { db, join, viewer, room, edits, current, report } = await setup();
  try {
    const invalid = join();
    invalid.emit("message", JSON.stringify({ type: "edit", seq: 1 }));
    expect(invalid.code).toBe(4003);
    const readOnly = join(viewer.key);
    readOnly.submit(edits[0], 1);
    await db.write(() => {});
    expect(readOnly.code).toBe(4003);
    expect(readOnly.messages.some((m) => m.type === "ack")).toBe(false);
    expect(current().revision).toBe(1);
    const member = join(viewer.key),
      owner = join();
    await db.write((s) => {
      s.projects[0].members.pop();
      s.projects[0].files[0].id = "restored";
    });
    room.refresh();
    expect(member.code).toBe(4003);
    expect(owner.code).toBe(4004);
    expect(report).not.toHaveBeenCalled();
  } finally {
    await db.close();
  }
});
