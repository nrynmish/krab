// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The desktop app's page and script, with the Tauri commands stubbed.
const read = (file: string) => readFileSync("apps/agent/ui/" + file, "utf8");
const page = read("index.html").replace(/<script.*<\/script>/, "");
type Call = {
  cmd: string;
  args: { pair?: string; session?: number };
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
async function connect(session: number, pair = "https://krab#one") {
  if (!el("pair").disabled) el("pair").value = pair;
  el("connect").click();
  await settle();
  return answer("enable", session);
}

beforeEach(() => {
  vi.useFakeTimers();
  calls = [];
  document.documentElement.innerHTML = page;
  const invoke = (cmd: string, args = {}) =>
    new Promise((resolve, reject) =>
      calls.push({ cmd, args, resolve, reject }),
    );
  Object.assign(window, { __TAURI__: { core: { invoke } } });
  new Function(read("agent.js"))();
});
afterEach(() => vi.useRealTimers());

it("contributes, pauses, resumes and disconnects by session", async () => {
  expect(await connect(1)).toEqual({ pair: "https://krab#one" });
  expect(el("connect").textContent).toBe("Pause");
  expect(el("install").disabled).toBe(true);
  expect(
    await answer("tick", {
      state: "available",
      message: "Available for builds",
    }),
  ).toEqual({ session: 1 });
  expect(status()).toBe("Available for builds");
  await vi.advanceTimersByTimeAsync(5000);
  expect(count("tick")).toBe(1);

  el("connect").click();
  expect(await answer("pause")).toEqual({ session: 1 });
  expect(status()).toBe("Paused");
  expect(el("connect").textContent).toBe("Resume");

  await connect(2);
  el("disconnect").click();
  expect(await answer("pause")).toEqual({ session: 2 });
  expect(status()).toBe("Disconnected");
  expect(el("pair")).toMatchObject({ value: "", disabled: false });
  expect(el("connect").textContent).toBe("Contribute");
  expect(el("disconnect").disabled).toBe(true);
});

const revoked = {
  state: "revoked",
  message: "Pairing revoked. Enter a new pairing code.",
};

it("accepts a new pairing code after a revocation", async () => {
  await connect(1);
  await answer("tick", revoked);
  await vi.advanceTimersByTimeAsync(20000);
  // It stops polling and stays visible while the page is ready to pair.
  expect(status()).toBe(revoked.message);
  expect(count("tick") + count("pause")).toBe(0);
  expect(el("pair")).toMatchObject({ value: "", disabled: false });
  expect(el("connect")).toMatchObject({
    textContent: "Contribute",
    disabled: false,
  });
  expect(el("disconnect").disabled).toBe(true);
  expect(el("install").disabled).toBe(false);

  el("pair").value = "https://krab#two";
  expect(status()).toBe(revoked.message);
  el("connect").click();
  expect(status()).toBe("Checking isolation…");
  await settle();
  expect(await answer("enable", 2)).toEqual({ pair: "https://krab#two" });
  expect(
    await answer("tick", {
      state: "available",
      message: "Available for builds",
    }),
  ).toEqual({ session: 2 });
  expect(status()).toBe("Available for builds");
  expect(el("connect").textContent).toBe("Pause");
  expect(el("pair").disabled).toBe(true);
  expect(el("disconnect").disabled).toBe(false);
});

it("keeps the code after a pause so the same pairing can resume", async () => {
  await connect(1);
  el("connect").click();
  await answer("pause");
  expect(el("pair")).toMatchObject({
    value: "https://krab#one",
    disabled: true,
  });
  expect(el("disconnect").disabled).toBe(false);
  // The pairing was revoked meanwhile. Resuming finds out and unlocks the page.
  calls = [];
  expect(await connect(2)).toEqual({ pair: "https://krab#one" });
  await answer("tick", revoked);
  expect(status()).toBe(revoked.message);
  expect(el("pair")).toMatchObject({ value: "", disabled: false });
});

it("keeps working through network failures and stops when access is denied", async () => {
  await connect(1);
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
  expect(el("pair").value).toBe("https://krab#one");
});

it("shows machine problems as such and keeps checking", async () => {
  await connect(1);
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
  await connect(1);
  el("disconnect").click();
  // Pair again before the worker has confirmed the pause.
  await connect(2, "https://krab#two");
  const [old, current] = calls.filter((c) => c.cmd === "tick");
  current.resolve({ state: "available", message: "Available for builds" });
  await settle();
  old.resolve(revoked);
  await answer("pause");
  expect(status()).toBe("Available for builds");
  expect(el("connect").textContent).toBe("Pause");
  expect(el("pair")).toMatchObject({
    value: "https://krab#two",
    disabled: true,
  });
  calls = [];
  await vi.advanceTimersByTimeAsync(5000);
  expect(calls.map((c) => c.args)).toEqual([{ session: 2 }]);
});

it("discards an activation that finishes after Disconnect", async () => {
  await connect(1);
  el("connect").click();
  await answer("pause");
  el("connect").click(); // Resume, then disconnect during the check.
  el("disconnect").click();
  await answer("enable", 2);
  expect(await answer("pause")).toEqual({ session: 2 });
  expect(status()).toBe("Disconnected");
  expect(el("connect").textContent).toBe("Contribute");

  // The same, but the check fails: its error must not replace the status.
  await connect(3);
  el("connect").click();
  await answer("pause");
  el("connect").click();
  el("disconnect").click();
  await answer("enable", undefined, "Docker is unavailable.");
  expect(status()).toBe("Disconnected");
  expect(el("connect").disabled).toBe(false);
});
