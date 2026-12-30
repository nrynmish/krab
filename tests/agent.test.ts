// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The desktop app's page and script, with the Tauri commands stubbed.
const read = (file: string) => readFileSync("apps/agent/ui/" + file, "utf8");
const page = read("index.html").replace(/<script.*<\/script>/, "");
type Call = {
  cmd: string;
  args: { code?: string; session?: number };
  resolve(value?: unknown): void;
  reject(error: string): void;
};
let calls: Call[];
const el = (id: string) => document.getElementById(id) as HTMLInputElement;
const status = () => el("status").textContent;
const settle = () => vi.advanceTimersByTimeAsync(0);
const count = (cmd: string) => calls.filter((c) => c.cmd === cmd).length;

async function answer(cmd: string, value?: unknown, error?: string) {
  const i = calls.findIndex((c) => c.cmd === cmd);
  expect(i, "pending " + cmd).toBeGreaterThanOrEqual(0);
  const [call] = calls.splice(i, 1);
  if (error) call.reject(error);
  else call.resolve(value);
  await settle();
  return call.args;
}
const laptop = { host: "krab.example", name: "laptop" };
/** Open the app as it finds itself, paired or not. */
async function open(saved: object = { host: null, unreadable: false }) {
  document.documentElement.innerHTML = page;
  calls = [];
  new Function(read("agent.js"))();
  await answer("detect", false);
  await answer("paired", saved);
}
/** Enter a code. */
async function pair(code = "https://krab.example#one") {
  el("pair").value = code;
  el("connect").click();
  await settle();
  return answer("connect", laptop);
}
/** Contribute or resume with the pairing there is. */
async function start(session: number) {
  if (!count("enable")) el("connect").click();
  await settle();
  return answer("enable", session);
}
const available = { state: "available", message: "Available for builds" };
const visible = () => ({
  code: !el("unpaired").hidden,
  host: !el("paired").hidden,
});

beforeEach(async () => {
  vi.useFakeTimers();
  const invoke = (cmd: string, args = {}) =>
    new Promise((resolve, reject) =>
      calls.push({ cmd, args, resolve, reject }),
    );
  Object.assign(window, { __TAURI__: { core: { invoke } } });
  await open();
});
afterEach(() => vi.useRealTimers());

it("pairs, contributes, pauses, resumes and disconnects", async () => {
  expect(status()).toBe("Disconnected");
  expect(visible()).toEqual({ code: true, host: false });
  expect(el("disconnect").disabled).toBe(true);
  expect(await pair()).toEqual({ code: "https://krab.example#one" });
  // The code is of no more use, so it does not stay on the page.
  expect(el("pair").value).toBe("");
  expect(visible()).toEqual({ code: false, host: true });
  expect(el("paired").textContent).toBe("Paired with krab.example as laptop");
  expect(status()).toBe("Checking isolation…");
  expect(await start(1)).toEqual({});
  expect(el("connect").textContent).toBe("Pause");
  expect(el("install").disabled).toBe(true);
  expect(await answer("tick", available)).toEqual({ session: 1 });
  expect(status()).toBe("Available for builds");
  await vi.advanceTimersByTimeAsync(5000);
  expect(count("tick")).toBe(1);

  el("connect").click();
  expect(await answer("pause")).toEqual({ session: 1 });
  expect(status()).toBe("Paused");
  expect(el("connect").textContent).toBe("Resume");
  expect(visible()).toEqual({ code: false, host: true });

  await start(2);
  el("disconnect").click();
  expect(status()).toBe("Disconnecting…");
  expect(el("connect").disabled).toBe(true);
  expect(el("disconnect").disabled).toBe(true);
  await answer("disconnect", "Disconnected");
  expect(status()).toBe("Disconnected");
  expect(visible()).toEqual({ code: true, host: false });
  expect(el("connect")).toMatchObject({
    textContent: "Contribute",
    disabled: false,
  });
  expect(el("disconnect").disabled).toBe(true);
});

it("starts with the saved pairing, but works only when asked to", async () => {
  await open(laptop);
  expect(visible()).toEqual({ code: false, host: true });
  expect(status()).toBe("Ready to contribute");
  expect(el("disconnect").disabled).toBe(false);
  await vi.advanceTimersByTimeAsync(60000);
  expect(calls).toEqual([]);
  await start(1);
  expect(count("tick")).toBe(1);

  await open({ host: "127.0.0.1:3840", name: null });
  expect(el("paired").textContent).toBe(
    "Paired with 127.0.0.1:3840 for one project",
  );
  await open({ host: null, unreadable: true });
  expect(visible()).toEqual({ code: true, host: false });
  expect(status()).toMatch(/^The saved pairing cannot be read/);
});

it("stays unpaired when a code is refused, and paired when Docker is", async () => {
  el("connect").click();
  expect(status()).toBe("Enter a pairing code");
  expect(calls).toEqual([]);
  el("pair").value = "https://krab.example#old";
  el("connect").click();
  expect(el("connect").disabled).toBe(true);
  await answer("connect", undefined, "Pairing code expired or used.");
  expect(status()).toBe("Pairing code expired or used.");
  expect(visible()).toEqual({ code: true, host: false });
  expect(el("connect").disabled).toBe(false);
  expect(count("enable")).toBe(0);

  await pair();
  await answer("enable", undefined, "Docker is unavailable.");
  expect(status()).toBe("Docker is unavailable.");
  expect(visible()).toEqual({ code: false, host: true });
  // The next attempt needs no code.
  await start(1);
  expect(count("tick")).toBe(1);
});

it("says what is left to do when disconnecting did not reach the server", async () => {
  await open(laptop);
  const left = "Disconnected here only. Remove this computer on the website.";
  el("disconnect").click();
  await answer("disconnect", left);
  expect(status()).toBe(left);
  expect(visible()).toEqual({ code: true, host: false });

  await open(laptop);
  el("disconnect").click();
  await answer("disconnect", undefined, "Delete the file.");
  expect(status()).toBe("Delete the file.");
  expect(el("connect").disabled).toBe(false);
});

const revoked = {
  state: "revoked",
  message: "Pairing revoked. Enter a new pairing code.",
};

it("accepts a new pairing code after a revocation", async () => {
  await pair();
  await start(1);
  await answer("tick", revoked);
  await vi.advanceTimersByTimeAsync(20000);
  // It stops polling and stays visible while the page is ready to pair.
  expect(status()).toBe(revoked.message);
  expect(calls).toEqual([]);
  expect(visible()).toEqual({ code: true, host: false });
  expect(el("connect")).toMatchObject({
    textContent: "Contribute",
    disabled: false,
  });
  expect(el("disconnect").disabled).toBe(true);
  expect(el("install").disabled).toBe(false);

  expect(await pair("https://krab.example#two")).toEqual({
    code: "https://krab.example#two",
  });
  await start(2);
  expect(await answer("tick", available)).toEqual({ session: 2 });
  expect(status()).toBe("Available for builds");
  expect(el("connect").textContent).toBe("Pause");
  expect(el("disconnect").disabled).toBe(false);
});

it("keeps working through network failures and stops when access is denied", async () => {
  await pair();
  await start(1);
  for (const state of ["coordinator-failure", "lease-lost", "unconfirmed"]) {
    await answer("tick", { state, message: state });
    expect(status()).toBe(state);
    expect(el("connect").textContent).toBe("Pause");
    await vi.advanceTimersByTimeAsync(5000);
  }
  await answer("tick", { state: "denied", message: "Access denied" });
  await vi.advanceTimersByTimeAsync(20000);
  expect(status()).toBe("Access denied");
  expect(count("tick")).toBe(0);
  // The pairing itself may still be good.
  expect(el("connect").textContent).toBe("Resume");
  expect(visible()).toEqual({ code: false, host: true });
});

// What the worker reports when it ends a session but keeps the pairing.
it.each([
  "The server does not recognize this computer. The pairing is kept",
  "The server does not answer like KRAB. The pairing is kept",
])("keeps the pairing and waits for Resume: %s", async (message) => {
  const state = message.includes("recognize") ? "unrecognized" : "incompatible";
  await open(laptop);
  await start(1);
  // While the worker is still trying, contributing goes on.
  await answer("tick", { state: "coordinator-failure", message: "Again soon" });
  expect(el("connect").textContent).toBe("Pause");
  await vi.advanceTimersByTimeAsync(5000);
  await answer("tick", { state, message });
  await vi.advanceTimersByTimeAsync(600_000);
  expect(calls).toEqual([]);
  expect(status()).toBe(message);
  expect(visible()).toEqual({ code: false, host: true });
  expect(el("connect")).toMatchObject({
    textContent: "Resume",
    disabled: false,
  });
  expect(el("disconnect").disabled).toBe(false);
  // It needs no code to try again.
  await start(2);
  expect(count("connect")).toBe(0);
  expect(await answer("tick", available)).toEqual({ session: 2 });
  expect(status()).toBe("Available for builds");
  // Or to give up.
  await vi.advanceTimersByTimeAsync(5000);
  await answer("tick", { state, message });
  el("disconnect").click();
  await answer("disconnect", "Disconnected here only.");
  expect(status()).toBe("Disconnected here only.");
  expect(visible()).toEqual({ code: true, host: false });
});

it("shows machine problems as such and keeps checking", async () => {
  await pair();
  await start(1);
  const message = "Problem on this computer: Docker is unavailable.";
  await answer("tick", { state: "machine-failure", message });
  expect(status()).toBe(message);
  expect(el("connect").textContent).toBe("Pause");
  await vi.advanceTimersByTimeAsync(5000);
  await answer("tick", undefined, "Worker stopped");
  expect(status()).toBe("Worker stopped");
  await vi.advanceTimersByTimeAsync(5000);
  expect(count("tick")).toBe(1);
});

it("ignores results from a session that was replaced", async () => {
  await pair();
  await start(1);
  el("disconnect").click();
  await answer("disconnect", "Disconnected");
  await pair("https://krab.example#two");
  await start(2);
  const [old, current] = calls.filter((c) => c.cmd === "tick");
  current.resolve(available);
  await settle();
  old.resolve(revoked);
  await settle();
  expect(status()).toBe("Available for builds");
  expect(el("connect").textContent).toBe("Pause");
  expect(visible()).toEqual({ code: false, host: true });
  calls = [];
  await vi.advanceTimersByTimeAsync(5000);
  expect(calls.map((c) => c.args)).toEqual([{ session: 2 }]);
});

it("discards an activation that finishes after Disconnect", async () => {
  await open(laptop);
  el("connect").click();
  // Checking Docker can take a while, and can be given up.
  expect(el("disconnect").disabled).toBe(false);
  el("disconnect").click();
  await answer("enable", 1);
  expect(await answer("pause")).toEqual({ session: 1 });
  expect(status()).toBe("Disconnecting…");
  await answer("disconnect", "Disconnected");
  expect(status()).toBe("Disconnected");
  expect(el("connect").textContent).toBe("Contribute");

  // The same, but the check fails: its error must not replace the status.
  await open(laptop);
  el("connect").click();
  el("disconnect").click();
  await answer("disconnect", "Disconnected");
  await answer("enable", undefined, "Docker is unavailable.");
  expect(status()).toBe("Disconnected");
  expect(el("connect").disabled).toBe(false);
});

it("can disconnect during an installation, which goes on", async () => {
  await open(laptop);
  el("install").click();
  expect(el("connect").disabled).toBe(true);
  expect(el("disconnect").disabled).toBe(false);
  el("disconnect").click();
  await answer("disconnect", "Disconnected");
  expect(el("connect").disabled).toBe(true);
  expect(el("install").disabled).toBe(true);
  await answer("install");
  expect(status()).toBe("TeX Live installed");
  expect(el("connect").disabled).toBe(false);
});
