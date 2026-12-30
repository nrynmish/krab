"use client";
import { useCallback, useEffect, useState } from "react";
import { ArrowLeft, RefreshCw } from "lucide-react";
import type { Proposal } from "../../api/src/cleanup";
import type { Status } from "../../api/src/ownership";
import type { Report } from "../../api/src/usage";
import { api, Loading, Logo, notify, tip } from "./ui";

type Build = {
  id: string;
  project: string;
  engine: string;
  status: string;
  created: number;
  started?: number;
  finished?: number;
  attempts: number;
  released?: string[];
};
type Cleanup = {
  ownership: Status | null;
  /** Whether the workspace has been saved, which gives it its identity. */
  saved: boolean;
  failing: boolean;
  proposals: Proposal[];
};
type Overview = {
  people: Record<string, string>;
  storage:
    | { metered: false }
    | {
        metered: true;
        configured: { analytics: boolean; mail: boolean };
        unavailable?: boolean;
        usage?: Report;
        cleanup?: Cleanup;
      };
  workers: {
    id: string;
    name: string;
    person: string;
    project?: string;
    status: string;
    engines?: string[];
  }[];
  builds: Record<
    "queued" | "running" | "ready" | "failed" | "cancelled",
    number
  > & { recent: Build[] };
};
const meters = {
  storage: "File storage",
  classA: "Class A operations",
  classB: "Class B operations",
} as const;
const number = (n: number) => n.toLocaleString("en");
function size(bytes: number) {
  if (bytes < 1000) return bytes + " B";
  const unit = Math.min(3, Math.floor(Math.log10(bytes) / 3));
  return (
    (bytes / 1000 ** unit).toFixed(unit === 3 ? 2 : 1) +
    " " +
    ["B", "kB", "MB", "GB"][unit]
  );
}
const time = (at?: string | number | Date | null) =>
  at
    ? new Date(at).toLocaleString("en", {
        dateStyle: "medium",
        timeStyle: "short",
      })
    : "Never";
const month = (value: string) =>
  new Date(value).toLocaleDateString("en", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });

function Table({
  head,
  rows,
  empty,
}: {
  head: string[];
  rows: React.ReactNode[][];
  empty: string;
}) {
  if (!rows.length) return <p className="muted">{empty}</p>;
  return (
    <div className="scroll">
      <table>
        <thead>
          <tr>
            {head.map((label) => (
              <th key={label} scope="col">
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i}>
              {row.map((cell, n) => (
                <td key={n}>{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Why nothing is deleted at the moment, or nothing if cleanup works. */
function pause(
  { ownership, saved, failing, proposals }: Cleanup,
  held: boolean,
) {
  const standing = ownership?.standing;
  if (held) return "An administrator stopped all use of R2.";
  if (!ownership) return "It is not set up here.";
  if (!saved)
    return "Nothing has been saved in this workspace yet, so it cannot be told from a lost one.";
  if (!standing)
    return "It has not been checked yet whether this bucket belongs to this site. That happens once a day.";
  if (!standing.owner) return standing.detail;
  if (failing)
    return "The last attempt failed. It could not find out for certain what is in use, or could not reach the storage. It is tried again.";
  if (proposals.some((p) => p.kind === "large"))
    return "It would delete unusually much, which could be a mistake. Look at the list below.";
}
const reasons: Record<Proposal["kind"], [title: string, text: string]> = {
  large: [
    "Unusually much is unused",
    "No project, saved version or build has used these files for seven days. That is normal after a large project was deleted. If you know of no reason, something may be wrong with the workspace. Do not delete them then.",
  ],
  found: [
    "Files of unknown origin",
    "These were in the bucket, but this site has no record of uploading them, or an administrator decided to keep them. No project here has used them for seven days. Something else may use them.",
  ],
};
function Decision({
  proposal: { id, kind, created, total, objects },
  name,
  busy,
  run,
}: {
  proposal: Proposal;
  name: (id: string) => string;
  busy: boolean;
  run: (action: object, question: string) => void;
}) {
  const [title, text] = reasons[kind];
  const sum = size(objects.reduce((sum, o) => sum + o.bytes, 0));
  const files =
    objects.length === 1 ? "1 file" : number(objects.length) + " files";
  return (
    <>
      <h3>
        {title}: {files}, {sum}
      </h3>
      <p>{text}</p>
      <div
        role="region"
        aria-label={title}
        tabIndex={0}
        style={{ maxHeight: 320, overflowY: "auto" }}
      >
        <Table
          empty=""
          head={["Object", "Size", "Stored", "Person"]}
          rows={objects.map((o) => [
            <code key={o.key} title={o.key}>
              {o.key.slice(0, 12)}
            </code>,
            size(o.bytes),
            time(o.stored),
            name(o.person),
          ])}
        />
      </div>
      <p className="muted">
        Listed {time(created)}.
        {total > objects.length &&
          ` ${number(total - objects.length)} more are listed after these have been decided.`}
      </p>
      <div className="row">
        <button
          className="outline"
          disabled={busy}
          onClick={() =>
            run(
              { op: "approve", proposal: id },
              `Delete ${files} (${sum}) for good? This cannot be undone. Files that are used again in the meantime are kept.`,
            )
          }
        >
          Delete {files}
        </button>
        <button
          className="outline"
          disabled={busy}
          onClick={() =>
            run(
              { op: "dismiss", proposal: id },
              `Keep ${files}? You are asked again after 30 days if they are still unused.`,
            )
          }
        >
          Keep them
        </button>
      </div>
    </>
  );
}

/** For founders. The server decides who gets the data. */
export default function Admin({ close }: { close: () => void }) {
  const [data, setData] = useState<Overview>(),
    [chosen, choose] = useState(""),
    [failed, fail] = useState(""),
    [busy, work] = useState(false);
  const load = useCallback(async () => {
    try {
      setData(await api("admin" + (chosen && "?month=" + chosen.slice(0, 7))));
      fail("");
    } catch (error) {
      fail((error as Error).message);
    }
  }, [chosen]);
  useEffect(() => {
    void load();
    const timer = setInterval(load, 30000);
    return () => clearInterval(timer);
  }, [load]);
  async function run(action: object, question?: string) {
    if (question && !confirm(question)) return;
    work(true);
    try {
      await api("admin", action);
      await load();
      notify("Done", "success");
    } catch (error) {
      notify(error);
    } finally {
      work(false);
    }
  }
  function correct() {
    const answer = prompt(
      "Class A and Class B operations this month, as the Cloudflare dashboard shows them. For example: 12000, 450000",
    );
    if (!answer) return;
    const [classA, classB] = answer.split(",").map((part) => Number(part));
    if (![classA, classB].every((n) => Number.isSafeInteger(n) && n >= 0))
      return notify(Error("Enter two whole numbers separated by a comma"));
    void run({ op: "correct", classA, classB });
  }
  if (!data)
    return failed ? (
      <main className="admin">
        <p>{failed}</p>
        <button onClick={close}>Back to projects</button>
      </main>
    ) : (
      <Loading label="Loading usage…" />
    );
  const name = (id: string | null) =>
    id === "system" ? "Maintenance" : id ? (data.people[id] ?? "Former") : "";
  const { storage, builds } = data;
  const usage = storage.metered ? storage.usage : undefined;
  const cleanup = storage.metered ? storage.cleanup : undefined;
  const paused = cleanup && pause(cleanup, !!usage?.state.held);
  const { standing, others = [] } = cleanup?.ownership ?? {};
  function takeOver() {
    if (!standing || standing.owner) return;
    const sites = others.map((o) => o.site).join(", ");
    void run(
      { op: "takeover" },
      [
        `Let ${location.origin} delete files from this bucket?`,
        standing.detail + (sites && ` It is ${sites}.`),
        "Only do this if no other site uses the bucket any more. Otherwise that site loses files.",
        ...(standing.reason === "conflict"
          ? []
          : [
              "Everything stored until now is then deleted only after you approve it.",
            ]),
      ].join("\n\n"),
    );
  }
  return (
    <main className="admin">
      <header>
        <Logo compact />
        <h1>Administration</h1>
        <div className="grow" />
        <button {...tip("Refresh")} onClick={() => void load()}>
          <RefreshCw />
        </button>
        <button className="outline" onClick={close}>
          <ArrowLeft />
          Projects
        </button>
      </header>
      {failed && <p role="alert">Not up to date. {failed}</p>}
      {!storage.metered && (
        <p className="muted">
          Files are on this computer’s disk, so R2 usage is not measured.
        </p>
      )}
      {storage.metered && !usage && (
        <p role="alert">
          Usage cannot be read. Uploads and downloads are refused until it can.
        </p>
      )}
      {usage && storage.metered && (
        <>
          <section>
            <h2>Cloudflare R2 in {month(usage.month)}</h2>
            <div className="meters">
              {(Object.keys(meters) as (keyof typeof meters)[]).map((key) => {
                const m = usage.usage[key];
                const show = key === "storage" ? size : number;
                return (
                  <div className="meter" data-level={m.level} key={key}>
                    <b>{meters[key]}</b>
                    <strong>{show(m.used)}</strong>
                    <progress
                      aria-label={meters[key]}
                      max={m.hard}
                      value={Math.min(m.used, m.hard)}
                    />
                    <small>
                      {m.percent}% of {show(m.hard)}. Warning at{" "}
                      {show(m.warning)}.
                    </small>
                  </div>
                );
              })}
            </div>
            <p>
              Uploads are {usage.blocked.uploads ? "stopped" : "allowed"}.
              Downloads are {usage.blocked.reads ? "stopped" : "allowed"}.
              {usage.state.held && " An administrator stopped all use of R2."}
            </p>
            <p className="muted">
              Bucket listed: {time(usage.state.inventoried)}. Compared with
              Cloudflare:{" "}
              {storage.configured.analytics
                ? time(usage.state.compared)
                : "not configured"}
              . Alert mail:{" "}
              {storage.configured.mail ? "configured" : "not configured"}.
            </p>
            <div className="row">
              <button
                className="outline"
                disabled={busy}
                onClick={() =>
                  run(
                    { op: "hold", on: !usage.state.held },
                    usage.state.held
                      ? undefined
                      : "Stop all uploads, downloads and builds with files?",
                  )
                }
              >
                {usage.state.held ? "Allow use of R2" : "Stop use of R2"}
              </button>
              <button
                className="outline"
                disabled={busy}
                onClick={() => run({ op: "reconcile" })}
              >
                Reconcile now
              </button>
              <button className="outline" disabled={busy} onClick={correct}>
                Correct totals
              </button>
            </div>
          </section>
          {cleanup && (
            <section>
              <h2>Cleanup</h2>
              <p role={paused ? "alert" : undefined}>
                {paused
                  ? "Cleanup is paused, so nothing is deleted. " + paused
                  : "Files that nothing has used for seven days are deleted once a day."}
              </p>
              {others.length > 0 && (
                <Table
                  empty=""
                  head={["Other site at this bucket", "Seen"]}
                  rows={others.map((o) => [o.site, time(o.seen)])}
                />
              )}
              {usage.storage.found.objects > 0 && (
                <p className="muted">
                  {number(usage.storage.found.objects)} objects (
                  {size(usage.storage.found.bytes)}) were not uploaded by this
                  site as far as it knows. They are never deleted without your
                  approval.
                </p>
              )}
              {standing &&
                !standing.owner &&
                standing.reason !== "unreachable" &&
                cleanup.saved && (
                  <div className="row">
                    <button
                      className="outline"
                      disabled={busy}
                      onClick={takeOver}
                    >
                      This bucket belongs to this site
                    </button>
                  </div>
                )}
              {cleanup.proposals.map((proposal) => (
                <Decision
                  key={proposal.id}
                  proposal={proposal}
                  name={name}
                  busy={busy}
                  run={(action, question) => void run(action, question)}
                />
              ))}
            </section>
          )}
          <section>
            <h2>People</h2>
            <Table
              empty="Nobody has used file storage yet."
              head={[
                "Person",
                "Stored",
                "Objects",
                "Class A",
                "Class B",
                "Uploaded this month",
              ]}
              rows={usage.people.map((p) => [
                name(p.person),
                size(p.bytes),
                number(p.objects),
                number(p.class_a),
                number(p.class_b),
                size(p.uploaded_bytes),
              ])}
            />
          </section>
          <section>
            <h2>History</h2>
            <Table
              empty="No months yet."
              head={["Month", "Class A", "Class B", "Peak", "Uploaded"]}
              rows={usage.history.months.map((m) => [
                <button
                  key={m.month}
                  className={usage.history.month === m.month ? "active" : ""}
                  onClick={() => choose(m.month)}
                >
                  {month(m.month)}
                </button>,
                number(m.class_a + m.extra_a),
                number(m.class_b + m.extra_b),
                size(m.peak_bytes),
                size(m.uploaded_bytes),
              ])}
            />
            {usage.history.month !== usage.month && (
              <Table
                empty="Nobody used file storage in that month."
                head={["Person", "Stored", "Class A", "Class B", "Uploaded"]}
                rows={usage.history.people.map((p) => [
                  name(p.person),
                  size(p.last_bytes),
                  number(p.class_a),
                  number(p.class_b),
                  size(p.uploaded_bytes),
                ])}
              />
            )}
          </section>
          <section>
            <h2>Active reservations</h2>
            <Table
              empty="No upload is in progress."
              head={["Person", "Size", "Reserved", "Started", "Checked after"]}
              rows={usage.uploads.map((u) => [
                name(u.person),
                size(u.bytes),
                size(u.reserved),
                time(u.created),
                time(u.expires),
              ])}
            />
          </section>
          <section>
            <h2>Alerts</h2>
            <Table
              empty="No threshold has been reached."
              head={["Month", "Resource", "Level", "Mail", "Last error"]}
              rows={usage.alerts.map((a) => [
                month(a.month),
                meters[a.resource],
                a.level === "hard" ? "Limit" : "Warning",
                a.sent ? "Sent " + time(a.sent) : a.status,
                a.error ?? "",
              ])}
            />
          </section>
          <section>
            <h2>Recent storage events</h2>
            <Table
              empty="No events yet."
              head={["Time", "Event", "Person", "Size"]}
              rows={usage.events.map((e) => [
                time(e.at),
                e.kind,
                name(e.person),
                e.bytes === null ? "" : size(e.bytes),
              ])}
            />
          </section>
        </>
      )}
      <section>
        <h2>Workers</h2>
        <Table
          empty="No computers are connected."
          head={["Name", "Person", "Status", "Engines"]}
          rows={data.workers.map((w) => [
            w.name,
            name(w.person),
            w.status === "Busy" ? "Building" : w.status,
            w.engines?.join(", ") ?? "",
          ])}
        />
      </section>
      <section>
        <h2>Builds</h2>
        <p>
          {number(builds.queued)} queued, {number(builds.running)} running,{" "}
          {number(builds.ready)} ready, {number(builds.failed)} failed,{" "}
          {number(builds.cancelled)} cancelled.
        </p>
        <Table
          empty="No builds are waiting, running or failed."
          head={["Build", "Status", "Engine", "Requested", "Attempts"]}
          rows={builds.recent.map((b) => [
            <code key={b.id}>{b.id.slice(0, 8)}</code>,
            b.status,
            b.engine,
            time(b.created),
            b.attempts + (b.released ? ` (${b.released.join(", ")})` : ""),
          ])}
        />
      </section>
    </main>
  );
}
