# Coordinator contracts

The public types and runtime action validation live in [model.ts](../packages/core/src/model.ts). All project routes authorize against current membership. Browser writes require the configured Origin and the HTTP-only session cookie.

| Route | Behavior |
| --- | --- |
| GET /api/health | Liveness. Return 200 while the process answers, without touching the database |
| GET /api/ready | Readiness. Return 200 when the database answers and holds what this coordinator last saved or loaded, otherwise 503. See [Saving](#saving) |
| GET /api/session | Return sign-in options and, when authenticated, profile and authorized cards |
| POST /api/begin | Set a short-lived invitation cookie before OAuth |
| GET or POST /api/auth/* | Auth.js handlers for Google and GitHub |
| GET /api/finish | Exchange provider identity for an invite-gated session |
| POST /api/logout, /api/profile | Revoke current session or update display name |
| POST /api/projects | Create a private project |
| POST /api/invitation | What an invitation offers: project, role and who invites. Changes nothing |
| POST /api/accept | Join a project with a single-use invitation. See [Joining and leaving](#joining-and-leaving) |
| GET /api/projects/:id | Return project details and a change stamp. Pass the previous stamp as since to skip an unchanged payload |
| POST /api/projects/:id | Apply an Action. Only invitation and pairing creation return a secret key |
| GET /api/download/:id/pdf/:build, /api/download/:id/asset/:file | Retrieve an authorized object |
| GET /api/export/:id | Download the current source tree and base64 assets as JSON. The answer is complete or an error: 409 names a file that is missing or damaged in storage, 413 above 512 MiB, 429 for more than two exports of one person at a time, 503 for more than six in total or if a file cannot be read, 507 at a storage limit |
| POST /api/assist | Stream server-sent events for a validated selection and project revision |
| WS /api/live?project=…&file=… | One authenticated room for a source file |
| GET /api/devices, POST /api/devices | List the caller's own computers, or create a pairing code |
| POST /api/devices/remove | Remove one of the caller's own computers |
| POST /api/worker | Bearer key of a computer or a project worker. Accepts poll, beat, finish, pause and leave. Accepts pair without a key |
| GET /api/admin, POST /api/admin | Usage, workers and builds, and interventions. Founders only. Anyone else gets 404 |

## Request bodies

The coordinator checks who is asking before it reads a body, and checks again before it acts. Unknown routes, and `/api/admin` for everyone but founders, answer 404 without reading one. A Viewer may send only small requests to a project.

| Route | Largest body |
| --- | --- |
| /api/worker | 21 MB, and 2000 bytes without a key |
| /api/projects/:id | 8.2 MB, enough for a file of 6 MB or 1 MB of text |
| /api/assist | 120 kB |
| /api/devices, /api/devices/remove | 1 kB |
| All others | 10 kB |

Larger ones get 413, whether they declare their size or not. JSON over 10 kB may have at most 1000 characters outside its strings, otherwise it gets 400. There are no multipart routes. They get 415. If a refused body is within the limit, the rest of it is read and discarded, so that a worker can read a 401 or 410. Otherwise the connection closes.

## Editor messages

All messages are JSON. The coordinator sends `init` with the authenticated `user` ID, base64 Yjs state, revision and role. The editor binds the Y.Text named `source`. An `edit` contains a sequence number and a base64 Yjs update. Only after persistence does the coordinator send `ack` with the sequence number and broadcast the edit. Duplicate updates do not advance the project revision. Presence uses cursor offsets and per-connection IDs. A `role` message updates editability. A `revision` message invalidates an old PDF when another file changes.

| Close code | Meaning | Editor behavior |
| --- | --- | --- |
| 1013 | Save failed. Later dependent frames on this connection are rejected too | Keep pending edits and attempt a fresh connection |
| 4003 | Authentication, authorization or update validation failed | Stop automatic retries |
| 4004 | The caller still has project access, but the source identity is gone | Stop automatic retries for that file and retain any draft separately |

The coordinator closes every editor connection with 1012 when it had to load the workspace again, because these editors may have missed an edit. The browser retries that and the transport closures 1000, 1001, 1005, 1006, 1011 and 1014. It allows 30 seconds for initialization or progress acknowledging pending updates. It retries up to five times, waiting 0.5, 1, 2, 4 and 8 seconds. The budget resets when all pending updates are acknowledged or after a stable 30-second connection with no edits pending. A successful handshake by itself cannot reset a failing save loop.

Replay requires the same authenticated user, project and file ID plus write access. The browser retains the draft in tab memory across editor replacement, blocks internal navigation and same-page history traversal while dirty, and requests a browser warning on unload. Recovery permits copying or downloading the draft, explicit discard, or manual retry for the same writable file. Reloading or closing the tab can lose unsaved work. Deploy the coordinator with the updated editor because the new client requires `init.user`.

A restore checks the expected project revision and verifies each saved source against its reconstructed Yjs text before saving the recovery copy. A mismatch returns HTTP 409 without changing the workspace. Restored entries receive fresh IDs and independent update logs.

## Worker messages

A worker authenticates with a key in the Authorization header after Bearer. Only its digest is stored. Use HTTPS outside a local demo. Never include a key or a pairing code in a request URL.

### Joining and leaving

Only POST /api/accept joins a project. The page asks first, and tells an Editor that their connected computers will build the project. The key of an invitation is sent in a body, never in a URL that a server could log.

- An invitation works once. The same member may repeat the request, for example after a lost response. Everybody else gets 410, and so does a person who has left or was removed.
- Signing in with an invitation may create the account, but does not join. The invitation is then reserved for that account.
- The action `leave` is for every member except the owner, who gets 403. A project always has exactly one owner. It closes the person's live connections, ends the leases of their computers with cause `revoked`, which puts those builds back into the queue, and revokes their project keys. Builds they asked for stay.

### Pairing a computer

A signed-in person creates a code with POST /api/devices. It is `pair_` and 128 random bits, shown as the coordinator origin, a hash sign and the code. It works once and for ten minutes. A new code replaces the person's previous one. Only its digest is stored.

The desktop app sends pair with code and name, and gets `{"key":…,"device":{"id":…,"name":…}}`. Unknown, used and expired codes all get 401 with the same message. After 30 failures within a minute further failures get 429. A valid code always works. Requests without a key may have at most 2000 bytes.

A computer belongs to the person who paired it. It gets builds from every project where that person is an Owner or Editor at that moment, the oldest first and one at a time, and never from another project. Removing the computer, or its person losing the role, ends its lease with cause `revoked`, which gives the attempt back. If the project is deleted, the lease is gone and the worker gets 409. A person may pair 20 computers.

Send leave to remove the computer itself, as Disconnect does. A repetition gets 410.

A key that was revoked on purpose gets 410 with `{"error":…,"code":"revoked"}`. Only this makes the app delete its pairing. Any other key gets 401 with code `unknown`, after the coordinator has compared its memory with the database, at most once in five seconds for all such requests together. If that fails, the answer is 503. The coordinator remembers the latest 1,000 revoked keys for a year. Coordinators from before this answer 401 in both cases.

Project workers from before this keep working. Their pairing code is the origin, a hash sign and the key itself, which belongs to one project and does not expire until it is revoked. They cannot send leave, because several computers may share that key.

### Requests

1. Send poll with freeMiB, versions keyed by engine and optionally session. A worker gets at most one live job. Waiting jobs use first compatible poll order. The response contains job set to null or a job with id, lease, engine, revision, hash and an array of files. Each file contains a relative path and base64 data.
2. Send beat with id and lease during execution and until finish is answered. The agent renews every seven seconds. The lease expires after 30 seconds, counted from when the coordinator assigned or renewed it, so loading and sending the files uses it up too. A cancelled job rejects results.
3. Send finish with id, lease, log and optional base64 pdf. Omit pdf on failure. The server checks the PDF header and stores the artifact by SHA-256 digest. Historical jobs remain accessible by membership. The client chooses the latest ready PDF with the current revision unless a user deliberately opens history.
4. Send pause to hand a job back or to stop asking for work. See below.

The coordinator checks the key before it reads the body. It takes the project from the key, and the revision from the job, so a worker cannot name either.

### Handing a job back

| Fields of pause | What it releases |
| --- | --- |
| id and lease | That lease only |
| session | The job that a poll with this session obtained. Later polls with this session get no job |
| none | Whatever this worker holds. Only for agents from before sessions |

A pause that matches nothing changes nothing and returns 200, so it can be repeated and can arrive late. An optional reason of `user` or `machine` says that the user paused or that the computer could not run the build.

A session is 32 to 36 hexadecimal digits or hyphens that the agent chooses at random for each activation. It is not a credential and never appears in project responses. The agent chooses a new one after it has handed back a job whose poll response was lost. A late copy of that pause then cannot match the next job.

### Attempts

A job is claimed at most three times without a result. Each claim uses an attempt. An attempt is given back when the lease ends for a reason that has nothing to do with the document or the worker's reliability:

| How the lease ended | Uses an attempt |
| --- | --- |
| Result accepted, with or without a PDF | Yes, and the build is finished |
| Inputs over the size limits | Yes, and the build is finished |
| Lease expired | Yes |
| Released with a lease but no reason, or by a pause without fields | Yes |
| User paused (`reason: "user"`) | No |
| Computer failed (`reason: "machine"`) | No |
| Job never arrived: released by session, or its connection closed early | No |
| Worker revoked | No |
| Coordinator unable to save since the lease was last renewed | No |
| Input file could not be read | No |

Each lease gives back at most one attempt and each job at most ten. The job records which leases did. From the eleventh on every claim counts, and the log says so. A job therefore ends after at most 13 claims. The refund, the end of the lease and the new status are saved together. A finished or cancelled build never gets an attempt back.

### Worker status

| Status | Meaning |
| --- | --- |
| Busy, shown as Building | A job has a valid lease of this worker. This survives a restart |
| Available | It asked for work in the last 20 seconds with enough memory |
| Paused | Its latest session ended because the user paused |
| Unknown | The coordinator became able to save less than 90 seconds ago and has not heard from it since it started |
| Offline | None of these |

Refused requests do not count. Each session is tracked separately, so an old one cannot change what a newer one shows. A revoked worker is removed from the list and gets 410.

### Cancelling

Cancelling a queued or running build ends its lease in the same save. Cancelling it again returns 200 and changes nothing. A finished build returns 409 and an unknown one 404. Whichever of a cancellation and a result is saved first wins.

### Lost requests and responses

Any request can be handled without its response arriving. A lease accepts one finish. A copy that arrives while the first is still being saved shares its upload and its answer. A different result gets 503 until then. Afterwards the coordinator answers every repetition with 409, as it does for a cancelled, expired or reassigned job. To tell these apart, send a beat with the same id and lease. If the result was accepted, the response is `{"job":null,"finished":true}`. It reopens nothing and is given only to the worker and lease that delivered the result. Coordinators without this field answer 409, which leaves the outcome unknown. A plain `{"job":null}` means that the lease is held and no result has been accepted yet.

| Response | What the agent does |
| --- | --- |
| No connection, lost or cut off response, 408, 425, 429, 5xx | Try again while the lease is safe |
| 410 with code `revoked` | End the session and delete the pairing |
| 401 | Try again while the lease is safe. Without a build, ask again after 5 to 60 seconds. After five minutes end the session and keep the pairing |
| 403 | End the session and keep the pairing |
| 404, 405, 3xx, 410 without the code, or an answer that is not KRAB's | Give up a build. Otherwise as for 401 |
| 409 | Give up the job. For a repeated finish, ask with a beat first |
| Other status, or a success without a `job` field | Give up the job without repeating the request |

The agent relies on a lease for 25 seconds from the moment it sent the poll or beat that obtained it. Only a confirmation that arrives within that time extends it. After it, the build stops and no more of a result is sent. The remaining five seconds are for stopping the container. Failed beats are repeated after 0.5, 1, 2 and then every 3 seconds, one at a time. A result is kept and repeated with the same delays, at most six times. An attempt ends when nothing has been sent for 15 seconds or 45 seconds after the last byte. Failed polls are repeated after 5 to 60 seconds. All delays vary by a quarter. After a poll without a usable response the agent sends pause with its session before the next one, because a job may have been assigned.

### Compilation input limits

A build accepts at most 200 files and 48 MiB (50,331,648 bytes) of combined UTF-8 source and decoded assets. Every path counts separately, even for duplicate content. The poll response and runner input each have a 72,000,000-byte limit. The coordinator counts `4 × ceil(bytes / 3)` base64 bytes per file, its JSON wrapper and separator, plus 512 bytes for the poll envelope. This leaves room for all permitted paths at the decoded limit.

The coordinator records decoded upload lengths. On first compilation it measures missing legacy lengths by object digest and rechecks permission and the final file tree inside the serialized write. A size violation returns HTTP 413 without creating a job. A concurrently introduced asset of unknown size returns 409 for a fresh request. Existing queued jobs are checked before leasing, then actual bytes are measured during delivery. An invalid job fails with a log and releases its lease and inputs. An agent that can identify the lease reports a validation failure through `finish` without a PDF. If no valid lease can be read, ordinary expiry and the three-attempt cap apply.

The manifest hash excludes cached lengths and identifies the immutable job inputs recorded by the coordinator. The worker currently trusts the HTTPS response. The coordinator trusts paired workers to produce correct PDFs. Neither the hash nor a PDF header check establishes that computation was correct.

## Saving

The workspace is one database row with a generation number. A coordinator makes one change at a time: it checks the rules on a copy, saves the copy if the generation is still the one it knows, and only then shows it to anyone. The database refuses the second of two coordinators that save at once.

An error does not tell whether the save was committed. The coordinator never repeats it. Before the next save or readiness check it loads the row. Every save carries a random `writer` value, which tells these cases apart:

- The generation is unchanged. Nothing was saved, and work continues.
- The row holds this coordinator's own failed save. It is kept, and editors reconnect. A worker learns from its next beat that its result was accepted.
- Another coordinator has saved. A coordinator that has not saved anything yet, as during a deployment, loads that state. Any other stops saving for good and reports 503 until it is restarted.

While the row cannot be loaded, saves fail and readiness is 503. A PostgreSQL query that takes over 10 seconds, or 30 for loading, counts as failed and closes its connection. On SIGTERM the coordinator completes the save in progress and exits.

Run one coordinator at a time. Two are safe for the data, but only one can save.

PostgreSQL cannot store NUL characters and unpaired surrogates in JSON. They are replaced in build logs and refused in names and source text.
