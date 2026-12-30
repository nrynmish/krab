// A coordinator process with one project, for tests/bodies.test.ts to measure.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { api } from "../apps/api/src/app";
import { createProject } from "../apps/api/src/documents";
import { login } from "../apps/api/src/identity";
import { digest, enqueue } from "../apps/api/src/queue";
import { retire } from "../apps/api/src/revocations";
import { serve } from "../apps/api/src/static";
import { sqlite, store } from "../apps/api/src/storage";
import { memory, origin } from "./coordinator";

process.env.AUTH_GITHUB_ID = process.env.AUTH_GITHUB_SECRET = "test";
const db = await store(sqlite());
// Everyone's session key is their name.
const ids = await db.write((s) => {
  const people = ["owner", "editor", "viewer", "stranger", "founder"];
  const [owner, editor, viewer] = people.map((name) => {
    const { id } = login(s, "github:" + name, name, true);
    s.sessions.at(-1)!.key = digest(name);
    return id;
  });
  const p = createProject(owner, "Paper", "blank");
  p.members.push(
    { id: editor, role: "Editor" },
    { id: viewer, role: "Viewer" },
  );
  p.workers.push({
    id: crypto.randomUUID(),
    name: "Laptop",
    user: owner,
    key: digest("one"),
  });
  p.jobs.push(
    enqueue(p.id, p.revision, "pdflatex", [{ path: "main.tex", text: "" }]),
  );
  retire(s, [digest("gone")]);
  s.projects.push(p);
  return { project: p.id, file: p.files[0].id };
});
const app = await api(
  db,
  memory(),
  {
    origin,
    secret: "test",
    providers: ["github"],
    founders: ["github:founder"],
    models: ["model"],
  },
  async (_model, _system, context) => {
    const encoder = new TextEncoder();
    // The size of the request, and the end only after a while.
    return new Response(
      new ReadableStream({
        start(out) {
          out.enqueue(encoder.encode(`data: ${context.length}\n\n`));
          setTimeout(() => {
            out.enqueue(encoder.encode("data: [DONE]\n\n"));
            out.close();
          }, 300);
        },
      }),
    );
  },
);
const root = mkdtempSync(tmpdir() + "/krab-");
writeFileSync(root + "/index.html", "<title>KRAB</title>");
serve(app, root);
process.once("exit", () => rmSync(root, { recursive: true, force: true }));
process.once("disconnect", () => process.exit());
// The most memory that this process has ever used, in megabytes.
process.on("message", () =>
  process.send!(Math.round(process.resourceUsage().maxRSS / 1000)),
);
await app.listen({ host: "127.0.0.1", port: 0 });
process.send!({ port: (app.server.address() as AddressInfo).port, ...ids });
