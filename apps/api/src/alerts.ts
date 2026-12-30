// Emails about R2 usage. quota.ts creates the alerts, and never waits for this.
import type { Ledger, Resource } from "./ledger";
import { digest } from "./queue";

const MINUTE = 60000,
  DAY = 1440 * MINUTE;
const TIMEOUT = 20000;
/** After this many attempts an alert is shown as failed. */
const FAILED = 10;
/** From 1 minute to 6 hours, so a repetition stays within Resend's 24 hours. */
const delay = (attempts: number) => Math.min(2 ** (attempts - 1), 360) * MINUTE;

type Alert = {
  month: string;
  resource: Resource;
  level: "warning" | "hard";
  used: number;
  threshold: number;
  created: Date;
  attempts: number;
};
const SUBJECTS: Record<Resource, string> = {
  storage: "R2 storage",
  classA: "R2 Class A operations (uploads and listings)",
  classB: "R2 Class B operations (reads)",
};
const EFFECTS: Record<Resource, string> = {
  storage: "Uploads of files and new PDFs are refused until there is space.",
  classA:
    "Uploads of files and new PDFs are refused until the next UTC month starts.",
  classB: "Files and PDFs cannot be opened until the next UTC month starts.",
};
/** Depends on nothing but the stored alert, so a repetition is the same. */
export function message({
  month,
  resource,
  level,
  used,
  threshold,
}: Pick<Alert, "month" | "resource" | "level" | "used" | "threshold">) {
  const amount = (n: number) =>
    resource === "storage"
      ? (n / 1e9).toFixed(3) + " GB"
      : n.toLocaleString("en-US");
  const hard = level === "hard";
  return {
    subject: `KRAB: ${SUBJECTS[resource]} ${hard ? "blocked at the limit" : "near the limit"} (${month.slice(0, 7)})`,
    text: [
      `${SUBJECTS[resource]} reached KRAB's ${hard ? "hard limit" : "warning threshold"} in ${month.slice(0, 7)}.`,
      `Used when this alert was created: ${amount(used)}. ${hard ? "Hard limit" : "Warning threshold"}: ${amount(threshold)}.`,
      hard ? EFFECTS[resource] : "Nothing is blocked yet.",
      "Text editing keeps working. The administration page shows current usage.",
    ].join("\n\n"),
  };
}

/** The next attempt is scheduled first, so nobody else sends it meanwhile. */
const claim = (ledger: Ledger) =>
  ledger.tx(async (sql) => {
    const now = ledger.now();
    // Does not take the lock of r2_state, because uploads would wait for it.
    const [due] = await sql<Alert[]>`
      SELECT month::text, resource, level, used, threshold, created, attempts
      FROM r2_alert
      WHERE status <> 'sent' AND next_attempt <= ${now}
        -- An alert from the last hours of a month is still news in the next.
        AND (month = date_trunc('month', ${now}::timestamptz AT TIME ZONE 'UTC')
          OR created > ${new Date(now.getTime() - 7 * DAY)})
      ORDER BY created, resource, level DESC
      LIMIT 1 FOR UPDATE SKIP LOCKED`;
    if (!due) return;
    const attempts = due.attempts + 1;
    await sql`
      UPDATE r2_alert SET attempts = ${attempts},
        next_attempt = ${new Date(now.getTime() + delay(attempts))}
      WHERE month = ${due.month} AND resource = ${due.resource}
        AND level = ${due.level}`;
    return { ...due, attempts };
  });
const finish = (ledger: Ledger, alert: Alert, error?: string) =>
  ledger.tx(async (sql) => {
    const status = !error
      ? "sent"
      : alert.attempts >= FAILED
        ? "failed"
        : "pending";
    await sql`
      UPDATE r2_alert SET status = ${status}, error = ${error ?? null},
        sent = ${error ? null : ledger.now()}
      WHERE month = ${alert.month} AND resource = ${alert.resource}
        AND level = ${alert.level} AND status <> 'sent'`;
  });

type Mail = { key: string; from: string; to: string; fetch?: typeof fetch };
/** A category of failure, or nothing. Answers may repeat the address. */
async function send(alert: Alert, mail: Mail): Promise<string | undefined> {
  const { key, from, to, fetch: request = fetch } = mail;
  const body = JSON.stringify({ from, to, ...message(alert) });
  const { month, resource, level, created } = alert;
  try {
    const response = await request("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: "Bearer " + key,
        "content-type": "application/json",
        // The same for every attempt, so one that was sent before a crash is
        // not sent again. Different once corrected settings change the email,
        // as Resend refuses a known key with another body.
        "idempotency-key":
          "krab-" +
          digest([month, resource, level, created.toISOString(), body].join()),
      },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT),
    });
    if (response.ok) {
      await response.body?.cancel().catch(() => {});
      return;
    }
    const answer = await response.json().catch(() => undefined);
    const name = answer?.name;
    return (
      "HTTP " +
      response.status +
      (typeof name === "string" && /^[a-z_]{1,60}$/.test(name)
        ? " " + name
        : "")
    );
  } catch (error) {
    return (error as Error).name === "TimeoutError" ? "timeout" : "network";
  }
}

type Log = { error(details: object, message: string): void };
const warned = new WeakSet<Ledger>();
/** Send the alerts that are due. One that fails is due again later. */
export async function deliver(
  ledger: Ledger,
  mail: Mail | undefined,
  log: Log,
) {
  if (!mail) {
    if (warned.has(ledger)) return;
    const [waiting] = await ledger.tx(
      (sql) => sql`SELECT 1 FROM r2_alert WHERE status <> 'sent' LIMIT 1`,
    );
    if (!waiting) return;
    warned.add(ledger);
    log.error({}, "Usage alerts are waiting, but email is not configured");
    return;
  }
  for (;;) {
    const alert = await claim(ledger);
    if (!alert) return;
    const error = await send(alert, mail);
    if (error) {
      const { month, resource, level, attempts } = alert;
      log.error(
        { month, resource, level, attempts, error },
        "Unable to send a usage alert",
      );
    }
    await finish(ledger, alert, error);
  }
}
