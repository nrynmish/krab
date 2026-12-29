import Fastify from "fastify";
import { expect, it, onTestFinished } from "vitest";
import { createProject } from "../apps/api/src/documents";
import {
  claim,
  digest,
  enqueue,
  fileWireBytes,
  MAX_INPUT_BYTES,
  MAX_TRANSPORT_BYTES,
  type Input,
} from "../apps/api/src/queue";
import { sqlite, store, type Objects } from "../apps/api/src/storage";
import { workerAPI } from "../apps/api/src/workers";

const poll = { op: "poll", freeMiB: 2048, versions: { pdflatex: "2026" } };
const main = { path: "main.tex", text: "π" };
const asset = { path: "image.png", object: "asset" };
const build = (inputs: Input[]) => enqueue("p", 2, "pdflatex", inputs);

it("counts UTF-8 sources and each binary path, preserving v1 snapshot hashes", () => {
  const inputs = [
    main,
    ...Array.from({ length: 8 }, (_, i) => ({
      ...asset,
      path: i + ".png",
      sizeBytes: 6_000_000,
    })),
    { ...asset, sizeBytes: MAX_INPUT_BYTES - 48_000_000 - 2 },
  ];
  expect(build(inputs).hash).toBe(
    digest(
      JSON.stringify(
        inputs.map(({ path, text, object }: Input) => ({ path, text, object })),
      ),
    ),
  );
  expect(() => build([...inputs, { path: "more.tex", text: "a" }])).toThrow(
    /48 MiB/,
  );
  expect(() => build([main, asset])).toThrow(/Missing asset size/);
  expect(() => build([main, { ...asset, sizeBytes: -1 }])).toThrow(
    /Invalid input size/,
  );
});

it("includes per-file padding, path bytes and JSON overhead up to 200 files", () => {
  for (const bytes of [0, 1, 2, 3, 4, 4097]) {
    const path = "folder/My image.png";
    const data = Buffer.alloc(bytes).toString("base64");
    expect(fileWireBytes(path, bytes)).toBe(
      Buffer.byteLength(JSON.stringify({ path, data })),
    );
  }
  const inputs = Array.from({ length: 200 }, (_, i) => ({
    ...asset,
    path: String(i).padStart(176, "x") + ".png",
    sizeBytes: 1,
  }));
  // Maximal valid paths and worst-case base64 padding remain within the poll limit.
  const worst =
    512 +
    200 * (fileWireBytes(inputs[0].path, 1) + 1) +
    4 * Math.ceil(MAX_INPUT_BYTES / 3);
  expect(worst).toBeLessThan(MAX_TRANSPORT_BYTES);
  expect(build(inputs).status).toBe("queued");
  expect(() => build([...inputs, main])).toThrow(/200 files/);
});

it("fails oversized persisted jobs before leasing and continues to the next job", () => {
  const invalid = build([main]);
  invalid.inputs.push({ ...asset, sizeBytes: MAX_INPUT_BYTES });
  const valid = build([main]);
  expect(claim([invalid, valid], "w", poll.versions, poll.freeMiB)).toBe(valid);
  expect(invalid).toMatchObject({ status: "failed", attempts: 0, inputs: [] });
  expect(invalid.log).toMatch(/48 MiB/);
  expect(invalid.lease).toBeUndefined();
});

async function setup(inputs: Input[], get: Objects["get"]) {
  const db = await store(sqlite());
  const app = Fastify();
  onTestFinished(async () => {
    await app.close();
    await db.close();
  });
  await db.write((s) => {
    const p = createProject("owner", "test");
    p.workers.push({
      id: "w",
      name: "worker",
      user: "owner",
      key: digest("paired"),
    });
    const job = enqueue(p.id, p.revision, "pdflatex", [main]);
    // Seed a pre-migration queued job directly, bypassing current enqueue checks.
    job.inputs.push(...inputs);
    p.jobs.push(job);
    s.projects.push(p);
  });
  workerAPI(app, db, {
    get,
    put: async () => {
      throw Error("Unexpected PDF");
    },
  });
  const send = (payload: object) =>
    app.inject({
      url: "/api/worker",
      method: "POST",
      headers: { authorization: "Bearer paired" },
      payload,
    });
  return { send, job: () => db.read().projects[0].jobs[0] };
}

it("measures actual stored bytes before sending legacy or understated inputs", async () => {
  const bytes = Buffer.alloc(6_000_000);
  const inputs = Array.from({ length: 9 }, (_, i) => ({
    ...asset,
    path: i + ".png",
    sizeBytes: i === 0 ? 1 : undefined,
  }));
  const { send, job } = await setup(inputs, async () => bytes);
  expect((await send(poll)).json()).toEqual({ job: null });
  expect(job()).toMatchObject({ status: "failed", attempts: 1, inputs: [] });
  expect(job().log).toMatch(/48 MiB/);
  expect(job().lease).toBeUndefined();
  expect(job().until).toBeUndefined();
  expect((await send(poll)).json()).toEqual({ job: null });
});

it("requeues without stranding a lease or exposing storage errors when an input cannot be read", async () => {
  const { send, job } = await setup([asset], async () => {
    throw Error("private details");
  });
  expect((await send(poll)).json()).toEqual({ job: null });
  expect(job()).toMatchObject({ status: "queued", attempts: 0 });
  expect(job().log).toMatch(/^Unable to read a compilation input/);
  expect(job().log).not.toContain("private details");
  expect(job().lease).toBeUndefined();
});

it("fences a superseded lease during loading and records a worker rejection once", async () => {
  let first = true;
  const { send, job } = await setup([asset], async () => {
    if (first) {
      first = false;
      await send({ op: "pause" });
    }
    return Buffer.from("a");
  });
  expect((await send(poll)).statusCode).toBe(409);
  expect(job().status).toBe("queued");
  const next = (await send(poll)).json().job;
  expect(next.files[1]).toEqual({ path: "image.png", data: "YQ==" });
  const rejection = {
    op: "finish",
    id: next.id,
    lease: next.lease,
    log: "Compilation inputs exceed 48 MiB.",
  };
  expect((await send(rejection)).statusCode).toBe(200);
  expect(job()).toMatchObject({
    status: "failed",
    log: rejection.log,
    inputs: [],
  });
  expect(job().lease).toBeUndefined();
  expect(job().until).toBeUndefined();
  expect((await send(rejection)).statusCode).toBe(409);
  expect((await send(poll)).json()).toEqual({ job: null });
});
