import { JSDOM, requestInterceptor } from "jsdom";
import assert from "node:assert/strict";
import { duplexPair } from "node:stream";
import { WebSocket } from "ws";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { api } from "../apps/api/src/app.ts";
import { serve } from "../apps/api/src/static.ts";
import { store, sqlite, local } from "../apps/api/src/storage.ts";
const origin = "http://127.0.0.1:3840",
  dir = mkdtempSync(tmpdir() + "/krab-");
const database = sqlite();
let interruptSave;
const db = await store({
  ...database,
  save(data, generation) {
    if (!interruptSave) return database.save(data, generation);
    const interrupted = interruptSave;
    interruptSave = undefined;
    return interrupted.promise;
  },
});
const app = await api(db, local(dir), {
  origin,
  demo: true,
});
serve(app);
let cookie = "",
  logoutRequests = 0;
async function request(path, options = {}) {
  const url = new URL(path, origin);
  if (url.origin !== origin) throw Error("Unexpected request");
  if (url.pathname === "/api/logout") logoutRequests++;
  const response = await app.inject({
    url: url.pathname + url.search,
    method: options.method || "GET",
    headers: { cookie, origin, ...options.headers },
    payload: options.body,
  });
  if (response.cookies.length)
    cookie = response.cookies.map((c) => c.name + "=" + c.value).join("; ");
  return new Response(response.rawPayload, {
    status: response.statusCode,
    headers: response.headers,
  });
}
const sockets = [],
  transports = [];
class InProcessSocket extends WebSocket {
  constructor(url) {
    const [client, server] = duplexPair();
    transports.push(client, server);
    app.server.emit("connection", server);
    super(url, { headers: { cookie, origin }, createConnection: () => client });
    sockets.push(this);
  }
}
let dom;
try {
  const html = await (await request("/")).text();
  dom = new JSDOM(html, {
    url: origin,
    runScripts: "dangerously",
    pretendToBeVisual: true,
    resources: { interceptors: [requestInterceptor((r) => request(r.url))] },
    beforeParse(w) {
      Object.assign(w, {
        WebSocket: InProcessSocket,
        fetch: request,
        ReadableStream,
        TextEncoder,
        TextDecoder,
        TextDecoderStream,
        Request,
        Response,
        Headers,
        structuredClone,
        scrollTo: () => {},
        matchMedia: () => ({
          matches: false,
          addEventListener() {},
          removeEventListener() {},
        }),
      });
      w.Range.prototype.getClientRects = () => [];
      w.Range.prototype.getBoundingClientRect = () => new w.DOMRect();
    },
  });
  const doc = dom.window.document;
  async function until(read, label) {
    for (let i = 0; i < 150; i++) {
      if (read()) return;
      await sleep(40);
    }
    throw Error(
      "Timed out opening " + label + " " + doc.body.innerText?.slice(0, 200),
    );
  }
  await until(
    () => doc.querySelectorAll(".open-project").length === 6,
    "dashboard",
  );
  doc.querySelector('[data-tip="list view"]').click();
  await until(() => doc.querySelector(".projects.list"), "list view");
  const start = performance.now();
  doc.querySelector(".open-project").click();
  await until(
    () =>
      doc.querySelector(".sync")?.textContent === "Saved" &&
      doc.querySelector(".cm-content")?.textContent.includes("documentclass"),
    "editor",
  );
  const elapsed = Math.round(performance.now() - start);
  doc.querySelector('[data-tip="New file"]').click();
  await until(
    () => doc.querySelector('input[aria-label="New file"]'),
    "file dialog",
  );
  const field = doc.querySelector('input[aria-label="New file"]');
  Object.getOwnPropertyDescriptor(
    dom.window.HTMLInputElement.prototype,
    "value",
  ).set.call(field, "methods.tex");
  field.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await until(
    () => !doc.querySelector(".dialog .primary").disabled,
    "file name",
  );
  doc.querySelector(".dialog .primary").click();
  await until(
    () =>
      doc.querySelector(".tabs .selected")?.textContent === "methods.tex" &&
      doc.querySelector(".sync")?.textContent === "Saved",
    "new file",
  );
  // Exercise the shipped bundle, real WebSocket framing and the actual
  // coordinator. Hold a write while trying Back, then fail it exactly once.
  const url = dom.window.location.href;
  const projectId = new URL(url).searchParams.get("project");
  const project = () => db.read().projects.find((p) => p.id === projectId);
  const methods = () => project().files.find((f) => f.path === "methods.tex");
  const revision = project().revision;
  const socket = sockets.at(-1);
  async function holdEdit(value) {
    const failure = Promise.withResolvers();
    interruptSave = failure;
    const paste = new dom.window.Event("paste", {
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(paste, "clipboardData", {
      value: { getData: () => value },
    });
    doc.querySelector(".cm-content").dispatchEvent(paste);
    await until(
      () =>
        !interruptSave && doc.querySelector(".sync")?.textContent === "Saving",
      "pending edit",
    );
    return () => failure.reject(Error("Simulated save interruption"));
  }
  const edit = "% recovered after interruption";
  const failSave = await holdEdit(edit);
  let traversed = false;
  dom.window.addEventListener(
    "popstate",
    () => {
      traversed = true;
    },
    { once: true },
  );
  dom.window.history.back();
  await until(
    () => traversed && dom.window.location.href === url,
    "blocked Back",
  );
  assert.equal(doc.querySelector(".cm-content")?.textContent, edit);
  assert.equal(methods().text, "");
  assert.equal(sockets.at(-1), socket);
  doc.querySelector(".home").click();
  assert.equal(dom.window.location.href, url);
  doc.querySelector('[data-tip="Settings"]').click();
  const signOut = () =>
    [...doc.querySelectorAll(".dialog button")].find(
      (b) => b.textContent.trim() === "Sign out",
    );
  await until(signOut, "sign-out control");
  signOut().click();
  assert.equal(logoutRequests, 0);
  doc.querySelector('.dialog [aria-label="Close"]').click();
  await until(() => !doc.querySelector(".dialog"), "close settings");
  let closed;
  socket.once("close", (code) => {
    closed = code;
  });
  failSave();
  await until(() => closed !== undefined, "retryable close");
  assert.equal(closed, 1013);
  await until(
    () =>
      sockets.at(-1) !== socket &&
      doc.querySelector(".sync")?.textContent === "Saved",
    "reconnected editor",
  );
  assert.equal(methods().text, edit);
  assert.equal(project().revision, revision + 1);
  assert.equal(doc.querySelector(".cm-content")?.textContent, edit);
  doc.querySelector(".compile button").click();
  await until(
    () => doc.querySelector('footer [data-status="queued"]'),
    "queued build",
  );
  assert.equal(doc.querySelector(".dialog"), null);
  doc.querySelector('[data-tip="Build history"]').click();
  await until(
    () =>
      doc
        .querySelector(".dialog")
        ?.textContent.includes("Waiting for an available"),
    "compile queue",
  );
  const job = project().jobs.at(-1);
  assert.equal(job.revision, project().revision);
  assert.equal(job.inputs.find((f) => f.path === "methods.tex")?.text, edit);
  doc.querySelector('.dialog [aria-label="Close"]').click();
  await until(() => !doc.querySelector(".dialog"), "close dialog");
  doc.querySelector('[data-tip="Share"]').click();
  await until(() => doc.querySelector(".dialog .primary"), "share dialog");
  doc.querySelector(".dialog .primary").click();
  await until(
    () =>
      doc.querySelector(".dialog input[readonly]")?.value.includes("#invite="),
    "invite generation",
  );
  doc.querySelector('.dialog [aria-label="Close"]').click();
  await until(() => !doc.querySelector(".dialog"), "close sharing");
  // An owner in another tab restores the tree before this tab can retry.
  // A same-named file must never receive edits for the old identity.
  async function projectAction(action) {
    const response = await request("/api/projects/" + projectId, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(action),
    });
    assert.equal(response.status, 200);
  }
  await projectAction({ op: "snapshot", name: "Before replacement" });
  const previousId = methods().id;
  const failAgain = await holdEdit(" (pending draft)");
  const pending = doc.querySelector(".cm-content").textContent;
  assert.ok(pending.includes("(pending draft)"));
  failAgain();
  await projectAction({
    op: "restore",
    id: project().versions[0].id,
    revision: project().revision,
  });
  const draft = () => doc.querySelector('[aria-label="Unsaved draft"]');
  await until(() => draft()?.value === pending, "recovery after restore");
  assert.notEqual(methods().id, previousId);
  assert.equal(methods().text, edit);
  const discard = () =>
    [...doc.querySelectorAll("button")]
      .find((b) => b.textContent === "Discard draft")
      .click();
  dom.window.confirm = () => false;
  discard();
  assert.equal(draft().value, pending);
  dom.window.confirm = () => true;
  discard();
  await until(
    () =>
      doc.querySelector(".sync")?.textContent === "Saved" &&
      doc.querySelector(".cm-content")?.textContent.includes("documentclass"),
    "restored workspace",
  );
  assert.equal(methods().text, edit);
  // A failed preflight must leave an actionable message in build history
  // even though there is no new job to carry a log.
  const image = Buffer.alloc(5_600_001).toString("base64");
  for (let i = 0; i < 9; i++)
    await projectAction({
      op: "create",
      kind: "asset",
      path: `large-${i}.png`,
      data: image,
    });
  doc.querySelector(".compile button").click();
  await until(
    () =>
      doc
        .querySelector('.dialog [role="alert"]')
        ?.textContent.includes("48 MiB"),
    "oversize compile explanation",
  );
  assert.equal(project().jobs.length, 1);
  doc.querySelector('.dialog [aria-label="Close"]').click();
  await until(() => !doc.querySelector(".dialog"), "close build history");
  doc.querySelector(".home").click();
  await until(() => doc.querySelector(".projects.list"), "return to dashboard");
  await sleep(100);
  console.log(
    "Compiled app passed pending Back, save interruption, reconnect, compile and restore checks. Project open in jsdom took " +
      elapsed +
      " ms.",
  );
} finally {
  for (const socket of sockets) socket.terminate();
  for (const stream of transports) stream.destroy();
  await sleep(50);
  dom?.window.close();
  await app.close();
  rmSync(dir, { recursive: true, force: true });
}
