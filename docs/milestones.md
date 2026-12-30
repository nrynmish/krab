# Verification log
Foundation increment — workspace layout, CI, role and path contracts, compiler scheduling and lease tests. At this stage the frozen install and hosting trial were outstanding. No beta approval.

API increment — Fastify injection tests verify private access, revocation, membership, snapshot restore, binary export, mocked streaming AI and fenced builds. Ten independent Yjs documents sent 40 edits through the in-process room with simulated sockets in 784 ms on this machine. Rejoining and reopening SQLite reproduced all edits. This measurement excludes browser and network time. PostgreSQL, R2, OAuth, browser WebSockets and real model calls remain unverified.

Workspace UI increment — production static build passed. In jsdom CodeMirror initialized with Yjs data in 116 ms (single sample, excludes network, bundle and paint). Tests merge edits into a live editor and reject a stale AI diff. Playwright scenario supplied for two tabs and reload. Chromium startup is blocked here, so visual QA and real browser performance remain pending.

Worker increment — Rust isolation policy and opt-in unit tests pass, as do Python staging and fixed-command tests. The agent source is a prototype. The managed image, real PDFs, packaging and Tauri compilation remain unverified. The local Cargo cache lacks reqwest and the sandbox cannot fetch crates. CI includes a desktop check and a separate manual Docker integration workflow.

Reliability increment — an HTTP upgrade over Node duplex streams exercises real WebSocket framing, edit delivery, reconnect, role changes and revocation. The compiled Next.js export was loaded in jsdom through the Fastify static handler. The smoke test switches project views, opens a project, creates a file, queues compilation, generates an invitation and returns to the dashboard. A project opened in 625 ms in one local run. The archive CLI restored a project and its Yjs state into fresh SQLite storage with no active sessions. Additional tests cover corrupted objects and stale coordinator writes.

## Stabilization milestone 1

- F-01. Repeated restores preserve named snapshots and recovery copies through two compactions and SQLite reopening. Inconsistent or unreadable source history returns 409 before the restore changes the workspace.
- F-02 through F-04. The compiled app in jsdom with real WebSocket framing blocked Back, dashboard navigation and sign-out while a write was pending. After an injected save failure the client reconnected, persisted one revision and queued a build containing that text. A second failure followed by a remote restore exposed the draft for recovery and left the replacement file unchanged.
- F-05. An oversized request is rejected before enqueue. The build panel reports the limit. A Fastify poll with 200 files occupied 67,149,841 bytes and staged exactly 50,331,648 bytes in the Python runner. This exercised staging only.
- Local checks passed with the frozen pnpm lockfile, TypeScript, 37 Vitest tests, the static build, compiled smoke test, five Python tests and five standalone Rust tests. The PostgreSQL case was skipped and the Docker-only Rust case was ignored. The real browser suite could not start its server because binding to loopback was denied.

## Milestone 3, network reliability

- The worker keeps its own conservative deadline for each lease, repeats failed heartbeats within it and stops the build when it passes. Results are kept and sent again without compiling again. Polls back off during an outage.
- One server addition: a heartbeat for a lease whose result was accepted says so. Without it, a worker that lost the response could not tell delivery from cancellation.
- `scripts/worker-e2e.ts` runs the real worker, coordinator process and Docker image through a fault-injecting proxy. Nine scenarios passed locally, among them a coordinator killed during a build and an upload longer than the lease.
- Not covered: a real desktop window, a sleeping computer, R2, a TLS proxy and a slow physical network. Files that the coordinator needs more than 25 seconds to load before it responds still lose the lease.

## Milestone 4: Server protocol and leases

- Every end of a lease now has a cause. Pauses, computer failures, revocation, lost deliveries, unreadable inputs and coordinator outages give the attempt back, once per lease and ten times per job. The limit of three attempts is unchanged.
- A pause names a lease or a session, so a late one cannot release a newer job. Older agents keep the pause without fields.
- Copies of a result that overlap share one upload. Cancelling twice is harmless. Refused asset paths store nothing.
- Worker status comes from saved leases and accepted requests, and distinguishes Building, Available, Paused, Unknown and Offline.
- The coordinator recovers from its own save whose answer was lost, without repeating it. A second coordinator still cannot save.
- No database migration. New fields are optional and are left out of archives.
- `tests/protocol.test.ts` runs the same cases on SQLite and PostgreSQL. `tests/postgres.test.ts` holds a row lock so that two coordinators really save at once, drops connections around a commit, kills server processes and kills coordinator processes. Both need `KRAB_TEST_DATABASE_URL` for PostgreSQL and skip it otherwise. CI sets it.
- `scripts/worker-e2e.ts` gained a job handed back late and a coordinator killed after accepting a result. All eleven scenarios passed locally.
- Open: objects from interrupted or refused results stay in storage. They are shared by content, so removing them needs a collector with a grace period. A clock that jumps forward expires leases and uses attempts. The checks of Milestone 3 with a real window and network are still pending.

## Production infrastructure: R2 limits and desktop worker

This milestone is not complete. Nothing here has run on the hosted site yet.

Built and tested locally:

- Every R2 operation is counted in PostgreSQL before it is sent, for the person who caused it, and refused at the hard limits. See [storage](storage.md). The first migration creates the tables.
- Alerts at each of the six thresholds, once a month each. Daily comparison with the bucket and, if configured, with Cloudflare's own figures. Unused objects are deleted after seven days.
- Cleanup deletes only for the deployment that owns the bucket, and asks a founder before it deletes unusually much. Before, a copy of the database or a lost workspace row could empty the bucket after a week.
- Opening an invitation asks before joining, and members can leave a project.
- The desktop app keeps its pairing unless the server says that it was revoked. Before, one 401 during a deployment deleted it.
- An administration page for founders.
- Computers are paired with an account, using a code that works once. The desktop app keeps its credential across restarts. The sandbox is unchanged.
- An editor that was open kept a coordinator from stopping cleanly, so every deployment ran into the limit of 15 seconds. Fixed.
- `scripts/production-e2e.ts` runs the coordinator in production mode with PostgreSQL, an S3 server that checks signatures and counts what R2 would bill, a TLS proxy, Chromium, the real worker and Docker. A document typed in the browser came back as a PDF with its log, and the count matched the bill. It also covers a failed build, restarts, pause, disconnecting and pairing again.
- A Debian package was built and inspected. A build before the last was started from its extracted files. The package is older than the change of the pairing above and has to be built again.

Not verified:

- The hosted site: pairing, compilation and sign-in there, and Render's proxy.
- Real R2 (also its conditional requests, on which the ownership of a bucket relies), Neon, Resend and Cloudflare Analytics. The S3 server is KRAB's own, written from the documentation.
- The desktop workflow in GitHub Actions, AppImage and Windows packages, an installed package, and clicks in the real window. macOS has no package.
- The checks of Milestone 3 with a real window and network.

## Release gates still open

- The original offline validation used cached dependency substitutes. Milestone 1 used the installed pnpm packages with the generated lockfile. The full desktop crate remains unverified. The Cargo cache lacks reqwest and this environment cannot resolve the crates.io index. Build and test the desktop crate with its real dependencies and review its generated lockfile.
- Verify Google and GitHub OAuth with real invitees, database recovery on PostgreSQL, R2 object round trips and an authorized free OpenRouter model. Test a disposable deployment, migration, provider quotas, backups and monitoring.
- Run Playwright and visual checks at different viewport widths and themes. Benchmark ten real browsers, large projects, input latency, rapid role changes, connection failures and slow coordinator wake-up. The current aggregate rewrites the workspace per committed edit. Assess its write and storage costs under actual load.
- Verify Docker isolation and the full toolchain with BibTeX, Biber, MakeIndex, TikZ and all engines. Test cancellation, sleeping hosts, resource ceilings, malicious input isolation, agent restart and network dropout. Review desktop packaging, installer support, native TeX reuse, pairing persistence, artifact retention and signing.
- Bibliography support currently covers source editing and citation insertion. A richer bibliography manager and activity feed remain open. The UI uses Radix primitives with custom styling. There were no reference images in the workspace.

No phase has been signed off for a hosted team beta. No external deployment or Git push has been performed.
