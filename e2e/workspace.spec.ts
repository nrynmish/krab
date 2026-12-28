import { expect, test } from "@playwright/test";
test("create, edit in two tabs, reload and switch themes", async ({
  page,
  context,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "New project" }).click();
  await page.getByRole("textbox", { name: "New project" }).fill("Team report");
  await page.getByRole("button", { name: "Create project" }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  const b = await context.newPage();
  await b.goto(page.url());
  await expect(b.getByText("Saved", { exact: true })).toBeVisible();
  const editor = page.locator(".cm-content");
  await editor.click();
  await page.keyboard.press("Control+Home");
  await page.keyboard.insertText("% shared edit");
  await expect(b.locator(".cm-content")).toContainText("shared edit");
  await b.reload();
  await expect(b.locator(".cm-content")).toContainText("shared edit");
  await page.getByTitle("Settings").click();
  await page.getByTitle("dark theme").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
});
