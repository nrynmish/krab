# Coordinator contracts

The public types and runtime action validation live in [model.ts](../packages/core/src/model.ts). All project routes authorize against current membership. Browser writes require the configured Origin and the HTTP-only session cookie.

| Route | Behavior |
| --- | --- |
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

All messages are JSON. The server sends init with base64 Yjs state, revision and role. The editor binds the Y.Text named source. Client edits include type edit, a sequence number and a base64 update. The server commits before acknowledging the sequence number and broadcasting the update. Reconnect gets a fresh state update and resends pending changes. Duplicate Yjs operations are idempotent. Presence uses cursor offsets and per-connection IDs. A role message updates editability. A revision message invalidates an old PDF when another file changes. Code 4003 stops reconnection after rejection or loss of access.

## Worker messages

Pairing codes contain the coordinator origin, a hash sign and a random worker token. Only the token goes into the Authorization header after Bearer. Use HTTPS outside a local demo. Never include the token in a request URL.

1. Send poll with freeMiB and versions keyed by engine. A worker gets at most one live job. Waiting jobs use first compatible poll order. The response contains job set to null or a job with id, lease, engine, revision, hash and an array of files. Each file contains a relative path and base64 data.
2. Send beat with id and lease during execution. The agent renews every seven seconds. The lease expires after 30 seconds. A failed renewal stops the worker. A pause releases work for reassignment. A cancelled job rejects results.
3. Send finish with id, lease, log and optional base64 pdf. Omit pdf on failure. The server checks the PDF header and stores the artifact by SHA-256 digest. Historical jobs remain accessible by membership. The client chooses the latest ready PDF with the current revision unless a user deliberately opens history.

The manifest hash identifies the immutable job inputs recorded by the coordinator. The worker currently trusts the HTTPS response. The coordinator trusts paired workers to produce correct PDFs. Neither the hash nor a PDF header check establishes that computation was correct.
