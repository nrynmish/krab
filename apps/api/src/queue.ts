import { createHash, randomUUID } from "node:crypto";
import {
  requireThat,
  type Build,
  type Engine,
} from "../../../packages/core/src/model";
export const digest = (s: string | Buffer) =>
  createHash("sha256").update(s).digest("hex");
export type Input = {
  path: string;
  text?: string;
  object?: string;
  sizeBytes?: number; // Older binary snapshots have no stored length.
};
export const MAX_INPUT_BYTES = 48 * 1024 * 1024;
export const MAX_TRANSPORT_BYTES = 72_000_000;
export class InputLimitError extends Error {
  readonly statusCode = 413;
}

export function fileWireBytes(path: string, bytes: number) {
  return (
    Buffer.byteLength(JSON.stringify({ path, data: "" })) +
    4 * Math.ceil(bytes / 3)
  );
}

// Reserve space for the fixed poll envelope (two UUIDs, hash, revision,
// engine and field names take under 300 bytes). Base64 padding is per file.
export class InputBudget {
  private count = 0;
  private raw = 0;
  private wire = 512;

  add(path: string, bytes: number) {
    if (++this.count > 200)
      throw new InputLimitError("Remove files to compile at most 200 files.");
    if (!Number.isSafeInteger(bytes) || bytes < 0)
      throw new InputLimitError("Invalid input size. Upload the asset again.");
    this.raw += bytes;
    if (this.raw > MAX_INPUT_BYTES)
      throw new InputLimitError(
        "Compilation inputs exceed 48 MiB. Remove files or compress assets and compile again.",
      );
    this.wire += fileWireBytes(path, bytes) + 1; // Include separator.
    if (this.wire > MAX_TRANSPORT_BYTES)
      throw new InputLimitError(
        "Encoded compilation request exceeds 72 MB. Remove files or compress assets.",
      );
  }
}

function checkInputs(inputs: Input[], legacy = false) {
  const budget = new InputBudget();
  for (const f of inputs) {
    if (f.object) {
      requireThat(
        legacy || f.sizeBytes !== undefined,
        409,
        "Missing asset size. Refresh and compile again.",
      );
      budget.add(f.path, f.sizeBytes ?? 0);
    } else budget.add(f.path, Buffer.byteLength(f.text ?? ""));
  }
}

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
  checkInputs(inputs);
  // Keep the v1 manifest stable when lengths are backfilled.
  const hash = digest(JSON.stringify(inputs, ["path", "text", "object"]));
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
export function complete(job: Job, message: string, artifact?: string) {
  job.log = message;
  job.status = artifact ? "ready" : "failed";
  job.artifact = artifact;
  job.inputs = [];
  delete job.lease;
  delete job.until;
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
  for (const j of jobs) {
    if (j.status !== "queued" || !versions[j.engine]) continue;
    // Recheck jobs persisted by earlier versions before allocating a lease.
    try {
      checkInputs(j.inputs, true);
    } catch (error) {
      if (!(error instanceof InputLimitError)) throw error;
      complete(j, error.message);
      continue;
    }
    j.worker = worker;
    j.version = versions[j.engine];
    j.status = "running";
    j.until = now + 30000;
    j.lease = randomUUID();
    j.attempts++;
    return j;
  }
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
