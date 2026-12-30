# KRAB decisions

## A single coordinator for the private beta
Serve the exported Next.js app, API and WebSocket endpoint on one origin. A single Fastify writer serializes mutations for this small team. Compare the database generation on every write to prevent two writers silently clobbering each other. PostgreSQL holds private workspace metadata, document checkpoints and updates. Use object storage for binary data. Local development can use SQLite and disk. Split hot documents out of the aggregate before scaling horizontally.

## Build protocol v1
A project editor pairs a worker with a random per-project credential. Only the digest is retained. Workers poll over HTTPS on explicit opt-in with available memory and engine versions. Pulling is the availability signal. Jobs use immutable source snapshots, a SHA-256 manifest digest and a fresh lease for each attempt. A 30 s lease renewed by heartbeat limits the effect of lost connections. Three abandoned attempts fail a build. Completion requires the current worker, project, lease and job. A revision change hides the old preview while retaining history. Worker output is untrusted and served only to members. No fallback to host shell execution.

## Validation
Run type checks and Vitest before commits. Run browser, database, TeX isolation and provider checks before beta. Keep credentials out of git. Git pushes and external publication are separate decisions.

## Identity and collaboration
Bind access to the OAuth provider and account ID. First login requires a founder entry or a single-use invitation valid for seven days. Sessions are random opaque cookies whose digests expire after seven days. Every room operation verifies membership and role. One Yjs document per source file receives incremental updates. Every 32 updates produce a new checkpoint. The server acknowledges only after a database write. Restoring a project assigns new file IDs so previous sockets cannot write into a restored document.

## Source and PDF previews
Until a current worker PDF exists, show an explicitly labelled approximation based on supported article markup and KaTeX. History selection is explicit. The assistant sends the active file or a bounded excerpt, selection and optional log to the configured provider only after Send. Replacement text requires a complete stream, explicit approval and unchanged local source.

## Worker isolation
Use a Docker-managed full TeX Live image and fixed launcher. Existing host binaries are detected for display only. This adds a Docker prerequisite and leaves native installation reuse open. Restrict builds to main.tex. Use 40% of one core as the conservative ceiling. Use 1 GiB maximum memory and pause at 85 °C on supported Linux thermal zones. The server accepts worker uploads only with live leases. Workers are trusted with source confidentiality and PDF correctness.

## Recovery and delivery
The archive command copies one consistent in-memory generation and referenced immutable objects. It omits live credentials and validates object hashes before restoring into an empty destination. A project export includes only current files. The single-writer deployment uses a static web build and one backend to keep session cookies and WebSocket authorization on the same origin. The UI uses custom Tailwind styles and Radix primitives. No separate component registry is required.

## Milestone 1 reliability

Keep saved versions immutable by deep-cloning the restored tree and checking Yjs replay against its text before replacing the workspace. Leave inconsistent legacy history intact for separate recovery. Keep pending editor updates in tab memory, scoped to the signed-in user, project and immutable file ID. This supports bounded replay after a storage failure without retaining private text in browser storage or merging edits into a replacement file.

Keep the runner's 48 MiB aggregate input budget and the agent's 72,000,000-byte response ceiling. Enforce both at the coordinator and worker boundaries. Cache binary lengths as optional metadata so older projects can be measured on demand and v1 manifest hashes remain stable. See [the protocol](docs/protocol.md) for rejection and retry behavior.

## R2 usage and limits

Count every R2 operation in PostgreSQL before it is sent, and refuse it at 80% of Cloudflare's free allowance. Counting first can only make usage look too high. One locked row orders all changes, which is enough for a single coordinator and stays correct when two overlap during a deployment. These tables are separate from the workspace row, because one save of the workspace for each download would be far more expensive. They are the first tables with migrations, which the coordinator applies when it starts.

If usage cannot be checked, files are unavailable. Accounts, projects and text editing do not depend on it. Local storage in development is not R2 and is not counted. See [storage](docs/storage.md).

**Changed.** Objects that nothing uses are now deleted after seven days. Before, they stayed forever, so a full bucket could never have recovered. Objects that KRAB did not upload itself are never deleted without an administrator's approval. The same holds if unusually much would go, or if nothing is in use at all: a mistake in the workspace must not empty the bucket. An approval covers exactly the objects that were shown. A database restored to a state more than seven days old may refer to objects that are gone, so keep archives.

Only one deployment may delete from a bucket. A marker in the bucket names its database by what the live connection shows, because anything stored in the database would be copied with it. The price is that a founder has to confirm the bucket after moving the database. If in doubt, files stay and cost space.

**Changed.** Founders are also administrators of the deployment. They see usage, computers and build states, but no project names, documents or logs of projects they are not a member of.

**Changed.** Uploads are now counted in batches, as reads already were. Before, each took the global lock twice, and 200 at once with a database 20 ms away made uploads and other people's reads fail. A limit for each person was slower and did not help when many people upload. More connections did not help either, because all wait for the same row. The price is that one failed transaction refuses all uploads in it.

**Changed.** A project export reads each object once and is prepared in an unnamed temporary file, which is sent only when it is complete. Memory holds at most eight objects for all exports, and access is checked again before sending. The price is disk space, at most 512 MiB for each of six exports, and a later start for projects with many distinct files. The temporary directory must be on disk, not in memory.

Alerts go through the HTTP API of Resend, which needs no new dependency. There was no email integration before.

## Requests

**Changed.** The coordinator checks session, membership and the founder's role before it reads a request, and the handlers check again. Fastify reads and parses a body before it calls the handler, also for unknown routes, so strangers could fill the memory. The default limit for a body is now 10 kB, and only routes that need more have more. Unknown routes under `/api/` answer 404 before the body, so `/api/admin` cannot be told from them. A refused request is not cut off if its size is within the limit, because the desktop app would take a revocation for a network failure.

## Computers belong to people

**Changed.** A worker is now paired with an account instead of one project, with a code that works once and for ten minutes. The code used to be the permanent key itself. A computer builds only for projects in which its person is an Owner or Editor, so sources reach no one who could not read them before. Keys of single projects keep working.

Sign-in with Google or GitHub happens in the browser, where the code is created. Google does not allow OAuth in embedded web views, and the app never needs a provider credential.

**Changed.** Opening an invitation asks before joining, and signing in with one no longer joins by itself. Joining as an Editor lets the project's builds run on that person's computers, which needs consent. The question also says that a Viewer's computers start to build if the owner makes them an Editor, because changing a role does not ask again. Members can now leave. The owner cannot, so that a project never loses its only owner.

**Changed.** The desktop app deletes its pairing only when the server says that the key was revoked (410 with a code). A 401 means that the server does not know the key now, which also happens while versions are replaced or after going back to an older one. The coordinator keeps the digests of revoked keys for this.
