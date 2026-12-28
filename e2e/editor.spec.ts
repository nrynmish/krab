import { expect, test } from "@playwright/test";

// Browser zoom scales device pixels up and the CSS viewport down.
for (const zoom of [0.8, 1, 1.25, 2])
  test(`line numbers align with source lines at ${zoom * 100}% zoom`, async ({
    browser,
    baseURL,
  }) => {
    const context = await browser.newContext({
      baseURL,
      deviceScaleFactor: zoom,
      viewport: {
        width: Math.round(1440 / zoom),
        height: Math.round(900 / zoom),
      },
    });
    const page = await context.newPage();
    await page.goto("/");
    await page.locator(".open-project").first().click();
    await expect(page.locator(".sync")).toHaveText("Saved");
    for (const size of ["12", "14", "20"]) {
      await page.getByRole("button", { name: "Settings" }).click();
      await page.getByRole("slider").fill(size);
      await page.getByRole("button", { name: "Close", exact: true }).click();
      await expect(page.locator(".cm-editor")).toHaveCSS(
        "font-size",
        size + "px",
      );
      // The largest offset between a line and its number, including wrapped lines.
      await expect
        .poll(() =>
          page.evaluate(() => {
            const tops = (selector: string) =>
              [...document.querySelectorAll<HTMLElement>(selector)]
                .filter((el) => el.offsetHeight > 0)
                .map((el) => el.getBoundingClientRect().top);
            const lines = tops(".cm-line"),
              numbers = tops(".cm-lineNumbers .cm-gutterElement");
            if (lines.length < 10 || lines.length !== numbers.length)
              return Infinity;
            return Math.max(
              ...lines.map((top, i) => Math.abs(top - numbers[i])),
            );
          }),
        )
        .toBeLessThan(1);
    }
    await context.close();
  });
