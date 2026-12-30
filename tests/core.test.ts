import { it, expect } from "vitest";
import { pathSchema, can } from "../packages/core/src/model";
import {
  enqueue,
  expire,
  authorize,
  claim,
  complete,
  preview,
  publicBuild,
} from "../apps/api/src/queue";
it("protects ownership and rejects unsafe paths", () => {
  for (const p of [
    "/etc/passwd",
    "../x",
    "a//b",
    "x/../../b",
    "C:\\x",
    ".env",
    "x%00",
  ])
    expect(pathSchema.safeParse(p).success).toBe(false);
  expect(can("Viewer", "compile")).toBe(false);
  expect(can("Editor", "restore")).toBe(false);
  expect(can("Owner", "invite")).toBe(true);
  expect(can("Owner", "leave")).toBe(false);
  expect(can("Editor", "leave")).toBe(true);
  expect(can("Viewer", "leave")).toBe(true);
  expect(can(undefined, "leave")).toBe(false);
});
it("records when a build ran, only for attempts that reported", () => {
  const job = enqueue("p", 2, "lualatex", [{ path: "main.tex", text: "test" }]);
  const tools = { lualatex: "1.0" };
  expect(publicBuild(job)).not.toHaveProperty("started");
  claim([job], "A", tools, 2048, 1);
  expect(publicBuild(job).started).toBe(1);
  expire([job], 40000);
  expect(job.status).toBe("queued");
  expect(publicBuild(job)).not.toHaveProperty("started");
  claim([job], "B", tools, 2048, 50000);
  complete(job, "done", "pdf");
  expect(publicBuild(job)).toMatchObject({ started: 50000 });
  expect(publicBuild(job).finished).toBeGreaterThan(50000);
});
it("leases once, retries abandoned jobs and fences expired results", () => {
  const job = enqueue("p", 2, "lualatex", [{ path: "main.tex", text: "test" }]);
  const q = [job],
    tools = { lualatex: "1.0" };
  expect(claim(q, "A", {}, 2048)).toBeUndefined();
  expect(claim(q, "A", tools, 10)).toBeUndefined();
  const lease = claim(q, "A", tools, 2048, 1)!.lease!;
  expect(claim(q, "B", tools, 2048, 100)).toBeUndefined();
  expect(claim(q, "B", tools, 2048, 31000)?.id).toBe(job.id);
  expect(() => authorize(job, "A", lease, 32000)).toThrow();
  authorize(job, "B", job.lease!, 32000);
  expect(publicBuild(job)).not.toHaveProperty("lease");
  job.status = "ready";
  job.artifact = "pdf";
  expect(preview(q, 3)).toBeUndefined();
  expect(preview(q, 2)).toBe(job);
});
