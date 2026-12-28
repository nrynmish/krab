import { JSDOM, requestInterceptor } from "jsdom";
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
const app = await api(await store(sqlite()), local(dir), {
  origin,
  demo: true,
});
serve(app);
let cookie = "";
async function request(path, options = {}) {
  const url = new URL(path, origin);
  if (url.origin !== origin) throw Error("Unexpected request");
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
  doc.querySelector('[title="list view"]').click();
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
  doc.querySelector('[title="New file"]').click();
  await until(
    () => doc.querySelector('[aria-label="New file"]'),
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
  doc.querySelector(".compile button").click();
  await until(
    () =>
      doc
        .querySelector(".dialog")
        ?.textContent.includes("Waiting for an available"),
    "compile queue",
  );
  doc.querySelector('.dialog [aria-label="Close"]').click();
  await until(() => !doc.querySelector(".dialog"), "close dialog");
  doc.querySelector('[title="Share"]').click();
  await until(() => doc.querySelector(".dialog .primary"), "share dialog");
  doc.querySelector(".dialog .primary").click();
  await until(
    () =>
      doc.querySelector(".dialog input[readonly]")?.value.includes("#invite="),
    "invite generation",
  );
  doc.querySelector('.dialog [aria-label="Close"]').click();
  await until(() => !doc.querySelector(".dialog"), "close sharing");
  doc.querySelector(".home").click();
  await until(() => doc.querySelector(".projects.list"), "return to dashboard");
  await sleep(100);
  console.log(
    "Compiled dashboard, list, project, WebSocket and CodeMirror loaded. Project open in jsdom took " +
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
