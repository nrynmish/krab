// @vitest-environment jsdom
import { it, expect, vi } from "vitest";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import * as Y from "yjs";
import { Editor, type Source } from "../apps/web/app/editor";
import Assistant from "../apps/web/app/assistant";
class Wire {
  static current: Wire;
  onmessage!: (e: { data: string }) => void;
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
  close() {}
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
