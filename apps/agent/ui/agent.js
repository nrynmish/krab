const invoke = window.__TAURI__.core.invoke;
const el = (id) => document.getElementById(id);
const report = (text) => (el("status").textContent = String(text));
const over = ["revoked", "unrecognized", "incompatible", "denied", "stopped"];
// The epoch tells this page which click is current. The session is the worker's
// ID for that activation, so a late command cannot reach a newer one.
let epoch = 0,
  session,
  paired = false,
  resumable = false,
  installing = false,
  // What the page is waiting for: "start", "pair", "check" or "disconnect".
  waiting = "start";
function render() {
  const active = session !== undefined;
  el("connect").textContent = active
    ? "Pause"
    : resumable
      ? "Resume"
      : "Contribute";
  el("connect").disabled = installing || !!waiting;
  // Possible while Docker is checked, which can take a minute.
  el("disconnect").disabled = !paired || !["", "check"].includes(waiting);
  el("install").disabled = active || installing || !!waiting;
  el("unpaired").hidden = paired;
  el("paired").hidden = !paired;
}
function wait(reason) {
  waiting = reason;
  render();
}
function pair({ host, name }) {
  paired = true;
  el("pair").value = "";
  el("paired").textContent =
    "Paired with " + host + (name ? " as " + name : " for one project");
  render();
}
function unpair() {
  paired = resumable = false;
  render();
}
// Retire the session before waiting for anything.
function retire() {
  const old = session;
  session = undefined;
  ++epoch;
  render();
  return old;
}
async function pause() {
  resumable = true;
  const old = retire();
  report("Paused");
  await invoke("pause", { session: old });
}
invoke("detect").then(
  (has) =>
    (el("detected").textContent = has
      ? "Host TeX detected. Isolated builds use the managed image."
      : "No host TeX detected."),
);
invoke("paired").then((saved) => {
  if (saved.host) {
    pair(saved);
    report("Ready to contribute");
  } else if (saved.unreadable)
    report("The saved pairing cannot be read. Connect this computer again.");
  wait("");
});
render();
el("disconnect").onclick = async () => {
  retire();
  wait("disconnect");
  report("Disconnecting…");
  let message;
  try {
    message = await invoke("disconnect");
  } catch (e) {
    message = e;
  }
  unpair();
  wait("");
  report(message);
};
el("connect").onclick = async () => {
  if (session !== undefined) return pause();
  if (!paired) {
    const code = el("pair").value.trim();
    if (!code.includes("#")) return report("Enter a pairing code");
    wait("pair");
    report("Connecting…");
    try {
      pair(await invoke("connect", { code }));
    } catch (e) {
      wait("");
      return report(e);
    }
  }
  wait("check");
  report("Checking isolation…");
  const current = ++epoch;
  let id;
  try {
    id = await invoke("enable");
  } catch (e) {
    if (current !== epoch) return;
    wait("");
    return report(e);
  }
  // Disconnected during the check.
  if (current !== epoch) return invoke("pause", { session: id });
  session = id;
  wait("");
  while (current === epoch) {
    let result;
    try {
      result = await invoke("tick", { session: id });
    } catch (e) {
      result = { state: "error", message: e };
    }
    if (current !== epoch) return;
    // The worker has ended this session, so stop showing it as active.
    if (over.includes(result.state)) {
      resumable = true;
      retire();
    }
    // In every other state the pairing is kept, and Resume tries it again.
    if (result.state === "revoked") unpair();
    report(result.message);
    if (current !== epoch) return;
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
};
el("install").onclick = async () => {
  installing = true;
  render();
  report("Installing TeX Live…");
  try {
    await invoke("install");
    report("TeX Live installed");
  } catch (e) {
    report(e);
  } finally {
    installing = false;
    render();
  }
};
