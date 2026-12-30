# KRAB

Collaborative LaTeX workspace for a small private team. This repository contains a working local web application and a prototype desktop compiler agent. It is still in development.

## Try the workspace

Use Node.js 22.18 or later and pnpm 10.28.0. Run from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm demo
```

Open [KRAB locally](http://127.0.0.1:3840). The demo uses a local identity, SQLite, a private object directory and six sample projects. It binds to loopback. Keep the demo on your own machine. Two browser tabs can edit the same document under the demo identity. Build the web app again after changing the UI.

- Create a blank document or a research article. The entry point is always main.tex.
- Use the Files toolbar for folders and files. Move a file by changing its path. Supported assets include PNG, JPEG, WebP and PDF files. The UI accepts 1 MB sources and 6 MB assets.
- Search projects with Ctrl or Cmd + K. Search the editor with Ctrl or Cmd + F. Edits save automatically. Wait for **Saved** before navigating away. If synchronization stops or a file is replaced, copy or download your unsaved draft before closing the tab. Drafts live only in tab memory.
- Open **Share** as owner to create a single-use Editor or Viewer link. Only send it to the intended collaborator. A link expires after seven days or when revoked. Opening it asks before joining, because an Editor's connected computers then build the project. Every member except the owner can leave there again. Changing a member's role affects open sessions.
- Open **Version history** to save a named checkpoint. Restoring replaces the whole file tree and first saves a recovery copy. Owners alone can restore.
- The source preview estimates article layout. Choose a compiler and use Ctrl or Cmd + Enter for a PDF build. Build inputs are limited to 48 MiB of source and assets combined. Jobs wait for a paired, opted-in [KRAB Worker](apps/agent/README.md). Open **Builds** to cancel a job, read logs or inspect earlier PDFs, and **Workers** to pair or revoke a computer. Only Compile and its shortcut create a build. A queued build starts when a worker becomes available.
- The assistant sends a bounded file excerpt, selection and up to four recent exchanges on request. Logs are optional. Review the diff before accepting. A change to the file invalidates a pending proposal. The assistant stays disabled until the server has a key and model list.

## Run with real identities

Set environment variables on the server using [.env.example](.env.example) as a reference. The scripts inherit the process environment. For a local private setup with an untracked .env file, run the following after the web build.

```sh
node --env-file=.env --import tsx apps/api/src/main.ts
```

1. Set ORIGIN to the exact browser origin with no trailing slash. Register OAuth callback URLs ending in /api/auth/callback/google and /api/auth/callback/github for the enabled providers.
2. Configure AUTH_SECRET with a fresh high-entropy value and the ID and secret of each provider. Set FOUNDERS to comma-separated provider identities such as `github:12345678` or `google:1234567890` using verified provider account IDs. Spaces around the commas are allowed. Either provider may be left out entirely. The server refuses to start, and names the variable, if a provider has only one of its two values or a FOUNDERS entry is malformed. Keep KRAB_DEMO unset. Everyone else must enter through an invitation. Different providers create distinct identities.
3. For AI, set OPENROUTER_KEY and MODELS to a comma-separated allowlist of approved model IDs. For the zero-budget trial choose only free variants. Confirm the providers' privacy practices before sending research data. The coordinator applies 20 requests per user per hour in memory.
4. For the hosted configuration run `pnpm start` behind HTTPS with WebSocket upgrade and streaming support. Set DATABASE_URL to a dedicated PostgreSQL database. Configure R2_HOST as the S3 endpoint hostname without a scheme, R2_BUCKET as a private bucket, and R2_ACCESS_KEY and R2_SECRET_KEY as bucket-scoped credentials. Local storage is disabled in production. The coordinator creates and migrates its tables at startup. Run only one instance.
5. Logs are JSON lines on standard output. Set LOG_LEVEL to change the default of info. Query strings, headers, bodies and database parameters are omitted. Failed sign-ins carry a category: configuration, provider, callback, cancelled, rejected or unexpected. Point restart checks at /api/health, which ignores the database, and traffic checks at /api/ready, which returns 503 when the database is unreachable or the coordinator needs a restart. Object storage is not checked.
6. KRAB counts its use of R2 and refuses files at 8 GB, 800,000 Class A or 8,000,000 Class B operations a month. Text editing goes on. Use one bucket for each deployment, with an API token for that bucket that may read, write and list objects. A copy of the database does not delete files in the bucket of the original, but may still add some. After moving to another database, take over the bucket under **Administration**, or unused files are no longer deleted. Set RESEND_API_KEY, ALERT_FROM and ALERT_TO together to get mail at each threshold. Set CLOUDFLARE_ANALYTICS_TOKEN to an account token that may read analytics, to compare with Cloudflare's own figures every day. Founders find usage, computers and builds under **Administration**. See [storage](docs/storage.md).

Read [hosting constraints](docs/hosting.md) and the [milestone report](docs/milestones.md) before considering deployment. There is no live deployment.

## Export and recovery

The project menu downloads current sources and base64 assets as JSON. For a full backup, use a new directory on a trusted encrypted volume. Backups include account identities, project memberships, version history, build logs and referenced objects. Sessions, invitations and worker credentials are omitted. Pending builds are cancelled in the copy. Keep backups private and outside Git.

```sh
mkdir -p backups
pnpm archive backup backups/trial
KRAB_DATA=.krab/recovery pnpm archive restore backups/trial
```

Use NODE_ENV=production with the relevant PostgreSQL and R2 settings for each side of a hosted transfer. Restore only trusted backups into a separate empty workspace with its server stopped. Verify project access, named versions, a source file and an artifact before switching traffic. Users sign in again and re-pair workers.

## Development

- `pnpm check` runs TypeScript and Vitest. Set KRAB_TEST_DATABASE_URL only to an isolated test database to include PostgreSQL persistence.
- `pnpm build` generates the Next.js static export. `pnpm build:all` uses Turborepo.
- `pnpm smoke` exercises the compiled app, API and WebSockets via jsdom and in-memory streams.
- `node --import tsx scripts/compiler-smoke.ts` sends a 200-file, 48 MiB coordinator response through Python staging without running TeX.
- `pnpm exec playwright install chromium` followed by `pnpm e2e` exercises two browser tabs, editor line numbers and the start of Google and GitHub sign-in. No request reaches a provider.
- `python3 -m unittest discover apps/agent/sandbox` tests file staging and launcher options. The CI configuration also checks the Rust worker and provides a manual TeX Live smoke test.

The web app is in apps/web, the coordinator is in apps/api, the desktop agent is in apps/agent and shared types and validation are in packages/core. See [decisions](DECISIONS.md) and [protocol details](docs/protocol.md).
