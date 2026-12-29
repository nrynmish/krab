import { expect, type Page } from "@playwright/test";

/**
 * Open a new project from the dashboard. All tests share one demo account and
 * run in parallel, so a test must not open a project that it did not create.
 */
export async function openProject(page: Page) {
  await page.goto("/");
  await expect(page.locator(".open-project").first()).toBeVisible();
  const name = "Test " + crypto.randomUUID().slice(0, 8);
  const response = await page.request.post("/api/projects", {
    headers: { origin: new URL(page.url()).origin },
    data: { name, template: "article" },
  });
  expect(response.ok()).toBe(true);
  await page.reload();
  await page.getByRole("button", { name: "Open " + name, exact: true }).click();
}
