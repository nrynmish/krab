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
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("button", { name: "dark theme" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
});

test("Back and sign-out keep the editor open until the save is acknowledged", async ({
  page,
}) => {
  const pending: (() => void)[] = [];
  await page.routeWebSocket(
    (url) => url.pathname === "/api/live",
    (client) => {
      const server = client.connectToServer();
      server.onMessage((message) => {
        if (JSON.parse(message.toString()).type === "ack")
          pending.push(() => client.send(message));
        else client.send(message);
      });
    },
  );
  await page.goto("/");
  await page.locator(".open-project").first().click();
  const status = page.locator(".sync");
  await expect(status).toHaveText("Saved");
  const project = page.url();
  await page.locator(".cm-content").click();
  await page.keyboard.press("Control+Home");
  await page.keyboard.insertText("% still waiting");
  await expect(status).toHaveText("Saving");
  await expect.poll(() => pending.length).toBeGreaterThan(0);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        window.addEventListener("popstate", () => resolve(), { once: true });
        history.back();
      }),
  );
  await expect(page).toHaveURL(project);
  await expect(page.locator(".cm-content")).toContainText("still waiting");
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.locator(".toast")).toContainText("Unsaved edits");
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await expect(status).toHaveText("Saving");
  for (const deliver of pending) deliver();
  await expect(status).toHaveText("Saved");
  await page.goBack();
  await expect(page.locator(".open-project").first()).toBeVisible();
});
