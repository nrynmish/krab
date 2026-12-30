// One user's path through KRAB as it is deployed, on this computer: the real
// production entry point in its own process, PostgreSQL, the R2 client over
// HTTPS, the built web app in Chromium, and the desktop worker with Docker.
//
//   KRAB_TEST_DATABASE_URL=postgresql://… node --import tsx scripts/production-e2e.ts
//
// Needs `pnpm build`, the managed TeX Live image, a Rust toolchain, openssl,
// pdftotext and Playwright's Chromium, so CI does not run it. Set
// KRAB_E2E_SCREENSHOT to a path for a picture of the PDF in the browser.
//
// What differs from the hosted site:
// - R2 is tests/r2-server.ts, and the proxy in front stands in for Render's.
// - Nobody signs in through Google or GitHub. The script saves two people and
//   their sessions with login() before the coordinator starts, as the end of a
//   real sign-in would, and gives their cookies to the browser.
// - The worker runs without its window. It accepts http only for 127.0.0.1 and
//   does not trust this script's certificate, so it talks to the coordinator
//   directly instead of through the proxy.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as forward, type IncomingMessage } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { connect, createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { crc32, deflateSync } from "node:zlib";
import { chromium, expect, type Page } from "@playwright/test";
import postgres from "postgres";
import { login } from "../apps/api/src/identity";
import { RESERVED } from "../apps/api/src/ownership";
import { postgresStore, store } from "../apps/api/src/storage";
import { r2Server } from "../tests/r2-server";
import { compileWorker, containers, startWorker } from "./driver";

const server = process.env.KRAB_TEST_DATABASE_URL;
assert(server, "Set KRAB_TEST_DATABASE_URL to a PostgreSQL server for tests");
assert(existsSync("apps/web/out/index.html"), "Run pnpm build first");
const sha256 = (data: Buffer) =>
  createHash("sha256").update(data).digest("hex");
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
// Of every coordinator process.
const logs: (() => string)[] = [];
const evidence: Record<string, unknown> = {};
const dir = mkdtempSync(tmpdir() + "/krab-production-");
const cleanup: (() => unknown)[] = [
  () => rmSync(dir, { recursive: true, force: true }),
];
const began = Date.now();
let last = began;
function done(what: string) {
  const now = Date.now();
  console.log(`PASS ${what} (${((now - last) / 1000).toFixed(1)} s)`);
  last = now;
}
async function until(
  what: string,
  check: () => unknown | Promise<unknown>,
  seconds = 30,
) {
  const start = Date.now();
  while (!(await check())) {
    assert(Date.now() - start < seconds * 1000, "Timed out: " + what);
    await sleep(100);
  }
}
/** Ask the server from inside the page, with its cookie and origin. */
const ask = (page: Page, path: string, body?: object) =>
  page.evaluate(
    async ([path, body]) => {
      const response = await fetch(path, {
        method: body ? "POST" : "GET",
        headers: body && { "content-type": "application/json" },
        body: body && JSON.stringify(body),
      });
      return { status: response.status, text: await response.text() };
    },
    [path, body] as const,
  );
let page: Page | undefined, coordinator: Coordinator | undefined;
try {
  await main();
  evidence.seconds = Math.round((Date.now() - began) / 1000);
  console.log(
    "\nA local run in production mode. The hosted site was not used.",
  );
  console.log(JSON.stringify(evidence, null, 2));
} catch (error) {
  console.error("FAIL", error);
  const shot = `${tmpdir()}/krab-production-failure-${process.pid}.png`;
  await page?.screenshot({ path: shot, timeout: 5000 }).then(
    () => console.error("Screenshot: " + shot),
    () => {},
  );
  console.error(coordinator?.output().slice(-4000));
  process.exitCode = 1;
} finally {
  for (const task of cleanup.reverse())
    await Promise.resolve()
      .then(task)
      .catch((error) => console.error(error));
}

/** A certificate for localhost, for the proxy and the object store. */
function certificate() {
  const made = spawnSync(
    "openssl",
    [
      ...["req", "-x509", "-newkey", "ec", "-pkeyopt"],
      ...["ec_paramgen_curve:prime256v1", "-nodes", "-days", "2"],
      ...["-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"],
      ...["-keyout", dir + "/key.pem", "-out", dir + "/cert.pem"],
    ],
    { encoding: "utf8" },
  );
  assert.equal(made.status, 0, made.stderr);
  return {
    key: readFileSync(dir + "/key.pem", "utf8"),
    cert: readFileSync(dir + "/cert.pem", "utf8"),
  };
}

async function database() {
  const name = "krab_production_" + randomBytes(6).toString("hex");
  const admin = postgres(server!, { max: 1 });
  await admin.unsafe("create database " + name);
  cleanup.push(async () => {
    await admin.unsafe(`drop database ${name} with (force)`);
    await admin.end();
  });
  const url = new URL(server!);
  url.pathname = "/" + name;
  return url.href;
}

async function freePort() {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

/** Terminates TLS and passes requests and WebSockets on, as Render does. */
async function proxy(tls: { key: string; cert: string }, target: number) {
  const headers = (req: IncomingMessage) => ({
    ...req.headers,
    "x-forwarded-for": "203.0.113.7",
    "x-forwarded-proto": "https",
  });
  const front = createSecureServer(tls, (req, res) => {
    const out = forward(
      {
        host: "127.0.0.1",
        port: target,
        path: req.url,
        method: req.method,
        headers: headers(req),
      },
      (reply) => {
        res.writeHead(reply.statusCode!, reply.headers);
        reply.pipe(res);
      },
    );
    out.on("error", () => {
      if (res.headersSent) res.destroy();
      else
        res
          .writeHead(502, { "content-type": "text/html" })
          .end("<h1>Bad gateway</h1>");
    });
    req.pipe(out);
  });
  front.on("upgrade", (req, socket, head) => {
    const out = connect(target, "127.0.0.1", () => {
      const lines = Object.entries(headers(req)).map(([k, v]) => `${k}: ${v}`);
      out.write(`GET ${req.url} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
      out.write(head);
      out.pipe(socket).pipe(out);
    });
    out.on("error", () => socket.destroy());
    socket.on("error", () => out.destroy());
  });
  await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => {
    front.closeAllConnections();
    front.close();
  });
  return (front.address() as AddressInfo).port;
}

type Coordinator = ReturnType<typeof start>;
/** The command that Render runs. Nothing of this shell's environment leaks in. */
function start(env: Record<string, string>) {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "apps/api/src/main.ts"],
    {
      env: {
        ...env,
        NODE_ENV: "production",
        PATH: process.env.PATH,
        HOME: dir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk) => (output += chunk));
  const ended = new Promise<number | null>((resolve) =>
    child.once("exit", resolve),
  );
  cleanup.push(() => child.kill("SIGKILL"));
  logs.push(() => output);
  return {
    output: () => output,
    async ready(origin: string) {
      await until("the coordinator is ready", () => {
        assert.equal(child.exitCode, null, "The coordinator ended");
        // This process trusts no certificate of its own, so ask directly.
        return fetch(`http://127.0.0.1:${env.PORT}/api/ready`).then(
          (r) => r.status === 200,
          () => false,
        );
      });
      assert(output.includes("KRAB available at " + origin));
    },
    stop(signal: "SIGTERM" | "SIGKILL") {
      child.kill(signal);
      return Promise.race([ended, sleep(20_000, "timeout")]);
    },
  };
}

/** A real image that pdfTeX can decode. */
function image(size: number) {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const length = Buffer.alloc(4),
      check = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    check.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, check]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2], 8);
  const rows = Array.from({ length: size }, () =>
    Buffer.concat([Buffer.alloc(1), randomBytes(size * 3)]),
  );
  return Buffer.concat([
    Buffer.from("\x89PNG\r\n\x1a\n", "latin1"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function text(pdf: string) {
  const run = spawnSync("pdftotext", ["-layout", pdf, "-"], {
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

async function main() {
  const executable = compileWorker();
  done("the worker is built");

  const tls = certificate();
  const bucket = await r2Server({ tls, bucket: "krab-files" });
  cleanup.push(bucket.close);
  const url = await database();
  const port = await freePort();
  const front = await proxy(tls, port);
  const origin = "https://localhost:" + front;

  // Two people who have signed in before. Only the first is a founder.
  const founder = "github:1000001";
  const before = await store(postgresStore(url));
  const [me, other] = await before.write((s) => [
    login(s, founder, "Ada Founder", true),
    login(s, "github:1000002", "Bo Visitor", true),
  ]);
  await before.close();

  const env = {
    PORT: String(port),
    ORIGIN: origin,
    DATABASE_URL: url,
    R2_HOST: bucket.host,
    R2_BUCKET: bucket.bucket,
    R2_ACCESS_KEY: bucket.accessKeyId,
    R2_SECRET_KEY: bucket.secretAccessKey,
    NODE_EXTRA_CA_CERTS: dir + "/cert.pem",
    AUTH_SECRET: randomBytes(32).toString("base64url"),
    AUTH_GITHUB_ID: "invented-client",
    AUTH_GITHUB_SECRET: "invented-secret",
    FOUNDERS: founder,
  };
  coordinator = start(env);
  await coordinator.ready(origin);
  const sql = postgres(url, {
    max: 1,
    types: {
      bigint: { to: 20, from: [20], parse: Number, serialize: String },
    },
  });
  cleanup.push(() => sql.end({ timeout: 1 }));
  /** What the database says, checked against what the object store billed. */
  async function figures() {
    const [state] = await sql`SELECT * FROM r2_state`;
    const months = await sql`SELECT * FROM r2_month`;
    const people = await sql`SELECT * FROM r2_person_month ORDER BY person`;
    const objects = await sql`SELECT key, bytes, person FROM r2_object`;
    const uploads = await sql`SELECT id FROM r2_upload`;
    assert.equal(months.length, 1);
    const [month] = months;
    const billed = bucket.billed();
    assert.deepEqual(
      { classA: month.class_a, classB: month.class_b },
      billed,
      "Counted operations differ from billed ones",
    );
    assert.equal(uploads.length, 0);
    assert.equal(state.reserved_bytes, 0);
    assert.equal(state.stored_bytes, bucket.size());
    assert.deepEqual(
      new Map(objects.map((o) => [o.key, o.bytes])),
      new Map(
        [...bucket.objects]
          .filter(([key]) => !key.startsWith(RESERVED))
          .map(([key, o]) => [key, o.bytes.length]),
      ),
    );
    // Listings and KRAB's own notes belong to maintenance, everything else to
    // the only person who stored or read anything.
    const { put, get, list, head } = bucket.counts;
    const notes = (op: "put" | "get") =>
      bucket.log.filter(
        (r) => r.op === op && r.billed && r.key.startsWith(RESERVED),
      ).length;
    const used = (person: string) => {
      const row = people.find((p) => p.person === person);
      return row && [row.class_a, row.class_b];
    };
    assert.deepEqual(used(me.id), [
      put.billed - notes("put"),
      get.billed - notes("get"),
    ]);
    assert.deepEqual(used("system"), [
      list.billed + notes("put"),
      head.billed + notes("get"),
    ]);
    assert.equal(used(other.id), undefined);
    assert(objects.every((o) => o.person === me.id));
    return {
      state: { stored: state.stored_bytes, reserved: state.reserved_bytes },
      month: {
        classA: month.class_a,
        classB: month.class_b,
        uploaded: month.uploaded_bytes,
        peak: month.peak_bytes,
      },
      people: people.map(({ person, class_a, class_b, uploaded_bytes }) => ({
        person: person === me.id ? "Ada Founder" : person,
        classA: class_a,
        classB: class_b,
        uploaded: uploaded_bytes,
      })),
      billed,
    };
  }
  await until("the first listing of the bucket", async () => {
    const [state] = await sql`SELECT inventoried FROM r2_state`;
    return state.inventoried;
  });
  done("the coordinator starts in production mode");

  // Playwright's smaller headless browser has no PDF viewer.
  const browser = await chromium.launch({ channel: "chromium" });
  cleanup.push(() => browser.close());
  const visit = async (key: string) => {
    const context = await browser.newContext({
      baseURL: origin,
      ignoreHTTPSErrors: true,
      viewport: { width: 1440, height: 900 },
    });
    await context.addCookies([
      {
        name: "krab",
        value: key,
        url: origin,
        secure: true,
        httpOnly: true,
        sameSite: "Lax",
      },
    ]);
    return context.newPage();
  };
  page = await visit(me.key);
  const ui = page;
  const problems: string[] = [];
  ui.on("pageerror", (error) => problems.push(String(error)));
  const sync = ui.locator(".sync"),
    dialog = ui.locator(".dialog"),
    toast = ui.locator(".toast"),
    footer = ui.locator(".workspace footer");
  await ui.goto("/");
  await button(ui, "New project").click();
  await ui.getByRole("textbox", { name: "New project" }).fill("Production run");
  await ui.getByLabel("Template").selectOption("article");
  await button(ui, "Create project").click();
  await expect(sync).toHaveText("Saved");
  const project = new URL(ui.url()).searchParams.get("project")!;
  evidence.project = project;

  type Build = {
    id: string;
    status: string;
    revision: number;
    version?: string;
    log?: string;
    created: number;
    started?: number;
    finished?: number;
  };
  const read = async () =>
    JSON.parse((await ask(ui, "/api/projects/" + project)).text) as {
      files: { path: string; text?: string }[];
      builds: Build[];
    };
  /** Wait until the server has what was typed. */
  const saved = async (typed: string) => {
    await until("the edit is saved", async () =>
      (await read()).files.some((f) => f.text?.includes(typed)),
    );
    await expect(sync).toHaveText("Saved");
  };
  async function compile() {
    const { builds } = await read();
    await ui.locator(".compile button").click();
    await expect(toast).toContainText("Build queued");
    const [build] = (await read()).builds;
    assert.equal((await read()).builds.length, builds.length + 1);
    return build.id;
  }
  async function finished(id: string) {
    let build: Build | undefined;
    await until(
      "the build finishes",
      async () => {
        // The coordinator may be restarting.
        const now = await read().catch(() => undefined);
        build = now?.builds.find((b) => b.id === id);
        return build && !["queued", "running"].includes(build.status);
      },
      90,
    );
    return build!;
  }

  const marker = "Evidence " + randomBytes(5).toString("hex");
  /** Type below the line that contains `line`. */
  async function type(line: string, typed: string) {
    await ui.locator(".cm-line", { hasText: line }).first().click();
    await ui.keyboard.press("End");
    await ui.keyboard.press("Enter");
    await ui.keyboard.insertText(typed);
    await saved(typed);
  }
  const picture = image(64);
  await ui.locator(".tree input[type=file]").setInputFiles({
    name: "diagram.png",
    mimeType: "image/png",
    buffer: picture,
  });
  await expect(ui.locator(".paths")).toContainText("diagram.png");
  assert(bucket.objects.has(sha256(picture)), "The image is not in the bucket");
  await type(
    "\\section{Introduction}",
    marker + " was typed in the browser. \\includegraphics{diagram.png}",
  );
  await figures();
  done("a project is created, edited and given an image in the browser");

  // The driver does what the buttons of the worker's window do.
  const worker = startWorker(executable, {
    KRAB_E2E_STAY: "1",
    KRAB_E2E_DIR: mkdtempSync(dir + "/worker-"),
  });
  cleanup.push(() => worker.stop());
  const codes: string[] = [];
  /** Connect the computer to this person's account through the interface. */
  async function connectComputer() {
    await button(ui, "Manage workers").click();
    await button(ui, "Connect a computer").click();
    const field = dialog.locator("input[readonly]");
    await expect(field).toHaveValue(/#pair_[\w-]{22}$/);
    const shown = await field.inputValue();
    assert(shown.startsWith(origin + "#"));
    codes.push(shown.split("#")[1]);
    // See the top of this file.
    worker.send("connect " + shown.replace(origin, "http://127.0.0.1:" + port));
    await expect(toast).toContainText("Computer connected", {
      timeout: 30_000,
    });
    await expect(field).toHaveCount(0);
    await expect(dialog).toContainText("Available", { timeout: 30_000 });
    await ui.keyboard.press("Escape");
  }
  await connectComputer();
  done("a computer is connected to the account");

  const opened = ui.waitForResponse(
    (r) => r.url().includes("/pdf/") && r.status() === 200,
    { timeout: 90_000 },
  );
  const first = await finished(await compile());
  assert.equal(first.status, "ready", first.log);
  await expect(toast).toContainText("Build completed");
  // The preview shows the new PDF without being asked.
  const response = await opened;
  assert.equal(response.headers()["content-type"], "application/pdf");
  await expect(ui.locator(".preview iframe")).toHaveAttribute(
    "src",
    `/api/download/${project}/pdf/${first.id}`,
  );
  if (process.env.KRAB_E2E_SCREENSHOT) {
    await sleep(3000);
    await ui.screenshot({ path: process.env.KRAB_E2E_SCREENSHOT });
  }
  const file = dir + "/main.pdf";
  async function download() {
    const downloading = ui.waitForEvent("download");
    await ui.getByRole("link", { name: "Download PDF" }).click();
    await (await downloading).saveAs(file);
    return readFileSync(file);
  }
  const pdf = await download();
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  assert(bucket.objects.has(sha256(pdf)), "The PDF is not in the bucket");
  const words = text(file);
  assert(words.includes(marker), "The PDF lacks the typed text:\n" + words);
  assert(words.includes("Production run"));
  const embedded = spawnSync("pdfimages", ["-list", file], {
    encoding: "utf8",
  });
  if (!embedded.error) assert.match(embedded.stdout, /\b64 +64\b/);
  await button(ui, "Build history").click();
  await expect(dialog).toContainText("Completed · r");
  await dialog.locator("summary").first().click();
  await expect(dialog.locator(".job pre").first()).toContainText(
    "Output written",
  );
  await ui.keyboard.press("Escape");
  evidence.build = {
    job: first.id,
    status: first.status,
    revision: first.revision,
    compiler: first.version,
    seconds: (first.finished! - (first.started ?? first.created)) / 1000,
    pdf: { bytes: pdf.length, sha256: sha256(pdf) },
    firstLine: words
      .split("\n")
      .find((line) => line.trim())!
      .trim(),
    typedLine: words
      .split("\n")
      .find((line) => line.includes(marker))!
      .trim(),
  };
  done("the PDF contains the typed text, and usage equals what was billed");

  // A founder sees the same figures. Others learn nothing.
  const usage = await figures();
  const admin = await ask(ui, "/api/admin");
  assert.equal(admin.status, 200);
  const report = JSON.parse(admin.text).storage.usage;
  assert.deepEqual(
    [report.usage.classA.used, report.usage.classB.used],
    [usage.billed.classA, usage.billed.classB],
  );
  assert.equal(report.usage.storage.used, bucket.size());
  const stranger = await visit(other.key);
  await stranger.goto("/");
  await expect(stranger.locator("body")).toContainText("No projects here yet");
  for (const path of [
    "/api/admin",
    "/api/projects/" + project,
    `/api/download/${project}/pdf/${first.id}`,
  ])
    assert.equal((await ask(stranger, path)).status, 404, path);
  const hold = { op: "hold", on: true };
  assert.equal((await ask(stranger, "/api/admin", hold)).status, 404);
  await stranger.context().close();
  done("only the founder can read or change what the site uses");

  await type("\\section{Model}", "\\undefinedcommand");
  const second = await finished(await compile());
  assert.equal(second.status, "failed", second.log);
  await expect(toast).toContainText("Build failed");
  await button(ui, "Build history").click();
  await expect(dialog.locator(".job .reason").first()).toContainText(
    "Undefined control sequence",
  );
  await expect(dialog.locator(".job pre").first()).toBeVisible();
  await expect(dialog.locator(".job pre").first()).toContainText(
    "\\undefinedcommand",
  );
  await ui.keyboard.press("Escape");
  evidence.failure = {
    job: second.id,
    line: second.log!.split("\n").find((line) => line.includes("Undefined")),
  };
  done("an error in the document fails the build and shows its log");

  const kept = await figures();
  assert.equal(await coordinator.stop("SIGTERM"), 0);
  coordinator = start(env);
  await coordinator.ready(origin);
  assert.deepEqual(await figures(), kept);
  await expect(sync).toHaveText("Saved", { timeout: 30_000 });
  done("usage survives a restart, and the editor reconnects");

  /** What the interface says about the computer. */
  async function computer(text: string) {
    await button(ui, "Manage workers").click();
    await expect(dialog).toContainText(text, { timeout: 30_000 });
    await ui.keyboard.press("Escape");
  }
  worker.send("pause");
  await computer("Paused");
  await ui.locator(".cm-line", { hasText: "undefinedcommand" }).click();
  await ui.keyboard.press("Home");
  await ui.keyboard.press("Shift+End");
  await ui.keyboard.insertText("Repaired.");
  await saved("Repaired.");
  const third = await compile();
  await expect(footer).toContainText("Queued");
  worker.send("resume");
  // The page may learn of a short build only when it has finished, so ask the
  // database. Before it says so, a container is only the check of Docker.
  const running = async () => {
    const [{ data }] = await sql`SELECT data FROM krab_workspace`;
    return data.projects[0].jobs[2].status === "running";
  };
  await until("the build is handed out", running);
  await until("the compiler runs", () => containers(worker.pid).length);
  await coordinator.stop("SIGKILL");
  assert(await running());
  coordinator = start(env);
  await coordinator.ready(origin);
  const repaired = await finished(third);
  assert.equal(repaired.status, "ready", repaired.log);
  await figures();
  done("a paused worker resumes, and its build survives a killed coordinator");

  worker.send("disconnect");
  await computer("No computers paired by you yet");
  await connectComputer();
  await type("Repaired.", "Connected again.");
  const fourth = await finished(await compile());
  assert.equal(fourth.status, "ready", fourth.log);
  await expect(ui.locator(".preview iframe")).toHaveAttribute(
    "src",
    new RegExp(fourth.id),
  );
  assert(bucket.objects.has(sha256(await download())));
  assert(text(file).includes("Connected again."));
  evidence.finalUsage = await figures();
  done("a disconnected worker connects with a new code and builds again");

  assert.equal(await worker.stop(), 0, worker.output());
  assert.deepEqual(containers(worker.pid), []);
  // Neither side may write credentials or the document to its log.
  for (const secret of [
    ...codes,
    me.key,
    env.R2_SECRET_KEY,
    env.AUTH_SECRET,
    env.DATABASE_URL,
    marker,
  ])
    for (const log of [...logs, worker.output])
      assert(!log().includes(secret), "A log contains a secret");
  assert.deepEqual(problems, []);
}
