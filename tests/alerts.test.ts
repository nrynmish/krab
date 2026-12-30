// Usage alerts on real PostgreSQL, sent to a mail service that remembers
// idempotency keys as Resend does.
import { describe, expect, it } from "vitest";
import { deliver, message } from "../apps/api/src/alerts";
import { charge, correct, metered } from "../apps/api/src/quota";
import { client } from "../apps/api/src/r2";
import { gate, server } from "./coordinator";
import { books, DAY, MINUTE, small } from "./ledgers";

type Email = { from: string; to: string; subject: string; text: string };
type Answer = { status: number; name?: string } | { lost: "before" | "after" };
function mailbox() {
  const secrets = { key: "re_secret_key", to: "founder@example.org" };
  const sent: Email[] = [];
  const requests: { key: string; body: string }[] = [];
  const known = new Map<string, string>();
  const answers: Answer[] = [];
  const json = (status: number, body: object) =>
    Response.json(body, { status });
  let wait = async () => {};
  const send = async (url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    expect(String(url)).toBe("https://api.resend.com/emails");
    expect(init?.method).toBe("POST");
    expect(headers.get("authorization")).toBe("Bearer " + secrets.key);
    const key = headers.get("idempotency-key")!,
      body = String(init?.body);
    expect(key.length).toBeLessThanOrEqual(256);
    requests.push({ key, body });
    await wait();
    const answer = answers.shift();
    if (answer && "lost" in answer && answer.lost === "before")
      throw TypeError("fetch failed");
    if (answer && "status" in answer)
      return json(answer.status, {
        name: answer.name,
        message: `Could not send to ${secrets.to} with ${secrets.key}`,
      });
    if (known.has(key) && known.get(key) !== body)
      return json(409, { name: "invalid_idempotent_request" });
    if (!known.has(key)) sent.push(JSON.parse(body));
    known.set(key, body);
    if (answer) throw TypeError("fetch failed");
    return json(200, { id: "1" });
  };
  return {
    ...secrets,
    from: "KRAB <alerts@example.org>",
    fetch: send as typeof fetch,
    sent,
    requests,
    answers,
    hold: (until: () => Promise<void>) => void (wait = until),
  };
}
async function setup(options: Parameters<typeof books>[0] = {}) {
  const book = await books({ limits: small, ...options });
  const mail = mailbox();
  const logged: string[] = [];
  const log = {
    error: (details: object, text: string) =>
      void logged.push(JSON.stringify(details) + " " + text),
  };
  const alerts = () =>
    book.sql`SELECT * FROM r2_alert ORDER BY month, resource, level DESC`;
  const ledger = book.open();
  const read = async (count: number) => {
    for (let n = 0; n < count; n++) await charge(ledger, "get", "ann");
  };
  return { ...book, mail, logged, log, alerts, ledger, read };
}

describe.skipIf(!server)("Alerts", () => {
  it("are sent once for each threshold and month, whatever restarts", async () => {
    const { open, mail, log, read, logged, alerts, clock } = await setup();
    await read(14);
    await deliver(open(), mail, log);
    expect(mail.requests).toHaveLength(0);
    await read(1);
    for (let n = 0; n < 3; n++) await deliver(open(), mail, log);
    await read(4);
    await deliver(open(), mail, log);
    expect(mail.sent.map((m) => m.subject)).toEqual([
      "KRAB: R2 Class B operations (reads) near the limit (2026-12)",
    ]);
    await read(1);
    await expect(read(1)).rejects.toMatchObject({ statusCode: 507 });
    for (let n = 0; n < 3; n++) await deliver(open(), mail, log);
    expect(mail.sent).toHaveLength(2);
    expect(mail.sent[1]).toMatchObject({
      from: mail.from,
      to: mail.to,
      subject: expect.stringContaining("blocked"),
    });
    expect(await alerts()).toMatchObject([
      { level: "warning", status: "sent", attempts: 1, used: 15 },
      { level: "hard", status: "sent", attempts: 1, used: 20 },
    ]);
    clock.now = new Date("2027-01-02T00:00:00Z");
    await read(15);
    await deliver(open(), mail, log);
    expect(mail.sent).toHaveLength(3);
    expect(mail.sent[2].subject).toContain("(2027-01)");
    expect(logged).toEqual([]);
  });
  it("are sent once by two coordinators at the same time", async () => {
    const { open, mail, log, ledger, alerts } = await setup();
    await correct(ledger, { classA: 20, classB: 20 }, "founder");
    const slow = gate();
    mail.hold(slow.pass);
    const both = [deliver(open(), mail, log), deliver(open(), mail, log)];
    await expect.poll(() => mail.requests.length).toBe(2);
    // A third has the other two to itself, and nobody touches the first two.
    const third = deliver(open(), mail, log);
    await expect.poll(() => mail.requests.length).toBe(3);
    slow.open();
    await Promise.all([...both, third]);
    // Not even repeated requests, which the service would recognise.
    expect(mail.requests).toHaveLength(4);
    expect(new Set(mail.requests.map((r) => r.key)).size).toBe(4);
    expect(mail.sent).toHaveLength(4);
    expect((await alerts()).map((a) => a.status)).toEqual(
      Array(4).fill("sent"),
    );
  });
  it.each<[string, Answer, string]>([
    [
      "429",
      { status: 429, name: "rate_limit_exceeded" },
      "HTTP 429 rate_limit_exceeded",
    ],
    [
      "409",
      { status: 409, name: "concurrent_idempotent_requests" },
      "HTTP 409 concurrent_idempotent_requests",
    ],
    ["500", { status: 500 }, "HTTP 500"],
    ["a strange name", { status: 422, name: "to: a@b.c" }, "HTTP 422"],
    ["a lost request", { lost: "before" }, "network"],
    ["a lost answer", { lost: "after" }, "network"],
  ])("are sent once in spite of %s", async (_, answer, error) => {
    const { open, mail, log, read, alerts, pass, logged } = await setup();
    await read(15);
    mail.answers.push(answer);
    await deliver(open(), mail, log);
    expect(await alerts()).toMatchObject([{ status: "pending", error }]);
    // Not before it is due.
    pass(MINUTE - 1);
    await deliver(open(), mail, log);
    expect(mail.requests).toHaveLength(1);
    pass(1);
    await deliver(open(), mail, log);
    expect(mail.requests).toHaveLength(2);
    expect(mail.requests[1]).toEqual(mail.requests[0]);
    expect(mail.sent).toHaveLength(1);
    expect(await alerts()).toMatchObject([
      { status: "sent", error: null, attempts: 2 },
    ]);
    expect(logged).toHaveLength(1);
    const stored = JSON.stringify(await alerts());
    for (const secret of [mail.key, mail.to, mail.from, "a@b.c"]) {
      expect(logged[0]).not.toContain(secret);
      expect(stored).not.toContain(secret);
    }
  });
  it("are not sent again after a crash between sending and recording", async () => {
    const { open, link, mail, log, read, alerts, pass } = await setup();
    await read(15);
    const line = await link();
    const dying = {
      ...mail,
      fetch: (async (...request: Parameters<typeof fetch>) => {
        const response = await mail.fetch(...request);
        line.cut();
        return response;
      }) as typeof fetch,
    };
    await expect(
      deliver(open(line.url, 500), dying, log),
    ).rejects.toMatchObject({ statusCode: 503 });
    expect(mail.sent).toHaveLength(1);
    expect(await alerts()).toMatchObject([{ status: "pending", attempts: 1 }]);
    pass(MINUTE);
    await deliver(open(), mail, log);
    expect(mail.requests).toHaveLength(2);
    expect(mail.sent).toHaveLength(1);
    expect(await alerts()).toMatchObject([{ status: "sent" }]);
  });
  it("arrive after settings are corrected, though the service knew the old key", async () => {
    const { ledger, mail, log, read, pass } = await setup();
    await read(15);
    mail.answers.push({ status: 403, name: "validation_error" });
    await deliver(ledger, { ...mail, from: "wrong@example.org" }, log);
    pass(MINUTE);
    await deliver(ledger, mail, log);
    expect(mail.requests[1].key).not.toBe(mail.requests[0].key);
    expect(mail.sent).toMatchObject([{ from: mail.from }]);
  });
  it("are tried less and less often, but as long as the month lasts", async () => {
    const { ledger, mail, log, read, alerts, pass, clock } = await setup({
      at: "2026-12-01T00:00:00Z",
    });
    await read(15);
    mail.answers.push(...Array(1000).fill({ status: 500 }));
    const gaps: number[] = [];
    let last = clock.now.getTime(),
      minutes = 0;
    while (gaps.length < 14) {
      await deliver(ledger, mail, log);
      if (mail.requests.length > gaps.length) {
        gaps.push((clock.now.getTime() - last) / MINUTE);
        last = clock.now.getTime();
        const [{ status, attempts }] = await alerts();
        expect(status).toBe(attempts < 10 ? "pending" : "failed");
      }
      // Nothing is due between the steps of a minute.
      const [{ next_attempt }] = await alerts();
      pass(next_attempt - clock.now.getTime() - 1);
      await deliver(ledger, mail, log);
      expect(mail.requests).toHaveLength(gaps.length);
      pass(1);
      expect(minutes++).toBeLessThan(20);
    }
    expect(gaps).toEqual([
      0, 1, 2, 4, 8, 16, 32, 64, 128, 256, 360, 360, 360, 360,
    ]);
    clock.now = new Date("2026-12-31T23:00:00Z");
    mail.answers.length = 0;
    await deliver(ledger, mail, log);
    expect(mail.sent).toHaveLength(1);
  });
  it("from the end of a month are still sent, but not old ones", async () => {
    const { ledger, mail, log, read, clock } = await setup({
      at: "2026-11-10T00:00:00Z",
    });
    await read(15);
    clock.now = new Date("2026-12-31T23:59:59Z");
    await read(15);
    clock.now = new Date("2027-01-01T00:00:01Z");
    await deliver(ledger, mail, log);
    expect(mail.sent.map((m) => m.subject.slice(-9))).toEqual(["(2026-12)"]);
  });
  it("wait without email settings, and say so once", async () => {
    const { ledger, mail, log, read, logged, alerts, pass } = await setup();
    await deliver(ledger, undefined, log);
    expect(logged).toEqual([]);
    await read(15);
    await deliver(ledger, undefined, log);
    pass(DAY);
    await deliver(ledger, undefined, log);
    expect(logged).toHaveLength(1);
    expect(await alerts()).toMatchObject([{ status: "pending", attempts: 0 }]);
    await deliver(ledger, mail, log);
    expect(mail.sent).toHaveLength(1);
  });
  it("do not hold up or change decisions about usage", async () => {
    const { open, mail, log, read, ledger, month } = await setup();
    await read(15);
    const slow = gate();
    mail.hold(slow.pass);
    mail.answers.push({ status: 500 });
    const sending = deliver(open(), mail, log);
    await slow.arrived;
    await read(5);
    await expect(read(1)).rejects.toMatchObject({ resource: "classB" });
    slow.open();
    await sending;
    await expect(charge(ledger, "get", "ann")).rejects.toMatchObject({
      resource: "classB",
    });
    expect(await month()).toMatchObject({ class_b: 20 });
  });
  it("do not change a refusal if they cannot be stored", async () => {
    const { ledger, sql, read, month } = await setup();
    await read(20);
    await sql`DROP TABLE r2_alert`;
    await sql`CREATE TABLE r2_alert (month date, resource text, level text)`;
    const files = metered(
      client({
        host: "unused.invalid",
        bucket: "b",
        accessKeyId: "a",
        secretAccessKey: "s",
        fetch: () => {
          throw Error("Nothing may be sent");
        },
      }),
      ledger,
      { error() {} },
    );
    // Counting fails with the alert, so this is refused too.
    await expect(files.get("key", "ann")).rejects.toMatchObject({
      statusCode: 503,
    });
    // This finds the limit first and cannot raise the alert.
    await expect(files.check("get")).rejects.toMatchObject({
      resource: "classB",
    });
    expect(await month()).toMatchObject({ class_b: 20 });
  });
});

it("An alert says what happened, and is the same each time", () => {
  const alert = {
    month: "2026-12-01",
    resource: "storage",
    level: "hard",
    used: 7_990_000_000,
    threshold: 8_000_000_000,
  } as const;
  const { subject, text } = message(alert);
  expect(subject).toBe("KRAB: R2 storage blocked at the limit (2026-12)");
  expect(text).toContain("7.990 GB");
  expect(text).toContain("8.000 GB");
  expect(text).toContain("Uploads of files and new PDFs are refused");
  expect(message({ ...alert })).toEqual({ subject, text });
  expect(message({ ...alert, level: "warning" }).text).toContain(
    "Nothing is blocked yet",
  );
  expect(message({ ...alert, resource: "classB", used: 8e6 }).text).toContain(
    "8,000,000",
  );
});
