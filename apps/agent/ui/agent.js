const invoke = window.__TAURI__.core.invoke;
const el = (id) => document.getElementById(id);
const report = (text) => (el("status").textContent = String(text));
let epoch = 0,
  active = false;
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
async function pause() {
  ++epoch;
  controls(false);
  report("Paused");
  await invoke("pause");
}
el("disconnect").onclick = async () => {
  await pause();
  el("pair").disabled = false;
  el("pair").value = "";
  el("disconnect").disabled = true;
  controls(false);
  report("Disconnected");
};
el("connect").onclick = async () => {
  if (active) return pause();
  const pair = el("pair").value.trim();
  if (!pair.includes("#")) return report("Enter a pairing code");
  el("connect").disabled = true;
  el("install").disabled = true;
  report("Checking isolation…");
  const current = ++epoch;
  let versions;
  try {
    versions = await invoke("enable");
  } catch (e) {
    controls(false);
    report(e);
    return;
  } finally {
    el("connect").disabled = false;
  }
  if (current !== epoch) return invoke("pause");
  el("pair").disabled = true;
  el("disconnect").disabled = false;
  controls(true);
  while (current === epoch) {
    let text;
    try {
      text = await invoke("tick", { pair, versions });
    } catch (e) {
      text = String(e);
      if (text.includes("revoked")) {
        controls(false);
        report(text);
        return;
      }
    }
    if (current !== epoch) break;
    report(text);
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
