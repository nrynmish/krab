"use client";
import {
  createContext,
  Fragment,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { create } from "zustand";
import {
  X,
  Sun,
  Moon,
  Monitor,
  Check,
  Copy,
  LogOut,
  CircleAlert,
  CircleCheck,
  Info,
  type LucideIcon,
} from "lucide-react";
import type { Person, Client } from "../../../packages/core/src/model";
export async function api<T = any>(url: string, body?: unknown): Promise<T> {
  const res = await fetch(
    "/api/" + url,
    body === undefined
      ? { cache: "no-store" }
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
  );
  const data = await res.json();
  if (!res.ok)
    throw Object.assign(Error(data.error || "Request failed"), {
      status: res.status,
    });
  return data;
}
type Tone = "info" | "success" | "error";
export const useUI = create<{
  message: string;
  tone: Tone;
  theme: string;
  settings: boolean;
  font: number;
  wrap: boolean;
  /** Projects whose export is on its way. */
  exporting: string[];
}>(() => ({
  message: "",
  tone: "info",
  theme: "",
  settings: false,
  font: 14,
  wrap: true,
  exporting: [],
}));
let timeout: ReturnType<typeof setTimeout>;
export function notify(
  e: unknown,
  tone: Tone = e instanceof Error ? "error" : "info",
) {
  useUI.setState({ message: e instanceof Error ? e.message : String(e), tone });
  clearTimeout(timeout);
  timeout = setTimeout(() => useUI.setState({ message: "" }), 4200);
}
/** Download a project. A link would replace the page if the server refuses. */
export async function exportProject(id: string) {
  const running = () => useUI.getState().exporting;
  if (running().includes(id)) return;
  useUI.setState({ exporting: [...running(), id] });
  notify("Preparing the export. The download starts when it is ready.");
  try {
    const res = await fetch("/api/export/" + id, { cache: "no-store" });
    if (!res.ok) {
      // A proxy may answer with a page of its own.
      const { error } = await res.json().catch(() => ({}));
      throw Error(error || "The export failed. Try again later.");
    }
    const url = URL.createObjectURL(await res.blob());
    const link = document.createElement("a");
    link.href = url;
    link.download = "krab-project.json";
    link.click();
    // Some browsers read it only after the click.
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    notify("Project exported", "success");
  } catch (e) {
    // What fetch throws when it gets no answer, or only half of one.
    const lost = e instanceof TypeError || e instanceof DOMException;
    notify(
      lost
        ? Error("The export was interrupted. Check your connection and retry.")
        : e,
    );
  } finally {
    useUI.setState({ exporting: running().filter((x) => x !== id) });
  }
}
// Stays mounted so that screen readers announce changes and the last message
// can fade out.
export function Toast() {
  const { message, tone } = useUI();
  const last = useRef({ message, tone });
  if (message) last.current = { message, tone };
  const Icon = { info: Info, success: CircleCheck, error: CircleAlert }[
    last.current.tone
  ];
  return (
    <div role="status" aria-live="polite">
      <div
        className="toast"
        data-open={!!message || undefined}
        data-tone={last.current.tone}
      >
        <Icon />
        <span>{last.current.message}</span>
      </div>
    </div>
  );
}
export function Loading({ label }: { label?: string }) {
  return (
    <div className="loading waiting" role="status">
      <Logo compact={!!label} />
      {label && <span>{label}</span>}
    </div>
  );
}

// An icon button needs both an accessible name and a visible hint.
export const tip = (label: string) => ({
  "aria-label": label,
  "data-tip": label,
});
// One tooltip serves every [data-tip] element, including those in dialogs.
export function Tooltips() {
  const box = useRef<HTMLDivElement>(null);
  const [{ text, target }, set] = useState<{ text: string; target?: Element }>({
    text: "",
  });
  useLayoutEffect(() => {
    if (!target || !box.current) return;
    const { left, top, bottom, width } = target.getBoundingClientRect();
    const { offsetWidth: w, offsetHeight: h, style } = box.current;
    const below = bottom + h + 14 < innerHeight;
    style.left =
      Math.max(8, Math.min(left + width / 2 - w / 2, innerWidth - w - 8)) +
      "px";
    style.top = (below ? bottom + 7 : top - h - 7) + "px";
  }, [target, text]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>,
      hovered: Element | null = null,
      visible = false,
      hiddenAt = 0,
      tabbed = false;
    function hide() {
      clearTimeout(timer);
      if (!visible) return;
      visible = false;
      hiddenAt = Date.now();
      set((last) => ({ text: last.text }));
    }
    function show(el: Element) {
      const text = el.getAttribute("data-tip");
      if (!text || !el.isConnected || el.ariaExpanded === "true") return;
      visible = true;
      set({ text, target: el });
    }
    function over(e: PointerEvent) {
      if (e.pointerType === "touch") return;
      const el = (e.target as Element).closest("[data-tip]");
      if (el === hovered) return;
      hovered = el;
      hide();
      // Moving along a toolbar shows the next hint without another wait.
      if (el)
        timer = setTimeout(show, Date.now() - hiddenAt < 300 ? 0 : 450, el);
    }
    function leave() {
      hovered = null;
      hide();
    }
    function key(e: KeyboardEvent) {
      tabbed = e.key === "Tab";
      hide();
    }
    function focus(e: FocusEvent) {
      hide();
      const el = (e.target as Element).closest("[data-tip]");
      if (tabbed && el) show(el);
    }
    const root = document.documentElement;
    document.addEventListener("pointerover", over);
    document.addEventListener("pointerdown", hide);
    document.addEventListener("keydown", key);
    document.addEventListener("focusin", focus);
    document.addEventListener("scroll", hide, true);
    root.addEventListener("pointerleave", leave);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("pointerover", over);
      document.removeEventListener("pointerdown", hide);
      document.removeEventListener("keydown", key);
      document.removeEventListener("focusin", focus);
      document.removeEventListener("scroll", hide, true);
      root.removeEventListener("pointerleave", leave);
    };
  }, []);
  return (
    <div
      ref={box}
      className="tooltip"
      aria-hidden
      data-open={!!target || undefined}
    >
      {text}
    </div>
  );
}

export function Logo({ compact = false }: { compact?: boolean }) {
  return (
    <span className="logo">
      <svg
        viewBox="0 0 40 32"
        width="35"
        height="28"
        aria-hidden="true"
        fill="currentColor"
      >
        <path d="M1 1 8 6 12 1v9l-5 4-6-4zM39 1l-7 5-4-5v9l5 4 6-4zM13 10h14l6 6h6v4h-6l6 6-3 3-7-7-3 3 3 6h-5l-3-6h-2l-3 6h-5l3-6-3-3-7 7-3-3 6-6H1v-4h6z" />
        <path fill="var(--panel)" d="M13 15h4v4h-4zm10 0h4v4h-4z" />
      </svg>
      {!compact && "KRAB"}
    </span>
  );
}
export function Avatars({ people }: { people: Person[] }) {
  return (
    <span className="avatars">
      {people.slice(0, 4).map((m, i) => (
        <span key={m.id + i} className="avatar" data-tip={m.name}>
          {m.name
            .split(/\s+/)
            .slice(0, 2)
            .map((x) => x[0])
            .join("")
            .toUpperCase()}
        </span>
      ))}
      {people.length > 4 && (
        <span className="avatar">+{people.length - 4}</span>
      )}
    </span>
  );
}
const Presence = createContext({ closing: false, swap: false });
// Keep the last dialog rendered while it animates out. Closing releases the
// focus trap and the page at once, so nothing waits for the animation.
export function Exit({
  on,
  children,
}: {
  on: string | boolean;
  children: React.ReactNode;
}) {
  const last = useRef({
    on: "" as string | boolean,
    children: null as React.ReactNode,
    key: 0,
    swap: false,
    opener: null as Element | null,
  });
  const state = last.current;
  if (on) {
    if (!state.on) {
      // A new key discards form values from the previous opening. Read focus
      // here because autoFocus moves it before effects run.
      state.key++;
      state.swap = false;
      state.opener = document.activeElement;
    } else if (state.on !== on) state.swap = true;
    state.children = children;
  }
  state.on = on;
  const open = !!on;
  useEffect(() => {
    if (!open) return;
    return () => {
      const now = document.activeElement;
      if (now && now !== document.body && !now.closest(".dialog")) return;
      const opener = last.current.opener;
      // A menu item is hidden by now. Its trigger sits just before the menu.
      const target =
        opener?.closest(".dropdown")?.previousElementSibling ?? opener;
      if (target instanceof HTMLElement && target.isConnected)
        target.focus({ preventScroll: true });
    };
  }, [open]);
  return (
    <Presence.Provider value={{ closing: !open, swap: state.swap }}>
      <Fragment key={state.key}>{state.children}</Fragment>
    </Presence.Provider>
  );
}
export function Modal({
  title,
  children,
  close,
}: {
  title: string;
  children: React.ReactNode;
  close: () => void;
}) {
  const { closing, swap } = useContext(Presence);
  return (
    <Dialog.Root
      open={!closing}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="overlay" data-swap={swap || undefined} />
        <Dialog.Content
          className="dialog"
          aria-describedby={undefined}
          onCloseAutoFocus={(e) => e.preventDefault()}
        >
          <div className="row between">
            <Dialog.Title>{title}</Dialog.Title>
            <Dialog.Close className="close" aria-label="Close">
              <X />
            </Dialog.Close>
          </div>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
export function Form({
  title,
  initial = "",
  label = "Save",
  text,
  children,
  save,
  close,
}: {
  title: string;
  initial?: string;
  label?: string;
  text?: string;
  children?: React.ReactNode;
  save: (name: string) => Promise<unknown>;
  close: () => void;
}) {
  const [name, set] = useState(initial),
    [busy, start] = useState(false);
  return (
    <Modal title={title} close={close}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy) return;
          start(true);
          try {
            await save(name.trim());
            close();
          } catch (err) {
            notify(err);
          } finally {
            start(false);
          }
        }}
      >
        {text ? (
          <p>{text}</p>
        ) : (
          <input
            required
            maxLength={180}
            aria-label={title}
            value={name}
            onChange={(e) => set(e.target.value)}
            placeholder="Enter a name"
            autoFocus
          />
        )}
        {children}
        <div className="row end">
          <button type="button" onClick={close}>
            Cancel
          </button>
          <button
            className={text ? "danger" : "primary"}
            disabled={busy || (!text && !name.trim())}
            aria-busy={busy}
          >
            {label}
          </button>
        </div>
      </form>
    </Modal>
  );
}
export function CopyValue({ value }: { value: string }) {
  const [copied, set] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(set, 1800, false);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <div className="row">
      <input readOnly onFocus={(e) => e.target.select()} value={value} />
      <button
        className="outline swap"
        {...tip(copied ? "Copied" : "Copy")}
        onClick={() =>
          navigator.clipboard
            .writeText(value)
            .then(() => set(true))
            .catch(notify)
        }
      >
        {copied ? <Check /> : <Copy />}
      </button>
    </div>
  );
}
export function Segmented({
  label,
  options,
  value,
  onChange,
  roll = false,
}: {
  label: string;
  options: { value: string; label: string; Icon: LucideIcon }[];
  value: string;
  onChange: (value: string) => void;
  roll?: boolean;
}) {
  // Zero until the first choice, so that icons stay still on page load.
  const [direction, turn] = useState(0);
  const index = options.findIndex((o) => o.value === value);
  return (
    <div
      className="toggle"
      role="group"
      aria-label={label}
      data-roll={(roll && !!direction) || undefined}
      style={
        {
          "--index": index,
          "--count": options.length,
          "--direction": direction,
        } as CSSProperties
      }
    >
      {index >= 0 && <span className="thumb" />}
      {options.map(({ value: v, label, Icon }, i) => (
        <button
          type="button"
          key={v}
          {...tip(label)}
          aria-pressed={v === value}
          onClick={() => {
            if (v === value) return;
            turn(i > index ? 1 : -1);
            onChange(v);
          }}
        >
          <Icon />
        </button>
      ))}
    </div>
  );
}
const themes = [
  { value: "light", label: "light theme", Icon: Sun },
  { value: "dark", label: "dark theme", Icon: Moon },
  { value: "system", label: "system theme", Icon: Monitor },
];
let settled: ReturnType<typeof setTimeout>;
function setTheme(theme: string) {
  const root = document.documentElement;
  // Color tokens only transition while this attribute is present.
  root.dataset.switching = "";
  root.dataset.theme = theme;
  clearTimeout(settled);
  settled = setTimeout(() => delete root.dataset.switching, 320);
  localStorage.setItem("theme", theme);
  useUI.setState({ theme });
}
export function Theme() {
  const theme = useUI((s) => s.theme);
  return (
    <Segmented
      roll
      label="Theme"
      options={themes}
      value={theme}
      onChange={setTheme}
    />
  );
}
export function Settings({
  canLeave,
  client,
  refresh,
}: {
  canLeave: () => boolean;
  client: Client;
  refresh: () => void;
}) {
  const { font, wrap } = useUI();
  return (
    <Form
      title="Settings"
      initial={client.me.name}
      close={() => useUI.setState({ settings: false })}
      save={async (name) => {
        await api("profile", { name });
        refresh();
      }}
    >
      <div className="row between">
        Appearance <Theme />
      </div>
      <label className="row between">
        Editor font size{" "}
        <input
          type="range"
          min="12"
          max="22"
          value={font}
          onChange={(e) => {
            localStorage.setItem("font", e.target.value);
            useUI.setState({ font: +e.target.value });
          }}
        />
        {font}px
      </label>
      <label className="row between">
        Wrap lines{" "}
        <input
          type="checkbox"
          checked={wrap}
          onChange={(e) => {
            localStorage.setItem("wrap", String(e.target.checked));
            useUI.setState({ wrap: e.target.checked });
          }}
        />
      </label>
      <button
        type="button"
        onClick={() => {
          if (!canLeave()) return;
          api("logout", {})
            .then(() => location.assign("/?signedout"))
            .catch(notify);
        }}
      >
        <LogOut /> Sign out
      </button>
    </Form>
  );
}
