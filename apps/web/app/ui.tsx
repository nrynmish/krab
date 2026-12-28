"use client";
import { useState, useEffect } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { create } from "zustand";
import { X, Sun, Moon, Monitor, Check, Copy, LogOut } from "lucide-react";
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
export const useUI = create<{
  message: string;
  settings: boolean;
  font: number;
  wrap: boolean;
}>(() => ({ message: "", settings: false, font: 14, wrap: true }));
let timeout: ReturnType<typeof setTimeout>;
export function notify(e: unknown) {
  useUI.setState({ message: e instanceof Error ? e.message : String(e) });
  clearTimeout(timeout);
  timeout = setTimeout(() => useUI.setState({ message: "" }), 4200);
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
        <span key={m.id + i} className="avatar" title={m.name}>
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
export function Modal({
  title,
  children,
  close,
}: {
  title: string;
  children: React.ReactNode;
  close: () => void;
}) {
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="overlay" />
        <Dialog.Content className="dialog" aria-describedby={undefined}>
          <div className="row between">
            <Dialog.Title>{title}</Dialog.Title>
            <Dialog.Close aria-label="Close">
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
  return (
    <div className="row">
      <input readOnly onFocus={(e) => e.target.select()} value={value} />
      <button
        className="outline"
        title="Copy"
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
export function Theme() {
  const [theme, set] = useState("system");
  useEffect(() => set(document.documentElement.dataset.theme || "system"), []);
  return (
    <div className="toggle">
      {[Sun, Moon, Monitor].map((Icon, i) => {
        const name = ["light", "dark", "system"][i];
        return (
          <button
            type="button"
            key={name}
            title={name + " theme"}
            aria-pressed={theme === name}
            onClick={() => {
              localStorage.setItem("theme", name);
              document.documentElement.dataset.theme = name;
              set(name);
            }}
          >
            <Icon />
          </button>
        );
      })}
    </div>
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
