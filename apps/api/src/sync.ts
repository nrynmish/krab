import { WebSocketServer, WebSocket } from "ws";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Store } from "./storage";
import { principal } from "./identity";
import { access, append, readDoc, encode, type Workspace } from "./documents";
import {
  requireThat,
  type Peer,
  type Role,
} from "../../../packages/core/src/model";
type Connection = {
  project: string;
  file: string;
  cookie: string;
  peer: Peer;
  role?: Role;
  revision?: number;
  socket: WebSocket;
};
class FileReplaced extends Error {}
function reject(socket: WebSocket, error: unknown) {
  if (error instanceof FileReplaced) socket.close(4004, "File replaced");
  else socket.close(4003, "Access denied or update rejected");
}
function check(
  s: Workspace,
  c: Pick<Connection, "project" | "file" | "cookie">,
) {
  const me = principal(s, c.cookie);
  const { p, role } = access(s, me.id, c.project);
  const f = p.files.find((f) => f.id === c.file);
  if (f?.kind !== "source") throw new FileReplaced();
  return { p, f, role };
}
const message = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("edit"),
    seq: z.number().int(),
    data: z.string().max(2000000),
  }),
  z.object({
    type: z.literal("cursor"),
    anchor: z.number().int().nonnegative(),
    head: z.number().int().nonnegative(),
  }),
]);
export function hub(store: Store, report: (error: unknown) => void = () => {}) {
  const connections = new Set<Connection>();
  function send(c: Connection, data: object) {
    if (c.socket.bufferedAmount > 8000000) return c.socket.terminate();
    if (c.socket.readyState === 1) c.socket.send(JSON.stringify(data));
  }
  function refresh() {
    for (const c of connections)
      try {
        const { p, role } = check(store.read(), c);
        if (c.role !== role) {
          c.role = role;
          send(c, { type: "role", role });
        }
        if (c.revision !== p.revision) {
          c.revision = p.revision;
          send(c, { type: "revision", revision: p.revision });
        }
      } catch (error) {
        connections.delete(c);
        reject(c.socket, error);
      }
  }
  // The state was replaced by one with edits that these editors never received.
  // They reconnect and send what was not acknowledged.
  store.onReload(() => {
    const stale = [...connections];
    connections.clear();
    for (const c of stale) c.socket.close(1012, "Reconnect");
  });
  function presence(file: string) {
    refresh();
    const group = [...connections].filter((c) => c.file === file);
    for (const c of group)
      send(c, {
        type: "peers",
        peers: group.filter((x) => x !== c).map((x) => x.peer),
      });
  }
  function join(
    socket: WebSocket,
    project: string,
    file: string,
    cookie: string,
  ) {
    const me = principal(store.read(), cookie);
    const c: Connection = {
      socket,
      project,
      file,
      cookie,
      peer: { ...me, connection: randomUUID() },
    };
    const { p, f, role } = check(store.read(), c);
    c.role = role;
    c.revision = p.revision;
    connections.add(c);
    send(c, {
      type: "init",
      user: me.id,
      data: encode(readDoc(f)),
      revision: p.revision,
      role,
    });
    presence(file);
    socket.on("close", () => {
      connections.delete(c);
      presence(file);
    });
    let failed = false;
    socket.on("message", async (bytes) => {
      if (failed || !connections.has(c)) return;
      try {
        const m = message.parse(JSON.parse(bytes.toString()));
        check(store.read(), c);
        if (m.type === "cursor") {
          Object.assign(c.peer, { anchor: m.anchor, head: m.head });
          presence(file);
          return;
        }
        const revision = await store
          .write((s) => {
            // Store writes run serially. A frame already in the queue may
            // depend on a preceding update that failed to commit.
            if (failed) throw Error("Earlier update failed");
            try {
              const { p, f, role } = check(s, c);
              requireThat(role !== "Viewer", 403);
              append(p, f, m.data);
              return p.revision;
            } catch (error) {
              failed = true;
              reject(socket, error);
              throw error;
            }
          })
          .catch((error) => {
            if (failed) return;
            failed = true;
            report(error);
            socket.close(1013, "Save unavailable. Retry pending edits.");
          });
        if (revision === undefined) return;
        for (const other of connections)
          if (other.file === file) other.revision = revision;
        refresh();
        for (const other of connections)
          if (other.file === file)
            send(
              other,
              other === c
                ? { type: "ack", seq: m.seq, revision }
                : { type: "edit", data: m.data, revision },
            );
      } catch (error) {
        failed = true;
        reject(socket, error);
      }
    });
  }
  return {
    join,
    refresh,
    close() {
      for (const c of connections) c.socket.terminate();
    },
  };
}
export function setupSockets(
  app: FastifyInstance,
  store: Store,
  origin: string,
) {
  const room = hub(store, (err) =>
      app.log.error({ err }, "Unable to save an edit"),
    ),
    ws = new WebSocketServer({ noServer: true, maxPayload: 2100000 }),
    // For those who only get to know why they may not join.
    door = new WebSocketServer({ noServer: true, maxPayload: 1000 });
  app.server.on("upgrade", (req, socket, head) => {
    let url: URL;
    try {
      url = new URL(req.url || "/", origin);
    } catch {
      return socket.destroy();
    }
    if (req.headers.origin !== origin || url.pathname !== "/api/live")
      return socket.destroy();
    const project = url.searchParams.get("project") || "",
      file = url.searchParams.get("file") || "";
    let cookie = "",
      refusal: unknown;
    try {
      cookie = app.parseCookie(req.headers.cookie || "").krab || "";
      check(store.read(), { project, file, cookie });
    } catch (error) {
      refusal = error;
    }
    // A browser learns the reason from the code of a closed connection only.
    const server = refusal ? door : ws;
    server.handleUpgrade(req, socket, head, (client) => {
      client.on("error", () => client.terminate());
      try {
        if (refusal) throw refusal;
        room.join(client, project, file, cookie);
      } catch (error) {
        reject(client, error);
        // Do not wait long for someone who does not close it.
        setTimeout(() => client.terminate(), 3000).unref();
      }
    });
  });
  const timer = setInterval(() => {
    room.refresh();
    for (const client of ws.clients) client.ping();
  }, 20000);
  timer.unref();
  // Before the server closes, because it waits for these connections.
  app.addHook("preClose", async () => {
    clearInterval(timer);
    room.close();
    for (const client of door.clients) client.terminate();
    ws.close();
    door.close();
  });
  return room;
}
