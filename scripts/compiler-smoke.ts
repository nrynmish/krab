// Check the real coordinator wire format against the Python staging boundary.
// No TeX command is launched and no worker credentials leave the process.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import Fastify from "fastify";
import { createProject } from "../apps/api/src/documents";
import {
  digest,
  enqueue,
  MAX_INPUT_BYTES,
  MAX_TRANSPORT_BYTES,
  type Input,
} from "../apps/api/src/queue";
import { local, sqlite, store } from "../apps/api/src/storage";
import { workerAPI } from "../apps/api/src/workers";

const dir = mkdtempSync(tmpdir() + "/krab-stage-");
const objects = local(dir);
const db = await store(sqlite());
const app = Fastify();
try {
  const text = "π";
  const inputs: Input[] = [{ path: "main.tex", text }];
  let remaining = MAX_INPUT_BYTES - Buffer.byteLength(text);
  // Maximal paths, repeated digests and two padding bytes per full chunk.
  const chunk = Math.floor(remaining / 199 / 3) * 3 + 1;
  const shared = await objects.put(Buffer.alloc(chunk));
  for (let i = 0; i < 199; i++) {
    const sizeBytes = i === 198 ? remaining : chunk;
    inputs.push({
      path: String(i).padStart(176, "x") + ".png",
      object:
        sizeBytes === chunk
          ? shared
          : await objects.put(Buffer.alloc(sizeBytes)),
      sizeBytes,
    });
    remaining -= sizeBytes;
  }
  await db.write((s) => {
    const p = createProject("owner", "Boundary");
    p.workers.push({
      id: "worker",
      user: "owner",
      name: "test",
      key: digest("local"),
    });
    p.jobs.push(enqueue(p.id, p.revision, "pdflatex", inputs));
    s.projects.push(p);
  });
  workerAPI(app, db, objects);
  const response = await app.inject({
    method: "POST",
    url: "/api/worker",
    headers: { authorization: "Bearer local" },
    payload: { op: "poll", freeMiB: 2048, versions: { pdflatex: "test" } },
  });
  assert.equal(response.statusCode, 200);
  assert.ok(response.rawPayload.length <= MAX_TRANSPORT_BYTES);
  const poll = dir + "/poll.json";
  writeFileSync(poll, response.rawPayload);
  const staged = spawnSync(
    "python3",
    [
      "-c",
      `
import runner, sys, tempfile
from pathlib import Path
with open(sys.argv[1], "rb") as response:
    job = runner.read_job(response)["job"]
with tempfile.TemporaryDirectory() as directory:
    root = Path(directory)
    runner.stage(job["files"], root)
    paths = list(root.iterdir())
    assert len(paths) == 200
    assert (root / "main.tex").read_text(encoding="utf-8") == "π"
    assert sum(path.stat().st_size for path in paths) == runner.MAX_INPUT_BYTES == int(sys.argv[2])
`,
      poll,
      String(MAX_INPUT_BYTES),
    ],
    { cwd: "apps/agent/sandbox", timeout: 30000, stdio: "inherit" },
  );
  if (staged.error) throw staged.error;
  assert.equal(staged.status, 0);
  console.log(
    `Staged 200 files, ${MAX_INPUT_BYTES} source and asset bytes, ${response.rawPayload.length} poll bytes.`,
  );
} finally {
  await app.close();
  await db.close();
  rmSync(dir, { recursive: true, force: true });
}
