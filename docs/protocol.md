# Coordinator contracts

The public types and runtime action validation live in [model.ts](../packages/core/src/model.ts). All project routes authorize against current membership. Browser writes require the configured Origin and the HTTP-only session cookie.

| Route | Behavior |
| --- | --- |
| GET /api/health | Liveness. Return 200 while the process answers, without touching the database |
| GET /api/ready | Readiness. Return 200 when the database answers and still matches the coordinator's generation, otherwise 503 |
| GET /api/session | Return sign-in options and, when authenticated, profile and authorized cards |
| POST /api/begin | Set a short-lived invitation cookie before OAuth |
| GET or POST /api/auth/* | Auth.js handlers for Google and GitHub |
| GET /api/finish | Exchange provider identity for an invite-gated session |
| POST /api/logout, /api/profile | Revoke current session or update display name |
| POST /api/projects, /api/accept | Create a private project or redeem a single-use invite |
| GET /api/projects/:id | Return project details and a change stamp. Pass the previous stamp as since to skip an unchanged payload |
| POST /api/projects/:id | Apply an Action. Only invitation and pairing creation return a secret key |
| GET /api/download/:id/pdf/:build, /api/download/:id/asset/:file | Retrieve an authorized object |
| GET /api/export/:id | Download the current source tree and base64 assets as JSON |
| POST /api/assist | Stream server-sent events for a validated selection and project revision |
| WS /api/live?project=…&file=… | One authenticated room for a source file |
| POST /api/worker | Project-scoped bearer token. Accepts poll, beat, finish and pause |

## Editor messages

All messages are JSON. The coordinator sends `init` with the authenticated `user` ID, base64 Yjs state, revision and role. The editor binds the Y.Text named `source`. An `edit` contains a sequence number and a base64 Yjs update. Only after persistence does the coordinator send `ack` with the sequence number and broadcast the edit. Duplicate updates do not advance the project revision. Presence uses cursor offsets and per-connection IDs. A `role` message updates editability. A `revision` message invalidates an old PDF when another file changes.

| Close code | Meaning | Editor behavior |
| --- | --- | --- |
| 1013 | Save failed. Later dependent frames on this connection are rejected too | Keep pending edits and attempt a fresh connection |
| 4003 | Authentication, authorization or update validation failed | Stop automatic retries |
| 4004 | The caller still has project access, but the source identity is gone | Stop automatic retries for that file and retain any draft separately |

The browser also retries transport closures 1000, 1001, 1005, 1006, 1011, 1012 and 1014. It allows 30 seconds for initialization or progress acknowledging pending updates. It retries up to five times, waiting 0.5, 1, 2, 4 and 8 seconds. The budget resets when all pending updates are acknowledged or after a stable 30-second connection with no edits pending. A successful handshake by itself cannot reset a failing save loop.

Replay requires the same authenticated user, project and file ID plus write access. The browser retains the draft in tab memory across editor replacement, blocks internal navigation and same-page history traversal while dirty, and requests a browser warning on unload. Recovery permits copying or downloading the draft, explicit discard, or manual retry for the same writable file. Reloading or closing the tab can lose unsaved work. Deploy the coordinator with the updated editor because the new client requires `init.user`.

A restore checks the expected project revision and verifies each saved source against its reconstructed Yjs text before saving the recovery copy. A mismatch returns HTTP 409 without changing the workspace. Restored entries receive fresh IDs and independent update logs.

## Worker messages

Pairing codes contain the coordinator origin, a hash sign and a random worker token. Only the token goes into the Authorization header after Bearer. Use HTTPS outside a local demo. Never include the token in a request URL.

1. Send poll with freeMiB and versions keyed by engine. A worker gets at most one live job. Waiting jobs use first compatible poll order. The response contains job set to null or a job with id, lease, engine, revision, hash and an array of files. Each file contains a relative path and base64 data.
2. Send beat with id and lease during execution. The agent renews every seven seconds. The lease expires after 30 seconds. A failed renewal stops the worker. A pause releases work for reassignment. A cancelled job rejects results.
3. Send finish with id, lease, log and optional base64 pdf. Omit pdf on failure. The server checks the PDF header and stores the artifact by SHA-256 digest. Historical jobs remain accessible by membership. The client chooses the latest ready PDF with the current revision unless a user deliberately opens history.

### Compilation input limits

A build accepts at most 200 files and 48 MiB (50,331,648 bytes) of combined UTF-8 source and decoded assets. Every path counts separately, even for duplicate content. The poll response and runner input each have a 72,000,000-byte limit. The coordinator counts `4 × ceil(bytes / 3)` base64 bytes per file, its JSON wrapper and separator, plus 512 bytes for the poll envelope. This leaves room for all permitted paths at the decoded limit.

The coordinator records decoded upload lengths. On first compilation it measures missing legacy lengths by object digest and rechecks permission and the final file tree inside the serialized write. A size violation returns HTTP 413 without creating a job. A concurrently introduced asset of unknown size returns 409 for a fresh request. Existing queued jobs are checked before leasing, then actual bytes are measured during delivery. An invalid job fails with a log and releases its lease and inputs. An agent that can identify the lease reports a validation failure through `finish` without a PDF. If no valid lease can be read, ordinary expiry and the three-attempt cap apply.

The manifest hash excludes cached lengths and identifies the immutable job inputs recorded by the coordinator. The worker currently trusts the HTTPS response. The coordinator trusts paired workers to produce correct PDFs. Neither the hash nor a PDF header check establishes that computation was correct.
