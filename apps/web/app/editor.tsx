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
  defaultHighlightStyle,
} from "@codemirror/language";
import { stex } from "@codemirror/legacy-modes/mode/stex";
import * as Y from "yjs";
import type { Peer } from "../../../packages/core/src/model";
import { useUI, notify } from "./ui";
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
  | "Read only"
  | "Disconnected";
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
  project,
  file,
  editor,
  onChange,
  onStatus,
  onPeers,
  onRevision,
}: {
  project: string;
  file: string;
  editor: MutableRefObject<Source | null>;
  onChange: (s: string) => void;
  onStatus: (s: Status) => void;
  onPeers: (p: Peer[]) => void;
  onRevision: (n: number) => void;
}) {
  const mount = useRef<HTMLDivElement>(null);
  const { font } = useUI();
  useEffect(() => {
    let live = true,
      connected = false,
      writable = false,
      remote = false,
      seq = 0,
      retry = 500;
    let socket: WebSocket,
      timer: ReturnType<typeof setTimeout>,
      cursorTimer: ReturnType<typeof setTimeout>;
    const pending = new Map<number, string>();
    const doc = new Y.Doc(),
      text = doc.getText("source"),
      undo = new Y.UndoManager(text, { trackedOrigins: new Set(["editor"]) });
    const access = new Compartment(),
      people = new Compartment(),
      wrap = new Compartment();
    const lock = (locked: boolean) => [
      EditorState.readOnly.of(locked),
      EditorView.editable.of(!locked),
    ];
    function status() {
      onStatus(
        !connected
          ? "Reconnecting"
          : !writable
            ? "Read only"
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
          syntaxHighlighting(defaultHighlightStyle),
          wrap.of(useUI.getState().wrap ? EditorView.lineWrapping : []),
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
      send({ type: "edit", data, seq });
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
    function connect() {
      socket = new WebSocket(
        (location.protocol === "https:" ? "wss://" : "ws://") +
          location.host +
          "/api/live?project=" +
          project +
          "&file=" +
          file,
      );
      socket.onmessage = (e) => {
        if (!live) return;
        const m = JSON.parse(e.data);
        if (m.revision) onRevision(m.revision);
        if (m.type === "peers") return peers(m.peers);
        if (m.type === "ack") pending.delete(m.seq);
        if (m.data)
          Y.applyUpdate(
            doc,
            Uint8Array.from(atob(m.data), (x) => x.charCodeAt(0)),
            "network",
          );
        if (m.type === "role") {
          writable = m.role !== "Viewer";
          view.dispatch({ effects: access.reconfigure(lock(!writable)) });
        }
        if (m.type === "init") {
          connected = true;
          retry = 500;
          writable = m.role !== "Viewer";
          view.dispatch({ effects: access.reconfigure(lock(!writable)) });
          if (writable)
            pending.forEach((data, seq) => send({ type: "edit", data, seq }));
          onChange(text.toString());
          cursor();
        }
        status();
      };
      socket.onclose = (e) => {
        if (!live) return;
        connected = false;
        view.dispatch({ effects: access.reconfigure(lock(true)) });
        peers([]);
        if (e.code === 4003) {
          onStatus("Disconnected");
          notify(
            "Access changed or update rejected. Copy any unsaved text before reloading.",
          );
          return;
        }
        status();
        timer = setTimeout(connect, retry);
        retry = Math.min(8000, retry * 2);
      };
    }
    function warn(e: BeforeUnloadEvent) {
      if (pending.size) e.preventDefault();
    }
    window.addEventListener("beforeunload", warn);
    onStatus("Connecting");
    connect();
    return () => {
      live = false;
      window.removeEventListener("beforeunload", warn);
      clearTimeout(timer);
      clearTimeout(cursorTimer);
      unsub();
      socket.close();
      view.destroy();
      doc.destroy();
      editor.current = null;
    };
  }, [project, file]);
  return <div className="code" style={{ fontSize: font }} ref={mount} />;
}
