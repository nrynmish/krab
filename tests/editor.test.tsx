// @vitest-environment jsdom
import { it, expect, vi } from "vitest";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import * as Y from "yjs";
import { Editor, type Source } from "../apps/web/app/editor";
import { Recovery } from "../apps/web/app/recovery";
import Workspace from "../apps/web/app/workspace";
import Assistant from "../apps/web/app/assistant";
class Wire {
  static current: Wire;
  onmessage!: (e: { data: string }) => void;
  onclose!: (e: { code: number }) => void;
  readyState = 1;
  sent: any[] = [];
  constructor() {
    Wire.current = this;
  }
  send(s: string) {
    this.sent.push(JSON.parse(s));
  }
  reply(m: object) {
    this.onmessage({ data: JSON.stringify(m) });
  }
  close() {
    this.readyState = 3;
  }
  drop(code: number) {
    this.close();
    this.onclose({ code });
  }
  init(user = "owner", role = "Editor") {
    this.reply({
      type: "init",
      user,
      role,
      revision: 1,
      data: Buffer.from(Y.encodeStateAsUpdate(new Y.Doc())).toString("base64"),
    });
  }
  edits() {
    return this.sent.filter((m) => m.type === "edit");
  }
}
it("edits in CodeMirror, encodes Yjs updates and merges remote inserts", () => {
  vi.stubGlobal("WebSocket", Wire);
  const root = createRoot(
    document.body.appendChild(document.createElement("div")),
  );
  const editor: { current: Source | null } = { current: null };
  const server = new Y.Doc();
  const text = server.getText("source");
  text.insert(0, "Hello");
  const status = vi.fn(),
    start = performance.now();
  try {
    flushSync(() =>
      root.render(
        <Editor
          recovery={new Recovery()}
          user="owner"
          path="main.tex"
          project="proj"
          file="main"
          editor={editor}
          onChange={() => {}}
          onStatus={status}
          onRevision={() => {}}
          onPeers={() => {}}
        />,
      ),
    );
    const socket = Wire.current;
    const encoded = () =>
      Buffer.from(Y.encodeStateAsUpdate(server)).toString("base64");
    socket.reply({
      type: "init",
      user: "owner",
      revision: 1,
      role: "Editor",
      data: encoded(),
    });
    expect(editor.current!.read().text).toBe("Hello");
    console.log(
      "DOM editor initialization ms",
      Math.round(performance.now() - start),
    );
    editor.current!.replace(0, 5, "Welcome");
    const update = socket.sent.find((m) => m.type === "edit");
    Y.applyUpdate(server, Buffer.from(update.data, "base64"));
    expect(text.toString()).toBe("Welcome");
    text.insert(7, " back");
    socket.reply({
      type: "peers",
      peers: [{ name: "Pat", head: 2, anchor: 1 }],
    });
    socket.reply({ type: "edit", revision: 3, data: encoded() });
    socket.reply({ type: "ack", seq: update.seq });
    expect(status).toHaveBeenLastCalledWith("Saved");
    expect(editor.current!.read().text).toBe("Welcome back");
  } finally {
    root.unmount();
    vi.unstubAllGlobals();
  }
});
it("requires approval for a streamed edit and blocks stale proposals", async () => {
  const root = createRoot(
    document.body.appendChild(document.createElement("div")),
  );
  const read = vi.fn(() => ({ text: "Old", from: 0, to: 3 })),
    replace = vi.fn();
  const editor = { current: { read, replace, go: vi.fn(), search: vi.fn() } };
  vi.stubGlobal(
    "fetch",
    async () =>
      new Response(
        'data: {"choices":[{"delta":{"content":"New"}}]}\n\ndata: [DONE]\n\n',
      ),
  );
  try {
    flushSync(() =>
      root.render(
        <Assistant
          project="p"
          file="main"
          editor={editor}
          models={["model"]}
          ready
          canEdit
          revision={1}
          close={() => {}}
        />,
      ),
    );
    const field = document.querySelector("textarea")!;
    flushSync(() => {
      document.querySelectorAll("input")[1].click();
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )!.set!.call(field, "Improve");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const button = (name: string) =>
      [...document.querySelectorAll("button")].find(
        (b) => b.textContent === name,
      )!;
    button("Send").click();
    await vi.waitFor(() =>
      expect(document.querySelector("ins")?.textContent).toBe("New"),
    );
    expect(replace).not.toHaveBeenCalled();
    read.mockReturnValueOnce({ text: "Remote change", from: 0, to: 0 });
    button("Accept").click();
    expect(replace).not.toHaveBeenCalled();
    button("Accept").click();
    expect(replace).toHaveBeenCalledWith(0, 3, "New");
  } finally {
    root.unmount();
    vi.unstubAllGlobals();
  }
});

function startEditor() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal("WebSocket", Wire);
  const root = createRoot(document.createElement("div"));
  const editor: { current: Source | null } = { current: null };
  const recovery = new Recovery();
  const status = vi.fn();
  function mount(key: number, file = "original") {
    flushSync(() =>
      root.render(
        <Editor
          key={key}
          project="paper"
          file={file}
          path="main.tex"
          user="owner"
          recovery={recovery}
          editor={editor}
          onChange={() => {}}
          onStatus={status}
          onRevision={() => {}}
          onPeers={() => {}}
        />,
      ),
    );
    return Wire.current;
  }
  const first = mount(1);
  first.init();
  editor.current!.replace(0, 0, "D");
  editor.current!.replace(1, 1, "raft");
  function stop() {
    root.unmount();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
  return { first, editor, recovery, status, mount, stop };
}

it("replays only pending edits after a temporary save failure and ignores late or unknown ACKs", () => {
  const { first, editor, recovery, status, stop } = startEditor();
  try {
    const [a, b] = first.edits();
    first.reply({ type: "ack", seq: a.seq });
    first.drop(1013);
    expect(status).toHaveBeenLastCalledWith("Reconnecting");
    expect(() => editor.current!.replace(0, 0, "x")).toThrow("read only");
    vi.advanceTimersByTime(500);
    const next = Wire.current;
    expect(next).not.toBe(first);
    first.reply({ type: "ack", seq: b.seq });
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Buffer.from(a.data, "base64"));
    next.reply({
      type: "init",
      user: "owner",
      role: "Editor",
      revision: 2,
      data: Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64"),
    });
    expect(next.edits()).toEqual([b]);
    next.reply({ type: "ack", seq: 1234 });
    expect(status).toHaveBeenLastCalledWith("Saving");
    expect(recovery.draft?.text).toBe("Draft");
    next.reply({ type: "ack", seq: b.seq });
    expect(status).toHaveBeenLastCalledWith("Saved");
    expect(recovery.draft).toBeUndefined();
    expect(editor.current!.read().text).toBe("Draft");
  } finally {
    stop();
  }
});

it("reconstructs pending edits after remount but never submits them to a replacement ID, another user or a viewer session", () => {
  const { first, editor, recovery, status, mount, stop } = startEditor();
  try {
    const retry = mount(2);
    retry.init();
    expect(editor.current!.read().text).toBe("Draft");
    expect(retry.edits()).toEqual(first.edits());
    retry.reply({ type: "role", role: "Viewer" });
    expect(status).toHaveBeenLastCalledWith("Unsaved");
    expect(() => editor.current!.replace(0, 0, "x")).toThrow("read only");
    const viewer = mount(3);
    viewer.init("owner", "Viewer");
    expect(viewer.edits()).toHaveLength(0);
    expect(status).toHaveBeenLastCalledWith("Unsaved");
    const other = mount(4);
    other.init("other");
    expect(status).toHaveBeenLastCalledWith("Disconnected");
    expect(other.edits()).toHaveLength(0);
    expect(mount(5, "replacement")).toBe(other);
    expect(editor.current).toBeNull();
    expect(recovery.draft).toMatchObject({ file: "original", text: "Draft" });
  } finally {
    stop();
  }
});

it.each([4003, 4004, 1009])(
  "retains unsaved text without reconnecting on terminal code %i",
  (code) => {
    const { first, recovery, status, stop } = startEditor();
    try {
      first.drop(code);
      vi.advanceTimersByTime(60000);
      expect(status).toHaveBeenLastCalledWith(
        code === 4004 ? "Replaced" : "Disconnected",
      );
      expect(Wire.current).toBe(first);
      expect(recovery.draft?.text).toBe("Draft");
    } finally {
      stop();
    }
  },
);

it("bounds retries even if the handshake succeeds every time but the database stays down", () => {
  const { first, recovery, status, stop } = startEditor();
  try {
    let previous = first;
    for (const delay of [500, 1000, 2000, 4000, 8000]) {
      previous.drop(1013);
      vi.advanceTimersByTime(delay - 1);
      expect(Wire.current).toBe(previous);
      vi.advanceTimersByTime(1);
      expect(Wire.current).not.toBe(previous);
      previous = Wire.current;
      previous.init();
      expect(previous.edits()).toEqual(first.edits());
    }
    previous.drop(1013);
    vi.advanceTimersByTime(60000);
    expect(status).toHaveBeenLastCalledWith("Disconnected");
    expect(Wire.current).toBe(previous);
    expect(recovery.draft?.text).toBe("Draft");
  } finally {
    stop();
  }
});

it("reconnects after stalled ACKs or initialization without treating a timeout as a save", () => {
  const { first, recovery, status, stop } = startEditor();
  try {
    vi.advanceTimersByTime(30000);
    expect(status).toHaveBeenLastCalledWith("Reconnecting");
    vi.advanceTimersByTime(500);
    const stalled = Wire.current;
    expect(stalled).not.toBe(first);
    expect(stalled.edits()).toHaveLength(0);
    vi.advanceTimersByTime(31000);
    expect(Wire.current).not.toBe(stalled);
    Wire.current.init();
    expect(Wire.current.edits()).toEqual(first.edits());
    expect(recovery.draft?.text).toBe("Draft");
    expect(status).toHaveBeenLastCalledWith("Saving");
  } finally {
    stop();
  }
});

it.each(["restored file", "lost access"])(
  "holds unsaved source for explicit recovery after a poll reports %s without piling up refreshes",
  async (scenario) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    // jsdom does not implement DOM range geometry for CodeMirror's paint pass.
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("WebSocket", Wire);
    const container = document.createElement("div");
    const root = createRoot(container);
    const recovery = new Recovery();
    const me = { id: "owner", name: "Owner" };
    const response = (file: string) =>
      Response.json({
        name: "Paper",
        id: "paper",
        files: [{ id: file, kind: "source", path: "main.tex", text: "" }],
        members: [{ ...me, role: "Owner" }],
        revision: 1,
        builds: [],
        stamp: file,
      });
    let resolve!: (value: Response) => void;
    const delayed = new Promise<Response>((r) => {
      resolve = r;
    });
    const request = vi
      .fn()
      .mockResolvedValueOnce(response("original"))
      .mockReturnValueOnce(delayed);
    vi.stubGlobal("fetch", request);
    const confirm = vi
      .fn()
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    vi.stubGlobal("confirm", confirm);
    try {
      flushSync(() =>
        root.render(
          <Workspace
            id="paper"
            client={{ me, models: [], projects: [], providers: [] }}
            back={() => {}}
            recovery={recovery}
          />,
        ),
      );
      await vi.waitFor(() =>
        expect(container.querySelector(".cm-content")).toBeTruthy(),
      );
      const wire = Wire.current;
      flushSync(() => wire.init());
      const paste = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(paste, "clipboardData", {
        value: { getData: () => "Unsaved local draft" },
      });
      flushSync(() => {
        container.querySelector(".cm-content")!.dispatchEvent(paste);
      });
      expect(recovery.draft?.text).toBe("Unsaved local draft");
      vi.advanceTimersByTime(4 * 3500);
      expect(request).toHaveBeenCalledTimes(2);
      const revoked = scenario === "lost access";
      resolve(
        revoked
          ? Response.json({ error: "Access revoked" }, { status: 403 })
          : response("restored"),
      );
      const field = () =>
        container.querySelector<HTMLTextAreaElement>(
          '[aria-label="Unsaved draft"]',
        );
      await vi.waitFor(() =>
        expect(field()?.value).toBe("Unsaved local draft"),
      );
      expect(container.querySelector(".cm-content")).toBeNull();
      expect(recovery.canLeave()).toBe(false);
      expect(Wire.current).toBe(wire);
      expect(container.textContent).not.toContain("Retry synchronization");
      const discard = () =>
        [...container.querySelectorAll("button")]
          .find((b) => b.textContent === "Discard draft")!
          .click();
      flushSync(discard);
      expect(field()?.value).toBe("Unsaved local draft");
      flushSync(discard);
      expect(recovery.canLeave()).toBe(true);
      if (revoked) {
        vi.advanceTimersByTime(4 * 3500);
        expect(request).toHaveBeenCalledTimes(2);
        expect(container.textContent).toContain("Access revoked");
        expect(Wire.current).toBe(wire);
        return;
      }
      expect(Wire.current).not.toBe(wire);
      flushSync(() => Wire.current.init());
      expect(Wire.current.edits()).toHaveLength(0);
      expect(container.querySelector(".cm-content")?.textContent).toBe("");
    } finally {
      root.unmount();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  },
);
