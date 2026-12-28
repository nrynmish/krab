import { createHash, randomUUID } from "node:crypto";
import {
  requireThat,
  type Build,
  type Engine,
} from "../../../packages/core/src/model";
export const digest = (s: string | Buffer) =>
  createHash("sha256").update(s).digest("hex");
export type Input = { path: string; text?: string; object?: string };
export type Job = Build & {
  inputs: Input[];
  until?: number;
  lease?: string;
  attempts: number;
};
export function enqueue(
  project: string,
  revision: number,
  engine: Engine,
  inputs: Input[],
): Job {
  const hash = digest(JSON.stringify(inputs));
  return {
    id: randomUUID(),
    created: Date.now(),
    project,
    revision,
    hash,
    engine,
    inputs,
    status: "queued",
    log: "",
    attempts: 0,
  };
}
export function expire(jobs: Job[], now = Date.now(), worker?: string) {
  for (const j of jobs)
    if (
      j.status === "running" &&
      ((j.until ?? 0) <= now || j.worker === worker)
    ) {
      j.status = j.attempts >= 3 ? "failed" : "queued";
      if (j.status === "failed") j.inputs = [];
      j.log = "Worker disconnected or timed out.";
      delete j.lease;
      delete j.until;
    }
}
export function claim(
  jobs: Job[],
  worker: string,
  versions: Partial<Record<Engine, string>>,
  freeMiB: number,
  now = Date.now(),
) {
  expire(jobs, now);
  if (
    freeMiB < 1024 ||
    jobs.some((j) => j.status === "running" && j.worker === worker)
  )
    return;
  const j = jobs.find((j) => j.status === "queued" && versions[j.engine]);
  if (!j) return;
  j.worker = worker;
  j.version = versions[j.engine];
  j.status = "running";
  j.until = now + 30000;
  j.lease = randomUUID();
  j.attempts++;
  return j;
}
export function authorize(
  j: Job | undefined,
  worker: string,
  lease: string,
  now = Date.now(),
): asserts j is Job {
  requireThat(
    j &&
      j.worker === worker &&
      j.status === "running" &&
      j.lease === lease &&
      j.until! > now,
    409,
    "Lease expired",
  );
}
export function preview(builds: Build[], revision: number) {
  return builds.find(
    (b) => b.revision === revision && b.status === "ready" && b.artifact,
  );
}
export function publicBuild({
  inputs,
  until,
  lease,
  attempts,
  ...b
}: Job): Build {
  return b;
}
