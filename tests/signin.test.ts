// Runs the real sign-in routes against stand-ins for Google and GitHub.
import { spawnSync } from "node:child_process";
import { createSign, generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../apps/api/src/app";
import { change, createProject } from "../apps/api/src/documents";
import { logging, safeError } from "../apps/api/src/logging";
import { classify, signInSettings } from "../apps/api/src/signin";
import { sqlite, store } from "../apps/api/src/storage";

const origin = "https://krab.example";
const github = {
  AUTH_GITHUB_ID: "GITHUB_CLIENT",
  AUTH_GITHUB_SECRET: "GITHUB_PRIVATE",
};
const google = {
  AUTH_GOOGLE_ID: "GOOGLE_CLIENT",
  AUTH_GOOGLE_SECRET: "GOOGLE_PRIVATE",
};
const production = {
  NODE_ENV: "production",
  ORIGIN: origin,
  AUTH_SECRET: "s".repeat(40),
  FOUNDERS: "github:12345678,google:87654321",
};
const founders = (list: string) => signInSettings({ FOUNDERS: list }).founders;
function problem(env: Record<string, string | undefined>) {
  try {
    signInSettings(env);
  } catch (error) {
    return (error as Error).message;
  }
  throw Error("The settings were accepted");
}

describe("FOUNDERS", () => {
  const both = ["github:12345678", "google:87654321"];
  it.each([
    "github:12345678,google:87654321",
    "github:12345678, google:87654321",
    "  github:12345678 ,\tgoogle:87654321\n",
    ",github:12345678,, ,google:87654321,",
    "github:12345678,google:87654321, github:12345678",
  ])("reads %j as the same two founders", (list) => {
    expect(founders(list)).toEqual(both);
  });

  it("is optional outside production and required there", () => {
    expect(founders("")).toEqual([]);
    for (const FOUNDERS of [undefined, "", " , "])
      expect(problem({ ...production, ...github, FOUNDERS })).toContain(
        "FOUNDERS must name at least one account.",
      );
  });

  it.each([
    ["gitlab:SENSITIVE", "must start with github: or google:"],
    ["GitHub:12345", "must start with github: or google:"],
    ["SENSITIVE", "must start with github: or google:"],
    [":SENSITIVE", "must start with github: or google:"],
    ["github:", "has no account ID after github:"],
    ["google: ", "has no account ID after google:"],
    ["github:SENSITIVE", "needs the numeric GitHub account ID"],
    ["github: 12345", "needs the numeric GitHub account ID"],
    ["google:SENSITIVE@example.com", "needs the Google account ID"],
  ])("refuses %j without repeating it", (entry, reason) => {
    const message = problem({ FOUNDERS: "github:12345678, " + entry });
    expect(message).toContain("Entry 2 of FOUNDERS " + reason);
    expect(message).not.toMatch(/SENSITIVE|12345/);
  });
});

describe("provider settings", () => {
  it("accepts both providers, or one while the other is absent", () => {
    expect(
      signInSettings({ ...production, ...github, ...google }),
    ).toMatchObject({
      providers: ["github", "google"],
      unconfigured: [],
      unreachable: [],
    });
    expect(signInSettings({ ...production, ...github })).toMatchObject({
      providers: ["github"],
      unconfigured: ["google"],
      unreachable: ["google"],
    });
    expect(signInSettings({ ...production, ...google })).toMatchObject({
      providers: ["google"],
      unconfigured: ["github"],
      unreachable: ["github"],
    });
  });

  it("needs at least one provider in production", () => {
    expect(problem(production)).toContain("No sign-in provider is configured");
    expect(signInSettings({}).providers).toEqual([]);
  });

  const all: Record<string, string> = { ...github, ...google };
  it.each(Object.keys(all))("refuses to start without only %s", (name) => {
    for (const value of [undefined, "", "  "])
      for (const env of [{}, production]) {
        const message = problem({ ...env, ...all, [name]: value });
        expect(message).toContain(`sign-in is incomplete: ${name} is missing`);
        for (const secret of Object.values(all))
          expect(message).not.toContain(secret);
      }
  });

  it("reports every problem at once", () => {
    const message = problem({
      NODE_ENV: "production",
      ORIGIN: "http://krab.example",
      AUTH_SECRET: "SHORT_SECRET",
      AUTH_GOOGLE_ID: "GOOGLE_CLIENT",
      FOUNDERS: "github:",
    });
    for (const part of [
      "ORIGIN must",
      "AUTH_SECRET must",
      "AUTH_GOOGLE_SECRET is missing",
      "Entry 1 of FOUNDERS",
    ])
      expect(message).toContain(part);
    expect(message).not.toMatch(/SHORT_SECRET|GOOGLE_CLIENT|krab\.example/);
  });

  it("stops the real server before it opens any storage", () => {
    const { AUTH_GOOGLE_SECRET: _, ...partial } = google;
    const run = spawnSync(
      process.execPath,
      ["--import", "tsx", "apps/api/src/main.ts"],
      {
        // Nothing is inherited that could configure a provider or a database.
        env: {
          PATH: process.env.PATH,
          ...production,
          NODE_ENV: "production",
          ...github,
          ...partial,
        },
        encoding: "utf8",
        timeout: 20000,
      },
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("AUTH_GOOGLE_SECRET is missing");
    const output = run.stdout + run.stderr;
    for (const secret of [
      ...Object.values(github),
      google.AUTH_GOOGLE_ID,
      production.AUTH_SECRET,
      "12345678",
      "87654321",
    ])
      expect(output).not.toContain(secret);
  });
});

const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const encode = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");
function idToken(sub: string) {
  const iat = Math.floor(Date.now() / 1000);
  const claims = {
    iss: "https://accounts.google.com",
    aud: google.AUTH_GOOGLE_ID,
    sub,
    iat,
    exp: iat + 3600,
    name: "PERSON_NAME",
    email: "person@example.com",
  };
  const body = encode({ alg: "RS256", kid: "key" }) + "." + encode(claims);
  const signer = createSign("RSA-SHA256").update(body);
  return body + "." + signer.sign(keys.privateKey, "base64url");
}
const json = (body: unknown, status = 200) => Response.json(body, { status });

describe("sign-in", () => {
  let account = "";
  let token: ((url: string) => Response) | undefined;
  let stop: (() => Promise<unknown>) | undefined;
  beforeEach(() => {
    token = undefined;
    for (const [name, value] of Object.entries({ ...github, ...google }))
      vi.stubEnv(name, value);
    vi.stubGlobal("fetch", async (input: Request | URL | string) => {
      const url = input instanceof Request ? input.url : String(input);
      switch (url) {
        case "https://accounts.google.com/.well-known/openid-configuration":
          return json({
            issuer: "https://accounts.google.com",
            authorization_endpoint: "https://accounts.google.com/authorize",
            token_endpoint: "https://oauth2.googleapis.com/token",
            userinfo_endpoint: "https://openidconnect.googleapis.com/userinfo",
            jwks_uri: "https://www.googleapis.com/certs",
            code_challenge_methods_supported: ["S256"],
          });
        case "https://oauth2.googleapis.com/token":
        case "https://github.com/login/oauth/access_token":
          return (
            token?.(url) ??
            json({
              access_token: "ACCESS_TOKEN",
              token_type: "bearer",
              ...(url.includes("google") && { id_token: idToken(account) }),
            })
          );
        case "https://api.github.com/user":
          return json({
            id: Number(account),
            login: "person",
            name: "PERSON_NAME",
            email: "person@example.com",
          });
      }
      throw Error("Unexpected request to " + url);
    });
  });
  afterEach(async () => {
    await stop?.();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  async function setup(list = production.FOUNDERS) {
    const env = { ...production, ...github, ...google, FOUNDERS: list };
    const settings = signInSettings(env);
    const db = await store(sqlite());
    const lines: string[] = [];
    const objects = { put: async () => "", get: async () => Buffer.from("") };
    const app = await api(db, objects, {
      origin,
      providers: settings.providers,
      founders: settings.founders,
      secret: env.AUTH_SECRET,
      logger: logging("info", { write: (line) => lines.push(line) }),
    });
    stop = () => app.close();
    const browser = () => {
      const jar = new Map<string, string>();
      const go = async (
        method: "GET" | "POST",
        url: string,
        form?: Record<string, string>,
        payload?: object,
      ) => {
        const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
        const type = "application/x-www-form-urlencoded";
        const response = await app.inject({
          method,
          url: url.replace(origin, ""),
          headers: { origin, cookie, ...(form && { "content-type": type }) },
          payload: form ? new URLSearchParams(form).toString() : payload,
        });
        for (const { name, value, maxAge, expires } of response.cookies)
          if (!value || maxAge === 0 || (expires && +expires < Date.now()))
            jar.delete(name);
          else jar.set(name, encodeURIComponent(value));
        return response;
      };
      const start = async (provider: string, invite = "") => {
        await go("POST", "/api/begin", undefined, { invite });
        const { csrfToken } = (await go("GET", "/api/auth/csrf")).json();
        const callbackUrl = origin + "/api/finish";
        const url = "/api/auth/signin/" + provider;
        return go("POST", url, { csrfToken, callbackUrl });
      };
      const back = (provider: string, query = "code=AUTH_CODE") =>
        go("GET", `/api/auth/callback/${provider}?${query}`);
      return {
        go,
        jar,
        start,
        back,
        async signIn(provider: string, id: string, invite?: string) {
          account = id;
          expect((await start(provider, invite)).statusCode).toBe(302);
          const response = await back(provider);
          expect(response.headers.location).toBe(origin + "/api/finish");
          return go("GET", "/api/finish");
        },
      };
    };
    const reports = () =>
      lines
        .map((line) => JSON.parse(line))
        .filter((line) => line.category !== undefined);
    /** Nothing that identifies a person or grants access may be logged. */
    const safe = () => {
      // Timings are the only long runs of digits that belong here.
      const output = lines
        .join("")
        .replace(/"(time|responseTime)":[\d.]+/g, "");
      expect(output).not.toMatch(
        /GITHUB_CLIENT|GOOGLE_CLIENT|_PRIVATE|ACCESS_TOKEN|AUTH_CODE|PERSON|person|12345678|87654321|5555555|authjs\.(session|csrf|pkce|callback)|ssss/,
      );
    };
    return { app, db, browser, lines, reports, safe };
  }

  it.each([
    ["github", "12345678"],
    ["google", "87654321"],
  ])(
    "lets a %s founder in when FOUNDERS contains spaces",
    async (provider, id) => {
      const { browser, reports, safe } = await setup(
        " github:12345678 , google:87654321 ",
      );
      const { go, signIn } = browser();
      const response = await signIn(provider, id);
      expect(response.statusCode).toBe(302);
      expect(response.headers.location).toBe("/");
      expect((await go("GET", "/api/session")).json().me).toBeTruthy();
      expect(reports()).toEqual([]);
      safe();
    },
  );

  it.each(["github", "google"])(
    "refuses a %s account that is neither founder nor invited",
    async (provider) => {
      // The ID belongs to a founder, but at the other provider.
      const id = provider === "github" ? "87654321" : "12345678";
      const { browser, db, reports, safe } = await setup();
      const { go, jar, signIn } = browser();
      const response = await signIn(provider, id);
      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({ error: "An invitation is required" });
      expect(jar.has("krab")).toBe(false);
      expect((await go("GET", "/api/session")).json().me).toBeFalsy();
      expect(db.read().people).toEqual([]);
      expect(reports()).toMatchObject([
        {
          level: 40,
          category: "rejected",
          provider,
          code: "invitation_required",
        },
      ]);
      safe();
    },
  );

  it("keeps the two providers apart and invitations single use", async () => {
    const { browser, db, reports, safe } = await setup();
    await browser().signIn("github", "12345678");
    await browser().signIn("google", "87654321");
    expect(db.read().people.map((p) => p.subject)).toEqual([
      "github:12345678",
      "google:87654321",
    ]);
    const key = await db.write((s) => {
      const project = createProject(s.people[0].id, "Paper");
      s.projects.push(project);
      return change(s, s.people[0].id, project.id, {
        op: "invite",
        role: "Editor",
      }) as string;
    });
    // Signing in creates the account but does not join. The page asks first,
    // and reads the key from a fragment, which no server sees.
    const guest = browser();
    const entered = await guest.signIn("google", "55555555", key);
    expect(entered.statusCode).toBe(302);
    expect(entered.headers.location).toBe("/#invite=" + key);
    expect(guest.jar.has("invite")).toBe(false);
    const { projects, me } = (await guest.go("GET", "/api/session")).json();
    expect(me).toBeTruthy();
    expect(projects).toEqual([]);
    expect(db.read().projects[0].members).toHaveLength(1);
    expect(reports()).toEqual([]);

    // Someone with an account signs in with it all the same, and is told there.
    const known = await browser().signIn("github", "12345678", key);
    expect(known.headers.location).toBe("/#invite=" + key);
    expect(db.read().projects[0].invitations).toHaveLength(1);

    // It created one account, so it cannot create another.
    const late = await browser().signIn("google", "55555556", key);
    expect(late.statusCode).toBe(410);
    expect(reports()).toMatchObject([
      { category: "rejected", provider: "google", code: "invitation_invalid" },
    ]);
    expect(db.read().people).toHaveLength(3);
    const accept = () => guest.go("POST", "/api/accept", undefined, { key });
    for (let n = 0; n < 2; n++) expect((await accept()).statusCode).toBe(200);
    expect(db.read().projects[0].members).toHaveLength(2);
    safe();
  });

  it("sends nobody elsewhere because of a forged invitation cookie", async () => {
    const { browser } = await setup();
    const { go, jar, back, start } = browser();
    account = "12345678";
    await start("github");
    jar.set("invite", encodeURIComponent("x\r\nset-cookie: a=b"));
    await back("github");
    const response = await go("GET", "/api/finish");
    expect(response.headers.location).toBe("/");
    expect(jar.has("a")).toBe(false);
  });

  it.each(["github", "google"])(
    "reports a cancelled %s sign-in as cancelled",
    async (provider) => {
      const { browser, reports, safe } = await setup();
      const { back, jar, start } = browser();
      await start(provider);
      const response = await back(
        provider,
        "error=access_denied&error_description=PERSON",
      );
      expect(response.headers.location).toBe(
        origin + "/api/auth/signin?error=OAuthCallbackError",
      );
      expect(jar.has("krab")).toBe(false);
      const [report] = reports();
      expect(report).toMatchObject({
        level: 30,
        category: "cancelled",
        provider,
        code: "access_denied",
      });
      expect(report.err).toBeUndefined();
      safe();
    },
  );

  const refusal = (error: string, status: number) => () =>
    json({ error, error_description: "PERSON GITHUB_PRIVATE" }, status);
  it.each<[string, string, string, () => Response]>([
    [
      "google",
      "configuration",
      "invalid_client",
      refusal("invalid_client", 401),
    ],
    // GitHub answers with status 200 even when it refuses.
    [
      "github",
      "configuration",
      "incorrect_client_credentials",
      refusal("incorrect_client_credentials", 200),
    ],
    [
      "github",
      "configuration",
      "redirect_uri_mismatch",
      refusal("redirect_uri_mismatch", 200),
    ],
    ["google", "callback", "invalid_grant", refusal("invalid_grant", 400)],
    ["github", "provider", "unknown_error", refusal("PERSON", 400)],
    [
      "google",
      "provider",
      "http_503",
      () => new Response("PERSON", { status: 503 }),
    ],
    [
      "google",
      "configuration",
      "invalid_client",
      () =>
        new Response("", {
          status: 401,
          headers: { "www-authenticate": 'Bearer realm="PERSON"' },
        }),
    ],
    [
      "github",
      "provider",
      "unreachable",
      () => {
        const cause = Object.assign(Error("reset"), { code: "ECONNRESET" });
        throw new TypeError("fetch failed", { cause });
      },
    ],
    // JSON.parse would quote this text in its message.
    [
      "github",
      "callback",
      "CallbackRouteError",
      () =>
        new Response("ACCESS_TOKEN", {
          headers: { "content-type": "application/json" },
        }),
    ],
  ])(
    "sorts a failure at %s as %s: %s",
    async (provider, category, code, reply) => {
      const { browser, reports, safe } = await setup();
      const { back, go, jar, start } = browser();
      account = "12345678";
      await start(provider);
      token = reply;
      const response = await back(provider);
      // The browser learns nothing about the cause.
      expect(response.headers.location).toBe(
        origin + "/api/auth/error?error=Configuration",
      );
      expect(response.body).toBe("");
      expect(jar.has("krab")).toBe(false);
      expect((await go("GET", "/api/finish")).statusCode).toBe(401);
      expect(reports()).toMatchObject([
        { category, provider, code },
        { category: "callback", code: "no_session" },
      ]);
      safe();
    },
  );

  it("reports a callback that this browser did not start", async () => {
    const { browser, reports, safe } = await setup();
    await browser().back("google");
    const { back, start } = browser();
    await start("google");
    await start("github");
    await back("google");
    expect(reports()).toMatchObject([
      { level: 40, category: "callback", code: "InvalidCheck" },
      { level: 40, category: "callback", code: "InvalidCheck" },
    ]);
    safe();
  });

  it("does not repeat an error code that it does not know", async () => {
    const { browser, reports, safe } = await setup();
    for (const code of ["PERSON", "constructor", "__proto__"]) {
      const { back, start } = browser();
      await start("google");
      await back("google", "error=" + code);
    }
    expect(reports()).toHaveLength(3);
    for (const report of reports())
      expect(report).toMatchObject({
        category: "provider",
        code: "unknown_error",
      });
    safe();
  });
});

it("sorts what it cannot recognise as unexpected", () => {
  for (const error of [Error("PERSON"), { type: "constructor" }])
    expect(classify(error)).toEqual({ category: "unexpected" });
});

it("never logs the text that JSON.parse quotes", () => {
  let error: unknown;
  try {
    JSON.parse("ACCESS_TOKEN");
  } catch (e) {
    error = e;
  }
  expect(String(error)).toContain("ACCESS_TOKEN");
  expect(JSON.stringify(safeError(error))).not.toContain("ACCESS_TOKEN");
});
