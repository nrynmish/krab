import { createHash, randomUUID } from "node:crypto";
import {
  requireThat,
  type Build,
  type Engine,
} from "../../../packages/core/src/model";
export const digest = (s: string | Buffer) =>
  createHash("sha256").update(s).digest("hex");
// A build log may contain characters that the database cannot store. Refusing
// it would lose the result, so replace them.
export const sanitize = (text: string) =>
  text.replace(/[\0\p{Cs}]/gu, "\uFFFD");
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

export const LEASE_MS = 30000;
export const MAX_ATTEMPTS = 3;
export const MAX_REFUNDS = 10;

// Why a lease ended without a result. The value tells whether the cause may
// give the attempt back and what the project is told.
const causes = {
  expired: [false, "Worker disconnected or timed out."],
  // A worker gave the job up without a reason that excuses it.
  released: [false, "The worker released the build."],
  paused: [true, "The worker was paused."],
  machine: [true, "The worker's computer could not run the build."],
  undelivered: [true, "The build did not reach the worker."],
  revoked: [true, "The worker was revoked."],
  outage: [true, "The coordinator was unavailable."],
  input: [true, "Unable to read a compilation input."],
} as const satisfies Record<string, readonly [boolean, string]>;
export type Cause = keyof typeof causes;

export type Job = Build & {
  inputs: Input[];
  // Who asked for the build. Absent in older ones.
  user?: string;
  until?: number;
  lease?: string;
  // The worker's session that claimed the job. Set and cleared with the lease.
  session?: string;
  // The lease whose result a worker delivered. Set only by an accepted finish.
  accepted?: string;
  // Claims that count towards the limit. Refunded ones have been taken off.
  attempts: number;
  // The leases that gave their attempt back.
  refunds?: { lease: string; cause: Cause }[];
};
export function enqueue(
  project: string,
  revision: number,
  engine: Engine,
  inputs: Input[],
  user?: string,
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
    user,
    status: "queued",
    log: "",
    attempts: 0,
  };
}
export function close(job: Job) {
  delete job.lease;
  delete job.until;
  delete job.session;
}
export function complete(job: Job, message: string, artifact?: string) {
  job.log = message;
  job.status = artifact ? "ready" : "failed";
  job.artifact = artifact;
  job.finished = Date.now();
  job.inputs = [];
  close(job);
}
// End the current lease without a result. The refund, the end of the lease and
// the next status are one change, so a lease that has ended cannot pay twice and
// neither can a build that has a result.
export function release(j: Job, cause: Cause, now = Date.now()) {
  if (j.status !== "running") return;
  const [excused, reason] = causes[cause];
  const refunds = j.refunds ?? [];
  const spent = refunds.length >= MAX_REFUNDS;
  const { lease } = j;
  if (excused && !spent && lease && !refunds.some((r) => r.lease === lease)) {
    j.refunds = [...refunds, { lease, cause }];
    j.attempts--;
  }
  close(j);
  delete j.started;
  const counted =
    excused && spent
      ? ` This attempt counts because ${MAX_REFUNDS} earlier ones did not.`
      : "";
  if (j.attempts >= MAX_ATTEMPTS) {
    j.status = "failed";
    j.finished = now;
    j.inputs = [];
    j.log = `${reason}${counted} Gave up after ${MAX_ATTEMPTS} attempts. Fix the cause and retry the build.`;
  } else {
    j.status = "queued";
    j.log = `${reason}${counted} Waiting for a worker.`;
  }
}
// The coordinator could not renew leases until `since`, so an older one may have
// ended through no fault of its worker.
export const interrupted = (j: Job, since: number) =>
  j.until! - LEASE_MS < since;
export const overdue = (j: Job, now = Date.now()) =>
  j.status === "running" &&
  // A lease cannot last longer than this unless the clock was set back.
  ((j.until ?? 0) <= now || j.until! > now + LEASE_MS);
export function expire(jobs: Job[], now = Date.now(), since = 0) {
  for (const j of jobs) {
    if (!overdue(j, now)) continue;
    if (j.until! > now) j.until = now + LEASE_MS;
    else release(j, interrupted(j, since) ? "outage" : "expired", now);
  }
}
export function claim(
  jobs: Job[],
  worker: string,
  versions: Partial<Record<Engine, string>>,
  freeMiB: number,
  now = Date.now(),
  { since, session }: { since?: number; session?: string } = {},
) {
  expire(jobs, now, since);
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
    j.started = now;
    j.until = now + LEASE_MS;
    j.lease = randomUUID();
    j.session = session;
    j.log = "";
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
// A worker that never got the reply to its finish asks with its next beat. This
// only reports what happened. The lease stays closed and a repeated finish is
// still refused.
export function delivered(j: Job | undefined, worker: string, lease: string) {
  return !!j && j.worker === worker && j.accepted === lease;
}
export function preview(builds: Build[], revision: number) {
  return builds.find(
    (b) => b.revision === revision && b.status === "ready" && b.artifact,
  );
}
export function publicBuild({
  inputs,
  user,
  until,
  lease,
  session,
  accepted,
  attempts,
  refunds,
  ...b
}: Job): Build {
  return b;
}
