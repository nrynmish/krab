// Downloading a project must never cost the page that asked for it.
import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { api } from "../apps/api/src/app";
import { createProject } from "../apps/api/src/documents";
import { login } from "../apps/api/src/identity";
import { digest } from "../apps/api/src/queue";
import { serve } from "../apps/api/src/static";
import { sqlite, store, type Store } from "../apps/api/src/storage";

const port = 3843;
const origin = "http://127.0.0.1:" + port;
const figure = Buffer.from("A figure");

let db: Store;
let stop: () => Promise<void>;
/** While set, saves or reads of files wait. */
let saves: Promise<void> | undefined, reads: Promise<void> | undefined;
let release = () => {};
const held = () => new Promise<void>((resolve) => (release = resolve));
const files = new Map<string, Buffer>();
test.beforeAll(async () => {
  const backend = sqlite();
  db = await store({
    ...backend,
    async save(data, generation) {
      await saves;
      return backend.save(data, generation);
    },
  });
  const objects = {
    async put(bytes: Buffer) {
      files.set(digest(bytes), bytes);
      return digest(bytes);
    },
    async get(key: string) {
      await reads;
      const bytes = files.get(key);
      if (bytes) return bytes;
      throw Object.assign(Error("Not found"), { status: 404 });
    },
  };
  const app = await api(db, objects, { origin });
  serve(app);
  await app.listen({ host: "127.0.0.1", port });
  stop = () => app.close();
});
test.beforeEach(() => void files.set(digest(figure), figure));
test.afterEach(() => {
  release();
  saves = reads = undefined;
});
test.afterAll(() => stop?.());

/** A project with one figure, of somebody who is signed in. */
async function setup(page: Page) {
  const name = "Paper " + crypto.randomUUID().slice(0, 8);
  const { id, key } = await db.write((s) => {
    const { id: person, key } = login(s, crypto.randomUUID(), "Ann Lee", true);
    const p = createProject(person, name, "blank");
    p.files.push(
      { id: crypto.randomUUID(), kind: "folder", path: "figures" },
      {
        id: crypto.randomUUID(),
        kind: "asset",
        path: "figures/a.png",
        object: digest(figure),
        sizeBytes: figure.length,
      },
    );
    s.projects.push(p);
    return { id: p.id, key };
  });
  await page.context().addCookies([{ name: "krab", value: key, url: origin }]);
  await page.goto(origin);
  let asked = 0;
  page.on("request", (r) => {
    if (r.url().includes("/api/export/")) asked++;
  });
  return { id, name, asked: () => asked };
}
const toast = (page: Page) => page.locator(".toast[data-open]");
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const missing =
  "figures/a.png is missing from file storage. Remove it or upload it again, then repeat the export.";
/** Starts an export, and returns what the browser has saved. */
async function download(page: Page, start: () => Promise<void>) {
  const [saved] = await Promise.all([page.waitForEvent("download"), start()]);
  expect(saved.suggestedFilename()).toBe("krab-project.json");
  return JSON.parse(readFileSync(await saved.path(), "utf8"));
}

test("a failed export leaves the editor and unsaved text alone", async ({
  page,
}) => {
  const { name, id, asked } = await setup(page);
  await button(page, "Open " + name).click();
  const sync = page.locator(".sync");
  await expect(sync).toHaveText("Saved");
  const address = page.url();
  saves = held();
  await page.locator(".cm-content").click();
  await page.keyboard.press("Control+Home");
  await page.keyboard.type("% not saved yet\n");
  await expect(sync).toHaveText("Saving");
  files.clear();
  await page.getByText("Export project").click();
  await expect(toast(page)).toHaveText(missing);
  await expect(toast(page)).toHaveAttribute("data-tone", "error");
  expect(page.url()).toBe(address);
  await expect(page.locator(".cm-line").first()).toHaveText("% not saved yet");
  await expect(sync).toHaveText("Saving");
  release();
  await expect(sync).toHaveText("Saved");
  await expect(page.locator(".cm-line").first()).toHaveText("% not saved yet");

  // An answer that never comes is explained too.
  await page.route("**/api/export/*", (route) => route.abort());
  await page.getByText("Export project").click();
  await expect(toast(page)).toContainText("Check your connection");
  await page.unroute("**/api/export/*");

  // It works again, once for any number of clicks.
  files.set(digest(figure), figure);
  reads = held();
  const before = asked();
  const project = await download(page, async () => {
    await page.getByText("Export project").click();
    // It says that it is disabled, so Playwright would wait.
    for (let n = 0; n < 2; n++)
      await button(page, "Exporting…").click({ force: true });
    release();
  });
  await expect(button(page, "Export project")).toBeVisible();
  expect(asked()).toBe(before + 1);
  const { files: now, revision } = db.read().projects.find((p) => p.id === id)!;
  expect(project).toEqual({
    name,
    revision,
    files: [
      { path: "main.tex", kind: "source", text: now[0].text },
      { path: "figures", kind: "folder" },
      {
        path: "figures/a.png",
        kind: "asset",
        data: figure.toString("base64"),
      },
    ],
  });
  expect(project.files[0].text).toMatch(/^% not saved yet\n/);
  expect(page.url()).toBe(address);
});

test("the dashboard exports from its menu with the keyboard", async ({
  page,
}) => {
  const { name } = await setup(page);
  const trigger = button(page, "Project menu");
  const choose = async () => {
    await trigger.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menuitem", { name: "Open" })).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("menuitem", { name: "Export" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menu")).toBeHidden();
    await expect(trigger).toBeFocused();
  };
  files.clear();
  await choose();
  await expect(toast(page)).toHaveText(missing);
  await expect(button(page, "Open " + name)).toBeVisible();
  files.set(digest(figure), figure);
  const project = await download(page, choose);
  expect(project.name).toBe(name);
  expect(project.files.at(-1).data).toBe(figure.toString("base64"));
  await expect(button(page, "Open " + name)).toBeVisible();
});
