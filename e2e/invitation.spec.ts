// Joining needs a decision, and members can leave, in a real browser.
import { expect, test, type Page } from "@playwright/test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { api } from "../apps/api/src/app";
import {
  change,
  createProject,
  type Workspace,
} from "../apps/api/src/documents";
import { login } from "../apps/api/src/identity";
import { logging } from "../apps/api/src/logging";
import { serve } from "../apps/api/src/static";
import { local, sqlite, store, type Store } from "../apps/api/src/storage";

const port = 3842;
const origin = "http://127.0.0.1:" + port;

// The browser never reaches a provider.
test.use({
  launchOptions: {
    args: [
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost",
    ],
  },
});

let db: Store;
let log = "";
let stop: () => Promise<void>;
/** While set, saves wait for it. */
let hold: Promise<void> | undefined;
test.beforeAll(async () => {
  const credentials = {
    AUTH_GITHUB_ID: "client",
    AUTH_GITHUB_SECRET: "secret",
  };
  const environment = { ...process.env };
  Object.assign(process.env, credentials);
  const network = globalThis.fetch;
  // Stands in for GitHub where the server asks it.
  globalThis.fetch = async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === "https://github.com/login/oauth/access_token")
      return Response.json({ access_token: "token", token_type: "bearer" });
    if (url === "https://api.github.com/user")
      return Response.json({ id: 77, login: "zoe", name: "Zoe", email: "z@z" });
    throw Error("Unexpected server request to " + url);
  };
  const dir = mkdtempSync(tmpdir() + "/krab-invitation-");
  const backend = sqlite();
  db = await store({
    ...backend,
    async save(data, generation) {
      await hold;
      return backend.save(data, generation);
    },
  });
  const app = await api(db, local(dir), {
    origin,
    providers: ["github"],
    secret: "s".repeat(40),
    logger: logging("info", { write: (line) => void (log += line) }),
  });
  serve(app);
  await app.listen({ host: "127.0.0.1", port });
  stop = async () => {
    await app.close();
    globalThis.fetch = network;
    for (const key of Object.keys(credentials))
      if (environment[key] === undefined) delete process.env[key];
      else process.env[key] = environment[key];
    rmSync(dir, { recursive: true, force: true });
  };
});
test.afterEach(() => (hold = undefined));
test.afterAll(() => stop?.());

/** A project of Ann, a link to it, and a guest who is signed in. */
async function invite(
  page: Page,
  role: "Editor" | "Viewer" = "Editor",
  name = "Paper " + crypto.randomUUID().slice(0, 8),
) {
  const { key, id, session } = await db.write((s) => {
    const ann = login(s, "ann", "Ann Lee", true);
    // A new guest for each test, so that their dashboard starts empty.
    const guest = login(s, crypto.randomUUID(), "Ben Ray", true);
    const p = createProject(ann.id, name, "blank");
    s.projects.push(p);
    const key = change(s, ann.id, p.id, { op: "invite", role }) as string;
    return { key, id: p.id, session: guest.key };
  });
  const enter = (page: Page) =>
    page.context().addCookies([{ name: "krab", value: session, url: origin }]);
  await enter(page);
  const project = () =>
    db.read().projects.find((p: Workspace["projects"][number]) => p.id === id)!;
  return {
    ...{ id, name, enter, key },
    link: origin + "/#invite=" + key,
    members: () => project().members.length,
    text: () => project().files[0].text,
    question: page.getByRole("heading", { name: `Join “${name}”?` }),
  };
}
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const dashboard = (page: Page) =>
  page.getByRole("heading", { name: "All projects" });
const saved = (page: Page) => expect(page.locator(".sync")).toHaveText("Saved");
/** Open the link in the tab, even if only its fragment changes. */
async function visit(page: Page, link: string) {
  await page.goto("about:blank");
  await page.goto(link);
}
async function leave(page: Page) {
  await button(page, "Share").click();
  await button(page, "Leave project").click();
  const dialog = page.getByRole("dialog", { name: "Leave this project?" });
  await expect(dialog).toBeVisible();
  return dialog;
}

test("opening a link asks first, and declining changes nothing", async ({
  page,
}) => {
  const { id, link, members, question, name } = await invite(page);
  await visit(page, link);
  await expect(question).toBeVisible();
  const main = page.getByRole("main");
  await expect(main).toContainText("Ann Lee invites you as an Editor");
  await expect(main.getByRole("note")).toContainText(
    "Computers that you connect to KRAB, now or later, will build this project’s documents. Its sources are sent to them and the builds run on them.",
  );
  await page.reload();
  await expect(question).toBeVisible();
  expect(members()).toBe(1);

  await button(page, "Decline").click();
  await expect(dashboard(page)).toBeVisible();
  expect(page.url()).toBe(origin + "/");
  await expect(page.getByText(name)).toHaveCount(0);
  await page.reload();
  await expect(dashboard(page)).toBeVisible();
  expect(members()).toBe(1);

  // It is still good, also in a tab that shows the dashboard already.
  await page.evaluate((link) => location.assign(link), link);
  await expect(question).toBeVisible();
  await button(page, "Join project").click();
  await saved(page);
  expect(page.url()).toBe(origin + "/?project=" + id);
  expect(members()).toBe(2);

  // There is nothing left to decide.
  await visit(page, link);
  await saved(page);
  expect(page.url()).toBe(origin + "/?project=" + id);
  await expect(question).toHaveCount(0);
});

test("a viewer is told when their computers would build the project", async ({
  page,
}) => {
  const { link, question } = await invite(page, "Viewer");
  await visit(page, link);
  await expect(question).toBeVisible();
  const main = page.getByRole("main");
  await expect(main).toContainText("Ann Lee invites you as a Viewer");
  await expect(main.getByRole("note")).toContainText(
    "Computers that you connect to KRAB will not build this project while you are a Viewer. If the owner makes you an Editor, they will",
  );
});

test("the question can be answered with the keyboard, but not by accident", async ({
  page,
}) => {
  const { link, members, question } = await invite(page);
  await visit(page, link);
  await expect(question).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Space");
  await page.keyboard.press("Escape");
  await expect(question).toBeVisible();
  expect(members()).toBe(1);
  await page.keyboard.press("Tab");
  await expect(button(page, "Join project")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(button(page, "Decline")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dashboard(page)).toBeVisible();
  expect(members()).toBe(1);

  await visit(page, link);
  await expect(question).toBeFocused();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await saved(page);
  expect(members()).toBe(2);
});

test("the question and leaving fit a phone", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  const { link, members, question } = await invite(
    page,
    "Editor",
    "W".repeat(90),
  );
  const fits = () =>
    page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    );
  await visit(page, link);
  await expect(question).toBeVisible();
  expect(await fits()).toBe(true);
  for (const name of ["Decline", "Join project"]) {
    await button(page, name).scrollIntoViewIfNeeded();
    const box = (await button(page, name).boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(360);
    expect(box.height).toBeGreaterThanOrEqual(32);
  }
  await button(page, "Join project").click();
  await saved(page);
  const dialog = await leave(page);
  const box = (await dialog.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(360);
  // Nothing may be cut off inside the dialog either.
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
  await button(page, "Leave").click();
  await expect(dashboard(page)).toBeVisible();
  expect(members()).toBe(1);
});

test("leaving needs a confirmation and the link does not lead back", async ({
  page,
}) => {
  const { id, link, members, name } = await invite(page);
  await visit(page, link);
  await button(page, "Join project").click();
  await saved(page);
  await (await leave(page)).getByRole("button", { name: "Cancel" }).click();
  await saved(page);
  expect(members()).toBe(2);

  await (
    await leave(page)
  )
    .getByRole("button", { name: "Leave", exact: true })
    .click();
  await expect(dashboard(page)).toBeVisible();
  expect(page.url()).toBe(origin + "/");
  await expect(page.getByText(name)).toHaveCount(0);
  expect(members()).toBe(1);

  await visit(page, link);
  await expect(page.getByText("Invitation expired or revoked")).toBeVisible();
  await expect(dashboard(page)).toBeVisible();
  expect(page.url()).toBe(origin + "/");
  await page.goto(origin + "/?project=" + id);
  await expect(page.getByText("Project unavailable")).toBeVisible();
  expect(members()).toBe(1);
});

test("the owner has no way to leave", async ({ page }) => {
  const { id } = await invite(page);
  const { key } = await db.write((s) => login(s, "ann", "Ann Lee", true));
  await page.context().addCookies([{ name: "krab", value: key, url: origin }]);
  await page.goto(origin + "/?project=" + id);
  await button(page, "Share").click();
  await expect(button(page, "Create link")).toBeVisible();
  await expect(button(page, "Leave project")).toHaveCount(0);
});

test("unsaved text keeps the person in the project until it is saved", async ({
  page,
}) => {
  const { link, members, text } = await invite(page);
  await visit(page, link);
  await button(page, "Join project").click();
  await saved(page);
  let release = () => {};
  hold = new Promise((resolve) => (release = resolve));
  await page.locator(".cm-content").click();
  await page.keyboard.type("% not saved yet");
  await expect(page.locator(".sync")).toHaveText("Saving");
  await button(page, "Share").click();
  await button(page, "Leave project").click();
  await expect(page.getByText("Unsaved edits.")).toBeVisible();
  await expect(
    page.getByRole("dialog", { name: "Leave this project?" }),
  ).toHaveCount(0);
  expect(members()).toBe(2);
  hold = undefined;
  release();
  await saved(page);
  expect(text()).toContain("% not saved yet");
  await button(page, "Leave project").click();
  await button(page, "Leave").click();
  await expect(dashboard(page)).toBeVisible();
  expect(members()).toBe(1);
});

test("text in another window survives leaving", async ({ page, browser }) => {
  const { id, link, enter } = await invite(page);
  await visit(page, link);
  await button(page, "Join project").click();
  await saved(page);
  const other = await browser.newPage();
  await enter(other);
  // The edits of this window never arrive.
  await other.routeWebSocket(/\/api\/live/, (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      if (!String(message).includes('"edit"')) server.send(message);
    });
  });
  await other.goto(origin + "/?project=" + id);
  await saved(other);
  await other.locator(".cm-content").click();
  await other.keyboard.type("% only in this window");
  await (
    await leave(page)
  )
    .getByRole("button", { name: "Leave", exact: true })
    .click();
  await expect(dashboard(page)).toBeVisible();
  await expect(other.getByLabel("Unsaved draft")).toHaveValue(
    /% only in this window/,
  );
  await other.close();
});

test("signing in with a link leads to the question, not into the project", async ({
  page,
}) => {
  const { id, key, link, members, question } = await invite(page);
  await page.context().clearCookies();
  await visit(page, link);
  await expect(
    page.getByRole("heading", { name: "Join a project" }),
  ).toBeVisible();
  const submitted = page.waitForResponse((r) =>
    r.url().endsWith("/api/auth/signin/github"),
  );
  await button(page, "Continue with GitHub").click();
  expect((await submitted).status()).toBe(302);
  // GitHub cannot be reached. It would send the browser back here.
  await expect.poll(() => page.url()).toMatch(/^chrome-error:/);
  await page.goto(origin + "/api/auth/callback/github?code=code");
  await expect(question).toBeVisible();
  expect(page.url()).toBe(link);
  expect(members()).toBe(1);
  await button(page, "Join project").click();
  await saved(page);
  expect(page.url()).toBe(origin + "/?project=" + id);
  expect(members()).toBe(2);
  expect(log).toContain("/api/finish");
  expect(log).not.toContain(key);
});

test("the demo signs in by itself and opens a project it is in", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator(".open-project").first()).toBeVisible();
  const headers = { origin: new URL(page.url()).origin };
  const post = async (url: string, data: object) =>
    (await page.request.post(url, { headers, data })).json();
  const { id } = await post("/api/projects", {
    name: "Invited",
    template: "blank",
  });
  const { key } = await post("/api/projects/" + id, {
    op: "invite",
    role: "Viewer",
  });
  // Signs in again without a session.
  await page.context().clearCookies();
  await page.goto("about:blank");
  await page.goto("/#invite=" + key);
  await saved(page);
  expect(new URL(page.url()).search).toBe("?project=" + id);
  await page.goto("about:blank");
  await page.goto("/#invite=" + "x".repeat(43));
  await expect(page.getByText("Invitation expired or revoked")).toBeVisible();
  await expect(page.locator(".open-project").first()).toBeVisible();
});
