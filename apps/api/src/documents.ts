import * as Y from "yjs";
import { randomUUID, randomBytes } from "node:crypto";
import {
  requireThat,
  can,
  pathSchema,
  binary,
  source,
  storable,
  type Action,
  type FileInfo,
  type Invitation,
  type Person,
  type Role,
  type Project,
} from "../../../packages/core/src/model";
import {
  close,
  digest,
  enqueue,
  publicBuild,
  release,
  type Job,
} from "./queue";
export const token = () => randomBytes(32).toString("base64url");
type Entry = FileInfo & {
  base?: string;
  updates?: string[];
  object?: string;
  sizeBytes?: number;
};
export type RecordProject = {
  id: string;
  name: string;
  updated: number;
  revision: number;
  files: Entry[];
  members: { id: string; role: Role }[];
  invitations: (Invitation & { key: string })[];
  versions: {
    id: string;
    name: string;
    created: number;
    revision: number;
    files: Entry[];
  }[];
  jobs: Job[];
  workers: { id: string; user: string; key: string; name: string }[];
};
export type Workspace = {
  people: (Person & { subject: string })[];
  sessions: { key: string; id: string; expires: number }[];
  projects: RecordProject[];
  // Identifies the write that saved this state. Set by the store.
  writer?: string;
};
export const encode = (doc: Y.Doc) =>
  Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64");
export function readDoc(f: Entry) {
  requireThat(f.kind === "source" && f.base);
  const doc = new Y.Doc();
  for (const update of [f.base, ...(f.updates ?? [])])
    Y.applyUpdate(doc, Buffer.from(update, "base64"));
  return doc;
}
function sourceMatchesHistory(file: Entry) {
  try {
    const text = readDoc(file).getText("source");
    return text.length === file.text?.length && text.toString() === file.text;
  } catch {
    // A missing checkpoint or an unreadable update cannot be restored safely.
    return false;
  }
}
export function entry(path: string, text = ""): Entry {
  requireThat(Buffer.byteLength(text) <= 1000000, 413, "File too large");
  requireThat(storable(text), 400, "Unsupported characters in source text");
  text = text.replace(/\r\n?/g, "\n");
  const doc = new Y.Doc();
  doc.getText("source").insert(0, text);
  return {
    id: randomUUID(),
    path,
    kind: "source",
    text,
    base: encode(doc),
    updates: [],
  };
}
export function append(p: RecordProject, file: Entry, data: string) {
  const doc = readDoc(file);
  const before = encode(doc);
  Y.applyUpdate(doc, Buffer.from(data, "base64"));
  const after = encode(doc);
  if (before === after) return false;
  requireThat(after.length < 4000000, 413, "Document too large");
  const text = doc.getText("source");
  requireThat(
    text.toString().length === text.length,
    400,
    "Only plain source text is supported",
  );
  // A demo file may already contain them. Let its owner edit them out.
  requireThat(
    storable(text.toString()) || !storable(file.text ?? ""),
    400,
    "Unsupported characters in source text",
  );
  file.text = text.toString();
  file.updates!.push(data);
  if (file.updates!.length >= 32) {
    file.base = after;
    file.updates = [];
  }
  touch(p);
  return true;
}
function touch(p: RecordProject) {
  p.revision++;
  p.updated = Date.now();
}
export function createProject(
  id: string,
  name: string,
  template = "article",
): RecordProject {
  const article = String.raw`\documentclass[11pt]{article}
\usepackage{amsmath,graphicx}
\title{${name.replace(/[^a-zA-Z0-9 .,:-]/g, "")}}
\author{Research Group}
\date{\today}

\begin{document}
\maketitle

\begin{abstract}
We investigate how local interactions shape collective behaviour in complex systems. Using a simple model, we identify a transition between ordered and disordered states.
\end{abstract}

\section{Introduction}
The dynamics of a network depend on its structure and the strength of its connections. We study this relationship through a family of coupled oscillators.

\section{Model}
For each node, we define the phase evolution as
\begin{equation}
  \dot{\theta}_i = \omega_i + \frac{K}{N}
    \sum_{j=1}^{N}\sin(\theta_j-\theta_i).
\end{equation}

\section{Results}
Our simulations reveal a critical coupling strength above which coherent motion emerges.

\bibliographystyle{plain}
\bibliography{references}
\end{document}
`;
  const files =
    template === "blank"
      ? [
          entry(
            "main.tex",
            String.raw`\documentclass{article}
\begin{document}
Hello, world!
\end{document}
`,
          ),
        ]
      : [
          entry("main.tex", article),
          entry(
            "references.bib",
            "@book{strogatz,\n  title={Nonlinear Dynamics and Chaos},\n  author={Strogatz, Steven H.},\n  year={2015},\n  publisher={Westview Press}\n}\n",
          ),
          { id: randomUUID(), kind: "folder" as const, path: "figures" },
        ];
  return {
    id: randomUUID(),
    name,
    updated: Date.now(),
    revision: 1,
    files,
    members: [{ id, role: "Owner" }],
    invitations: [],
    versions: [],
    jobs: [],
    workers: [],
  };
}
export function access(s: Workspace, user: string, id: string) {
  const p = s.projects.find((p) => p.id === id);
  const role = p?.members.find((m) => m.id === user)?.role;
  requireThat(p && role, 404, "Project unavailable");
  return { p, role };
}
export function card(s: Workspace, p: RecordProject) {
  const { id, name, updated, revision } = p;
  return {
    id,
    name,
    updated,
    revision,
    excerpt:
      p.files.find((f) => f.path === "main.tex")?.text?.slice(0, 3000) ?? "",
    members: p.members.map((m) => ({
      ...m,
      name: s.people.find((u) => u.id === m.id)!.name,
    })),
  };
}
export function details(s: Workspace, user: string, id: string): Project {
  const { p, role } = access(s, user, id);
  return {
    ...card(s, p),
    files: p.files.map(({ id, path, kind, text }) => ({
      id,
      path,
      kind,
      text,
    })),
    builds: p.jobs.map(publicBuild).reverse(),
    versions: p.versions.map(({ files, ...v }) => v),
    invitations:
      role === "Owner"
        ? p.invitations
            .filter((i) => i.expires > Date.now())
            .map(({ key, ...i }) => i)
        : [],
    workers: p.workers
      .filter((w) => w.user === user || role === "Owner")
      .map(({ id, name }) => ({ id, name })),
  };
}
function checkpoint(p: RecordProject, name: string) {
  p.versions.unshift({
    id: randomUUID(),
    name,
    created: Date.now(),
    revision: p.revision,
    files: structuredClone(p.files),
  });
}
export function validate(files: Pick<Entry, "path" | "kind">[]) {
  requireThat(
    files.length <= 200 &&
      new Set(files.map((f) => f.path.toLowerCase())).size === files.length,
    409,
    "Duplicate path or too many files",
  );
  for (const f of files) {
    pathSchema.parse(f.path);
    requireThat(
      f.path.toLowerCase() !== "main.pdf",
      400,
      "main.pdf is reserved for build output",
    );
    if (f.path.includes("/"))
      requireThat(
        files.some(
          (d) =>
            d.kind === "folder" &&
            d.path === f.path.slice(0, f.path.lastIndexOf("/")),
        ),
        400,
        "Parent folder missing",
      );
    if (f.kind !== "folder")
      requireThat(
        (f.kind === "asset" ? binary : source).test(f.path),
        400,
        "Unsupported file type",
      );
  }
}
export function change(
  s: Workspace,
  user: string,
  id: string,
  a: Action,
  object?: string,
  sizes?: ReadonlyMap<string, number>,
) {
  const { p, role } = access(s, user, id);
  requireThat(can(role, a.op), 403, "Insufficient permission");
  switch (a.op) {
    case "delete":
      s.projects = s.projects.filter((x) => x !== p);
      return;
    case "rename":
      p.name = a.name;
      p.updated = Date.now();
      return;
    case "invite": {
      const key = token();
      p.invitations.push({
        id: randomUUID(),
        role: a.role,
        expires: Date.now() + 7 * 86400000,
        key: digest(key),
      });
      return key;
    }
    case "revoke":
      p.invitations = p.invitations.filter((i) => i.id !== a.id);
      return;
    case "member": {
      const m = p.members.find((m) => m.id === a.id);
      requireThat(m && m.role !== "Owner");
      if (a.role === "Remove") p.members = p.members.filter((x) => x !== m);
      else m.role = a.role;
      if (a.role !== "Editor")
        for (const w of p.workers.filter((w) => w.user === a.id))
          unpair(p, w.id);
      return;
    }
    case "pair": {
      const key = token();
      p.workers.push({
        id: randomUUID(),
        name: a.name,
        user,
        key: digest(key),
      });
      return key;
    }
    case "unpair":
      unpair(p, a.id);
      return;
    case "compile":
      requireThat(
        p.jobs.filter((j) => ["queued", "running"].includes(j.status)).length <
          5,
        429,
        "Queue full",
      );
      // Only backfill immutable object digests measured before this write.
      // Enqueue rejects any newly introduced asset with an unknown size.
      if (sizes)
        for (const file of p.files)
          if (file.object) file.sizeBytes ??= sizes.get(file.object);
      p.jobs.push(
        enqueue(
          id,
          p.revision,
          a.engine,
          p.files
            .filter((f) => f.kind !== "folder")
            .map(({ path, text, object, sizeBytes }) => ({
              path,
              text,
              object,
              sizeBytes,
            })),
        ),
      );
      return;
    case "cancel": {
      const j = p.jobs.find((j) => j.id === a.id);
      requireThat(j, 404, "Build not found");
      if (j.status === "cancelled") return;
      requireThat(
        j.status === "running" || j.status === "queued",
        409,
        "Build already finished",
      );
      j.status = "cancelled";
      j.inputs = [];
      close(j);
      return;
    }
    case "snapshot":
      checkpoint(p, a.name);
      return;
    case "restore": {
      const v = p.versions.find((v) => v.id === a.id);
      requireThat(
        v && a.revision === p.revision,
        409,
        "Project changed. Refresh and retry.",
      );
      // append mutates the update log until compaction. Keep history isolated.
      const restored = structuredClone(v.files);
      for (const file of restored) {
        file.id = randomUUID();
        if (file.kind !== "source") continue;
        // Older restores could have appended later edits to the saved log.
        requireThat(
          sourceMatchesHistory(file),
          409,
          `Inconsistent version history for ${file.path}. Try another version.`,
        );
        file.updates ??= [];
      }
      checkpoint(p, "Before restore");
      p.files = restored;
      break;
    }
    case "create":
      if (a.kind === "asset") requireThat(object);
      p.files.push(
        a.kind === "source"
          ? entry(a.path, a.data)
          : {
              id: randomUUID(),
              kind: a.kind,
              path: a.path,
              object,
              sizeBytes: object ? sizes?.get(object) : undefined,
            },
      );
      break;
    case "remove":
    case "move": {
      const file = p.files.find((f) => f.id === a.id);
      requireThat(
        file && file.path !== "main.tex",
        400,
        "main.tex is required",
      );
      const root = file.path;
      const matches = (f: Entry) =>
        f.path === root || f.path.startsWith(root + "/");
      if (a.op === "remove") p.files = p.files.filter((f) => !matches(f));
      else
        for (const f of p.files.filter(matches))
          f.path = a.path + f.path.slice(root.length);
      break;
    }
  }
  validate(p.files);
  touch(p);
}
function unpair(p: RecordProject, id: string) {
  for (const j of p.jobs) if (j.worker === id) release(j, "revoked");
  p.workers = p.workers.filter((w) => w.id !== id);
}
export function accept(s: Workspace, user: string, key: string) {
  for (const p of s.projects) {
    const i = p.invitations.find(
      (i) => i.key === digest(key) && i.expires > Date.now(),
    );
    if (!i) continue;
    if (!p.members.some((m) => m.id === user))
      p.members.push({ id: user, role: i.role });
    p.invitations = p.invitations.filter((x) => x !== i);
    return p.id;
  }
  requireThat(false, 410, "Invitation expired or revoked");
}
