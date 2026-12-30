import { z } from "zod";
export const engines = ["pdflatex", "xelatex", "lualatex"] as const;
export type Engine = (typeof engines)[number];
export type Role = "Owner" | "Editor" | "Viewer";
export type Person = { id: string; name: string };
export type Member = Person & { role: Role };
// PostgreSQL cannot store NUL or a lone surrogate in JSON.
export const storable = (text: string) => !/[\0\p{Cs}]/u.test(text);
export const title = z.string().trim().min(1).max(90).refine(storable);
export const pathSchema = z
  .string()
  .max(180)
  .regex(/^[\w-][\w. -]*(\/[\w-][\w. -]*)*$/)
  .refine((s) => !s.split("/").some((p) => p.endsWith(".") || p.endsWith(" ")));
export const source = /\.(tex|bib|sty|cls|txt|bst|csv|dat)$/i;
export const binary = /\.(pdf|png|jpg|jpeg|webp)$/i;
export type FileInfo = {
  id: string;
  path: string;
  kind: "source" | "folder" | "asset";
  text?: string;
};
export type Card = {
  id: string;
  name: string;
  updated: number;
  revision: number;
  members: Member[];
  excerpt: string;
};
export type Invitation = { id: string; role: Role; expires: number };
/** What someone sees before they decide about an invitation. */
export type Offer = {
  id: string;
  name: string;
  role: Role;
  inviter: string;
  /** They are in the project already, so there is nothing to decide. */
  member: boolean;
};
export type Build = {
  id: string;
  project: string;
  revision: number;
  hash: string;
  engine: Engine;
  created: number;
  // Set when a worker takes the job, and when it reports or the attempts run
  // out. Absent in older builds.
  started?: number;
  finished?: number;
  status: "queued" | "running" | "failed" | "ready" | "cancelled";
  log: string;
  worker?: string;
  version?: string;
  artifact?: string;
};
export type Project = Card & {
  files: FileInfo[];
  builds: Build[];
  versions: { id: string; name: string; revision: number; created: number }[];
  invitations: Invitation[];
  workers: {
    id: string;
    name: string;
    status?: "Offline" | "Available" | "Busy" | "Paused" | "Unknown";
    engines?: string[];
    // Whose account this computer belongs to. Absent if it was paired with the
    // project alone.
    member?: string;
  }[];
};
/** A computer that builds for every project its person may edit. */
export type Device = Project["workers"][number] & { created: number };
export type Client = {
  me: Person;
  projects: Card[];
  models: string[];
  providers: string[];
  /** May open the administration page. The server checks again. */
  admin?: boolean;
};
export type Peer = Person & {
  connection: string;
  anchor?: number;
  head?: number;
};
export const action = z.discriminatedUnion("op", [
  z.object({ op: z.literal("rename"), name: title }),
  z.object({ op: z.literal("delete") }),
  z.object({ op: z.literal("invite"), role: z.enum(["Viewer", "Editor"]) }),
  z.object({ op: z.literal("revoke"), id: z.uuid() }),
  z.object({
    op: z.literal("member"),
    id: z.uuid(),
    role: z.enum(["Viewer", "Editor", "Remove"]),
  }),
  z.object({
    op: z.literal("create"),
    path: pathSchema,
    kind: z.enum(["source", "folder", "asset"]),
    data: z.string().max(8000000).optional(),
  }),
  z.object({ op: z.literal("move"), id: z.uuid(), path: pathSchema }),
  z.object({ op: z.literal("remove"), id: z.uuid() }),
  z.object({ op: z.literal("snapshot"), name: title }),
  z.object({
    op: z.literal("restore"),
    id: z.uuid(),
    revision: z.number().int(),
  }),
  z.object({ op: z.literal("compile"), engine: z.enum(engines) }),
  z.object({ op: z.literal("cancel"), id: z.uuid() }),
  z.object({ op: z.literal("pair"), name: title }),
  z.object({ op: z.literal("unpair"), id: z.uuid() }),
  z.object({ op: z.literal("leave") }),
]);
export type Action = z.infer<typeof action>;
export function can(role: Role | undefined, op: Action["op"]) {
  // A project always keeps its owner.
  if (op === "leave") return !!role && role !== "Owner";
  if (!role || role === "Viewer") return false;
  return (
    role === "Owner" ||
    ![
      "rename",
      "delete",
      "invite",
      "revoke",
      "member",
      "restore",
      "unpair",
    ].includes(op)
  );
}
export function requireThat(
  condition: unknown,
  status = 400,
  message = "Invalid request",
): asserts condition {
  if (!condition)
    throw Object.assign(new Error(message), { statusCode: status });
}
