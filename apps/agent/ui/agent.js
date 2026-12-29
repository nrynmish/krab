const invoke = window.__TAURI__.core.invoke;
const el = (id) => document.getElementById(id);
const report = (text) => (el("status").textContent = String(text));
// The epoch tells this page which click is current. The session is the worker's
// ID for that activation, so a late command cannot reach a newer one.
let epoch = 0,
  active = false,
  session;
invoke("detect").then(
  (has) =>
    (el("detected").textContent = has
      ? "Host TeX detected. Isolated builds use the managed image."
      : "No host TeX detected."),
);
function controls(on) {
  active = on;
  el("connect").textContent = active
    ? "Pause"
    : el("pair").disabled
      ? "Resume"
      : "Contribute";
  el("install").disabled = active;
}
// Retire the session before waiting for anything.
function retire() {
  const old = session;
  session = undefined;
  ++epoch;
  controls(false);
  return old;
}
// Forget the pairing code and accept a new one.
function unpair() {
  el("pair").disabled = false;
  el("pair").value = "";
  el("disconnect").disabled = true;
  controls(false);
}
async function pause() {
  const old = retire();
  report("Paused");
  if (old !== undefined) await invoke("pause", { session: old });
}
el("disconnect").onclick = async () => {
  const stopped = pause();
  unpair();
  report("Disconnected");
  await stopped;
};
el("connect").onclick = async () => {
  if (active) return pause();
  const pair = el("pair").value.trim();
  if (!pair.includes("#")) return report("Enter a pairing code");
  el("connect").disabled = true;
  el("install").disabled = true;
  report("Checking isolation…");
  const current = ++epoch;
  let id;
  try {
    id = await invoke("enable", { pair });
  } catch (e) {
    if (current !== epoch) return;
    controls(false);
    report(e);
    return;
  } finally {
    el("connect").disabled = false;
  }
  if (current !== epoch) return invoke("pause", { session: id });
  session = id;
  el("pair").disabled = true;
  el("disconnect").disabled = false;
  controls(true);
  while (current === epoch) {
    let result;
    try {
      result = await invoke("tick", { session: id });
    } catch (e) {
      result = { state: "error", message: e };
    }
    if (current !== epoch) return;
    // The worker has ended this session, so stop showing it as active.
    if (["revoked", "denied", "stopped"].includes(result.state)) retire();
    if (result.state === "revoked") unpair();
    report(result.message);
    if (current !== epoch) return;
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
};
el("install").onclick = async () => {
  el("install").disabled = true;
  el("connect").disabled = true;
  report("Installing TeX Live…");
  try {
    await invoke("install");
    report("TeX Live installed");
  } catch (e) {
    report(e);
  } finally {
    el("install").disabled = false;
    el("connect").disabled = false;
  }
};
