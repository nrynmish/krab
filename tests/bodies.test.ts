// What the server reads of a request, and from whom. Over real connections, and
// where memory matters with the server in a process of its own.
import { fork } from "node:child_process";
import { EventEmitter } from "node:events";
import { connect } from "node:net";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import WebSocket from "ws";
import * as Y from "yjs";
import { plain, turns } from "../apps/api/src/bodies";
import { login } from "../apps/api/src/identity";
import { digest } from "../apps/api/src/queue";
import { coordinator, database, origin, poll } from "./coordinator";

type Seeded = { port: number; project: string; file: string };
async function start() {
  const child = fork("tests/bodies-serve.ts", [], {
    execArgv: ["--import", "tsx", "--no-warnings"],
  });
  const next = <T>() =>
    new Promise<T>((resolve, reject) => {
      child.once("message", (m) => resolve(m as T));
      child.once("exit", () => reject(Error("The coordinator ended")));
    });
  const seeded = await next<Seeded>();
  return {
    ...seeded,
    // It removes its files then.
    stop: () => void (child.connected && child.disconnect()),
    /** The most memory it has used so far, in megabytes. */
    peak() {
      child.send(0);
      return next<number>();
    },
  };
}
type Server = Awaited<ReturnType<typeof start>>;
const own = async () => {
  const server = await start();
  onTestFinished(server.stop);
  return server;
};

type Options = {
  method?: string;
  headers?: Record<string, string>;
  /** What is really sent. */
  body?: string | Buffer | Iterable<string | Buffer>;
  /** Go on for so many milliseconds without looking at the answer. */
  ignore?: number;
};
const chunked = { "transfer-encoding": "chunked" };
const chunk = (data: string | Buffer) =>
  Buffer.concat([
    Buffer.from(Buffer.byteLength(data).toString(16) + "\r\n"),
    Buffer.from(data),
    Buffer.from("\r\n"),
  ]);
/** One request on a connection of its own, exactly as described. */
function raw(port: number, path: string, options: Options = {}) {
  const { method = "POST", body = "", ignore } = options;
  const headers = {
    host: "krab",
    origin,
    "content-type": "application/json",
    ...options.headers,
  };
  const parts =
    typeof body === "string" || Buffer.isBuffer(body) ? [body] : body;
  type Answer = { status: number; head: string; body: string; ended: boolean };
  return new Promise<Answer>((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    let text = "",
      ended = false;
    const finish = () => {
      clearTimeout(timer);
      socket.destroy();
      const [head, rest = ""] = text.split("\r\n\r\n");
      if (!head) return reject(Error("No answer to " + method + " " + path));
      resolve({ status: Number(head.split(" ")[1]), head, body: rest, ended });
    };
    const timer = setTimeout(finish, ignore ?? 4000);
    socket.on("error", () => {});
    socket.on("data", (data) => {
      text += data;
      const length = /content-length: (\d+)/i.exec(text)?.[1];
      const [, rest] = text.split("\r\n\r\n");
      const whole = rest?.length >= Number(length) || method === "HEAD";
      // Whether the server closes the connection shows a moment later.
      if (whole && !ignore) setTimeout(finish, 50);
    });
    socket.on("end", () => (ended = true));
    socket.on("close", finish);
    socket.write(
      `${method} ${path} HTTP/1.1\r\n` +
        Object.entries(headers)
          .filter(([, value]) => value)
          .map(([name, value]) => `${name}: ${value}\r\n`)
          .join("") +
        "\r\n",
    );
    const iterator = parts[Symbol.iterator]();
    const more = () => {
      while (!socket.destroyed) {
        const { value, done } = iterator.next();
        if (done) return;
        if (!socket.write(value)) return void socket.once("drain", more);
      }
    };
    more();
  });
}
const json = (answer: { status: number; body: string }) => [
  answer.status,
  JSON.parse(answer.body),
];
const as = (name: string) => ({ cookie: "krab=" + name });
const big = { "content-length": "20000000" };
const denied = [401, { error: "Sign in required" }];

describe("the server", { timeout: 20000 }, () => {
  let server: Server;
  beforeAll(async () => {
    server = await start();
    return server.stop;
  });
  const send = (
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
  ) =>
    fetch(`http://127.0.0.1:${server.port}${path}`, {
      method: "POST",
      headers: { origin, "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
      redirect: "manual",
    });
  const project = () => "/api/projects/" + server.project;
  // Everything that needs a session, and its limit.
  const guarded = () =>
    [
      ["/api/profile", 10_000],
      ["/api/projects", 10_000],
      ["/api/invitation", 10_000],
      ["/api/accept", 10_000],
      ["/api/devices", 1000],
      ["/api/devices/remove", 1000],
      ["/api/assist", 120_000],
      [project(), 8_200_000],
    ] as const;

  it("answers strangers although their body never comes", async () => {
    for (const cookie of ["", "krab=nobody"])
      for (const [path] of guarded())
        for (const length of [big, chunked, { "content-length": "2" }]) {
          const headers = { cookie, ...length };
          const answer = await raw(server.port, path, { headers });
          expect(json(answer), path).toEqual(denied);
        }
    for (const [key, code, reason] of [
      ["nobody", 401, "unknown"],
      ["gone", 410, "revoked"],
    ] as const)
      for (const length of [big, chunked]) {
        const headers = { authorization: "Bearer " + key, ...length };
        const answer = await raw(server.port, "/api/worker", { headers });
        expect(json(answer)).toMatchObject([code, { code: reason }]);
      }
  });

  it("reads nothing large from someone who may not add a file", async () => {
    const missing = "/api/projects/" + crypto.randomUUID();
    const refused = [403, { error: "Insufficient permission" }];
    const growing = [chunk("x".repeat(6000)), chunk("x".repeat(6000))];
    for (const length of [big, chunked]) {
      const [real, none] = await Promise.all(
        [project(), missing].map((path) =>
          raw(server.port, path, { headers: { ...as("stranger"), ...length } }),
        ),
      );
      expect(json(real)).toEqual([404, { error: "Project unavailable" }]);
      expect(json(none)).toEqual(json(real));
      const headers = { ...as("viewer"), ...length };
      const body = length === chunked ? growing : "";
      expect(
        json(await raw(server.port, project(), { headers, body })),
      ).toEqual(refused);
    }
    // Small requests get as far as before.
    const rename = await send(project(), { op: "delete" }, as("viewer"));
    expect([rename.status, await rename.json()]).toEqual(refused);
  });

  it("says that a request is too large, whether it says so itself or not", async () => {
    const open = ["/api/begin", "/api/logout", "/api/auth/signin/github"];
    for (const [path, limit] of [
      ...guarded(),
      ...open.map((path) => [path, 10_000] as const),
      ["/api/worker", 21_000_000] as const,
    ]) {
      const who = { ...as("owner"), authorization: "Bearer one" };
      const declared = await raw(server.port, path, {
        headers: { ...who, "content-length": String(limit + 1) },
      });
      const piece = "x".repeat(limit / 10);
      const growing = await raw(server.port, path, {
        headers: { ...who, ...chunked },
        body: Array.from({ length: 11 }, () => chunk(piece)),
      });
      expect(json(declared), path).toEqual([
        413,
        { error: expect.stringMatching(/^Request too large\. .*\d (kB|MB)/) },
      ]);
      expect(json(growing), path).toEqual(json(declared));
      expect(declared.head).toMatch(/connection: close/i);
    }
  });

  it("lets ordinary clients read the refusal", async () => {
    const body = { name: "x".repeat(8_000_000) };
    for (const [path, who, code] of [
      ["/api/profile", "", 401],
      ["/api/profile", "owner", 413],
      ["/api/unknown", "owner", 404],
      [project(), "", 401],
      [project(), "viewer", 403],
    ] as const)
      for (let i = 0; i < 3; i++) {
        const response = await send(path, body, as(who));
        expect(response.status).toBe(code);
        expect(await response.json()).toHaveProperty("error");
      }
  });

  it("throws away a refused result of a worker, which reads no answer before", async () => {
    const pdf = "A".repeat(20_000_000);
    const headers = {
      authorization: "Bearer gone",
      "content-length": String(pdf.length),
    };
    const answer = await raw(server.port, "/api/worker", {
      headers,
      body: [pdf],
      ignore: 1500,
    });
    expect(json(answer)).toMatchObject([410, { code: "revoked" }]);
    // The connection may be used again.
    expect(answer.ended).toBe(false);
  });

  it("does not listen for long to a client that never stops", async () => {
    let sent = 0;
    function* endless() {
      for (;;) {
        sent += 100_000;
        yield chunk("x".repeat(100_000));
      }
    }
    const from = Date.now();
    const answers = await Promise.all(
      ["/api/projects", "/api/unknown", "/api/%zz"].map((path) =>
        raw(server.port, path, {
          headers: chunked,
          body: endless(),
          ignore: 8000,
        }),
      ),
    );
    expect(answers.map((a) => a.status)).toEqual([401, 404, 400]);
    expect(Date.now() - from).toBeLessThan(6000);
    // Much of this never left the client's own buffers.
    expect(sent).toBeLessThan(60_000_000);
  });

  it("invites a client to send its body only once it is wanted", async () => {
    const body = JSON.stringify({ name: "Owner" });
    const headers = {
      expect: "100-continue",
      "content-length": String(body.length),
    };
    const stranger = await raw(server.port, "/api/profile", { headers });
    expect(json(stranger)).toEqual(denied);
    const owner = await raw(server.port, "/api/profile", {
      headers: { ...headers, ...as("owner") },
      body,
      ignore: 500,
    });
    expect(owner.head).toBe("HTTP/1.1 100 Continue");
    expect(owner.body).toContain("200 OK");
  });

  it("hides administration from everyone but founders, whatever they send", async () => {
    const requests: [string, Options][] = [
      ["", {}],
      ["", { headers: big }],
      ["", { headers: chunked }],
      ["", { headers: { ...big, origin: "" } }],
      ["", { headers: { ...big, expect: "100-continue" } }],
      ["", { headers: { ...big, expect: "something" } }],
      ["", { headers: { "content-length": "4" }, body: "{no}" }],
      ["", { headers: { "content-length": "2" }, body: "[]" }],
      ...["text/plain", "text/csv", "", "multipart/form-data; boundary=x"].map(
        (type): [string, Options] => [
          "",
          {
            headers: { "content-type": type, "content-length": "2" },
            body: "{}",
          },
        ],
      ),
      ...["/", "?month=x", "%2e", "%zz", "/x"].map((end): [string, Options] => [
        end,
        { headers: big },
      ]),
      ...[
        "GET",
        "HEAD",
        "PUT",
        "PATCH",
        "DELETE",
        "OPTIONS",
        "TRACE",
        "PROPFIND",
      ].flatMap((method): [string, Options][] => [
        ["", { method }],
        ["?month=x", { method }],
        ["", { method, headers: big }],
      ]),
    ];
    // The two names have the same length, as bad addresses are repeated.
    const seen = (answer: { head: string; body: string; ended: boolean }) => ({
      ...answer,
      head: answer.head.replace(/date: .*/i, ""),
      body: answer.body.replaceAll("other", "admin"),
    });
    await Promise.all(
      ["", "nobody", "owner"].map(async (who) => {
        for (const [end, options] of requests)
          for (const [admin, other] of [
            ["/api/admin", "/api/other"],
            ["/api/%61dmin", "/api/%6fther"],
          ]) {
            const headers = { ...as(who), ...options.headers };
            const [real, none] = await Promise.all(
              [admin, other].map((path) =>
                raw(server.port, path + end, { ...options, headers }),
              ),
            );
            const about = JSON.stringify([end, options]);
            expect(
              seen(real).body.replaceAll("%6fther", "%61dmin"),
              about,
            ).toBe(seen(none).body.replaceAll("%6fther", "%61dmin"));
            expect(seen(real).head, about).toBe(seen(none).head);
            expect(real.ended, about).toBe(none.ended);
          }
      }),
    );
    const founder = as("founder");
    expect((await send("/api/admin", "{no}", founder)).status).toBe(400);
    expect((await send("/api/admin", { op: "takeover" }, founder)).status).toBe(
      409,
    );
  });

  it("refuses what it cannot read, at little cost", async () => {
    const nested = "[".repeat(3e6) + "]".repeat(3e6);
    const wide = "[" + "{},".repeat(2e6) + "{}]";
    for (const body of [
      "{no}",
      '{"op":"delete"',
      '{"op":"create","__proto__":{"x":1}}',
      nested,
      wide,
      `{"op":"create","data":${nested}}`,
      `{"op":"create","data":${wide},"__proto__":1}`,
    ]) {
      const from = Date.now();
      const response = await send(project(), body, as("owner"));
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBeTypeOf("string");
      expect(Date.now() - from).toBeLessThan(2000);
    }
    // There is no route for forms with files.
    const form = new FormData();
    form.set("file", new Blob(["x".repeat(100)]), "a.png");
    const upload = (path: string, who: string) =>
      fetch(`http://127.0.0.1:${server.port}${path}`, {
        method: "POST",
        headers: { origin, ...as(who) },
        body: form,
      });
    for (const path of [project(), "/api/projects", "/api/logout"]) {
      const response = await upload(path, "owner");
      expect([response.status, await response.json()]).toEqual([
        415,
        { error: "Unsupported Media Type" },
      ]);
    }
    expect((await upload(project(), "")).status).toBe(401);
  });

  it("carries out every kind of request from the site", async () => {
    const owner = as("owner");
    const act = async (action: object) => {
      const response = await send(project(), action, owner);
      expect(response.status, JSON.stringify(action)).toBe(200);
      return (await response.json()).key as string;
    };
    const load = async () =>
      (
        await fetch(`http://127.0.0.1:${server.port}${project()}`, {
          headers: owner,
        })
      ).json();
    const find = async (path: string) =>
      (await load()).files.find((f: { path: string }) => f.path === path).id;
    await act({ op: "rename", name: "\u0001".repeat(90) });
    await act({ op: "create", kind: "folder", path: "notes" });
    await act({ op: "create", kind: "source", path: "notes/a.tex", data: "a" });
    const id = await find("notes/a.tex");
    await act({ op: "move", id, path: "notes/b.tex" });
    await act({ op: "remove", id });
    await act({ op: "snapshot", name: "One" });
    const { versions, revision } = await load();
    await act({ op: "restore", id: versions[0].id, revision });
    await act({ op: "pair", name: "PC" });
    const key = await act({ op: "invite", role: "Viewer" });
    const stranger = as("stranger");
    const offered = await send("/api/invitation", { key }, stranger);
    expect(await offered.json()).toMatchObject({ role: "Viewer" });
    expect((await send("/api/accept", { key }, stranger)).status).toBe(200);
    // A proxy may not pass on how long a request is.
    const left = await raw(server.port, project(), {
      headers: { ...stranger, ...chunked },
      body: [chunk('{"op":"leave"}'), "0\r\n\r\n"],
    });
    expect(left.status).toBe(200);
    for (const [path, body] of [
      ["/api/profile", { name: "Olive" }],
      ["/api/projects", { name: "Other", template: "article" }],
      ["/api/devices", {}],
    ] as const)
      expect((await send(path, body, owner)).status).toBe(200);
  });

  it("signs people in with forms", async () => {
    const begun = await send("/api/begin", { invite: "x".repeat(43) });
    expect(begun.headers.get("set-cookie")).toContain("invite=x");
    const base = `http://127.0.0.1:${server.port}/api/auth`;
    const csrf = await fetch(base + "/csrf");
    const { csrfToken } = await csrf.json();
    const cookie = csrf.headers.getSetCookie().map((c) => c.split(";")[0]);
    const response = await send(
      "/api/auth/signin/github",
      new URLSearchParams({ csrfToken, callbackUrl: "/api/finish" }).toString(),
      {
        "content-type": "application/x-www-form-urlencoded",
        cookie: cookie.join("; "),
      },
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toMatch(/^https:\/\/github\.com/);
    expect((await send("/api/logout", {}, as("nobody"))).status).toBe(200);
  });

  it("streams an answer to the longest question", async () => {
    // JSON takes six bytes for each of these characters.
    const long = (n: number) => "\u0001".repeat(n);
    const { revision, files } = await (
      await fetch(`http://127.0.0.1:${server.port}${project()}`, {
        headers: as("owner"),
      })
    ).json();
    const turn = { prompt: long(1000), answer: long(2500) };
    const response = await send(
      "/api/assist",
      {
        project: server.project,
        file: files[0].id,
        revision,
        model: "model",
        prompt: long(4000),
        from: 0,
        to: 0,
        edit: false,
        logs: true,
        turns: [turn, turn, turn, turn],
      },
      as("owner"),
    );
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const reader = response.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    // It is passed on before the rest exists.
    expect(first).toMatch(/^data: \d+\n\n$/);
    const second = new TextDecoder().decode((await reader.read()).value);
    expect(second).toContain("[DONE]");
  });

  it("accepts files of the largest size", async () => {
    const bytes = Buffer.alloc(6_000_000, "image");
    const owner = as("owner");
    const created = await send(
      project(),
      {
        op: "create",
        kind: "asset",
        path: "a".repeat(176) + ".png",
        data: bytes.toString("base64"),
      },
      owner,
    );
    expect(created.status).toBe(200);
    const text = "\u0001".repeat(1_000_000);
    const source = { op: "create", kind: "source", path: "b.tex", data: text };
    expect((await send(project(), source, owner)).status).toBe(200);
    const url = `http://127.0.0.1:${server.port}`;
    const { files } = await (
      await fetch(url + project(), { headers: owner })
    ).json();
    expect(files.at(-1).text).toBe(text);
    const { id } = files.at(-2);
    const back = await fetch(
      `${url}/api/download/${server.project}/file/${id}`,
      {
        headers: owner,
      },
    );
    expect(bytes.equals(Buffer.from(await back.arrayBuffer()))).toBe(true);
    // A little more than a file may have is explained as before.
    const more = await send(project(), { ...source, data: text + "x" }, owner);
    expect([more.status, await more.json()]).toEqual([
      413,
      { error: "File too large" },
    ]);
  });

  it("accepts the largest result of a worker", async () => {
    const headers = { authorization: "Bearer one" };
    const { job } = await (await send("/api/worker", poll(), headers)).json();
    const pdf = Buffer.concat([Buffer.from("%PDF-"), Buffer.alloc(14_999_995)]);
    const finish = {
      op: "finish",
      id: job.id,
      lease: job.lease,
      log: "\u0001".repeat(100_000),
      pdf: pdf.toString("base64"),
    };
    expect(finish.pdf).toHaveLength(20_000_000);
    expect((await send("/api/worker", finish, headers)).status).toBe(200);
    const back = await fetch(
      `http://127.0.0.1:${server.port}/api/download/${server.project}/pdf/${job.id}`,
      { headers: as("owner") },
    );
    expect(pdf.equals(Buffer.from(await back.arrayBuffer()))).toBe(true);
  });

  it("lets someone with many uploads wait, but nobody else", async () => {
    const data = Buffer.alloc(1_500_000).toString("base64");
    const upload = (who: string, path: string) =>
      send(project(), { op: "create", kind: "asset", path, data }, as(who));
    // These take every turn that this person has, and never finish.
    const slow = Array.from({ length: 3 }, () => {
      const socket = connect(server.port, "127.0.0.1");
      socket.on("error", () => {});
      socket.write(
        `POST ${project()} HTTP/1.1\r\nhost: krab\r\norigin: ${origin}\r\ncookie: krab=editor\r\ncontent-type: application/json\r\ncontent-length: 8000000\r\n\r\n{`,
      );
      return socket;
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    let waited = false;
    const queued = Promise.all(
      Array.from({ length: 6 }, (_, n) => upload("editor", `queued-${n}.png`)),
    ).then((all) => ((waited = true), all));
    expect((await upload("owner", "other.png")).status).toBe(200);
    const small = await send(
      project(),
      { op: "snapshot", name: "x" },
      as("editor"),
    );
    expect(small.status).toBe(200);
    expect(waited).toBe(false);
    for (const socket of slow) socket.destroy();
    for (const response of await queued) expect(response.status).toBe(200);
  });

  it("survives a second request behind a refused one", async () => {
    const next = `POST /api/logout HTTP/1.1\r\nhost: krab\r\norigin: ${origin}\r\ncontent-length: 0\r\n\r\n`;
    for (const size of [5000, 50_000]) {
      const answer = await raw(server.port, "/api/profile", {
        headers: { "content-length": String(size) },
        body: ["x".repeat(size) + next + next],
      });
      expect(answer.status).toBe(401);
    }
    expect((await send("/api/logout", {})).status).toBe(200);
  });

  describe("live editing", () => {
    const live = (who: string, file = server.file) =>
      new WebSocket(
        `ws://127.0.0.1:${server.port}/api/live?project=${server.project}&file=${file}`,
        { origin, headers: as(who) },
      );
    const closed = (socket: WebSocket) =>
      new Promise<number>((resolve) => socket.once("close", resolve));

    it("accepts a large edit from a member", async () => {
      const { files } = await (
        await fetch(`http://127.0.0.1:${server.port}${project()}`, {
          headers: as("owner"),
        })
      ).json();
      const socket = live("editor", files[0].id);
      onTestFinished(() => socket.terminate());
      const messages: { type: string; data: string }[] = [];
      socket.on("message", (data) => messages.push(JSON.parse(String(data))));
      await vi.waitFor(() => expect(messages[0]?.type).toBe("init"));
      const doc = new Y.Doc();
      Y.applyUpdate(doc, Buffer.from(messages[0].data, "base64"));
      let update!: Uint8Array;
      doc.on("update", (u) => (update = u));
      doc.getText("source").insert(0, "%".repeat(1_400_000));
      const data = Buffer.from(update).toString("base64");
      socket.send(JSON.stringify({ type: "edit", seq: 1, data }));
      await vi.waitFor(
        () => expect(messages.map((m) => m.type)).toContain("ack"),
        5000,
      );
    });

    it("tells others why, without listening to them", async () => {
      expect(await closed(live("nobody"))).toBe(4003);
      expect(await closed(live("stranger"))).toBe(4003);
      expect(await closed(live("owner", crypto.randomUUID()))).toBe(4004);
      // Someone who ignores that and announces two megabytes.
      const socket = connect(server.port, "127.0.0.1");
      socket.on("error", () => {});
      const end = new Promise((resolve) => socket.once("close", resolve));
      const from = Date.now();
      socket.write(
        `GET /api/live HTTP/1.1\r\nhost: krab\r\norigin: ${origin}\r\nconnection: Upgrade\r\nupgrade: websocket\r\nsec-websocket-version: 13\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
      );
      const head = Buffer.alloc(14);
      head.writeUInt16BE(0x81ff);
      head.writeBigUInt64BE(2_000_000n, 2);
      socket.write(head);
      socket.resume();
      await end;
      expect(Date.now() - from).toBeLessThan(2000);
    });
  });
});

describe("memory", { timeout: 30000 }, () => {
  const piece = Buffer.alloc(100_000, "x");
  it("hardly grows with many large requests from strangers", async () => {
    const server = await own();
    const before = await server.peak();
    const paths = [
      "/api/projects",
      "/api/projects/" + server.project,
      "/api/admin",
      "/api/unknown",
      "/api/worker",
      "/api/begin",
    ];
    const answers = await Promise.all(
      Array.from({ length: 36 }, (_, n) =>
        raw(server.port, paths[n % 6], {
          headers: {
            authorization: "Bearer nobody",
            ...(n < 18 ? { "content-length": "20900000" } : chunked),
          },
          // All but the end, so that nothing would be released.
          body: Array.from({ length: 200 }, () =>
            n < 18 ? piece : chunk(piece),
          ),
          ignore: 5000,
        }).catch(() => undefined),
      ),
    );
    // Without limits, these 720 megabytes are all kept.
    expect((await server.peak()) - before).toBeLessThan(120);
    const codes = [401, 401, 404, 404, 401, 413];
    expect(answers.map((a) => a?.status)).toEqual(
      Array.from({ length: 36 }, (_, n) => codes[n % 6]),
    );
  });

  it("does not multiply with JSON made of tiny values", async () => {
    const server = await own();
    const before = await server.peak();
    const body = `{"op":"create","data":${"[".repeat(3.9e6)}${"]".repeat(3.9e6)}}`;
    const answers = await Promise.all(
      Array.from({ length: 3 }, () =>
        raw(server.port, "/api/projects/" + server.project, {
          headers: { ...as("editor"), "content-length": String(body.length) },
          body,
        }),
      ),
    );
    for (const answer of answers) expect(answer.status).toBe(400);
    expect((await server.peak()) - before).toBeLessThan(200);
  });
});

describe("a session from another coordinator", () => {
  it("is looked up once before it is refused", async () => {
    const db = await database("sqlite");
    const first = await coordinator(await db.open());
    await first.state.write((s) => void login(s, "a", "Ann", true));
    const second = await coordinator(await db.open());
    await first.state.write((s) => {
      login(s, "a", "Ann", true);
      s.sessions.at(-1)!.key = digest("ann");
    });
    const verify = vi.spyOn(second.state, "verify");
    const rename = async (who: string) => {
      const response = await second.app.inject({
        method: "POST",
        url: "/api/profile",
        headers: { origin, ...(who && as(who)) },
        payload: { name: "Anna" },
      });
      return response.statusCode;
    };
    expect(await rename("")).toBe(401);
    expect(verify).toHaveBeenCalledTimes(0);
    expect(await rename("ann")).toBe(200);
    expect(
      await Promise.all(Array.from({ length: 20 }, (_, n) => rename("x" + n))),
    ).toEqual(Array(20).fill(401));
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it("is not refused because the database is unavailable", async () => {
    const { app, state } = await coordinator(
      await (await database("sqlite")).open(),
    );
    vi.spyOn(state, "verify").mockRejectedValue(Error("down"));
    const response = await app.inject({
      method: "POST",
      url: "/api/profile",
      headers: { origin, ...as("ann") },
      payload: { name: "Anna" },
    });
    expect([response.statusCode, response.json()]).toEqual([
      503,
      { error: "Service unavailable" },
    ]);
  });
});

it("gives a small body half a minute, and a large one ten", async () => {
  const { app } = await coordinator(await (await database("sqlite")).open());
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  expect(app.server.requestTimeout).toBe(600_000);
  expect(app.server.headersTimeout).toBe(60_000);
  const arrived = new Promise((resolve) => app.server.once("request", resolve));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => void vi.useRealTimers());
  const socket = connect(Number(new URL(address).port), "127.0.0.1");
  socket.on("error", () => {});
  let open = true;
  const end = new Promise((resolve) => socket.once("close", resolve));
  void end.then(() => (open = false));
  socket.write(
    `POST /api/logout HTTP/1.1\r\nhost: krab\r\norigin: ${origin}\r\ncontent-type: application/json\r\ncontent-length: 9\r\n\r\n{`,
  );
  await arrived;
  await new Promise((resolve) => setImmediate(resolve));
  await vi.advanceTimersByTimeAsync(29_000);
  await new Promise((resolve) => setImmediate(resolve));
  expect(open).toBe(true);
  await vi.advanceTimersByTimeAsync(1000);
  await end;
});

it("tells JSON with long strings from JSON with many values", () => {
  const long = 'a"\\{[,\\"\n'.repeat(1e5);
  expect(plain(JSON.stringify({ op: "create", data: long, x: [1, 2] }))).toBe(
    true,
  );
  expect(plain(JSON.stringify("\\".repeat(1e5)))).toBe(true);
  for (const many of [
    "[".repeat(1100),
    JSON.stringify(Array(1100).fill("")),
    JSON.stringify({ a: "\\", b: Array(600).fill(0) }),
    `{"a":"","b":${" ".repeat(1100)}1}`,
  ])
    expect(plain(many)).toBe(false);
  // The parser refuses this.
  expect(plain('{"a":"never ends')).toBe(true);
});

it("forgets who waited, also after they gave up", async () => {
  const line = turns(1);
  const closing: (() => void)[] = [];
  const started: number[] = [];
  const heavy = (socket: object) =>
    ({ headers: { "content-length": "2000000" }, raw: { socket } }) as never;
  const socket = new EventEmitter();
  const ask = (n: number) => {
    const raw = new EventEmitter();
    closing[n] = () => raw.emit("close");
    void line("a", heavy(socket), { raw } as never).then(() => started.push(n));
  };
  for (const n of [0, 1, 2]) ask(n);
  await Promise.resolve();
  expect(started).toEqual([0]);
  closing[1]();
  await Promise.resolve();
  expect(started).toEqual([0]);
  closing[0]();
  await Promise.resolve();
  expect(started).toEqual([0, 2]);
  // Both events at once, one within the other, count as one.
  const both = new EventEmitter(),
    begun: number[] = [];
  const nested = turns(1);
  both.once("close", () => answer.emit("close"));
  const answer = new EventEmitter();
  await nested("a", heavy(both), { raw: answer } as never);
  for (const n of [1, 2])
    void nested("a", heavy(new EventEmitter()), {
      raw: new EventEmitter(),
    } as never).then(() => begun.push(n));
  both.emit("close");
  await Promise.resolve();
  expect(begun).toEqual([1]);
  // An answer behind another one does not learn that the connection is lost.
  ask(3);
  socket.emit("close");
  expect(socket.listenerCount("close")).toBe(0);
  const other = new EventEmitter();
  await line("a", heavy(other), { raw: other } as never);
  for (const [lost, raw] of [
    [{ destroyed: true }, {}],
    [{}, { destroyed: true }],
  ])
    await expect(line("a", heavy(lost), { raw } as never)).rejects.toThrow();
});
