import { expect, test } from "@playwright/test";
import { installedFeatures } from "../scripts/features.mjs";

test("the app launcher and Admin show the calling features selected at install (RAT-36)", async ({ page }) => {
  const { selected } = installedFeatures(process.cwd());
  await page.goto("/#/admin/p/console.apps");
  const table = page.getByRole("table");
  await expect(table.getByRole("cell", { name: "Drive", exact: true })).toBeVisible();
  for (const [id, name] of [
    ["chat", "Chat"], ["meet", "Meet"], ["rtc", "Calls"], ["recording", "Recording"], ["transcription", "Transcription"], ["minutes", "Meeting minutes"],
  ]) {
    const cell = table.getByRole("cell", { name, exact: true });
    if (selected.has(id)) await expect(cell).toBeVisible();
    else await expect(cell).toHaveCount(0);
  }

  await page.goto("/");
  await page.getByLabel("Apps").click();
  const launcher = page.locator(".apps-card");
  await expect(launcher.getByRole("link", { name: "Drive", exact: true })).toBeVisible();
  for (const [id, name] of [["chat", "Chat"], ["meet", "Meet"]]) {
    const link = launcher.getByRole("link", { name, exact: true });
    if (selected.has(id)) await expect(link).toBeVisible();
    else await expect(link).toHaveCount(0);
  }
});
