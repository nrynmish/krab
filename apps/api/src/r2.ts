// Single requests to Cloudflare R2. Callers must count each one first, see
// quota.ts.
import { createRequire } from "node:module";

const LIMIT_MS = 20000;
const PAGE = 1000;
/** Most bytes that read() takes. */
const SMALL = 10000;

export class R2Error extends Error {
  constructor(
    message: string,
    /** False only if Cloudflare certainly does not charge for the request. */
    readonly billed: boolean,
    /** "refused" means that the operation certainly had no effect. */
    readonly outcome: "refused" | "unknown",
    readonly status?: number,
  ) {
    super(message);
  }
}
export type Listed = { key: string; bytes: number; modified: Date };
/** The ETag that must still be current, or null if there must be no object. */
export type Condition = { etag: string | null };
export type Client = {
  /** With a condition that does not hold, fails with status 412. */
  put(key: string, bytes: Buffer, condition?: Condition): Promise<void>;
  get(key: string): Promise<Buffer>;
  /** A small object with its ETag, or null if there is none. */
  read(key: string): Promise<{ bytes: Buffer; etag: string } | null>;
  /** The size of an object, or null if there is none. */
  head(key: string): Promise<number | null>;
  remove(key: string): Promise<void>;
  /** One page. `next` is what to pass for the page after it. */
  list(
    after?: string,
    prefix?: string,
  ): Promise<{ objects: Listed[]; next?: string }>;
};
type Options = {
  host: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  fetch?: typeof fetch;
};
type Method = "PUT" | "GET" | "HEAD" | "DELETE";

type Failure = { code?: unknown; syscall?: unknown; errors?: unknown };
/** Whether a request failed before there was a connection to send it on. */
function unconnected(cause: Failure): boolean {
  // One error for each address of the host.
  if (Array.isArray(cause.errors))
    return cause.errors.length > 0 && cause.errors.every(unconnected);
  return (
    cause.syscall === "connect" ||
    cause.syscall === "getaddrinfo" ||
    cause.code === "UND_ERR_CONNECT_TIMEOUT"
  );
}
// Copies nothing but a code. Causes name the host.
function failure(what: string, error: unknown, sent = true) {
  if (error instanceof R2Error) return error;
  const { name, cause } = error as Error & { cause?: Failure };
  const code = typeof cause?.code === "string" ? cause.code : name;
  const billed = sent && !unconnected(cause ?? {});
  return new R2Error(
    `R2 ${what} failed (${code})`,
    billed,
    billed ? "unknown" : "refused",
  );
}

const decode = (text: string) =>
  text
    .replace(/&#(x?)([0-9a-f]+);/gi, (_, hex, n) =>
      String.fromCodePoint(parseInt(n, hex ? 16 : 10)),
    )
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
function element(xml: string, name: string) {
  const text = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1];
  return text === undefined ? undefined : decode(text);
}
/** Refuses whatever it cannot read, because a missing object would be dropped. */
export function parseListing(xml: string) {
  const unreadable = () => Error("Unreadable listing");
  if (
    !/<ListBucketResult[\s>]/.test(xml) ||
    !/<\/ListBucketResult>\s*$/.test(xml)
  )
    throw unreadable();
  const objects = [...xml.matchAll(/<Contents>(.*?)<\/Contents>/gs)].map(
    ([, item]) => {
      const key = element(item, "Key");
      const size = element(item, "Size");
      const modified = new Date(element(item, "LastModified") ?? "");
      if (!key || !size || !/^\d+$/.test(size) || isNaN(modified.getTime()))
        throw unreadable();
      return { key, bytes: Number(size), modified };
    },
  );
  const count = element(xml, "KeyCount");
  if (count !== undefined && Number(count) !== objects.length)
    throw unreadable();
  const truncated = element(xml, "IsTruncated");
  const next = element(xml, "NextContinuationToken");
  if (truncated !== "false" && !(truncated === "true" && next))
    throw unreadable();
  return { objects, next: truncated === "true" ? next : undefined };
}

export function client({
  host,
  bucket,
  accessKeyId,
  secretAccessKey,
  fetch: send = fetch,
}: Options): Client {
  const aws = createRequire(import.meta.url)("aws4");
  /** One request. `read` takes what it needs from a successful answer. */
  async function request<T>(
    what: string,
    method: Method,
    target: string,
    read: (response: Response) => Promise<T>,
    bytes?: Buffer,
    extra: Record<string, string> = {},
  ): Promise<T> {
    let sent = false;
    try {
      const { path, headers } = aws.sign(
        {
          host,
          path: "/" + bucket + target,
          service: "s3",
          region: "auto",
          method,
          headers: { ...extra },
          body: bytes,
        },
        { accessKeyId, secretAccessKey },
      );
      // Not signed, because proxies change it. Compression would hide the size.
      headers["Accept-Encoding"] = "identity";
      sent = true;
      const response = await send("https://" + host + path, {
        method,
        headers,
        body: bytes && new Uint8Array(bytes),
        redirect: "error",
        signal: AbortSignal.timeout(LIMIT_MS),
      });
      if (response.ok) return await read(response);
      const { status } = response;
      // Read the rest, so that the connection can be used again.
      await response.arrayBuffer().catch(() => {});
      throw new R2Error(
        `R2 ${what} failed with status ${status}`,
        status !== 401 && status !== 403,
        // A request that timed out at the server may have been carried out.
        status < 500 && status !== 408 ? "refused" : "unknown",
        status,
      );
    } catch (error) {
      throw failure(what, error, sent);
    }
  }
  const path = (key: string) =>
    "/" + key.split("/").map(encodeURIComponent).join("/");
  // The status has settled the outcome. The rest of the answer does not matter.
  const ignore = async (response: Response) =>
    void (await response.arrayBuffer().catch(() => {}));
  async function existing<T>(answer: Promise<T>) {
    try {
      return await answer;
    } catch (error) {
      if ((error as R2Error).status === 404) return null;
      throw error;
    }
  }
  return {
    put: (key, bytes, condition) =>
      request(
        "upload",
        "PUT",
        path(key),
        ignore,
        bytes,
        condition &&
          (condition.etag === null
            ? { "If-None-Match": "*" }
            : { "If-Match": condition.etag }),
      ),
    get: (key) =>
      request("download", "GET", path(key), async (response) =>
        Buffer.from(await response.arrayBuffer()),
      ),
    read: (key) =>
      existing(
        request("download", "GET", path(key), async (response) => {
          const etag = response.headers.get("etag");
          const size = Number(response.headers.get("content-length") ?? NaN);
          if (!etag || !(size <= SMALL)) {
            await response.body?.cancel().catch(() => {});
            throw Error(etag ? "Too large" : "No ETag");
          }
          return { bytes: Buffer.from(await response.arrayBuffer()), etag };
        }),
      ),
    head: (key) =>
      existing(
        request("check", "HEAD", path(key), async (response) => {
          const size = response.headers.get("content-length");
          if (!size || !/^\d+$/.test(size)) throw Error("No size");
          return Number(size);
        }),
      ),
    remove: (key) => request("deletion", "DELETE", path(key), ignore),
    list(after, prefix) {
      const query = new URLSearchParams({
        "list-type": "2",
        "max-keys": String(PAGE),
        ...(after && { "continuation-token": after }),
        ...(prefix && { prefix }),
      });
      return request("listing", "GET", "?" + query, async (response) =>
        parseListing(await response.text()),
      );
    },
  };
}
