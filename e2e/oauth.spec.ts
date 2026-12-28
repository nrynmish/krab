import { expect, test } from "@playwright/test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { api } from "../apps/api/src/app";
import { serve } from "../apps/api/src/static";
import { local, sqlite, store } from "../apps/api/src/storage";

const port = 3841;
const origin = "http://127.0.0.1:" + port;
const authorize = {
  GitHub: "https://github.com/login/oauth/authorize",
  Google: "https://accounts.google.com/o/oauth2/v2/auth",
};
const credentials = {
  AUTH_GITHUB_ID: "github-test-client",
  AUTH_GITHUB_SECRET: "unused",
  AUTH_GOOGLE_ID: "google-test-client",
  AUTH_GOOGLE_SECRET: "unused",
};

// Only 127.0.0.1 and localhost resolve, so the browser never reaches a provider.
test.use({
  launchOptions: {
    args: [
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost",
    ],
  },
});

let stop: () => Promise<void>;
test.beforeAll(async () => {
  const environment = { ...process.env };
  Object.assign(process.env, credentials);
  const dir = mkdtempSync(tmpdir() + "/krab-oauth-");
  const network = globalThis.fetch;
  // Google's endpoint comes from OIDC discovery. Serve it without the network.
  globalThis.fetch = async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== "https://accounts.google.com/.well-known/openid-configuration")
      throw Error("Unexpected server request to " + url);
    return Response.json({
      issuer: "https://accounts.google.com",
      authorization_endpoint: authorize.Google,
      code_challenge_methods_supported: ["S256"],
    });
  };
  const app = await api(await store(sqlite()), local(dir), {
    origin,
    providers: ["github", "google"],
    secret: "s".repeat(40),
  });
  serve(app);
  await app.listen({ host: "127.0.0.1", port });
  stop = async () => {
    await app.close();
    globalThis.fetch = network;
    for (const key of Object.keys(credentials)) {
      if (environment[key] === undefined) delete process.env[key];
      else process.env[key] = environment[key];
    }
    rmSync(dir, { recursive: true, force: true });
  };
});
test.afterAll(() => stop?.());

for (const name of ["GitHub", "Google"] as const)
  test(`${name} sign-in leaves the browser with a valid authorization request`, async ({
    page,
  }) => {
    const id = name.toLowerCase();
    await page.goto(origin);
    const submitted = page.waitForResponse((r) =>
      r.url().endsWith("/api/auth/signin/" + id),
    );
    await page.getByRole("button", { name: "Continue with " + name }).click();
    const response = await submitted;
    expect((await response.request().allHeaders()).origin).toBe(origin);
    expect(response.status()).toBe(302);
    const target = new URL((await response.allHeaders()).location);
    expect(target.origin + target.pathname).toBe(authorize[name]);
    expect(Object.fromEntries(target.searchParams)).toMatchObject({
      client_id: id + "-test-client",
      redirect_uri: origin + "/api/auth/callback/" + id,
      response_type: "code",
      code_challenge_method: "S256",
      code_challenge: expect.stringMatching(/^[\w-]{43}$/),
    });
  });

test("a form on another origin cannot start sign-in", async ({ page }) => {
  // Same server through a different host name, so the origins differ.
  await page.goto(origin.replace("127.0.0.1", "localhost"));
  const submitted = page.waitForResponse((r) =>
    r.url().endsWith("/api/auth/signin/github"),
  );
  await page.evaluate((action) => {
    const form = document.createElement("form");
    Object.assign(form, { action, method: "post" });
    document.body.append(form);
    form.submit();
  }, origin + "/api/auth/signin/github");
  const response = await submitted;
  expect((await response.request().allHeaders()).origin).not.toBe(origin);
  expect(response.status()).toBe(403);
});
