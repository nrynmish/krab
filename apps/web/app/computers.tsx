"use client";
import { useEffect, useRef, useState } from "react";
import type { Device, Project } from "../../../packages/core/src/model";
import { api, CopyValue, Modal, notify } from "./ui";
// Status is always written beside the dot, so the color is only a hint.
export function Dot({ status }: { status: string }) {
  return <i className="dot" data-status={status.toLowerCase()} />;
}
export function Computer({
  worker: w,
  note,
  children,
}: {
  worker: Project["workers"][number];
  note?: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="row between">
      <div>
        {w.name} · {w.id.slice(0, 5)}
        <br />
        <small className="row">
          <Dot status={w.status ?? "Offline"} />
          {w.status === "Busy" ? "Building" : w.status} {w.engines?.join(", ")}
        </small>
        {note && <small>{note}</small>}
      </div>
      {children}
    </div>
  );
}
export const disconnect = (id: string) => api("devices/remove", { id });
/** `connected` counts this person's computers, to see when a code was used. */
export function Connect({ connected }: { connected: number }) {
  const [code, set] = useState(""),
    [busy, start] = useState(false),
    before = useRef(connected);
  useEffect(() => {
    if (connected > before.current && code) {
      set("");
      notify("Computer connected", "success");
    }
    before.current = connected;
  }, [connected]);
  useEffect(() => {
    if (!code) return;
    const timer = setTimeout(set, 600_000, "");
    return () => clearTimeout(timer);
  }, [code]);
  async function create() {
    start(true);
    try {
      const data = await api<{ code: string }>("devices", {});
      set(location.origin + "#" + data.code);
    } catch (e) {
      notify(e);
    } finally {
      start(false);
    }
  }
  return (
    <>
      <p>
        A connected computer builds PDFs for every project that you own or edit,
        while KRAB Worker runs on it and you let it contribute. It receives the
        sources of these projects, so connect only computers you trust.
      </p>
      <button className="primary" disabled={busy} onClick={create}>
        Connect a computer
      </button>
      {code && (
        <>
          <CopyValue value={code} />
          <p role="note">
            Paste this code into KRAB Worker on that computer. It works once,
            within ten minutes, and a new code replaces it. Do not share it.
          </p>
        </>
      )}
    </>
  );
}
export function Computers({ close }: { close: () => void }) {
  const [devices, set] = useState<Device[]>(),
    [failed, fail] = useState("");
  const load = useRef(async () => {
    try {
      const data = await api<{ devices: Device[] }>("devices");
      set(data.devices);
      fail("");
    } catch (e) {
      fail((e as Error).message);
    }
  });
  useEffect(() => {
    void load.current();
    const timer = setInterval(() => void load.current(), 3500);
    return () => clearInterval(timer);
  }, []);
  return (
    <Modal title="Your computers" close={close}>
      {devices && <Connect connected={devices.length} />}
      {failed && <p role="alert">{failed}</p>}
      {devices?.length === 0 && <p>No computers connected yet.</p>}
      {devices?.map((d) => (
        <Computer
          key={d.id}
          worker={d}
          note={"Connected " + new Date(d.created).toLocaleDateString()}
        >
          <button
            onClick={() => disconnect(d.id).catch(notify).finally(load.current)}
          >
            Remove
          </button>
        </Computer>
      ))}
    </Modal>
  );
}
