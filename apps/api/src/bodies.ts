// How much of a request is read, and when. Fastify reads and parses the whole
// body after the onRequest and preParsing hooks and before the handler. So every
// route checks who is asking in onRequest. The checks in the handlers decide.
import type { IncomingMessage, ServerResponse } from "node:http";
import { Transform, type Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { requireThat } from "../../../packages/core/src/model";

/** Enough for names, options and sign-in forms. Other routes say so. */
export const SMALL = 10_000;
// A body from which several others in memory at once would be noticed.
const HEAVY = 1_000_000;
// The desktop worker gives a transfer 5 minutes. A browser on a slow line may
// need longer for a file of 6 MB.
export const RECEIVE_MS = 600_000;
// Nobody needs longer for a small body.
const SMALL_MS = 30_000;
// After an early answer: how long to wait for the client to read it, and how
// much of the rest of its body to accept meanwhile.
const LINGER_MS = 3000;
const LINGER_BYTES = 1_000_000;

/** NaN if a body does not say, so no comparison is true. */
const length = ({ headers }: FastifyRequest) =>
  headers["transfer-encoding"] ? NaN : Number(headers["content-length"] ?? 0);
export const large = (req: FastifyRequest) => length(req) > SMALL;
export const failure = (statusCode: number, message: string) =>
  Object.assign(Error(message), { statusCode });

const size = (bytes: number) =>
  bytes < 1e6 ? bytes / 1e3 + " kB" : bytes / 1e6 + " MB";
/** The same answer whether a size was declared or found out while reading. */
export function tooLarge({
  routeOptions: { bodyLimit, config },
}: FastifyRequest) {
  const { hint } = config as { hint?: string };
  const limit = `It may have up to ${size(bodyLimit!)}.`;
  return failure(413, `Request too large. ${hint ?? limit}`);
}

/** Pass on what arrives, but fail once it is more than `most` bytes. */
export function atMost(most: number, body: Readable, error: Error) {
  let total = 0;
  const checked = new Transform({
    transform(chunk, _encoding, done) {
      total += chunk.length;
      done(total > most ? error : null, chunk);
    },
  });
  body.once("error", (failure) => checked.destroy(failure));
  return body.pipe(checked);
}

const gone = (req: FastifyRequest, { raw }: FastifyReply) =>
  raw.destroyed || req.raw.socket.destroyed;
/**
 * Call `done` once, when the answer is sent or nobody can get it any more.
 * False if that is so already. An answer that waits for an earlier one on the
 * same connection does not learn that the connection is lost, so its own
 * events are not enough.
 */
export function whenOver(
  req: FastifyRequest,
  res: FastifyReply,
  done: () => void,
) {
  if (gone(req, res)) return false;
  const { raw } = res,
    { socket } = req.raw;
  let known = false;
  const over = () => {
    // Node closes the answer from within the event of the socket, which still
    // calls a listener that is removed meanwhile.
    if (known) return;
    known = true;
    raw.off("finish", over).off("close", over);
    socket.off("close", over);
    done();
  };
  raw.once("finish", over).once("close", over);
  socket.once("close", over);
  return true;
}

/**
 * Let everyone have only a few heavy bodies in memory at once. The next ones
 * wait unread, so nothing is refused, and nobody waits for someone else.
 */
export function turns(most = 3) {
  const lines = new Map<string, (() => void)[]>();
  return (who: string, req: FastifyRequest, res: FastifyReply) =>
    new Promise<void>((start, fail) => {
      if (length(req) <= HEAVY) return start();
      const line = lines.get(who) ?? [];
      const open = whenOver(req, res, () => {
        line.splice(line.indexOf(start), 1);
        // Does nothing if it has started already.
        line[most - 1]?.();
        if (!line.length) lines.delete(who);
      });
      // It would never leave the line.
      if (!open) return fail(failure(400, "Client disconnected"));
      lines.set(who, line);
      if (line.push(start) <= most) start();
    });
}

/**
 * Whether JSON has little besides its strings. All that is large here is one
 * string. Many tiny values instead would take up to 100 times their size once
 * parsed.
 */
export function plain(text: string, most = 1000) {
  let other = 0,
    at = 0;
  for (;;) {
    const open = text.indexOf('"', at);
    other += (open < 0 ? text.length : open) - at + 1;
    if (other > most) return false;
    if (open < 0) return true;
    let end = open,
      slashes;
    do {
      end = text.indexOf('"', end + 1);
      // Not JSON, which the parser finds out.
      if (end < 0) return true;
      slashes = 0;
      while (text[end - 1 - slashes] === "\\") slashes++;
    } while (slashes % 2);
    at = end + 1;
  }
}

/**
 * Node goes on reading a body after an early answer, however long it is. With
 * "Connection: close" it resets the connection at once, and the client may never
 * see the answer. Give it a moment to read it, and then let go.
 */
function linger(req: IncomingMessage) {
  const { socket } = req;
  let left = LINGER_BYTES,
    closing = false;
  // Node calls this after an answer that is the last one.
  socket.destroySoon = () => {
    closing = true;
    socket.end();
  };
  const timer = setTimeout(() => socket.destroy(), LINGER_MS);
  socket.once("close", () => clearTimeout(timer));
  req.on("data", (chunk) => {
    if ((left -= chunk.length) < 0) req.pause();
  });
  req.once("end", () => {
    clearTimeout(timer);
    delete (socket as Partial<typeof socket>).destroySoon;
    if (closing) socket.destroySoon();
  });
  req.resume();
}

/** Apply all this to every route. Register it before the routes. */
export function boundBodies(app: FastifyInstance) {
  // Refused, but of a size that the route accepts. Node reads the rest and keeps
  // none of it. The desktop worker, among others, sees no answer unless it can
  // send everything first, and it has to learn that it was revoked.
  const tolerated = new WeakSet<IncomingMessage>();
  app.server.prependListener("request", (req, res) =>
    // Before Node's own listener, which decides about the connection.
    res.prependOnceListener("finish", () => {
      if (!req.complete && !tolerated.has(req)) linger(req);
    }),
  );
  // Node would invite a client to send its body before anyone looked at who it
  // is. Do so when the body is wanted.
  const waiting = new WeakSet<IncomingMessage>();
  app.server.on("checkContinue", (req, res) => {
    waiting.add(req);
    app.server.emit("request", req, res);
  });
  app.server.on("checkExpectation", (_req, res: ServerResponse) =>
    res.writeHead(417, { Connection: "close" }).end(),
  );
  app.addHook("preParsing", async (req, res) => {
    const { raw } = req;
    const limit = req.routeOptions.bodyLimit!;
    if (length(req) === 0 || ["GET", "HEAD"].includes(req.method)) return;
    if (length(req) > limit) throw tooLarge(req);
    if (waiting.has(raw)) res.raw.writeContinue();
    const small = limit <= SMALL || length(req) <= SMALL;
    if (raw.complete !== false || !small) return;
    const timer = setTimeout(() => raw.destroy(), SMALL_MS);
    raw.once("close", () => clearTimeout(timer));
  });
  app.addHook("onSend", async (req, res) => {
    // Requests in tests may have no connection.
    if (length(req) === 0 || req.raw.complete !== false) return;
    if (length(req) <= req.routeOptions.bodyLimit!) tolerated.add(req.raw);
    else res.header("Connection", "close");
  });
  const parse = app.getDefaultJsonParser("error", "error");
  app.addContentTypeParser<string>(
    "application/json",
    { parseAs: "string" },
    (req, body, done) => {
      if (body.length > SMALL && !plain(body))
        return done(failure(400, "Check your input"));
      return parse(req, body, done);
    },
  );
}

/** Refuse unknown routes and strangers in the same way, before the body. */
export const notFound = (hidden: unknown) =>
  requireThat(!hidden, 404, "Not found");
