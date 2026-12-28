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
function check(s: Workspace, c: Connection) {
  const me = principal(s, c.cookie);
  const { p, role } = access(s, me.id, c.project);
  const f = p.files.find((f) => f.id === c.file);
  requireThat(f?.kind === "source", 404);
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
export function hub(store: Store) {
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
      } catch {
        connections.delete(c);
        c.socket.close(4003);
      }
  }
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
      data: encode(readDoc(f)),
      revision: p.revision,
      role,
    });
    presence(file);
    socket.on("close", () => {
      connections.delete(c);
      presence(file);
    });
    socket.on("message", async (bytes) => {
      try {
        const m = message.parse(JSON.parse(bytes.toString()));
        check(store.read(), c);
        if (m.type === "cursor") {
          Object.assign(c.peer, { anchor: m.anchor, head: m.head });
          presence(file);
          return;
        }
        const revision = await store.write((s) => {
          const { p, f, role } = check(s, c);
          requireThat(role !== "Viewer", 403);
          append(p, f, m.data);
          return p.revision;
        });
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
      } catch {
        socket.close(4003, "Update rejected");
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
  const room = hub(store),
    ws = new WebSocketServer({ noServer: true, maxPayload: 2100000 });
  app.server.on("upgrade", (req, socket, head) => {
    let url: URL;
    try {
      url = new URL(req.url || "/", origin);
    } catch {
      return socket.destroy();
    }
    if (req.headers.origin !== origin || url.pathname !== "/api/live")
      return socket.destroy();
    ws.handleUpgrade(req, socket, head, (client) => {
      client.on("error", () => client.terminate());
      try {
        room.join(
          client,
          url.searchParams.get("project") || "",
          url.searchParams.get("file") || "",
          app.parseCookie(req.headers.cookie || "").krab || "",
        );
      } catch {
        client.close(4003);
      }
    });
  });
  const timer = setInterval(() => {
    room.refresh();
    for (const client of ws.clients) client.ping();
  }, 20000);
  timer.unref();
  app.addHook("onClose", async () => {
    clearInterval(timer);
    room.close();
    ws.close();
  });
  return room;
}
