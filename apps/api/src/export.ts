// A project as one file, for its members to download.
//
// The answer is prepared in a temporary file before any of it is sent. So it is
// either complete or an error, and never in memory as a whole. The file holds
// each stored object once, and the answer repeats it for every path.
import { randomUUID } from "node:crypto";
import { open, unlink, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import { requireThat } from "../../../packages/core/src/model";
import { whenOver } from "./bodies";
import { access, type RecordProject } from "./documents";
import { principal } from "./identity";
import { QuotaError } from "./ledger";
import { digest } from "./queue";
import type { Objects, Store } from "./storage";

const LIMITS = {
  /**
   * Bytes of one export. JavaScript has no longer strings, so a larger project
   * could not be exported when the answer was still built as one.
   */
  bytes: 2 ** 29,
  /** Exports at a time. Each needs a temporary file until it is received. */
  running: 6,
  runningEach: 2,
  /** Objects in memory at a time, for all exports together. One has 6 MB. */
  reading: 8,
  /** Milliseconds to wait for a client that accepts nothing. */
  stall: 60000,
};
const REPAIR = "Remove it or upload it again, then repeat the export.";
/** Bytes to encode or send in one step. Divisible by 3 for base64. */
const STEP = 3 * 2 ** 16;

const fail = (statusCode: number, message: string) =>
  Object.assign(new Error(message), { statusCode });
const encodedLength = (bytes: number) => 4 * Math.ceil(bytes / 3);

/** Runs at most `free` tasks at a time, in the order in which they came. */
function lane(free: number) {
  const waiting: (() => void)[] = [];
  return async <T>(task: () => Promise<T>) => {
    if (free) free--;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else free++;
    }
  };
}

type Part = { at: number; length: number };
/**
 * A temporary file without a name. Nobody else can open it, and the system
 * removes it as soon as it is closed, even if this process is killed.
 */
async function scratch() {
  const path = join(tmpdir(), "krab-export-" + randomUUID());
  const file = await open(path, "wx+", 0o600);
  try {
    await unlink(path);
  } catch (error) {
    await file.close();
    throw error;
  }
  let end = 0;
  // Takes its place at once, so that several parts can be written together.
  function claim(length: number): Part {
    const at = end;
    end += length;
    return { at, length };
  }
  async function put(bytes: Buffer, at: number) {
    for (let done = 0; done < bytes.length;) {
      const rest = bytes.length - done;
      done += (await file.write(bytes, done, rest, at + done)).bytesWritten;
    }
  }
  return {
    file,
    async text(text: string) {
      const bytes = Buffer.from(text);
      const part = claim(bytes.length);
      await put(bytes, part.at);
      return part;
    },
    /** Encodes in steps, so that the object is not in memory twice. */
    async base64(bytes: Buffer) {
      const part = claim(encodedLength(bytes.length));
      for (let from = 0; from < bytes.length; from += STEP)
        await put(
          Buffer.from(bytes.toString("base64", from, from + STEP), "latin1"),
          part.at + encodedLength(from),
        );
      return part;
    },
  };
}
async function* read(file: FileHandle, parts: Part[]) {
  for (const { at, length } of parts)
    for (let done = 0; done < length;) {
      const buffer = Buffer.allocUnsafe(Math.min(STEP, length - done));
      const { bytesRead } = await file.read(
        buffer,
        0,
        buffer.length,
        at + done,
      );
      if (!bytesRead) throw Error("Temporary file is incomplete");
      done += bytesRead;
      yield buffer.subarray(0, bytesRead);
    }
}

type Work = {
  project: RecordProject;
  spool: Awaited<ReturnType<typeof scratch>>;
  get(key: string): Promise<Buffer>;
  /** Throws if the person may not have the project any more. */
  permitted(): void;
  /** Whether the client is gone. */
  over(): boolean;
  reading: ReturnType<typeof lane>;
  readers: number;
  /** Throws if an export of this size is not allowed. */
  check(bytes: number): void;
  log: FastifyBaseLogger;
};
/** Store every object of the project in the file. Reads each one once. */
async function collect(work: Work) {
  const { project, spool, get, permitted, over, check, log } = work;
  // Where each object is needed. Equal content has the same key.
  const uses = new Map<string, string[]>();
  let known = 0,
    size = 0;
  for (const { path, object, sizeBytes = 0 } of project.files) {
    if (!object) continue;
    uses.set(object, [...(uses.get(object) ?? []), path]);
    known += encodedLength(sizeBytes);
  }
  // Refuse before anything is read, unless the sizes are too old to be known.
  check(known);

  const stored = new Map<string, Part>();
  async function load(key: string, paths: string[]) {
    // Do not spend the allowance on somebody who has left meanwhile.
    permitted();
    const [path] = paths;
    let bytes: Buffer;
    try {
      bytes = await get(key);
    } catch (err) {
      if (err instanceof QuotaError) throw err;
      log.error({ err, object: key }, "Unable to read an object for an export");
      const { status, code } = err as { status?: unknown; code?: unknown };
      // As R2 and the local disk say it.
      if (status === 404 || code === "ENOENT")
        throw fail(409, `${path} is missing from file storage. ${REPAIR}`);
      throw fail(503, `Unable to read ${path}. Try the export again later.`);
    }
    if (digest(bytes) !== key) {
      log.error({ object: key }, "An object for an export is damaged");
      throw fail(409, `${path} is damaged in file storage. ${REPAIR}`);
    }
    size += paths.length * encodedLength(bytes.length);
    check(size);
    stored.set(key, await spool.base64(bytes));
  }

  const left = [...uses];
  let failed = false,
    failure: unknown;
  // One object after the other for each reader, so that exports take turns.
  async function reader() {
    const more = () => left.length > 0 && !failed && !over();
    while (more())
      await work.reading(async () => {
        if (!more()) return;
        try {
          await load(...left.shift()!);
        } catch (error) {
          if (!failed) failure = error;
          failed = true;
        }
      });
  }
  // Also waits for the others after a failure, because they use the file.
  await Promise.all(Array.from({ length: work.readers }, reader));
  if (failed) throw failure;
  return { stored, size };
}
/**
 * The answer as JSON.stringify would write it, in parts of the file. Undefined
 * if the client is gone.
 */
async function prepare(work: Work) {
  const { project, spool, over, check } = work;
  let { stored, size } = await collect(work);
  const parts: Part[] = [];
  async function text(text: string) {
    const part = await spool.text(text);
    size += part.length;
    check(size);
    parts.push(part);
  }
  const { name, revision, files } = project;
  await text(JSON.stringify({ name, revision, files: [] }).slice(0, -2));
  for (const [n, file] of files.entries()) {
    if (over()) return;
    const { path, kind, object } = file;
    const entry = JSON.stringify({ path, kind, text: file.text });
    if (n) await text(",");
    if (object) {
      await text(entry.slice(0, -1) + ',"data":"');
      parts.push(stored.get(object)!);
      await text('"}');
    } else await text(entry);
  }
  await text("]}");
  return { parts, size };
}

export function exportAPI(
  app: FastifyInstance,
  store: Store,
  objects: Objects,
  custom: Partial<typeof LIMITS> = {},
) {
  const limits = { ...LIMITS, ...custom };
  const reading = lane(limits.reading);
  /** Who the running exports belong to. */
  const running: string[] = [];
  function check(bytes: number) {
    const MiB = Math.floor(limits.bytes / 2 ** 20);
    requireThat(
      bytes <= limits.bytes,
      413,
      `This project is too large to export. The limit is ${MiB} MiB. Remove files first.`,
    );
  }
  function start(person: string) {
    requireThat(
      running.filter((id) => id === person).length < limits.runningEach,
      429,
      "Your other exports are still running. Try again when they are finished.",
    );
    requireThat(
      running.length < limits.running,
      503,
      "Too many exports are running. Try again in a minute.",
    );
    running.push(person);
  }

  app.get<{ Params: { id: string } }>(
    "/api/export/:id",
    // Asking for the headers alone would read just as much.
    { exposeHeadRoute: false },
    async (req, res) => {
      const permitted = () => {
        const s = store.read(),
          me = principal(s, req.cookies.krab);
        return { me, project: access(s, me.id, req.params.id).p };
      };
      // A write replaces the workspace and never changes it. So this stays the
      // project of this moment, whatever happens to it during the export.
      const { me, project } = permitted();
      let gone = false,
        spool: Work["spool"] | undefined,
        body: Readable | undefined;
      const closed = new Promise<void>((resolve) => {
        gone = !whenOver(req, res, () => {
          gone = true;
          resolve();
        });
      });
      if (gone) return res.hijack();
      start(me.id);
      try {
        spool = await scratch();
        const answer = await prepare({
          ...{ project, spool, permitted, reading, check, log: req.log },
          get: (key) => objects.get(key, me.id),
          over: () => gone,
          readers: limits.reading,
        });
        // They may have left or signed out since the start.
        permitted();
        if (!answer || gone) return res.hijack();
        res.raw.setTimeout(limits.stall, () => void res.raw.destroy());
        // Behind an earlier answer, that begins only when it is this one's turn.
        if (!res.raw.socket) req.raw.socket.setTimeout(limits.stall);
        body = Readable.from(read(spool.file, answer.parts), {
          objectMode: false,
        });
        res
          .type("application/json; charset=utf-8")
          .header("Content-Length", answer.size)
          .header(
            "Content-Disposition",
            'attachment; filename="krab-project.json"',
          )
          .send(body);
        await closed;
        return res;
      } finally {
        running.splice(running.indexOf(me.id), 1);
        // Nothing may read the file any more.
        body?.destroy();
        await spool?.file.close();
      }
    },
  );
}
