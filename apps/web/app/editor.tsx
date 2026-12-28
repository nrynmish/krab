"use client";
import { useEffect, useRef, type MutableRefObject } from "react";
import { Compartment, EditorState } from "@codemirror/state";
import {
  EditorView,
  lineNumbers,
  highlightActiveLine,
  keymap,
  WidgetType,
  Decoration,
} from "@codemirror/view";
import { defaultKeymap, indentWithTab } from "@codemirror/commands";
import { searchKeymap, openSearchPanel } from "@codemirror/search";
import {
  StreamLanguage,
  syntaxHighlighting,
  HighlightStyle,
  defaultHighlightStyle,
} from "@codemirror/language";
import { stex } from "@codemirror/legacy-modes/mode/stex";
import * as Y from "yjs";
import type { Peer } from "../../../packages/core/src/model";
import { useUI, notify } from "./ui";
import type { Recovery } from "./recovery";
export type Source = {
  read: () => { text: string; from: number; to: number };
  replace: (from: number, to: number, text: string) => void;
  go: (line: number) => void;
  search: () => void;
};
export type Status =
  | "Connecting"
  | "Saved"
  | "Saving"
  | "Reconnecting"
  | "Unsaved"
  | "Replaced"
  | "Read only"
  | "Disconnected";
// The default colors assume white paper. Dark mode tints them by one token.
const highlight = HighlightStyle.define(
  defaultHighlightStyle.specs.map((style) =>
    style.color
      ? {
          ...style,
          color: `color-mix(in oklab, ${style.color} var(--syntax), white)`,
        }
      : style,
  ),
);
function pack(bytes: Uint8Array) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192)
    s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(s);
}
class Cursor extends WidgetType {
  constructor(readonly name: string) {
    super();
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = "cursor";
    el.dataset.name = this.name;
    return el;
  }
}
export function Editor({
  recovery,
  user,
  path,
  project,
  file,
  editor,
  onChange,
  onStatus,
  onPeers,
  onRevision,
}: {
  recovery: Recovery;
  user: string;
  path: string;
  project: string;
  file: string;
  editor: MutableRefObject<Source | null>;
  onChange: (s: string) => void;
  onStatus: (s: Status) => void;
  onPeers: (p: Peer[]) => void;
  onRevision: (n: number) => void;
}) {
  const mount = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const identity = { user, project, file };
    if (!recovery.matches(identity)) {
      onStatus("Unsaved");
      return;
    }
    const pending = recovery.draft?.updates ?? new Map<number, string>();
    let live = true,
      connected = false,
      writable = false,
      remote = false,
      seq = [...pending.keys()].at(-1) ?? 0,
      retries = 0;
    let socket: WebSocket | undefined,
      timer: ReturnType<typeof setTimeout>,
      watchdog: ReturnType<typeof setTimeout>,
      stable: ReturnType<typeof setTimeout>,
      cursorTimer: ReturnType<typeof setTimeout>;
    const doc = new Y.Doc(),
      text = doc.getText("source"),
      undo = new Y.UndoManager(text, { trackedOrigins: new Set(["editor"]) });
    const access = new Compartment(),
      people = new Compartment(),
      wrap = new Compartment(),
      size = new Compartment();
    // A theme change makes CodeMirror measure lines again. An inherited style
    // would leave line numbers at their old positions.
    const fontSize = (px: number) =>
      EditorView.theme({ "&": { fontSize: px + "px" } });
    const lock = (locked: boolean) => [
      EditorState.readOnly.of(locked),
      EditorView.editable.of(!locked),
    ];
    function status() {
      onStatus(
        !connected
          ? "Reconnecting"
          : !writable
            ? pending.size
              ? "Unsaved"
              : "Read only"
            : pending.size
              ? "Saving"
              : "Saved",
      );
    }
    function send(data: object) {
      if (socket?.readyState === 1) socket.send(JSON.stringify(data));
    }
    function cursor() {
      clearTimeout(cursorTimer);
      cursorTimer = setTimeout(() => {
        if (connected) {
          const { anchor, head } = view.state.selection.main;
          send({ type: "cursor", anchor, head });
        }
      }, 40);
    }
    const view = new EditorView({
      parent: mount.current!,
      state: EditorState.create({
        extensions: [
          lineNumbers(),
          highlightActiveLine(),
          StreamLanguage.define(stex),
          syntaxHighlighting(highlight),
          wrap.of(useUI.getState().wrap ? EditorView.lineWrapping : []),
          size.of(fontSize(useUI.getState().font)),
          access.of(lock(true)),
          people.of([]),
          keymap.of([
            {
              key: "Mod-z",
              run: () => {
                if (connected && writable) undo.undo();
                return true;
              },
            },
            {
              key: "Mod-Shift-z",
              run: () => {
                if (connected && writable) undo.redo();
                return true;
              },
            },
            indentWithTab,
            ...searchKeymap,
            ...defaultKeymap,
          ]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged && !remote && connected && writable) {
              doc.transact(
                () =>
                  update.changes.iterChanges(
                    (
                      a: number,
                      b: number,
                      c: number,
                      d: number,
                      value: { toString(): string },
                    ) => {
                      if (b > a) text.delete(c, b - a);
                      if (d > c) text.insert(c, value.toString());
                    },
                  ),
                "editor",
              );
            }
            if (update.docChanged) onChange(update.state.doc.toString());
            if (update.selectionSet || update.docChanged) cursor();
          }),
        ],
      }),
    });
    const unsub = useUI.subscribe((s, prev) => {
      if (prev.wrap !== s.wrap)
        view.dispatch({
          effects: wrap.reconfigure(s.wrap ? EditorView.lineWrapping : []),
        });
      if (prev.font !== s.font)
        view.dispatch({ effects: size.reconfigure(fontSize(s.font)) });
    });
    editor.current = {
      read: () => {
        const { from, to } = view.state.selection.main;
        return { text: view.state.doc.toString(), from, to };
      },
      replace: (from, to, insert) => {
        if (!connected || !writable) throw Error("File is read only");
        view.dispatch({ changes: { from, to, insert } });
      },
      search: () => {
        openSearchPanel(view);
      },
      go: (line) => {
        view.dispatch({
          selection: {
            anchor: view.state.doc.line(
              Math.max(1, Math.min(line, view.state.doc.lines)),
            ).from,
          },
          scrollIntoView: true,
        });
        view.focus();
      },
    };
    doc.on("update", (bytes: Uint8Array, origin: unknown) => {
      if (origin === "network") return;
      const data = pack(bytes);
      pending.set(++seq, data);
      recovery.draft = {
        ...identity,
        path,
        updates: pending,
        text: text.toString(),
      };
      send({ type: "edit", data, seq });
      if (pending.size === 1) watch();
      status();
    });
    text.observe(
      (
        event: {
          delta: { retain?: number; delete?: number; insert?: unknown }[];
        },
        transaction: { origin: unknown },
      ) => {
        if (transaction.origin === "editor") return;
        let at = 0;
        const changes = [];
        for (const part of event.delta) {
          if (part.retain) at += part.retain;
          if (part.delete) {
            changes.push({ from: at, to: at + part.delete });
            at += part.delete;
          }
          if (typeof part.insert === "string")
            changes.push({ from: at, insert: part.insert });
        }
        remote = true;
        try {
          view.dispatch({ changes });
        } finally {
          remote = false;
        }
      },
    );
    function peers(list: Peer[]) {
      onPeers(list);
      const clamp = (n: number) =>
        Math.max(0, Math.min(view.state.doc.length, n));
      const marks = list.flatMap((p) => {
        if (p.head == null) return [];
        const head = clamp(p.head),
          anchor = clamp(p.anchor ?? head);
        const marks = [
          Decoration.widget({ widget: new Cursor(p.name), side: 1 }).range(
            head,
          ),
        ];
        if (head !== anchor)
          marks.push(
            Decoration.mark({ class: "selection" }).range(
              Math.min(head, anchor),
              Math.max(head, anchor),
            ),
          );
        return marks;
      });
      view.dispatch({
        effects: people.reconfigure(
          EditorView.decorations.of(Decoration.set(marks, true)),
        ),
      });
    }
    function apply(data: string) {
      Y.applyUpdate(
        doc,
        Uint8Array.from(atob(data), (x) => x.charCodeAt(0)),
        "network",
      );
    }
    function watch() {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        if (socket) disconnected(socket, 1013);
      }, 30000);
    }
    function disconnected(ws: WebSocket, code: number) {
      if (!live || socket !== ws) return;
      socket = undefined;
      clearTimeout(watchdog);
      clearTimeout(stable);
      ws.close();
      connected = writable = false;
      view.dispatch({ effects: access.reconfigure(lock(true)) });
      peers([]);
      const temporary = [
        1000, 1001, 1005, 1006, 1011, 1012, 1013, 1014,
      ].includes(code);
      if (!temporary || retries >= 5) {
        onStatus(code === 4004 ? "Replaced" : "Disconnected");
        notify(
          temporary
            ? "Synchronization paused. Retry when the service is available."
            : code === 4004
              ? "The file was removed or replaced."
              : "Access changed or update rejected.",
        );
        return;
      }
      status();
      timer = setTimeout(connect, 500 * 2 ** retries++);
    }
    function connect() {
      const ws = new WebSocket(
        (location.protocol === "https:" ? "wss://" : "ws://") +
          location.host +
          "/api/live?project=" +
          project +
          "&file=" +
          file,
      );
      socket = ws;
      watch();
      ws.onmessage = (e) => {
        if (!live || socket !== ws) return;
        const m = JSON.parse(e.data);
        if (m.type === "init" && m.user !== user) return disconnected(ws, 4003);
        if (!connected && m.type !== "init") return;
        if (m.revision) onRevision(m.revision);
        if (m.type === "peers") return peers(m.peers);
        if (m.type === "ack" && pending.delete(m.seq)) {
          if (pending.size) watch();
          else {
            recovery.draft = undefined;
            clearTimeout(watchdog);
            retries = 0;
          }
        }
        if (m.data) apply(m.data);
        if (m.type === "role" || m.type === "init") {
          connected = true;
          writable = m.role === "Owner" || m.role === "Editor";
          view.dispatch({ effects: access.reconfigure(lock(!writable)) });
        }
        if (m.type === "init") {
          clearTimeout(watchdog);
          // A successful handshake alone says nothing about persistence.
          // An outage may accept every connection and fail every save.
          stable = setTimeout(() => {
            if (!pending.size) retries = 0;
          }, 30000);
          if (writable && pending.size) {
            pending.forEach((data, seq) => {
              apply(data);
              send({ type: "edit", data, seq });
            });
            watch();
          }
          onChange(text.toString());
          cursor();
        }
        if (writable && recovery.draft) recovery.draft.text = text.toString();
        status();
      };
      ws.onclose = (e) => disconnected(ws, e.code);
    }
    onStatus("Connecting");
    connect();
    return () => {
      live = false;
      clearTimeout(timer);
      clearTimeout(watchdog);
      clearTimeout(stable);
      clearTimeout(cursorTimer);
      unsub();
      socket?.close();
      view.destroy();
      doc.destroy();
      editor.current = null;
    };
  }, [project, file, user, recovery]);
  return <div className="code" ref={mount} />;
}
