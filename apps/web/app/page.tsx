"use client";
import { useState, useEffect, useCallback, useRef } from "react";
import { protectNavigation, Recovery } from "./recovery";
import dynamic from "next/dynamic";
import {
  Search,
  SlidersHorizontal,
  Plus,
  FolderClosed,
  Clock3,
  Users,
  Star,
  LayoutGrid,
  List,
  Settings as Gear,
  Ellipsis,
  Download,
  Pencil,
  Trash2,
  ChevronDown,
  Command,
  FileText,
  ArrowUpRight,
  BookOpen,
  Menu as MenuIcon,
  Monitor,
  Gauge,
} from "lucide-react";
import type {
  Client,
  Card,
  Action,
  Offer,
} from "../../../packages/core/src/model";
import {
  api,
  notify,
  exportProject,
  Logo,
  Theme,
  Avatars,
  useUI,
  Settings,
  Form,
  Modal,
  Exit,
  Loading,
  Segmented,
  Toast,
  Tooltips,
  tip,
} from "./ui";
import { Computers } from "./computers";
const Workspace = dynamic(() => import("./workspace"), {
  ssr: false,
  loading: () => <Loading label="Opening project…" />,
});
const Admin = dynamic(() => import("./admin"), {
  ssr: false,
  loading: () => <Loading label="Loading usage…" />,
});
type Session = Client & { demo: boolean };
function SignIn({ session, invite }: { session: Session; invite: string }) {
  async function login(provider: string) {
    if (provider === "demo") {
      await api("demo", {});
      location.assign("/" + (invite ? "#invite=" + invite : ""));
      return;
    }
    await api("begin", { invite });
    const { csrfToken } = await api("auth/csrf");
    const form = document.createElement("form");
    form.action = "/api/auth/signin/" + provider;
    form.method = "post";
    for (const [name, value] of Object.entries({
      csrfToken,
      callbackUrl: location.origin + "/api/finish",
    })) {
      const input = document.createElement("input");
      input.type = "hidden";
      input.name = name;
      input.value = value as string;
      form.append(input);
    }
    document.body.append(form);
    form.submit();
  }
  return (
    <div className="login">
      <section>
        <Logo />
        <h1>{invite ? "Join a project" : "Welcome to KRAB"}</h1>
        <p>
          {invite
            ? "Sign in to see the invitation. You can still decline it then."
            : "Sign in to your private research workspace."}
        </p>
        {session.providers.map((p) => (
          <button
            className="primary"
            key={p}
            onClick={() => login(p).catch(notify)}
          >
            Continue with {p === "google" ? "Google" : "GitHub"}
          </button>
        ))}
        {session.demo && (
          <button
            className="outline"
            onClick={() => login("demo").catch(notify)}
          >
            Open local demo
          </button>
        )}
        {!session.demo && !session.providers.length && (
          <p>OAuth is unconfigured. See the setup guide to enable sign-in.</p>
        )}
      </section>
    </div>
  );
}
/** Joining shares computers and names, so it needs a person's consent. */
function Invitation({
  offer: { name, role, inviter },
  accept,
  decline,
}: {
  offer: Offer;
  accept: () => Promise<void>;
  decline: () => void;
}) {
  const [busy, start] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  // Announces the question. No button has focus, so a stray Enter cannot join.
  useEffect(() => title.current?.focus(), []);
  const editor = role === "Editor";
  return (
    <main className="login">
      <section aria-labelledby="invitation">
        <Logo />
        <h1 id="invitation" ref={title} tabIndex={-1}>
          Join “<bdi>{name}</bdi>”?
        </h1>
        <p>
          <bdi>{inviter}</bdi> invites you as{" "}
          {editor ? "an Editor" : "a Viewer"}. You can read
          {editor ? " and change" : ""} this project.
        </p>
        <p role="note">
          {editor
            ? "Computers that you connect to KRAB, now or later, will build this project’s documents. Its sources are sent to them and the builds run on them. The owner sees the names of these computers."
            : "Computers that you connect to KRAB will not build this project while you are a Viewer. If the owner makes you an Editor, they will: its sources are then sent to them and the builds run on them."}
        </p>
        <button
          className="primary"
          disabled={busy}
          aria-busy={busy}
          onClick={() => {
            start(true);
            void accept().finally(() => start(false));
          }}
        >
          Join project
        </button>
        <button className="outline" disabled={busy} onClick={decline}>
          Decline
        </button>
      </section>
    </main>
  );
}
export default function Home() {
  const [recovery] = useState(() => new Recovery());
  const navigation = useRef<ReturnType<typeof protectNavigation> | null>(null);
  const request = useRef(0);
  const [session, set] = useState<Session>(),
    [id, select] = useState(""),
    [invite, setInvite] = useState(""),
    [offer, consider] = useState<Offer>(),
    [error, fail] = useState("");
  const settings = useUI((s) => s.settings);
  const load = useCallback(async () => {
    const ticket = ++request.current;
    const params = new URLSearchParams(location.search),
      key = new URLSearchParams(location.hash.slice(1)).get("invite") || "";
    let data = await api<Session>("session");
    if (ticket !== request.current || recovery.draft) return;
    if (!data.me && data.demo && !params.has("signedout")) {
      await api("demo", {});
      data = await api("session");
      if (ticket !== request.current || recovery.draft) return;
    }
    let found: Offer | undefined;
    if (data.me && key) {
      try {
        found = await api<Offer>("invitation", { key });
        if (ticket !== request.current || recovery.draft) return;
        if (found.member) {
          navigation.current?.replace("/?project=" + found.id);
          found = undefined;
        }
      } catch (e) {
        if (ticket !== request.current || recovery.draft) return;
        notify(e);
        // Anything else may work after a reload.
        if ((e as { status?: number }).status === 410)
          navigation.current?.replace("/");
      }
    }
    setInvite(key);
    consider(found);
    set(data);
    select(new URLSearchParams(location.search).get("project") || "");
  }, [recovery]);
  useEffect(() => {
    useUI.setState({
      font: Number(localStorage.getItem("font")) || 14,
      wrap: localStorage.getItem("wrap") !== "false",
      theme: document.documentElement.dataset.theme || "system",
    });
    const refresh = () => {
      select(new URLSearchParams(location.search).get("project") || "");
      load().catch((e) => fail(e.message));
    };
    navigation.current = protectNavigation(recovery, refresh);
    refresh();
    return () => {
      request.current++;
      navigation.current?.dispose();
    };
  }, [load, recovery]);
  function open(id = "") {
    if (!navigation.current?.open(id ? "/?project=" + id : "/")) return;
    request.current++;
    select(id);
    if (!id) load().catch(notify);
  }
  async function join() {
    try {
      const { id } = await api("accept", { key: invite });
      navigation.current?.replace("/?project=" + id);
    } catch (e) {
      notify(e);
      if ((e as { status?: number }).status !== 410) return;
      navigation.current?.replace("/");
    }
    await load().catch(notify);
  }
  return (
    <>
      <Toast />
      <Tooltips />
      {!session ? (
        error ? (
          <div className="loading">{error}</div>
        ) : (
          <Loading />
        )
      ) : !session.me ? (
        <SignIn session={session} invite={invite} />
      ) : offer ? (
        <Invitation
          key={invite}
          offer={offer}
          accept={join}
          decline={() => {
            navigation.current?.replace("/");
            load().catch(notify);
          }}
        />
      ) : (
        <>
          <Exit on={settings}>
            <Settings
              client={session}
              canLeave={recovery.canLeave}
              refresh={() => load().catch(notify)}
            />
          </Exit>
          {id ? (
            <Workspace
              key={id}
              id={id}
              client={session}
              recovery={recovery}
              back={(left) => {
                if (left)
                  set({
                    ...session,
                    projects: session.projects.filter((p) => p.id !== id),
                  });
                open();
              }}
            />
          ) : (
            <Dashboard client={session} open={open} refresh={load} />
          )}
        </>
      )}
    </>
  );
}
function ago(t: number) {
  const m = Math.floor((Date.now() - t) / 60000);
  return m < 1
    ? "Just now"
    : m < 60
      ? m + " min ago"
      : m < 1440
        ? Math.floor(m / 60) + " hr ago"
        : m < 2880
          ? "Yesterday"
          : m < 10080
            ? Math.floor(m / 1440) + " days ago"
            : new Date(t).toLocaleDateString("en", {
                month: "short",
                day: "numeric",
              });
}
function Thumbnail({ p }: { p: Card }) {
  const title = p.excerpt.match(/\\title\{([^}]+)\}/)?.[1] || p.name;
  const abstract = p.excerpt.match(
    /\\begin\{abstract\}([^]*?)\\end\{abstract\}/,
  )?.[1];
  const sample = p.excerpt.split("\\begin{document}")[1]?.trim() || "";
  const fig = p.excerpt.match(/% diagram (\d+)/)?.[1];
  return (
    <div className="thumbnail" aria-hidden>
      <article>
        <h3>{title}</h3>
        <center>
          {p.excerpt.match(/\\author\{([^}]+)\}/)?.[1] || p.members[0].name}
        </center>
        {fig && <Diagram n={+fig} />}
        {abstract ? (
          <>
            <center>
              <b>Abstract</b>
            </center>
            <p>{abstract}</p>
          </>
        ) : (
          <p>{sample.replace(/\\end\{document\}/, "")}</p>
        )}
        {p.excerpt
          .split("\\section{")
          .slice(1, 4)
          .map((s, i) => (
            <section key={i}>
              <b>
                {i + 1} &nbsp; {s.split("}")[0]}
              </b>
              <p>{s.split("}")[1]?.split("\\")[0]}</p>
            </section>
          ))}
      </article>
    </div>
  );
}
function Diagram({ n }: { n: number }) {
  const line = (k: number) =>
    Array.from({ length: 120 }, (_, i) => {
      const t = (i / 119) * 2 * Math.PI;
      return n === 0
        ? [
            100 + 69 * Math.cos(t + k * 0.09) * Math.cos(2 * t),
            34 + 30 * Math.sin(3 * t + k * 0.12),
          ]
        : n === 1
          ? [
              100 + 76 * Math.cos(t + k * 0.14),
              34 + 28 * Math.sin(2 * t + k * 0.45),
            ]
          : n === 2
            ? [
                i * 1.65,
                34 +
                  Math.sin(t * 2 + k * 0.12) *
                    Math.exp(-((i - 55) ** 2) / 900) *
                    29,
              ]
            : n === 3
              ? [
                  100 + (49 + k) * Math.sin(t),
                  34 + 19 * Math.cos(3 * t) + 10 * Math.sin(t + k * 0.12),
                ]
              : [
                  i * 1.65,
                  56 - 46 * Math.exp(-((i - 35 - k * 2) ** 2) / 380) + k * 0.12,
                ];
    })
      .map((x) => x.map((v) => v.toFixed(1)).join(","))
      .join(" ");
  return (
    <svg viewBox="0 0 200 68" aria-hidden>
      {Array.from({ length: 21 }, (_, i) => (
        <polyline
          key={i}
          points={line(i)}
          fill="none"
          stroke="#171719"
          strokeWidth=".5"
        />
      ))}
    </svg>
  );
}
const views = [
  { value: "grid", label: "grid view", Icon: LayoutGrid },
  { value: "list", label: "list view", Icon: List },
];
const groups = ["All projects", "Recent", "Starred", "Shared with me"];
// Always rendered, so that it can animate both ways. Hidden menus are inert.
function Menu({
  open,
  close,
  children,
}: {
  open: boolean;
  close: () => void;
  children: React.ReactNode;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const items = () => [
    ...menu.current!.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ];
  useEffect(() => {
    // Follow keyboard users into the menu. Leave focus alone for a pointer.
    if (open && document.activeElement?.matches(":focus-visible"))
      items()[0].focus();
  }, [open]);
  return (
    <div
      ref={menu}
      className="dropdown"
      role="menu"
      data-open={open || undefined}
      inert={!open}
      onKeyDown={(e) => {
        const list = items(),
          at = list.indexOf(document.activeElement as HTMLElement);
        const next = {
          ArrowDown: at + 1,
          ArrowUp: at - 1,
          Home: 0,
          End: -1,
        }[e.key];
        if (next !== undefined) {
          e.preventDefault();
          list.at(next % list.length)!.focus();
        } else if (e.key === "Escape" || e.key === "Tab") {
          (menu.current!.previousElementSibling as HTMLElement).focus();
          close();
        }
      }}
    >
      {children}
    </div>
  );
}
function Dashboard({
  client,
  open,
  refresh,
}: {
  client: Client;
  open: (id: string) => void;
  refresh: () => Promise<void>;
}) {
  const [group, setGroup] = useState(0),
    [q, query] = useState(""),
    [view, setView] = useState(() => localStorage.getItem("view") || "grid"),
    [sort, order] = useState("Last edited"),
    [menu, show] = useState(""),
    [modal, dialog] = useState(""),
    [target, choose] = useState<Card>(),
    [template, pick] = useState("article"),
    [stars, star] = useState<string[]>([]),
    [nav, toggle] = useState(false),
    [admin, administer] = useState(false);
  const exporting = useUI((s) => s.exporting);
  const key = "stars-" + client.me.id;
  useEffect(() => {
    star(JSON.parse(localStorage.getItem(key) || "[]"));
    function shortcut(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        document.getElementById("find")?.focus();
      }
      if (e.key === "Escape") {
        show("");
        toggle(false);
      }
    }
    // React also listens on the document, so stopPropagation in the trigger
    // cannot keep its own click from arriving here.
    const close = (e: MouseEvent) => {
      if (!(e.target as Element).closest('[aria-haspopup="menu"]')) show("");
    };
    document.addEventListener("keydown", shortcut);
    document.addEventListener("click", close);
    return () => {
      document.removeEventListener("keydown", shortcut);
      document.removeEventListener("click", close);
    };
  }, [key]);
  const filtered = client.projects
    .filter((p) =>
      group === 1
        ? Date.now() - p.updated < 7 * 86400000
        : group === 2
          ? stars.includes(p.id)
          : group === 3
            ? p.members[0].id !== client.me.id
            : true,
    )
    .filter((p) => p.name.toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) =>
      sort === "Name" ? a.name.localeCompare(b.name) : b.updated - a.updated,
    );
  const close = () => dialog("");
  const change = async (a: Action) => {
    await api("projects/" + target!.id, a);
    await refresh();
  };
  if (admin) return <Admin close={() => administer(false)} />;
  return (
    <main className="dash">
      <button
        className="scrim"
        data-open={nav || undefined}
        onClick={() => toggle(false)}
        aria-label="Close sidebar"
      />
      <aside className={"sidebar " + (nav ? "visible-nav" : "")}>
        <Logo />
        <div className="caption">Workspace</div>
        {groups.map((name, i) => {
          const Icon = [FolderClosed, Clock3, Star, Users][i];
          return (
            <button
              className={group === i ? "active" : ""}
              key={name}
              onClick={() => {
                setGroup(i);
                query("");
                toggle(false);
              }}
            >
              <Icon />
              {name}
              {i === 0 && <small>{client.projects.length}</small>}
            </button>
          );
        })}
        <div className="grow" />
        {client.admin && (
          <button onClick={() => administer(true)}>
            <Gauge />
            Administration
          </button>
        )}
        <button onClick={() => dialog("computers")}>
          <Monitor />
          Computers
        </button>
        <button onClick={() => dialog("guide")}>
          <BookOpen />
          Quick guide
        </button>
        <button onClick={() => useUI.setState({ settings: true })}>
          <Gear />
          Settings
        </button>
        <footer>
          <button onClick={() => useUI.setState({ settings: true })}>
            <Avatars people={[client.me]} />
            <b>{client.me.name}</b>
            <ChevronDown />
          </button>
        </footer>
      </aside>
      <div className="dash-main">
        <header>
          <button
            className="mobile"
            aria-label="Open sidebar"
            onClick={() => toggle(true)}
          >
            <MenuIcon />
          </button>
          <span className="muted">Workspace</span>
          <span className="slash">/</span>
          {groups[group]}
          <div className="grow" />
          <Theme />
        </header>
        <div className="content">
          <div className="row between heading">
            <h1>{groups[group]}</h1>
            <button className="primary" onClick={() => dialog("new")}>
              <Plus />
              New project
            </button>
          </div>
          <div className="row toolbar">
            <div className="search">
              <Search />
              <input
                id="find"
                value={q}
                placeholder="Search projects..."
                onChange={(e) => query(e.target.value)}
              />
              <kbd>
                <Command /> K
              </kbd>
            </div>
            <span className="grow" />
            <label className="sort">
              <SlidersHorizontal />
              <select
                aria-label="Sort projects"
                value={sort}
                onChange={(e) => order(e.target.value)}
              >
                <option>Last edited</option>
                <option>Name</option>
              </select>
              <ChevronDown />
            </label>
            <Segmented
              label="View"
              options={views}
              value={view}
              onChange={(v) => {
                setView(v);
                localStorage.setItem("view", v);
              }}
            />
          </div>
          <div className={"projects " + view}>
            {filtered.map((p) => (
              <article key={p.id} className="project">
                <button
                  className="open-project"
                  aria-label={"Open " + p.name}
                  onClick={() => open(p.id)}
                />
                {view === "grid" ? <Thumbnail p={p} /> : <FileText />}
                <div className="info">
                  <div className="title">{p.name}</div>
                  <div className="row meta">
                    Edited {ago(p.updated)}
                    <span className="grow" />
                    <Avatars people={p.members} />
                  </div>
                </div>
                <div className="actions">
                  <button
                    className={stars.includes(p.id) ? "starred" : "star"}
                    {...tip("Star project")}
                    aria-pressed={stars.includes(p.id)}
                    onClick={() => {
                      const next = stars.includes(p.id)
                        ? stars.filter((x) => x !== p.id)
                        : [...stars, p.id];
                      star(next);
                      localStorage.setItem(key, JSON.stringify(next));
                    }}
                  >
                    <Star />
                  </button>
                  <button
                    {...tip("Project menu")}
                    aria-haspopup="menu"
                    aria-expanded={menu === p.id}
                    onClick={() => {
                      show(menu === p.id ? "" : p.id);
                      choose(p);
                    }}
                  >
                    <Ellipsis />
                  </button>
                  <Menu open={menu === p.id} close={() => show("")}>
                    <button role="menuitem" onClick={() => open(p.id)}>
                      <ArrowUpRight />
                      Open
                    </button>
                    <button
                      role="menuitem"
                      aria-disabled={exporting.includes(p.id)}
                      onClick={(e) => {
                        // The menu closes and must not take the focus with it.
                        const menu = e.currentTarget.closest(".dropdown")!;
                        (menu.previousElementSibling as HTMLElement).focus();
                        void exportProject(p.id);
                      }}
                    >
                      <Download />
                      {exporting.includes(p.id) ? "Exporting…" : "Export"}
                    </button>
                    {p.members[0].id === client.me.id && (
                      <>
                        <button
                          role="menuitem"
                          onClick={() => dialog("rename")}
                        >
                          <Pencil />
                          Rename
                        </button>
                        <button
                          role="menuitem"
                          className="destructive"
                          onClick={() => dialog("delete")}
                        >
                          <Trash2 />
                          Delete
                        </button>
                      </>
                    )}
                  </Menu>
                </div>
              </article>
            ))}
          </div>
          {!filtered.length && (
            <div className="empty">
              <FolderClosed />
              <h2>{q ? "No matching projects" : "No projects here yet"}</h2>
              <p>
                {q
                  ? "Try another search."
                  : group === 2
                    ? "Star a project to find it here."
                    : group === 3
                      ? "Projects you join will appear here."
                      : "Start with a blank document or a research article."}
              </p>
            </div>
          )}
        </div>
      </div>
      <Exit on={modal}>
        {modal === "new" && (
          <Form
            title="New project"
            label="Create project"
            close={close}
            save={async (name) => {
              const { id } = await api("projects", { name, template });
              open(id);
            }}
          >
            <label>
              Template
              <select value={template} onChange={(e) => pick(e.target.value)}>
                <option value="article">Research article</option>
                <option value="blank">Blank document</option>
              </select>
            </label>
          </Form>
        )}
        {modal === "rename" && (
          <Form
            title="Rename project"
            initial={target?.name}
            close={close}
            save={(name) => change({ op: "rename", name })}
          />
        )}
        {modal === "delete" && (
          <Form
            title="Delete project?"
            text={
              "Permanently delete " +
              target?.name +
              " and its history for all members?"
            }
            label="Delete"
            close={close}
            save={() => change({ op: "delete" })}
          />
        )}
        {modal === "computers" && <Computers close={close} />}
        {modal === "guide" && (
          <Modal title="Quick guide" close={close}>
            <p>
              Open a project and edit main.tex. Changes save automatically. Use
              Share to invite your team.
            </p>
            <p>
              Use ⌘ or Ctrl with K to find projects, F to search a file, and
              Enter to compile. Connect a computer that runs KRAB Worker from
              Computers for full TeX Live output.
            </p>
            <p>
              Save a version before major edits. Owners can restore a version
              from History.
            </p>
          </Modal>
        )}
      </Exit>
    </main>
  );
}
