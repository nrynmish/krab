import { existsSync, createReadStream, statSync } from "node:fs";
import { resolve, extname, sep } from "node:path";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { notFound } from "./bodies";
export function serve(app: FastifyInstance, root = resolve("apps/web/out")) {
  const mime: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript",
    ".css": "text/css",
    ".woff2": "font/woff2",
    ".woff": "font/woff",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".txt": "text/plain",
  };
  // Like every other method, and like what is hidden from most people.
  const onRequest = async (req: FastifyRequest) =>
    notFound((req.params as { "*": string })["*"].startsWith("api/"));
  app.get("/*", { logLevel: "warn", onRequest }, async (req, res) => {
    const path = resolve(
      root,
      (req.params as { "*": string })["*"] || "index.html",
    );
    if (
      !path.startsWith(root + sep) ||
      !existsSync(path) ||
      !statSync(path).isFile()
    )
      return res.status(404).send();
    return res
      .type(mime[extname(path)] || "application/octet-stream")
      .send(createReadStream(path));
  });
}
