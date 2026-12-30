import { expect, test, type Page } from "@playwright/test";

const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const dialog = (page: Page) => page.locator(".dialog");
const compile = (page: Page) => page.locator(".compile button");
const preview = (page: Page) => page.locator(".preview .bar");

// Each test has its own project, so builds never come from another test.
async function project(page: Page) {
  await page.goto("/");
  await button(page, "New project").click();
  await page.getByRole("textbox", { name: "New project" }).fill("Builds");
  await button(page, "Create project").click();
  await expect(page.locator(".sync")).toHaveText("Saved");
  const url =
    "/api/projects/" + new URL(page.url()).searchParams.get("project");
  let requests = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && r.postData()?.includes('"compile"'))
      requests++;
  });
  return {
    /** Requests sent by this page and builds stored by the server. */
    async counts() {
      const { builds } = await (await page.request.get(url)).json();
      return [requests, builds.length];
    },
  };
}

// Pair through the interface, then act as the desktop app.
async function pair(page: Page) {
  await button(page, "Pair computer").click();
  const code = dialog(page).locator("input[readonly]");
  await expect(code).toHaveValue(/#[\w-]{43}$/);
  const authorization = "Bearer " + (await code.inputValue()).split("#")[1];
  const send = (data: object) =>
    page.request.post("/api/worker", { headers: { authorization }, data });
  return {
    send,
    poll: async () =>
      (
        await send({
          op: "poll",
          freeMiB: 4096,
          versions: { pdflatex: "pdfTeX test" },
        })
      ).json(),
  };
}

test("only Compile creates a build", async ({ page }) => {
  const { counts } = await project(page);
  await page.locator(".cm-content").click();
  await page.keyboard.press("Control+Home");
  await page.keyboard.insertText("% autosaved");
  await expect(page.locator(".sync")).toHaveText("Saved");
  await button(page, "Build history").click();
  await expect(dialog(page)).toContainText("No builds yet");
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);

  await button(page, "Manage workers").click();
  const worker = await pair(page);
  // Activate, poll, pause and resume.
  expect(await worker.poll()).toEqual({ job: null });
  await expect(dialog(page)).toContainText("Available");
  await worker.send({ op: "pause" });
  expect(await worker.poll()).toEqual({ job: null });
  await button(page, "Revoke").click();
  await expect(dialog(page)).toContainText("No computers paired");
  // The revoked code is no longer offered for copying.
  await expect(dialog(page).locator("input[readonly]")).toHaveCount(0);
  expect((await worker.send({ op: "pause" })).status()).toBe(410);
  // A replacement works without leaving the dialog.
  expect(await (await pair(page)).poll()).toEqual({ job: null });
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await page.reload();
  await expect(page.locator(".sync")).toHaveText("Saved");
  expect(await counts()).toEqual([0, 0]);
});

test("one click creates one build and shows it through to the PDF", async ({
  page,
}) => {
  const { counts } = await project(page);
  const footer = page.locator(".workspace footer");
  await compile(page).click();
  // The editor stays in view. Progress appears beside it.
  await expect(page.locator(".toast")).toContainText("Build queued");
  await expect(dialog(page)).toHaveCount(0);
  await expect(footer).toContainText("Queued");
  // Marked as disabled for assistive technology, but it still explains itself.
  await compile(page).click({ force: true });
  await expect(page.locator(".toast")).toContainText("already queued");
  expect(await counts()).toEqual([1, 1]);

  await button(page, "Manage workers").click();
  await expect(dialog(page)).toContainText("1 build is already queued");
  const worker = await pair(page);
  await page.keyboard.press("Escape");
  const { job } = await worker.poll();
  await expect(footer).toContainText("Building");
  await button(page, "Build history").click();
  const active = page.getByRole("region", { name: "Active builds" }),
    finished = page.getByRole("region", { name: "Finished builds" });
  await expect(active).toContainText("Building · r");
  await expect(active).not.toContainText("took");
  await expect(finished).toHaveCount(0);
  await worker.send({
    op: "finish",
    id: job.id,
    lease: job.lease,
    log: "Output written",
    pdf: Buffer.from("%PDF-1.4 test").toString("base64"),
  });
  await expect(finished).toContainText("Completed · r");
  await expect(finished).toContainText(/took \d+ s/);
  await expect(finished).toContainText("pdfTeX test");
  await expect(active).toHaveCount(0);
  await expect(page.locator(".toast")).toContainText("Build completed");
  await button(page, "In preview").click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(preview(page)).toContainText("Build r");
  await button(page, "Return to current").click();
  await expect(preview(page)).toContainText("PDF preview");
  expect(await counts()).toEqual([1, 1]);

  // A finished build is no duplicate. Building it again is deliberate.
  await compile(page).click();
  await expect(footer).toContainText("Queued");
  expect(await counts()).toEqual([2, 2]);
  await button(page, "Build history").click();
  await expect(active).toContainText("Queued");
  await expect(finished).toContainText("Completed");
  await button(page, "Cancel").click();
  await expect(finished).toContainText("Cancelled");
  await expect(footer).toContainText("Cancelled");
});

test("a failed build shows its error and log", async ({ page }) => {
  await project(page);
  await button(page, "Manage workers").click();
  const worker = await pair(page);
  await page.keyboard.press("Escape");
  await compile(page).click();
  await expect(page.locator(".workspace footer")).toContainText("Queued");
  const { job } = await worker.poll();
  const log =
    "This is pdfTeX\n(./main.tex\n./main.tex:7: Undefined control sequence.\nl.7 \\nope\nNo pages of output.\n" +
    "x".repeat(200);
  await worker.send({ op: "finish", id: job.id, lease: job.lease, log });
  await expect(page.locator(".toast")).toContainText("Build failed");
  await button(page, "Build history").click();
  await expect(page.locator(".job .reason")).toHaveText(
    "./main.tex:7: Undefined control sequence.",
  );
  await expect(page.locator(".job pre")).toBeVisible();
  await expect(page.locator(".job pre")).toContainText("No pages of output.");
});

test("rapid clicks, held keys and the shortcut request one build", async ({
  page,
}) => {
  const { counts } = await project(page);
  // Slow enough for every repeat to arrive before the first answer.
  await page.route("**/api/projects/*", async (route) => {
    if (route.request().method() === "POST")
      await new Promise((resolve) => setTimeout(resolve, 300));
    await route.continue();
  });
  const footer = page.locator(".workspace footer");
  const attempts: [string, () => Promise<unknown>][] = [
    [
      "synchronous clicks",
      () =>
        compile(page).evaluate((el: HTMLElement) => {
          for (let i = 0; i < 5; i++) el.click();
        }),
    ],
    ["double click", () => compile(page).dblclick()],
    [
      "held Enter",
      async () => {
        await compile(page).focus();
        for (let i = 0; i < 20; i++) {
          await page.keyboard.down("Enter");
          await page.waitForTimeout(30);
        }
        await page.keyboard.up("Enter");
      },
    ],
    [
      "held shortcut in the editor",
      async () => {
        await page.locator(".cm-content").click();
        await page.keyboard.down("Control");
        for (let i = 0; i < 20; i++) {
          await page.keyboard.down("Enter");
          await page.waitForTimeout(30);
        }
        await page.keyboard.up("Enter");
        await page.keyboard.up("Control");
      },
    ],
  ];
  const text = await page.locator(".cm-content").innerText();
  for (const [i, [name, act]] of attempts.entries()) {
    await act();
    await expect(footer, name).toContainText("Queued");
    expect(await counts(), name).toEqual([i + 1, i + 1]);
    await button(page, "Build history").click();
    await button(page, "Cancel").click();
    await expect(footer).toContainText("Cancelled");
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
  }
  // The shortcut compiles instead of editing the document.
  expect(await page.locator(".cm-content").innerText()).toBe(text);
});

test("dialogs keep the shortcut and never hand focus to Compile", async ({
  page,
}) => {
  const { counts } = await project(page);
  for (const name of ["Settings", "Build history", "Manage workers"]) {
    await button(page, name).click();
    await expect(dialog(page)).toBeVisible();
    await page.keyboard.press("Control+Enter");
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
    await expect(button(page, name)).toBeFocused();
  }
  expect(await counts()).toEqual([0, 0]);
});

test("closing workers returns to where they were opened", async ({ page }) => {
  await project(page);
  await page.locator(".cm-content").click();
  await page.keyboard.press("Control+Home");
  await page.keyboard.insertText("% keep this");
  await expect(page.locator(".sync")).toHaveText("Saved");
  const text = await page.locator(".cm-content").innerText();
  await page
    .locator(".cm-content")
    .evaluate((el) => (el.dataset.same = "true"));

  await button(page, "Manage workers").click();
  await expect(dialog(page)).toContainText("Compilation workers");
  await expect(button(page, "Back to build history")).toHaveCount(0);
  await button(page, "Close").click();
  await expect(dialog(page)).toHaveCount(0);

  await compile(page).click();
  await expect(page.locator(".workspace footer")).toContainText("Queued");
  for (const leave of [
    () => page.keyboard.press("Escape"),
    () => button(page, "Close").click(),
    () => button(page, "Back to build history").click(),
  ]) {
    await button(page, "Build history").click();
    await dialog(page).getByRole("button", { name: "Manage workers" }).click();
    await expect(dialog(page)).toContainText("Compilation workers");
    // Replacing one dialog with another keeps the same backdrop.
    await expect(page.locator(".overlay")).toHaveCount(1);
    await expect(page.locator(".overlay")).toHaveCSS("animation-name", "none");
    await leave();
    await expect(dialog(page)).toHaveCount(1);
    await expect(dialog(page)).toContainText("Build history");
    await expect(dialog(page)).toContainText("Waiting for an available");
    await page.keyboard.press("Escape");
    await expect(page.locator(".dialog, .overlay")).toHaveCount(0);
  }
  // The same editor, not a new one with the same text.
  const editor = page.locator(".cm-content");
  await expect(editor).toHaveAttribute("data-same", "true");
  expect(await editor.innerText()).toBe(text);
  await expect(preview(page)).toContainText("Source preview");
});

test("a rejected request explains itself in the build history", async ({
  page,
}) => {
  const { counts } = await project(page);
  await page.route("**/api/projects/*", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 429, json: { error: "Queue full" } })
      : route.continue(),
  );
  await compile(page).click();
  await expect(dialog(page).getByRole("alert")).toHaveText("Queue full");
  expect(await counts()).toEqual([1, 0]);
});

test("both entries stay reachable on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await project(page);
  const footer = page.locator(".workspace footer");
  await footer.getByRole("button", { name: /Builds/ }).click();
  await expect(dialog(page)).toContainText("Build history");
  await page.keyboard.press("Escape");
  await footer.getByRole("button", { name: "Workers" }).click();
  await expect(dialog(page)).toContainText("Compilation workers");
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - innerWidth,
    ),
  ).toBeLessThanOrEqual(0);
});

test("the worker list tells building, paused and unknown workers apart", async ({
  page,
}) => {
  await project(page);
  await compile(page).click();
  await expect(page.locator(".workspace footer")).toContainText("Queued");
  await button(page, "Manage workers").click();
  const { send } = await pair(page);
  const session = "0123456789abcdef".repeat(2);
  const row = dialog(page).locator("small", { has: page.locator(".dot") });
  await expect(row).toHaveText(/^(Unknown|Offline) ?$/);
  const poll = { freeMiB: 4096, versions: { pdflatex: "pdfTeX test" } };
  const reply = await send({ op: "poll", session, ...poll });
  const { id, lease } = (await reply.json()).job;
  await expect(row).toHaveText("Building pdflatex");
  await send({ op: "finish", id, lease, log: "! Test." });
  await expect(row).toHaveText("Available pdflatex");
  await send({ op: "pause", session, reason: "user" });
  await expect(row).toHaveText(/^Paused ?$/);
});
