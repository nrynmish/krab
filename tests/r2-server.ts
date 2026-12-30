// An object store for tests that speaks the part of the S3 API that KRAB uses.
// It checks signatures itself instead of trusting the client's signer, stores
// real bytes, and counts what Cloudflare would bill.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type RequestListener,
  type ServerResponse,
} from "node:http";
import { createServer as createSecureServer } from "node:https";
import type { AddressInfo } from "node:net";

export type Operation = "put" | "get" | "head" | "delete" | "list";
export type Count = { requests: number; billed: number };
export type Stored = { bytes: Buffer; modified: Date };
/** What happens to a request that has passed authentication. */
export type Fault = {
  /** Answer with this status. 401 and 403 are not billed. */
  status?: number;
  /** Cut the connection instead of answering. */
  reset?: boolean;
  /** Never answer. */
  stall?: boolean;
  /** Cut the connection in the middle of an object that is being read. */
  cut?: boolean;
  /** Hold the request until this resolves. */
  wait?: () => Promise<void>;
  /** Carry out the operation first, and only then fail or wait. */
  stored?: boolean;
};
type Options = {
  /** The Host that clients must send and sign. */
  host?: string;
  bucket?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  /** Serve HTTPS with this certificate, for clients in other processes. */
  tls?: { key: string; cert: string };
  port?: number;
  /** Most keys in one page of a listing. S3 may return fewer than asked for. */
  page?: number;
};

const sha256 = (data: string | Buffer) =>
  createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string) =>
  createHmac("sha256", key).update(data).digest();
/** RFC 3986, as signature version 4 wants it. */
const encode = (text: string) =>
  encodeURIComponent(text).replace(
    /[!'()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
  );
const escape = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
/** Carries the Host that a redirected request was meant for. */
const HOST = "x-test-host";
const etag = (bytes: Buffer) =>
  `"${createHash("md5").update(bytes).digest("hex")}"`;
const XML = '<?xml version="1.0" encoding="UTF-8"?>';

class S3Error extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

type Parsed = {
  path: string;
  query: [string, string][];
  header(name: string): string | undefined;
  /** Names of the x-amz- headers. */
  amz: string[];
};
function parse(req: IncomingMessage): Parsed {
  const [path, search = ""] = req.url!.split(/\?(.*)/s);
  try {
    return {
      path: decodeURIComponent(path),
      query: search
        .split("&")
        .filter(Boolean)
        .map((part) => {
          const [name, value = ""] = part.split(/=(.*)/s);
          return [decodeURIComponent(name), decodeURIComponent(value)];
        }),
      amz: Object.keys(req.headers).filter((name) => name.startsWith("x-amz-")),
      header: (name) => {
        const value =
          (name === "host" && req.headers[HOST]) || req.headers[name];
        return Array.isArray(value) ? value.join(",") : value;
      },
    };
  } catch {
    throw new S3Error(400, "InvalidURI", "Couldn't parse the specified URI.");
  }
}

/** Signature version 4, written from its specification. */
function authenticate(
  method: string,
  { path, query, header, amz }: Parsed,
  accessKeyId: string,
  secretAccessKey: string,
) {
  const denied = (message: string) => new S3Error(403, "AccessDenied", message);
  const authorization = header("authorization");
  if (!authorization) throw denied("Access Denied");
  const match =
    /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]*)\/([^/]+)\/aws4_request, ?SignedHeaders=([a-z0-9;-]+), ?Signature=([0-9a-f]{64})$/.exec(
      authorization,
    );
  if (!match)
    throw new S3Error(
      400,
      "AuthorizationHeaderMalformed",
      "The authorization header is malformed.",
    );
  const [, id, day, region, service, names, signature] = match;
  if (id !== accessKeyId)
    throw new S3Error(
      403,
      "InvalidAccessKeyId",
      "The access key ID you provided does not exist in our records.",
    );
  if (service !== "s3" || !["auto", "us-east-1", ""].includes(region))
    throw denied("Credential scope is not for this service");
  const date = header("x-amz-date") ?? "";
  const at = Date.parse(
    date.replace(/^(....)(..)(..)T(..)(..)(..)Z$/, "$1-$2-$3T$4:$5:$6Z"),
  );
  if (!at || !date.startsWith(day))
    throw denied("A valid X-Amz-Date is required");
  if (Math.abs(Date.now() - at) > 15 * 60_000)
    throw new S3Error(
      403,
      "RequestTimeTooSkewed",
      "The difference between the request time and the server's time is too large.",
    );
  const content = header("x-amz-content-sha256");
  if (!content)
    throw new S3Error(
      400,
      "InvalidRequest",
      "Missing required header for this request: x-amz-content-sha256",
    );
  const signed = names.split(";");
  if (signed.join() !== [...signed].sort().join())
    throw denied("Signed headers are not sorted");
  // Headers that change the meaning of the request must be covered.
  for (const name of ["host", ...amz])
    if (!signed.includes(name))
      throw denied(
        "There were headers present in the request which were not signed",
      );
  const canonical = [
    method,
    path.split("/").map(encode).join("/"),
    query
      .map(([name, value]) => [encode(name), encode(value)])
      .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : 1))
      .map((pair) => pair.join("="))
      .join("&"),
    ...signed.map(
      (name) => `${name}:${(header(name) ?? "").trim().replace(/\s+/g, " ")}`,
    ),
    "",
    names,
    content,
  ].join("\n");
  const scope = `${day}/${region}/${service}/aws4_request`;
  const text = ["AWS4-HMAC-SHA256", date, scope, sha256(canonical)].join("\n");
  const key = [day, region, service, "aws4_request"].reduce<string | Buffer>(
    hmac,
    "AWS4" + secretAccessKey,
  );
  if (!timingSafeEqual(hmac(key, text), Buffer.from(signature, "hex")))
    throw new S3Error(
      403,
      "SignatureDoesNotMatch",
      "The request signature we calculated does not match the signature you provided.",
    );
}

/** A fetch that takes requests for any host to a server without TLS. */
export const redirect = (url: string) =>
  ((input, init) => {
    const asked = new URL(String(input));
    const target = new URL(asked.pathname + asked.search, url);
    const headers = new Headers(init?.headers);
    // Node's fetch always sends the host of the URL, so pass on the real one.
    headers.set(HOST, asked.host);
    return fetch(target, { ...init, headers });
  }) as typeof fetch;

export async function r2Server({
  host,
  bucket = "krab-test",
  accessKeyId = "test-access-key",
  secretAccessKey = "test-secret-key",
  tls,
  port = 0,
  page = 1000,
}: Options = {}) {
  const objects = new Map<string, Stored>();
  const operations: Operation[] = ["put", "get", "head", "delete", "list"];
  const counts = Object.fromEntries(
    operations.map((op) => [op, { requests: 0, billed: 0 }]),
  ) as Record<Operation, Count>;
  const log: {
    op: Operation;
    key: string;
    status: number | "none";
    billed: boolean;
  }[] = [];
  type Rule = { op: Operation; key?: string; fault: Fault; left: number };
  const rules: Rule[] = [];

  function list({ query }: Parsed) {
    const get = (name: string) => query.find(([n]) => n === name)?.[1];
    const known =
      /^(list-type|max-keys|continuation-token|start-after|prefix|encoding-type|fetch-owner)$/;
    for (const [name] of query)
      if (!known.test(name))
        throw new S3Error(501, "NotImplemented", `${name} is not implemented`);
    const asked = get("max-keys") ?? "1000";
    if (!/^\d+$/.test(asked))
      throw new S3Error(400, "InvalidArgument", "Invalid max-keys");
    const max = Math.min(Number(asked), 1000);
    const token = get("continuation-token");
    let after = get("start-after") ?? "";
    if (token !== undefined) {
      const text = Buffer.from(token, "base64").toString();
      if (!text.startsWith("???>"))
        throw new S3Error(
          400,
          "InvalidArgument",
          "The continuation token provided is incorrect",
        );
      after = text.slice(4);
    }
    const bytes = (text: string) => Buffer.from(text);
    const keys = [...objects.keys()]
      .filter(
        (key) =>
          key.startsWith(get("prefix") ?? "") &&
          Buffer.compare(bytes(key), bytes(after)) > 0,
      )
      .sort((a, b) => Buffer.compare(bytes(a), bytes(b)));
    const shown = keys.slice(0, Math.min(max, page));
    const more = shown.length > 0 && keys.length > shown.length;
    // Tokens contain + and /, so clients have to encode them.
    const next = Buffer.from("???>" + shown.at(-1)).toString("base64");
    const url = get("encoding-type") === "url";
    return [
      XML +
        '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">',
      `<Name>${bucket}</Name><Prefix>${escape(get("prefix") ?? "")}</Prefix>`,
      `<KeyCount>${shown.length}</KeyCount><MaxKeys>${max}</MaxKeys>`,
      `<IsTruncated>${more}</IsTruncated>`,
      more ? `<NextContinuationToken>${next}</NextContinuationToken>` : "",
      ...shown.map((key) => {
        const { bytes, modified } = objects.get(key)!;
        return `<Contents><Key>${escape(url ? encode(key) : key)}</Key><LastModified>${modified.toISOString()}</LastModified><ETag>${escape(etag(bytes))}</ETag><Size>${bytes.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`;
      }),
      "</ListBucketResult>",
    ].join("");
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const chunks: Buffer[] = [];
    let complete = true;
    try {
      for await (const chunk of req) chunks.push(chunk);
    } catch {
      complete = false;
    }
    const body = Buffer.concat(chunks);
    const reply = (
      status: number,
      headers: Record<string, string | number> = {},
      content: string | Buffer = "",
    ) => {
      entry.status = status;
      res.writeHead(status, {
        "content-length": Buffer.byteLength(content),
        ...headers,
      });
      res.end(req.method === "HEAD" ? undefined : content);
    };
    const fail = (error: S3Error) =>
      reply(
        error.status,
        { "content-type": "application/xml" },
        `${XML}<Error><Code>${error.code}</Code><Message>${escape(error.message)}</Message></Error>`,
      );
    const methods: Record<string, Operation> = {
      PUT: "put",
      GET: "get",
      HEAD: "head",
      DELETE: "delete",
    };
    const [, first, key] = /^\/([^/?]*)\/?([^?]*)/.exec(req.url!) ?? [];
    const entry: (typeof log)[number] = {
      op:
        !key && req.method === "GET" ? "list" : (methods[req.method!] ?? "get"),
      key: decodeURIComponent(key ?? ""),
      status: "none",
      billed: false,
    };
    log.push(entry);
    counts[entry.op].requests++;
    // Everything that passes authentication counts, also if it fails later.
    const bill = () => {
      if (entry.op === "delete" || entry.billed) return;
      entry.billed = true;
      counts[entry.op].billed++;
    };
    const perform = (parsed: Parsed): (() => void) => {
      const missing = () =>
        new S3Error(404, "NoSuchKey", "The specified key does not exist.");
      if (entry.op === "list") {
        if (
          !parsed.query.some(([n, v]) => n === "list-type" && v === "2") ||
          req.method !== "GET"
        )
          throw new S3Error(501, "NotImplemented", "Only ListObjectsV2");
        const content = list(parsed);
        return () => reply(200, { "content-type": "application/xml" }, content);
      }
      if (!entry.key || !methods[req.method!] || parsed.query.length)
        throw new S3Error(501, "NotImplemented", "Not implemented");
      if (Buffer.byteLength(entry.key) > 1024)
        throw new S3Error(400, "KeyTooLongError", "Your key is too long");
      if (entry.op === "put") {
        const { header } = parsed;
        if (header("content-length") === undefined)
          throw new S3Error(
            411,
            "MissingContentLength",
            "You must provide the Content-Length HTTP header.",
          );
        const md5 = header("content-md5");
        if (md5 && md5 !== createHash("md5").update(body).digest("base64"))
          throw new S3Error(
            400,
            "BadDigest",
            "The Content-MD5 you specified did not match what we received.",
          );
        // Nothing can come between this and the write, as at R2.
        const now = objects.get(entry.key);
        const match = header("if-match"),
          none = header("if-none-match");
        if (none !== undefined && none !== "*")
          throw new S3Error(501, "NotImplemented", "Only If-None-Match: *");
        if (match !== undefined && !/^"[0-9a-f]{32}"$/.test(match))
          throw new S3Error(400, "InvalidArgument", "The ETag is not quoted");
        if (
          (none && now) ||
          (match !== undefined && (!now || etag(now.bytes) !== match))
        )
          throw new S3Error(
            412,
            "PreconditionFailed",
            "At least one of the pre-conditions you specified did not hold.",
          );
        objects.set(entry.key, { bytes: body, modified: new Date() });
        return () => reply(200, { etag: etag(body) });
      }
      const object = objects.get(entry.key);
      if (entry.op === "delete") {
        objects.delete(entry.key);
        return () => {
          entry.status = 204;
          res.writeHead(204).end();
        };
      }
      if (!object) throw missing();
      return () =>
        reply(
          200,
          {
            "content-type": "application/octet-stream",
            "content-length": object.bytes.length,
            "last-modified": object.modified.toUTCString(),
            etag: etag(object.bytes),
          },
          object.bytes,
        );
    };
    try {
      const parsed = parse(req);
      if (parsed.header("host") !== (host ?? defaultHost()))
        throw new S3Error(403, "AccessDenied", "Unknown host");
      authenticate(req.method!, parsed, accessKeyId, secretAccessKey);
      const rule = rules.find(
        (r) =>
          r.left > 0 && r.op === entry.op && (!r.key || r.key === entry.key),
      );
      if (rule) rule.left--;
      const fault = rule?.fault ?? {};
      const { status } = fault;
      if (status !== 401 && status !== 403) bill();
      // S3 does nothing with an upload that did not arrive in full.
      if (!complete) return;
      const content = parsed.header("x-amz-content-sha256");
      if (content !== "UNSIGNED-PAYLOAD" && content !== sha256(body))
        throw new S3Error(
          400,
          "XAmzContentSHA256Mismatch",
          "The provided 'x-amz-content-sha256' header does not match what was computed.",
        );
      if (decodeURIComponent(first) !== bucket)
        throw new S3Error(
          404,
          "NoSuchBucket",
          "The specified bucket does not exist.",
        );
      if (!fault.stored) await fault.wait?.();
      const refused = status && !fault.stored;
      const lost = (fault.reset || fault.stall) && !fault.stored;
      const answer = refused || lost ? undefined : perform(parsed);
      if (fault.stored) await fault.wait?.();
      if (fault.stall) return;
      if (fault.reset) return void req.socket.resetAndDestroy();
      if (status) return fail(new S3Error(status, "InjectedFault", "Injected"));
      if (fault.cut) {
        const { bytes } = objects.get(entry.key)!;
        res.writeHead(200, { "content-length": bytes.length });
        res.write(bytes.subarray(0, bytes.length / 2), () =>
          req.socket.resetAndDestroy(),
        );
        return;
      }
      answer!();
    } catch (error) {
      if (!complete) return;
      fail(
        error instanceof S3Error
          ? error
          : new S3Error(500, "InternalError", String(error)),
      );
    }
  }

  const listener: RequestListener = (req, res) => void handle(req, res);
  const server = tls
    ? createSecureServer(tls, listener)
    : createServer(listener);
  // A request that is cut off ends its connection, not the test.
  server.on("clientError", (_error, socket) => socket.destroy());
  await new Promise<void>((resolve) =>
    server.listen(port, "127.0.0.1", resolve),
  );
  const bound = (server.address() as AddressInfo).port;
  const defaultHost = () => (tls ? "localhost:" + bound : "r2.test");
  const url = `${tls ? "https://localhost" : "http://127.0.0.1"}:${bound}`;
  return {
    url,
    host: host ?? defaultHost(),
    bucket,
    accessKeyId,
    secretAccessKey,
    objects,
    counts,
    /** Every request, in the order of arrival. */
    log,
    /** Billed operations of each class. Deletions are free. */
    billed: () => ({
      classA: counts.put.billed + counts.list.billed,
      classB: counts.get.billed + counts.head.billed,
    }),
    /** Bytes of people's files. KRAB does not count its own small notes. */
    size: () =>
      [...objects]
        .filter(([key]) => !key.startsWith(".krab/"))
        .reduce((sum, [, { bytes }]) => sum + bytes.length, 0),
    /** Fail the next requests for an operation, optionally only for one key. */
    fault(
      op: Operation,
      fault: Fault,
      { times = 1, key }: { times?: number; key?: string } = {},
    ) {
      const rule = { op, key, fault, left: times };
      rules.push(rule);
      return { clear: () => void (rule.left = 0), left: () => rule.left };
    },
    /** For a client on this computer: https://host/ goes here. */
    fetch: redirect(url),
    async close() {
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await closed;
    },
  };
}
export type R2Server = Awaited<ReturnType<typeof r2Server>>;
