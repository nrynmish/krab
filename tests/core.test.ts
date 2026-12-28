import { it, expect } from "vitest";
import { pathSchema, can } from "../packages/core/src/model";
import {
  enqueue,
  authorize,
  claim,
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
