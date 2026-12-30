import { it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { EventEmitter } from "node:events";
import type { WebSocket } from "ws";
import * as Y from "yjs";
import { api } from "../apps/api/src/app";
import { store, sqlite, local } from "../apps/api/src/storage";
import { login } from "../apps/api/src/identity";
import { createProject, readDoc } from "../apps/api/src/documents";
import { hub } from "../apps/api/src/sync";
import type { Completion } from "../apps/api/src/ai";
const origin = "http://127.0.0.1:3840";
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});
async function setup(ai?: Completion) {
  const dir = mkdtempSync(tmpdir() + "/krab-");
  const db = await store(sqlite(dir + "/db"));
  const objects = local(dir);
  const app = await api(db, objects, { origin, models: ["test"] }, ai);
  cleanup.push(async () => {
    await app.close();
    rmSync(dir, { force: true, recursive: true });
  });
  const [owner, other] = await db.write((s) =>
    ["owner", "other"].map((n) => login(s, n, n, true)),
  );
  const p = await db.write((s) => {
    const p = createProject(owner.id, "Paper");
    s.projects.push(p);
    return p;
  });
  const path = "/api/projects/" + p.id;
  const call = (url: string, body?: object, key = owner.key, auth?: string) =>
    app.inject({
      url,
      method: body ? "POST" : "GET",
      payload: body,
      headers: {
        origin,
        cookie: "krab=" + key,
        ...(auth ? { authorization: "Bearer " + auth } : {}),
      },
    });
  const change = (body: object, key?: string) => call(path, body, key);
  return { db, dir, p, owner, other, path, call, change, app, objects };
}
it("requires invitations, filters private responses and enforces role changes", async () => {
  const { db, app, path, change, call, other } = await setup();
  await expect(
    db.write((s) => login(s, "unknown", "visitor", false)),
  ).rejects.toThrow();
  expect((await call(path, undefined, "")).statusCode).toBe(401);
  expect(
    (
      await app.inject({
        url: path,
        method: "POST",
        headers: { origin: "https://elsewhere" },
      })
    ).statusCode,
  ).toBe(403);
  expect((await call(path, undefined, other.key)).statusCode).toBe(404);
  const invite = async () =>
    (await change({ op: "invite", role: "Viewer" })).json().key;
  const accept = (key: string) => call("/api/accept", { key }, other.key);
  const first = await invite();
  await change({
    op: "revoke",
    id: (await call(path)).json().invitations[0].id,
  });
  expect((await accept(first)).statusCode).toBe(410);
  const second = await invite();
  expect((await accept(second)).statusCode).toBe(200);
  // Repeating it is harmless while the person is a member. See
  // invitation.test.ts.
  expect((await accept(second)).statusCode).toBe(200);
  expect(
    (await change({ op: "compile", engine: "xelatex" }, other.key)).statusCode,
  ).toBe(403);
  await change({ op: "member", id: other.id, role: "Editor" });
  expect(
    (
      await change(
        { op: "create", kind: "source", path: "chapter.tex" },
        other.key,
      )
    ).statusCode,
  ).toBe(200);
  expect((await change({ op: "delete" }, other.key)).statusCode).toBe(403);
  await change({ op: "member", id: other.id, role: "Remove" });
  expect((await call(path, undefined, other.key)).statusCode).toBe(404);
});
it("refuses oversize uploads at compile time, including projects saved before size tracking", async () => {
  const { change, db } = await setup();
  const current = () => db.read().projects[0];
  // Count every file, even if multiple paths point at the same storage object.
  const data = Buffer.alloc(5_600_001).toString("base64");
  for (let i = 0; i < 9; i++) {
    const response = await change({
      op: "create",
      kind: "asset",
      path: `image-${i}.png`,
      data,
      sizeBytes: 1, // Never trust a client-supplied size.
    });
    expect(response.statusCode).toBe(200);
  }
  const compile = () => change({ op: "compile", engine: "pdflatex" });
  async function expectRejected() {
    const response = await compile();
    expect(response.statusCode).toBe(413);
    expect(response.json().error).toMatch(/48 MiB.*compress/i);
    expect(current().jobs).toHaveLength(0);
  }
  await expectRejected();
  expect(current().files.at(-1)?.sizeBytes).toBe(5_600_001);
  await db.write((s) => {
    for (const file of s.projects[0].files) delete file.sizeBytes;
  });
  await expectRejected();
  await change({ op: "remove", id: current().files.at(-1)!.id });
  expect((await compile()).statusCode).toBe(200);
  expect(current().files.at(-1)?.sizeBytes).toBe(5_600_001);
  expect(current().jobs[0].status).toBe("queued");
}, 15000);
it("reports a missing legacy asset without leaking storage errors or creating a lease", async () => {
  const { change, db, objects } = await setup();
  await change({ op: "create", kind: "asset", path: "plot.png", data: "YWJj" });
  await db.write((s) => {
    delete s.projects[0].files.at(-1)!.sizeBytes;
  });
  objects.get = async () => {
    throw Error("internal storage details");
  };
  const result = await change({ op: "compile", engine: "xelatex" });
  expect(result.statusCode).toBe(503);
  expect(result.json().error).toMatch(/plot.png.*upload/i);
  expect(result.body).not.toContain("internal storage details");
  expect(db.read().projects[0].jobs).toHaveLength(0);
});
it("rechecks authorization when an editor loses access during legacy asset measurement", async () => {
  const { change, db, other, objects, call } = await setup();
  const key = (await change({ op: "invite", role: "Editor" })).json().key;
  expect((await call("/api/accept", { key }, other.key)).statusCode).toBe(200);
  await change({ op: "create", kind: "asset", path: "plot.png", data: "YWJj" });
  await db.write((s) => {
    delete s.projects[0].files.at(-1)!.sizeBytes;
  });
  const get = objects.get;
  let removed = false;
  objects.get = async (digest) => {
    const response = await change({
      op: "member",
      id: other.id,
      role: "Remove",
    });
    removed = response.statusCode === 200;
    return get(digest);
  };
  const result = await change({ op: "compile", engine: "xelatex" }, other.key);
  expect(removed).toBe(true);
  expect(result.statusCode).toBe(404);
  expect(db.read().projects[0].jobs).toHaveLength(0);
  expect(db.read().projects[0].files.at(-1)?.sizeBytes).toBeUndefined();
});
it("restores snapshots, prevents stale restores and exports binary data", async () => {
  const { change, call, path, p } = await setup();
  await change({ op: "snapshot", name: "initial" });
  await change({
    op: "create",
    path: "figures/a.png",
    kind: "asset",
    data: "YWJj",
  });
  const id = (await call(path)).json().versions[0].id;
  expect((await call("/api/export/" + p.id)).json().files.at(-1).data).toBe(
    "YWJj",
  );
  expect((await change({ op: "restore", id, revision: 1 })).statusCode).toBe(
    409,
  );
  expect((await change({ op: "restore", id, revision: 2 })).statusCode).toBe(
    200,
  );
  expect((await call(path)).json().files).toHaveLength(3);
});
it("reassigns when paused and rejects old leases, protects PDFs", async () => {
  const { change, call, path, p, other } = await setup();
  const pair = async () =>
    (await change({ op: "pair", name: "worker" })).json().key;
  const a = await pair(),
    b = await pair();
  const worker = (key: string, payload: object) =>
    call("/api/worker", payload, "", key);
  await change({ op: "compile", engine: "pdflatex" });
  const poll = { op: "poll", freeMiB: 2048, versions: { pdflatex: "2026" } };
  const job = (await worker(a, poll)).json().job;
  expect(job.files[0].path).toBe("main.tex");
  const running = (await call(path)).json();
  expect(running.workers[0]).toMatchObject({
    status: "Busy",
    engines: ["pdflatex"],
  });
  expect((await call(path + "?since=" + running.stamp)).json()).toEqual({
    unchanged: true,
  });
  expect(
    (await worker(a, { op: "beat", id: job.id, lease: job.lease })).statusCode,
  ).toBe(200);
  await worker(a, { op: "pause" });
  expect(
    (await call(path + "?since=" + running.stamp)).json().workers[0].status,
  ).toBe("Offline");
  const next = (await worker(b, poll)).json().job;
  const finish = { op: "finish", id: job.id, log: "ok", pdf: "JVBERi0xLjQ=" };
  expect((await worker(a, { ...finish, lease: job.lease })).statusCode).toBe(
    409,
  );
  expect((await worker(b, { ...finish, lease: next.lease })).statusCode).toBe(
    200,
  );
  expect((await call(path)).json().builds[0].status).toBe("ready");
  const url = "/api/download/" + p.id + "/pdf/" + job.id;
  expect((await call(url)).body).toBe("%PDF-1.4");
  expect((await call(url, undefined, other.key)).statusCode).toBe(404);
});
it("scopes AI context and streams without modifying the document", async () => {
  const { call, p, other } = await setup(async (model, system, ctx) => {
    expect(JSON.parse(ctx).selection).toBe("\\doc");
    return new Response("data: [DONE]\n\n");
  });
  const input = {
    project: p.id,
    file: p.files[0].id,
    revision: 1,
    prompt: "Explain",
    model: "test",
    from: 0,
    to: 4,
    logs: false,
    edit: true,
  };
  expect((await call("/api/assist", input, other.key)).statusCode).toBe(404);
  expect((await call("/api/assist", input)).body).toContain("[DONE]");
});
class Channel extends EventEmitter {
  readyState = 1;
  messages: Record<string, any>[] = [];
  send(data: string) {
    this.messages.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
    this.emit("close");
  }
  terminate() {
    this.close();
  }
}
it("merges 10 concurrent authors, compacts after 32 updates, reconnects and recovers on disk", async () => {
  const { p, db, dir, owner } = await setup(),
    room = hub(db);
  const clients = await db.write((s) =>
    Array.from({ length: 10 }, (_, i) => {
      const u = login(s, "user" + i, "Researcher " + i, true);
      s.projects[0].members.push({ id: u.id, role: "Editor" });
      return u;
    }),
  );
  const join = (key: string) => {
    const c = new Channel();
    room.join(c as unknown as WebSocket, p.id, p.files[0].id, key);
    return c;
  };
  const channels = clients.map((u) => join(u.key));
  expect(channels[0].messages.at(-1)!.peers).toHaveLength(9);
  const start = performance.now();
  for (const [i, c] of channels.entries()) {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Buffer.from(c.messages[0].data, "base64"));
    let seq = 0;
    doc.on("update", (b: Uint8Array) =>
      c.emit(
        "message",
        Buffer.from(
          JSON.stringify({
            type: "edit",
            data: Buffer.from(b).toString("base64"),
            seq: ++seq,
          }),
        ),
      ),
    );
    for (let k = 0; k < 4; k++) doc.getText("source").insert(0, String(i));
  }
  await db.write(() => {});
  console.log(
    "10 clients, 40 edits including SQLite writes (ms)",
    Math.round(performance.now() - start),
  );
  expect(channels[0].messages.filter((m) => m.type === "ack")).toHaveLength(4);
  channels[0].close();
  const rejoined = join(owner.key);
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Buffer.from(rejoined.messages[0].data, "base64"));
  const text = doc.getText("source").toString();
  for (let i = 0; i < 10; i++) expect(text).toContain(String(i).repeat(4));
  room.close();
  const recovery = await store(sqlite(dir + "/db"));
  const file = recovery.read().projects[0].files[0];
  expect(file.updates).toHaveLength(8);
  expect(readDoc(file).getText("source").toString()).toBe(text);
  await recovery.close();
});

it("upgrades WebSocket connections, delivers edits and restores room state on reconnect", async () => {
  const { p, app, owner, other, change, call } = await setup();
  const { duplexPair } = await import("node:stream");
  const { WebSocket: Client } = await import("ws");
  const once = EventEmitter.once;
  const invitation = await change({ op: "invite", role: "Editor" });
  await call("/api/accept", { key: invitation.json().key }, other.key);
  async function connect(cookie: string) {
    const [client, server] = duplexPair();
    app.server.emit("connection", server);
    const socket = new Client(
      "ws://127.0.0.1:3840/api/live?project=" + p.id + "&file=" + p.files[0].id,
      {
        headers: { origin, cookie: "krab=" + cookie },
        createConnection: (() =>
          client) as unknown as typeof import("node:net").createConnection,
      },
    );
    const next = (type: string) =>
      new Promise<any>((resolve, reject) => {
        const listener = (data: Buffer) => {
          const m = JSON.parse(data.toString());
          if (m.type === type) {
            socket.off("message", listener);
            resolve(m);
          }
        };
        socket.on("message", listener);
        socket.once("error", reject);
      });
    const init = await next("init");
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Buffer.from(init.data, "base64"));
    return { doc, socket, next };
  }
  const a = await connect(owner.key),
    b = await connect(other.key);
  const ack = a.next("ack"),
    edit = b.next("edit");
  a.doc.on("update", (data: Uint8Array) =>
    a.socket.send(
      JSON.stringify({
        type: "edit",
        seq: 1,
        data: Buffer.from(data).toString("base64"),
      }),
    ),
  );
  a.doc.getText("source").insert(0, "Hello ");
  expect((await ack).revision).toBe(2);
  Y.applyUpdate(b.doc, Buffer.from((await edit).data, "base64"));
  expect(b.doc.getText("source").toString()).toMatch(/^Hello /);
  b.socket.terminate();
  const c = await connect(other.key);
  expect(c.doc.getText("source").toString()).toMatch(/^Hello /);
  const viewer = c.next("role");
  await change({ op: "member", id: other.id, role: "Viewer" });
  expect((await viewer).role).toBe("Viewer");
  const closed = once(c.socket, "close");
  await change({ op: "member", id: other.id, role: "Remove" });
  expect((await closed)[0]).toBe(4003);
  a.socket.terminate();
});
