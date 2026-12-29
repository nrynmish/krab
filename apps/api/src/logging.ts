import type { FastifyServerOptions } from "fastify";

type Failure = Error & {
  code?: unknown;
  statusCode?: unknown;
  query?: unknown;
  params?: unknown;
};
type SafeError = {
  type: string;
  message: string;
  stack: string;
  code?: string;
  statusCode?: number;
  cause?: SafeError;
};

// Copy named fields only. Database errors carry their parameters, which here
// means the whole workspace, in the message, the stack and own properties.
export function safeError(value: unknown, depth = 0): SafeError {
  if (!(value instanceof Error))
    return { type: typeof value, message: "", stack: "" };
  const error = value as Failure;
  const message = String(error.message);
  const query = error.query !== undefined || error.params !== undefined;
  // JSON.parse quotes the text it could not read, such as a token response.
  const parsing = error instanceof SyntaxError;
  // Auth.js wraps the original error in { err, ...provider data }.
  const cause =
    error.cause instanceof Error
      ? error.cause
      : (error.cause as { err?: unknown } | undefined)?.err;
  const at = error.stack?.indexOf(message) ?? -1;
  return {
    type: error.constructor?.name || error.name,
    message: query
      ? "Database query failed"
      : parsing
        ? "Could not parse the text"
        : message.slice(0, 300),
    code: typeof error.code === "string" ? error.code : undefined,
    statusCode:
      typeof error.statusCode === "number" ? error.statusCode : undefined,
    // Keep frames only. The text before them repeats the message.
    stack:
      at < 0
        ? ""
        : error
            .stack!.slice(at + message.length)
            .split("\n")
            .filter((line) => /^\s+at /.test(line))
            .slice(0, 12)
            .join("\n"),
    cause:
      cause instanceof Error && depth < 3
        ? safeError(cause, depth + 1)
        : undefined,
  };
}

// Headers and bodies are never logged. Query strings are dropped because the
// OAuth callback carries its authorization code there.
export function logging(
  level = "info",
  stream?: { write(line: string): void },
): FastifyServerOptions["logger"] {
  return {
    level,
    stream,
    serializers: {
      req: (req) => ({ method: req.method, url: req.url?.split("?")[0] }),
      err: (error) => safeError(error),
    },
  };
}
