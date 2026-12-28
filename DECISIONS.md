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
