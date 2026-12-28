import { expect, test, type Page } from "@playwright/test";

test.describe.configure({ mode: "parallel" });
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
async function dashboard(page: Page) {
  await page.goto("/");
  await expect(page.locator(".open-project").first()).toBeVisible();
}
async function workspace(page: Page) {
  await dashboard(page);
  await page.locator(".open-project").first().click();
  await expect(page.locator(".sync")).toHaveText("Saved");
}
const color = (page: Page, selector: string) =>
  page
    .locator(selector)
    .first()
    .evaluate((el) => getComputedStyle(el).backgroundColor);
const light = "rgb(255, 255, 255)",
  dark = "rgb(25, 25, 27)";

test("a theme switch moves every surface together, persists and leaves paper white", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "light" });
  await workspace(page);
  await button(page, "Settings").click();
  // Sample each frame of the switch. Panel, gutter and dialog share a token.
  const { frames, contrast } = await page.evaluate(async () => {
    const read = () =>
      ["body", ".cm-gutters", ".dialog"].map(
        (s) => getComputedStyle(document.querySelector(s)!).backgroundColor,
      );
    const frames = [read()],
      contrast: number[] = [];
    const channel = (c: string) => +c.match(/\d+/)![0];
    document
      .querySelector<HTMLElement>('.dialog [data-tip="dark theme"]')!
      .click();
    const start = performance.now();
    while (performance.now() - start < 450) {
      await new Promise(requestAnimationFrame);
      frames.push(read());
      const { color, backgroundColor } = getComputedStyle(document.body);
      contrast.push(Math.abs(channel(color) - channel(backgroundColor)));
    }
    return { frames, contrast };
  });
  // Text may cross its background, but only for an instant.
  expect(contrast.filter((c) => c < 60).length).toBeLessThanOrEqual(3);
  for (const frame of frames) expect(new Set(frame).size).toBe(1);
  const path = frames.map(([c]) => +c.match(/\d+/)![0]);
  expect(path[0]).toBe(255);
  expect(path.at(-1)).toBe(25);
  expect(path.some((v) => v > 40 && v < 240)).toBe(true);
  // Straight from light to dark, never back.
  expect(path).toEqual([...path].sort((a, b) => b - a));
  expect(await color(page, ".paper")).toBe(light);

  await page.reload();
  await expect(page.locator(".sync")).toHaveText("Saved");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  expect(await color(page, "body")).toBe(dark);
  expect(await color(page, ".paper")).toBe(light);
});

test("rapid theme switching settles on the last choice in every control", async ({
  page,
}) => {
  await dashboard(page);
  for (let i = 0; i < 6; i++) {
    await button(page, "dark theme").click();
    await button(page, "light theme").click();
  }
  await button(page, "dark theme").click();
  await expect(page.locator("html")).not.toHaveAttribute("data-switching");
  expect(await color(page, "body")).toBe(dark);
  await button(page, "Settings").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.locator('[data-tip="dark theme"]')).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await dialog.locator('[data-tip="light theme"]').click();
  await page.keyboard.press("Escape");
  await expect(button(page, "light theme")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
});

test("typing continues through a theme switch", async ({ page }) => {
  await workspace(page);
  await page.locator(".cm-content").click();
  await page.keyboard.press("Control+Home");
  const text = "% typed while the theme changes ";
  const typing = page.keyboard.type(text, { delay: 12 });
  await page.evaluate(() => {
    document.documentElement.dataset.switching = "";
    document.documentElement.dataset.theme = "dark";
  });
  await typing;
  await expect(page.locator(".cm-line").first()).toContainText(text.trim());
  await page.evaluate(() => delete document.documentElement.dataset.switching);
  // At rest, no editor content has a transition to slow it down.
  expect(
    await page
      .locator(".cm-line, .cm-line > span, .cm-gutterElement")
      .evaluateAll((all) =>
        all
          // The editor may redraw a line while this runs.
          .filter(
            (el) =>
              el.isConnected &&
              getComputedStyle(el).transitionDuration !== "0s",
          )
          .map((el) => el.className),
      ),
  ).toEqual([]);
});

test("dialogs animate out without blocking the page and return focus", async ({
  page,
}) => {
  await workspace(page);
  const trigger = button(page, "Version history");
  await trigger.focus();
  await page.keyboard.press("Enter");
  const dialog = page.locator(".dialog");
  await expect(dialog).toHaveAttribute("data-state", "open");
  const closing = await page.evaluate(async () => {
    document.activeElement!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const el = document.querySelector(".dialog");
    return {
      state: el?.getAttribute("data-state"),
      animation: el && getComputedStyle(el).animationName,
      page: document.body.style.pointerEvents,
      focus: document.activeElement?.getAttribute("data-tip"),
    };
  });
  expect(closing).toEqual({
    state: "closed",
    animation: "dialog-out",
    page: "",
    focus: "Version history",
  });
  await expect(dialog).toHaveCount(0);

  // The backdrop dismisses, and the next dialog can open during the exit.
  await trigger.click();
  await page.locator(".overlay").click({ position: { x: 5, y: 300 } });
  await button(page, "Share").click();
  await expect(dialog).toHaveCount(1);
  await expect(dialog).toContainText("Share project");
  await page.locator(".dialog .close").click();
  await expect(dialog).toHaveCount(0);
});

test("a reopened form starts fresh, and text input returns focus to its button", async ({
  page,
}) => {
  await workspace(page);
  for (let i = 0; i < 2; i++) {
    await button(page, "New file").click();
    const field = page.getByRole("textbox", { name: "New file" });
    await expect(field).toBeFocused();
    await expect(field).toHaveValue("");
    await field.fill("draft.tex");
    await page.keyboard.press("Escape");
    await expect(page.locator(".dialog")).toHaveCount(0);
    await expect(button(page, "New file")).toBeFocused();
  }
});

test("build history leads to workers over one steady backdrop", async ({
  page,
}) => {
  await workspace(page);
  await page.locator(".compile button").click();
  await expect(page.locator(".dialog")).toContainText("Waiting for an");
  await expect(page.locator('.job .dot[data-status="queued"]')).toBeVisible();
  await button(page, "Manage workers").click();
  await expect(page.locator(".dialog")).toHaveCount(1);
  await expect(page.locator(".dialog")).toContainText("Compilation workers");
  await expect(page.locator(".overlay")).toHaveCSS("animation-name", "none");
  await button(page, "Pair computer").click();
  await expect(page.locator(".dialog input[readonly]")).toHaveValue(/#[\w-]+/);
  await page.keyboard.press("Escape");
  await expect(page.locator(".dialog, .overlay")).toHaveCount(0);
});

test("the project menu works from the keyboard and hands focus on", async ({
  page,
}) => {
  await dashboard(page);
  const trigger = button(page, "Project menu").first();
  await expect(page.getByRole("menuitem")).toHaveCount(0);
  await trigger.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitem", { name: "Open" })).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(page.getByRole("menuitem", { name: "Delete" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(page.getByRole("menuitem")).toHaveCount(0);
  await trigger.click();
  await expect(page.locator(".dropdown[data-open]")).toBeVisible();
  await page.locator("h1").click();
  await expect(page.getByRole("menuitem")).toHaveCount(0);
  await trigger.click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  await expect(
    page.getByRole("textbox", { name: "Rename project" }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
});

test("files, tabs, tooltips and panel dividers respond", async ({ page }) => {
  await workspace(page);
  await button(page, "references.bib").click();
  await expect(page.locator(".tabs .selected")).toHaveText("references.bib");
  await expect(page.locator(".sync")).toHaveText("Saved");
  await button(page, "Close references.bib").click();
  await expect(page.locator(".tabs .selected")).toHaveText("main.tex");

  await button(page, "Version history").hover();
  await expect(page.locator(".tooltip")).toBeVisible();
  await expect(page.locator(".tooltip")).toHaveText("Version history");
  await page.locator(".cm-content").hover();
  await expect(page.locator(".tooltip")).toBeHidden();

  const divider = page.getByRole("separator", { name: "Resize files" }),
    width = () =>
      page.locator(".tree").evaluate((el) => el.getBoundingClientRect().width);
  await expect(divider).toHaveAttribute("aria-valuenow", /\d+/);
  const start = await width();
  await divider.focus();
  await page.keyboard.press("ArrowRight");
  expect(await width()).toBe(start + 16);
  const box = (await divider.boundingBox())!;
  await page.mouse.move(box.x, 400);
  await page.mouse.down();
  await page.mouse.move(box.x + 60, 420, { steps: 4 });
  await page.mouse.up();
  await expect.poll(width).toBeGreaterThan(start + 60);
  await expect(divider).not.toHaveAttribute("data-dragging");
  await divider.dblclick();
  expect(await width()).toBe(start);
});

for (const [name, width] of [
  ["desktop", 1440],
  ["tablet", 900],
  ["phone", 390],
] as const)
  test(`the ${name} layout fits and its navigation opens and closes`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    const overflow = () =>
      page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    await dashboard(page);
    expect(await overflow()).toBeLessThanOrEqual(0);
    const starred = page.getByRole("button", { name: "Starred" });
    if (width < 920) {
      await expect(starred).toBeHidden();
      await button(page, "Open sidebar").click();
      await expect(starred).toBeInViewport({ ratio: 1 });
      await page.keyboard.press("Escape");
      await expect(starred).toBeHidden();
    } else await expect(starred).toBeVisible();
    await page.locator(".open-project").first().click();
    await expect(page.locator(".cm-content")).toContainText("documentclass");
    expect(await overflow()).toBeLessThanOrEqual(0);
  });

test("reduced motion removes movement and keeps every result", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await dashboard(page);
  await button(page, "dark theme").click();
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect.poll(() => color(page, "body")).toBe(dark);
  await button(page, "New project").click();
  const running = () =>
    page.evaluate(
      () =>
        document
          .getAnimations()
          .filter((a) => Number(a.effect!.getComputedTiming().duration) > 1)
          .length,
    );
  expect(await running()).toBe(0);
  await page.keyboard.press("Escape");
  await expect(page.locator(".dialog")).toHaveCount(0);
  expect(await running()).toBe(0);
});
