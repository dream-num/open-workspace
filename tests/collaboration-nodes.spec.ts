import { expect, test } from "@playwright/test";

/*
 * Collaboration on several machines in Admin (N4; docs/design/cluster.md, section 6). The test server runs alone with
 * the bus in memory, so Admin › Apps › Office import and export says collaboration runs on one machine and needs
 * nothing more, with what the Univer license allows, and draws the module's own settings under it. Several machines
 * sharing sessions through the bus, refused sessions while it is down (CL-06) and a machine stopped while people edit
 * (CL-01) are apps/api/src/collaboration-nodes.test.ts's, on both databases.
 */

test("Admin › Apps › Office import and export says how collaboration runs across machines, above the module's settings", async ({ page }) => {
  await page.goto("/#/admin/p/exchange.settings");
  await expect(page.getByRole("heading", { name: "Office import and export", exact: true, level: 1 })).toBeVisible();
  const row = page.locator(".ad-setting").filter({ has: page.getByRole("heading", { name: "Collaboration on several machines", exact: true }) });
  await expect(row).toContainText("One machine");
  await expect(row).toContainText("Collaboration runs on this machine alone, so it needs nothing more.");
  await expect(row).toContainText(/The Univer license (allows \d+ nodes?|sets no limit on nodes)\./);
  // The exchange module's settings, which the console draws under its own page.
  await expect(page.locator(".ad-setting").filter({ has: page.getByRole("heading", { name: "Where documents are worked on", exact: true }) })).toBeVisible();

  // The console lists the module once, under its page's name.
  await page.goto("/#/admin");
  await expect(page.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "Office import and export", exact: true })).toHaveCount(1);
});
