"use client";
import { useDeferredValue, useEffect, useState, useRef } from "react";
import {
  FileCode,
  FilePlus2,
  FolderPlus,
  Upload,
  ChevronDown,
  Folder,
  Ellipsis,
  X,
  Play,
  History,
  Sparkles,
  Users,
  PanelLeft,
  PanelRight,
  Search,
  Settings,
  CloudCheck,
  CloudAlert,
  LoaderCircle,
  ArrowLeft,
  Terminal,
  Download,
  File,
  FolderOpen,
  BookOpen,
  Monitor,
  Link2,
} from "lucide-react";
import {
  engines,
  source,
  type Engine,
  type FileInfo,
  type Client,
  type Peer,
  type Project,
  type Action,
} from "../../../packages/core/src/model";
import {
  api,
  useUI,
  notify,
  Logo,
  Form,
  Modal,
  Avatars,
  CopyValue,
  Exit,
  Loading,
  tip,
} from "./ui";
import { Editor, type Source, type Status } from "./editor";
import type { Recovery } from "./recovery";
import Assistant from "./assistant";
import Preview from "./preview";
const limits = { left: [145, 365], right: [280, Infinity] };
// The panel sits before the left divider and after the right one.
function Split({ side }: { side: "left" | "right" }) {
  const split = useRef<HTMLDivElement>(null);
  function measure() {
    const el = split.current!,
      panel =
        side === "left" ? el.previousElementSibling : el.nextElementSibling;
    return {
      el,
      container: el.parentElement!,
      bounds: el.parentElement!.getBoundingClientRect(),
      width: panel?.getBoundingClientRect().width ?? 0,
    };
  }
  function report() {
    const { el, bounds, width } = measure();
    el.ariaValueNow = String(Math.round((width / bounds.width) * 100) || 0);
  }
  function resize(width: number) {
    const { container, bounds } = measure();
    const [min, max] = limits[side];
    const limit = side === "right" ? bounds.width * 0.6 : max;
    container.style.setProperty(
      "--" + side,
      Math.min(limit, Math.max(min, width)) + "px",
    );
    report();
  }
  useEffect(report, []);
  return (
    <div
      ref={split}
      className="split"
      role="separator"
      aria-orientation="vertical"
      aria-label={side === "left" ? "Resize files" : "Resize preview"}
      tabIndex={0}
      onPointerDown={(e) => {
        if (e.button) return;
        // Capture keeps the drag alive over the PDF frame.
        e.currentTarget.setPointerCapture(e.pointerId);
        e.currentTarget.dataset.dragging = "";
      }}
      onPointerMove={(e) => {
        if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
        const { bounds } = measure();
        resize(
          side === "left" ? e.clientX - bounds.left : bounds.right - e.clientX,
        );
      }}
      onLostPointerCapture={(e) => delete e.currentTarget.dataset.dragging}
      onDoubleClick={() => {
        measure().container.style.removeProperty("--" + side);
        report();
      }}
      onKeyDown={(e) => {
        const step = { ArrowLeft: -16, ArrowRight: 16 }[e.key];
        if (!step) return;
        e.preventDefault();
        resize(measure().width + (side === "left" ? step : -step));
      }}
    />
  );
}
// Status is always written beside the dot, so the color is only a hint.
function Dot({ status }: { status: string }) {
  return <i className="dot" data-status={status.toLowerCase()} />;
}
const tones: Partial<Record<Status, string>> = {
  Saved: "ok",
  "Read only": "ok",
  Connecting: "busy",
  Saving: "busy",
  Reconnecting: "busy",
};
export default function Workspace({
  id,
  client,
  recovery,
  back,
}: {
  id: string;
  client: Client;
  recovery: Recovery;
  back: () => void;
}) {
  const [p, set] = useState<Project>(),
    [failed, error] = useState(""),
    [active, setActive] = useState(""),
    [attempt, retry] = useState(0),
    [tabs, tab] = useState<string[]>([]),
    [left, files] = useState(true),
    [right, preview] = useState(true),
    [ai, assist] = useState(false),
    [panel, show] = useState(""),
    [status, sync] = useState<Status>("Connecting"),
    [peers, presence] = useState<Peer[]>([]),
    [value, edit] = useState(""),
    [revision, rev] = useState(0),
    [target, focus] = useState<FileInfo>(),
    [engine, choose] = useState<Engine>("pdflatex"),
    [history, see] = useState(""),
    [buildError, setBuildError] = useState(""),
    [key, link] = useState(""),
    [role, grant] = useState<"Viewer" | "Editor">("Editor"),
    [version, restore] = useState(""),
    [restoreRevision, confirmRevision] = useState(0),
    [mobile, screen] = useState("source"),
    [collapsed, fold] = useState<string[]>([]);
  const editor = useRef<Source | null>(null),
    upload = useRef<HTMLInputElement>(null),
    selected = useRef(""),
    refreshing = useRef(false),
    unavailable = useRef(false),
    request = useRef(0),
    stamp = useRef("");
  const file = p?.files.find((f) => f.id === active),
    main = p?.files.find((f) => f.path === "main.tex");
  const access = p?.members.find((m) => m.id === client.me.id)?.role,
    owner = access === "Owner",
    write = owner || access === "Editor";
  const ready =
    !recovery.draft && (status === "Saved" || status === "Read only");
  const text = useDeferredValue(file === main ? value : main?.text || "");
  const url = "projects/" + id;
  function close() {
    show("");
    setBuildError("");
    link("");
  }
  function select(id: string) {
    selected.current = id;
    setActive(id);
  }
  async function refresh(poll = false) {
    if (poll && (refreshing.current || unavailable.current)) return;
    refreshing.current = true;
    const ticket = ++request.current;
    try {
      const data = await api<
        (Project & { stamp: string }) | { unchanged: true }
      >(url + (poll && stamp.current ? "?since=" + stamp.current : ""));
      if (request.current !== ticket) return;
      error("");
      if ("unchanged" in data) return;
      stamp.current = data.stamp;
      set(data);
      rev((n) => Math.max(n, data.revision));
      if (!data.files.some((f) => f.id === selected.current)) {
        const next = data.files.find((f) => f.path === "main.tex")!;
        select(next.id);
        tab([next.id]);
        edit(next.text || "");
      }
      return data;
    } catch (e) {
      if (request.current !== ticket) return;
      const failure = e as Error & { status?: number };
      unavailable.current = [401, 403, 404].includes(failure.status ?? 0);
      if (!selected.current || unavailable.current) error(failure.message);
      if (!poll) throw e;
    } finally {
      if (request.current === ticket) refreshing.current = false;
    }
  }
  useEffect(() => {
    const load = () => void refresh(true);
    load();
    const t = setInterval(load, 3500);
    return () => {
      clearInterval(t);
      request.current++;
      refreshing.current = false;
    };
  }, [id]);
  useEffect(() => {
    // A single invalidation, coalesced with any poll in progress. Do not
    // request project details for every revision or persistence failure.
    if (status === "Replaced") void refresh(true);
  }, [status]);
  async function act(a: Action) {
    if ((a.op === "restore" || a.op === "remove") && !recovery.canLeave())
      return;
    const result = await api(url, a);
    const data = await refresh();
    if (result.key) link(result.key);
    return data;
  }
  function run(a: Action) {
    act(a).catch(notify);
  }
  function open(f: FileInfo) {
    if (f.id !== active && !recovery.canLeave()) return;
    if (f.kind === "asset") {
      location.assign("/api/download/" + id + "/asset/" + f.id);
      return;
    }
    if (f.kind === "folder") {
      fold((prev) =>
        prev.includes(f.path)
          ? prev.filter((x) => x !== f.path)
          : [...prev, f.path],
      );
      return;
    }
    if (f.id !== active) {
      sync("Connecting");
      select(f.id);
      edit(f.text || "");
      tab((t) => (t.includes(f.id) ? t : [...t, f.id]));
    }
    screen("source");
  }
  function compile() {
    if (!write || !ready || recovery.draft) return;
    see("");
    setBuildError("");
    show("builds");
    act({ op: "compile", engine }).catch((error) => {
      setBuildError(error.message || "Compile request failed. Try again.");
    });
  }
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (e.ctrlKey || e.metaKey) {
        if (e.key === "Enter" && !panel) {
          e.preventDefault();
          compile();
        }
        if (e.key === "s") {
          e.preventDefault();
          if (status === "Saved") notify("All changes saved", "success");
          else notify(status);
        }
      }
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  function reconnect() {
    sync("Connecting");
    retry((n) => n + 1);
  }
  const draft = recovery.draft;
  const sameFile = recovery.matches({
    user: client.me.id,
    project: id,
    file: active,
  });
  const replaced = !sameFile || status === "Replaced";
  if (
    draft &&
    (replaced || failed || status === "Unsaved" || status === "Disconnected")
  )
    return (
      <main className="loading">
        <h2>Unsaved edits to {draft.path}</h2>
        <p>
          {failed ||
            (replaced
              ? "The file was removed or replaced."
              : "Your edits have not been confirmed by the server.")}
        </p>
        <p>
          Copy or download this draft before leaving. It is only held in this
          tab.
        </p>
        <textarea
          aria-label="Unsaved draft"
          readOnly
          rows={12}
          style={{ width: "min(90vw, 700px)" }}
          value={draft.text}
        />
        <button
          className="primary"
          onClick={() => {
            const a = document.createElement("a");
            a.download = draft.path.split("/").at(-1)!;
            a.href = URL.createObjectURL(
              new Blob([draft.text], { type: "text/plain" }),
            );
            a.click();
            setTimeout(() => URL.revokeObjectURL(a.href), 1000);
          }}
        >
          <Download />
          Download draft
        </button>
        {!failed && !replaced && write && (
          <button onClick={reconnect}>Retry synchronization</button>
        )}
        <button
          onClick={() => {
            if (
              !window.confirm(
                "Discard this unsaved draft? This cannot be undone.",
              )
            )
              return;
            recovery.draft = undefined;
            reconnect();
          }}
        >
          Discard draft
        </button>
      </main>
    );
  if (failed)
    return (
      <div className="loading">
        <p>{failed}</p>
        <button className="primary" onClick={back}>
          Back to projects
        </button>
      </div>
    );
  if (!p || !file || !main) return <Loading label="Opening project…" />;
  const current = p.builds.find(
    (b) => b.status === "ready" && b.revision === revision,
  );
  const build = history
    ? p.builds.find((b) => b.id === history)
    : ready
      ? current
      : undefined;
  const latest = p.builds[0];
  const jobs = ["queued", "running"].includes(latest?.status);
  const onFile = (name: string) => {
    focus(undefined);
    show(name);
  };
  const outline = [...value.matchAll(/\\(?:sub)?section\*?\{([^}]+)\}/g)];
  const refs = p.files
    .filter((f) => f.path.endsWith(".bib"))
    .flatMap((f) =>
      [...(f.text || "").matchAll(/@\w+\s*\{\s*([^,]+),/g)].map((m) => m[1]),
    );
  return (
    <main className="workspace">
      <header>
        <button className="home" {...tip("All projects")} onClick={back}>
          <Logo compact />
          <ArrowLeft />
        </button>
        <span className="project-name">{p.name}</span>
        <span className="sync" data-tone={tones[status] ?? "bad"}>
          <span className="sync-icon">
            <CloudCheck />
            <LoaderCircle />
            <CloudAlert />
          </span>
          {status}
        </span>
        {status === "Disconnected" && (
          <button onClick={reconnect}>Retry synchronization</button>
        )}
        <div className="grow" />
        <Avatars people={[client.me, ...peers]} />
        <button {...tip("Share")} onClick={() => show("share")}>
          <Users />
          <span>Share</span>
        </button>
        <button {...tip("Version history")} onClick={() => show("versions")}>
          <History />
        </button>
        <button
          {...tip("Settings")}
          onClick={() => useUI.setState({ settings: true })}
        >
          <Settings />
        </button>
        <button
          {...tip("AI assistant")}
          aria-pressed={ai}
          className={ai ? "active" : ""}
          onClick={() => {
            assist(!ai);
            screen("source");
          }}
        >
          <Sparkles />
          <span>Assistant</span>
        </button>
        <div className="compile">
          <button
            className="primary"
            disabled={!ready || !write}
            onClick={compile}
          >
            <Play fill="currentColor" />
            <span>Compile</span>
          </button>
          <label data-tip="Compiler engine">
            <ChevronDown />
            <select
              aria-label="Compiler engine"
              value={engine}
              onChange={(e) => choose(e.target.value as Engine)}
            >
              {engines.map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </label>
        </div>
      </header>
      <div className="mobile mode">
        {["files", "source", "preview"].map((m) => (
          <button
            className={mobile === m ? "active" : ""}
            key={m}
            onClick={() => {
              screen(m);
              assist(false);
              files(true);
              preview(true);
            }}
          >
            {m}
          </button>
        ))}
      </div>
      <div className={"panes " + mobile + "-visible " + (ai ? "ai-on" : "")}>
        {left && (
          <>
            <aside className="tree">
              <div className="bar row">
                Files
                <span className="grow" />
                {write && (
                  <>
                    <button {...tip("New file")} onClick={() => onFile("file")}>
                      <FilePlus2 />
                    </button>
                    <button
                      {...tip("New folder")}
                      onClick={() => onFile("folder")}
                    >
                      <FolderPlus />
                    </button>
                    <button
                      {...tip("Upload file")}
                      onClick={() => upload.current?.click()}
                    >
                      <Upload />
                    </button>
                    <input
                      hidden
                      type="file"
                      ref={upload}
                      onChange={async (e) => {
                        const f = e.target.files?.[0];
                        e.target.value = "";
                        if (!f) return;
                        try {
                          const kind = source.test(f.name) ? "source" : "asset";
                          if (f.size > (kind === "source" ? 1000000 : 6000000))
                            throw Error("File exceeds upload limit");
                          const data =
                            kind === "source"
                              ? await f.text()
                              : await new Promise<string>((resolve, reject) => {
                                  const reader = new FileReader();
                                  reader.onload = () =>
                                    resolve(
                                      String(reader.result).split(",")[1],
                                    );
                                  reader.onerror = reject;
                                  reader.readAsDataURL(f);
                                });
                          await act({ op: "create", path: f.name, kind, data });
                        } catch (e) {
                          notify(e);
                        }
                      }}
                    />
                  </>
                )}
              </div>
              <div className="paths">
                {[...p.files]
                  .sort((a, b) => a.path.localeCompare(b.path))
                  .filter(
                    (f) => !collapsed.some((x) => f.path.startsWith(x + "/")),
                  )
                  .map((f) => (
                    <div
                      key={f.id}
                      className={"row path " + (f === file ? "active" : "")}
                      style={{ paddingLeft: f.path.split("/").length * 12 }}
                    >
                      <button onClick={() => open(f)}>
                        {f.kind === "folder" ? (
                          collapsed.includes(f.path) ? (
                            <Folder />
                          ) : (
                            <FolderOpen />
                          )
                        ) : f.kind === "source" ? (
                          <FileCode />
                        ) : (
                          <File />
                        )}
                        <span>{f.path.split("/").at(-1)}</span>
                      </button>
                      {f !== main && write && (
                        <button
                          {...tip("Actions for " + f.path)}
                          onClick={() => {
                            focus(f);
                            show("move");
                          }}
                        >
                          <Ellipsis />
                        </button>
                      )}
                    </div>
                  ))}
              </div>
              <div className="outline-list">
                <div className="caption">Outline</div>
                {outline.length ? (
                  outline.map((m) => (
                    <button
                      key={m.index}
                      onClick={() => {
                        editor.current?.go(
                          value.slice(0, m.index).split("\n").length,
                        );
                        screen("source");
                      }}
                    >
                      {m[1]}
                    </button>
                  ))
                ) : (
                  <small>No sections</small>
                )}
              </div>
              <button onClick={() => show("citations")}>
                <BookOpen />
                Citations
              </button>
              <a href={"/api/export/" + id}>
                <Download />
                Export project
              </a>
            </aside>
            <Split side="left" />
          </>
        )}
        <section className="source">
          <div className="bar row">
            <button
              {...tip("Toggle files")}
              aria-pressed={left}
              onClick={() => files(!left)}
            >
              <PanelLeft />
            </button>
            <div className="tabs">
              {tabs
                .map((t) => p.files.find((f) => f.id === t))
                .map(
                  (f) =>
                    f && (
                      <span className={f === file ? "selected" : ""} key={f.id}>
                        <button onClick={() => open(f)}>
                          {f.path.split("/").at(-1)}
                        </button>
                        {tabs.length > 1 && (
                          <button
                            className="close"
                            aria-label={"Close " + f.path}
                            data-tip="Close tab"
                            disabled={!ready}
                            onClick={() => {
                              if (f === file)
                                open(
                                  p.files.find(
                                    (x) => tabs.includes(x.id) && x !== file,
                                  ) || main,
                                );
                              tab((prev) => prev.filter((x) => x !== f.id));
                            }}
                          >
                            <X />
                          </button>
                        )}
                      </span>
                    ),
                )}
            </div>
            <button
              {...tip("Find and replace")}
              onClick={() => editor.current?.search()}
            >
              <Search />
            </button>
            <button
              {...tip("Toggle preview")}
              aria-pressed={right}
              onClick={() => {
                preview(!right);
                assist(false);
              }}
            >
              <PanelRight />
            </button>
          </div>
          <Editor
            key={attempt}
            recovery={recovery}
            user={client.me.id}
            path={file.path}
            project={id}
            file={file.id}
            editor={editor}
            onChange={edit}
            onStatus={sync}
            onPeers={presence}
            onRevision={(n) => rev((r) => Math.max(r, n))}
          />
        </section>
        {(right || ai) && <Split side="right" />}
        {ai ? (
          <Assistant
            key={file.id}
            editor={editor}
            file={file.id}
            project={id}
            revision={revision}
            models={client.models}
            ready={ready}
            canEdit={write}
            close={() => assist(false)}
          />
        ) : (
          right && <Preview source={text} build={build} history={!!history} />
        )}
      </div>
      <footer className="row">
        <button data-tip="Build history" onClick={() => show("builds")}>
          {latest ? <Dot status={latest.status} /> : <Terminal />}
          {jobs
            ? latest.status
            : latest
              ? "Build " + latest.status
              : "Builds"}{" "}
          · {engine}
        </button>
        {history && <button onClick={() => see("")}>Return to current</button>}
        <div className="grow" />
        <span>r{revision}</span>
        <span>{access}</span>
        <span>{file.path}</span>
      </footer>
      <Exit on={panel}>
        {["file", "folder", "move"].includes(panel) && (
          <Form
            title={target ? "Rename or move" : "New " + panel}
            initial={target?.path}
            close={close}
            save={async (path) => {
              const data = await act(
                target
                  ? { op: "move", id: target.id, path }
                  : {
                      op: "create",
                      kind: panel === "folder" ? "folder" : "source",
                      path,
                    },
              );
              const f = data?.files.find((f) => f.path === path);
              if (f?.kind === "source") open(f);
            }}
          >
            <small>
              Use a path like sections/intro.tex inside an existing folder.
            </small>
            {target && (
              <button type="button" onClick={() => show("remove")}>
                Delete {target.kind}
              </button>
            )}
          </Form>
        )}
        {panel === "remove" && target && (
          <Form
            title="Delete permanently?"
            text={"Remove " + target.path + " and all its contents?"}
            close={close}
            label="Delete"
            save={() => act({ op: "remove", id: target.id })}
          />
        )}
        {panel === "share" && (
          <Modal title="Share project" close={close}>
            {p.members.map((m) => (
              <div key={m.id} className="row">
                <Avatars people={[m]} />
                {m.name}
                <div className="grow" />
                {owner && m.role !== "Owner" ? (
                  <select
                    value={m.role}
                    onChange={(e) =>
                      run({
                        op: "member",
                        id: m.id,
                        role: e.target.value as "Viewer" | "Editor" | "Remove",
                      })
                    }
                  >
                    <option>Editor</option>
                    <option>Viewer</option>
                    <option>Remove</option>
                  </select>
                ) : (
                  m.role
                )}
              </div>
            ))}
            {owner && (
              <>
                <hr />
                <div className="row">
                  <select
                    value={role}
                    onChange={(e) =>
                      grant(e.target.value as "Viewer" | "Editor")
                    }
                  >
                    <option>Editor</option>
                    <option>Viewer</option>
                  </select>
                  <button
                    className="primary"
                    onClick={() => run({ op: "invite", role })}
                  >
                    <Link2 />
                    Create link
                  </button>
                </div>
                <small>One use · Expires after 7 days</small>
                {key && (
                  <CopyValue value={location.origin + "/#invite=" + key} />
                )}
                {p.invitations.map((i) => (
                  <div className="row between" key={i.id}>
                    {i.role} · {new Date(i.expires).toLocaleString()}
                    <button
                      onClick={() => {
                        link("");
                        run({ op: "revoke", id: i.id });
                      }}
                    >
                      Revoke
                    </button>
                  </div>
                ))}
              </>
            )}
          </Modal>
        )}
        {panel === "versions" && (
          <Modal title="Version history" close={close}>
            {write && (
              <button
                className="primary"
                disabled={!ready}
                onClick={() => show("save")}
              >
                Save version
              </button>
            )}
            {!p.versions.length && <p>No named versions yet.</p>}
            {p.versions.map((v) => (
              <div className="row between" key={v.id}>
                <div>
                  {v.name}
                  <br />
                  <small>
                    r{v.revision} · {new Date(v.created).toLocaleString()}
                  </small>
                </div>
                {owner && (
                  <button
                    disabled={!ready}
                    onClick={() => {
                      restore(v.id);
                      confirmRevision(revision);
                      show("restore");
                    }}
                  >
                    Restore
                  </button>
                )}
              </div>
            ))}
          </Modal>
        )}
        {panel === "save" && (
          <Form
            title="Save version"
            close={close}
            save={(name) => act({ op: "snapshot", name })}
          />
        )}
        {panel === "restore" && (
          <Form
            title="Restore this version?"
            label="Restore"
            text="Replace all current files? A copy of the current version will be saved."
            close={close}
            save={() =>
              act({ op: "restore", id: version, revision: restoreRevision })
            }
          />
        )}
        {panel === "citations" && (
          <Modal title="Citations" close={close}>
            {!refs.length && <p>Add a .bib file to see citation keys.</p>}
            {refs.map((key, i) => (
              <button
                key={i}
                disabled={!write || !ready}
                onClick={() => {
                  const sel = editor.current!.read();
                  editor.current!.replace(
                    sel.from,
                    sel.to,
                    "\\cite{" + key + "}",
                  );
                  close();
                }}
              >
                Insert {key}
              </button>
            ))}
          </Modal>
        )}
        {panel === "builds" && (
          <Modal title="Build history" close={close}>
            {write && (
              <button className="outline" onClick={() => show("workers")}>
                <Monitor />
                Manage workers
              </button>
            )}
            {buildError && <p role="alert">{buildError}</p>}
            {!buildError && !p.builds.length && (
              <p>No builds yet. Compile with a paired TeX Live worker.</p>
            )}
            {!buildError && latest?.status === "queued" && (
              <p>Waiting for an available {latest.engine} worker.</p>
            )}
            {p.builds.map((b) => (
              <section className="job" key={b.id}>
                <div className="row between">
                  <b className="row">
                    <Dot status={b.status} />r{b.revision} · {b.engine} ·{" "}
                    {b.status}
                  </b>
                  {b.artifact ? (
                    <button
                      onClick={() => {
                        see(b.id);
                        preview(true);
                        assist(false);
                        screen("preview");
                        close();
                      }}
                    >
                      View PDF
                    </button>
                  ) : (
                    write &&
                    ["queued", "running"].includes(b.status) && (
                      <button onClick={() => run({ op: "cancel", id: b.id })}>
                        Cancel
                      </button>
                    )
                  )}
                </div>
                <small>
                  {new Date(b.created).toLocaleString()} {b.version}
                </small>
                {b.log && (
                  <details>
                    <summary>Compiler log</summary>
                    <pre>{b.log}</pre>
                    {[...b.log.matchAll(/(?:main\.tex:|l\.)(\d+)/g)]
                      .slice(0, 8)
                      .map((m, i) => (
                        <button
                          key={i}
                          onClick={() => {
                            open(main);
                            close();
                            setTimeout(() => editor.current?.go(+m[1]), 100);
                          }}
                        >
                          main.tex:{m[1]}
                        </button>
                      ))}
                  </details>
                )}
              </section>
            ))}
          </Modal>
        )}
        {panel === "workers" && (
          <Modal title="Compilation workers" close={close}>
            <p>
              Only pair a computer you trust. It will receive project sources
              for queued builds. Paste this private pairing code into the
              desktop app.
            </p>
            <button
              className="primary"
              onClick={() =>
                run({ op: "pair", name: client.me.name + "’s worker" })
              }
            >
              Pair computer
            </button>
            {key && <CopyValue value={location.origin + "#" + key} />}
            {p.workers.map((w) => (
              <div className="row between" key={w.id}>
                <div>
                  {w.name} · {w.id.slice(0, 5)}
                  <br />
                  <small className="row">
                    <Dot status={w.status ?? "Offline"} />
                    {w.status} {w.engines?.join(", ")}
                  </small>
                </div>
                {owner && (
                  <button onClick={() => run({ op: "unpair", id: w.id })}>
                    Revoke
                  </button>
                )}
              </div>
            ))}
          </Modal>
        )}
      </Exit>
    </main>
  );
}
