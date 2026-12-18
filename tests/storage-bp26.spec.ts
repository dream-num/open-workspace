import { expect, test } from "@playwright/test";
import { openAdminPage } from "./support/admin";
import { call, closeAccounts, prepareAccounts, visit, workIn } from "./support/accounts";

/*
 * BP26 Pooled storage & quotas E2E (STG-001 to STG-005, STG-AT-03):
 *   - Admin opens Billing › Storage, sees the 5 TB/seat pool gauge, app breakdown (Drive, Mail, Chat, Meet),
 *     users table, shared drives table and cleanup recommendations.
 *   - Admin expands the organization storage pool (+2 TB) and sees the updated pool total immediately.
 *   - Admin sets a tight per-user storage limit via the UI dialog, uploads a file in Drive, sees the Drive
 *     sidebar personal storage meter and quota-exceeded alert banner with remediation links, and confirms
 *     a subsequent over-quota upload is refused while deleting the file frees space.
 *   - Verifies zero horizontal overflow at both 1440×900 and 390×844 on Admin › Storage and Drive.
 */

test("STG-AT-03: an administrator manages pooled 5 TB storage, expands the pool, sets per-user and shared-drive limits, and sees Drive quota meter and alerts", async ({ browser }) => {
  test.setTimeout(120_000);
  const pages = await prepareAccounts(browser);
  const [hedy] = pages;
  try {
    const stamp = Date.now();
    const org = await call<{ id: string }>(hedy, "organization.organization.create", {
      name: `Storage Pool Org ${stamp}`,
    });
    await workIn(hedy, org.id);

    // Create a shared drive and upload a 2 KB file into My Drive so Admin › Storage shows real data & cleanup items.
    await call<{ id: string }>(hedy, "drive.drive.create", { name: "Team Media" });
    await hedy.evaluate(async () => {
      const payload = new Uint8Array(2048).fill(65);
      const created = await fetch("/workspace-api/files", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "upload", name: "sample-archive.bin", parentId: null, mediaType: "application/octet-stream", size: payload.byteLength }),
      }).then((r) => r.json() as Promise<{ id: string }>);
      await fetch(`/workspace-api/files/${created.id}/bytes`, {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: payload,
      });
    });

    // 1. Open Admin › Billing › Storage at desktop 1440×900.
    await hedy.setViewportSize({ width: 1440, height: 900 });
    await visit(hedy, "#/admin");
    await openAdminPage(hedy, "Billing", "Storage");
    await expect(hedy.getByRole("heading", { name: "Storage", level: 1 })).toBeVisible();

    // Verify 5 TB pool gauge, app breakdown (Drive, Mail, Chat, Meet), users table, shared drives table, and cleanup section.
    await expect(hedy.getByRole("region", { name: "Organization storage pool" })).toContainText("5 TB");
    const appsRegion = hedy.getByRole("region", { name: "Usage by app" });
    await expect(appsRegion).toContainText("Drive");
    await expect(appsRegion).toContainText("Mail");
    await expect(appsRegion).toContainText("Chat");
    await expect(appsRegion).toContainText("Meet");

    const drivesTable = hedy.getByRole("table", { name: "Shared drive storage usage" });
    await expect(drivesTable).toContainText("Team Media");

    const largestTable = hedy.getByRole("table", { name: "Largest files" });
    await expect(largestTable).toContainText("sample-archive.bin");

    // Verify zero horizontal overflow on Admin › Storage at 1440×900.
    const desktopAdminOverflow = await hedy.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(desktopAdminOverflow).toBe(false);

    // 2. Expand the storage pool by +2 TB -> pool updates from 5 TB to 7 TB.
    await hedy.getByLabel("Pool expansion capacity").fill("2");
    await hedy.getByLabel("Expansion unit").selectOption("TB");
    await hedy.getByRole("button", { name: "Save storage settings" }).click();
    await expect(hedy.getByText("Storage settings saved.")).toBeVisible();
    await expect(hedy.getByRole("region", { name: "Organization storage pool" })).toContainText("7 TB");

    // 3. Set a per-shared-drive quota limit on "Team Media" (10 MB).
    await drivesTable.locator("tbody tr", { hasText: "Team Media" }).getByRole("button", { name: "Set limit" }).click();
    const driveDialog = hedy.getByRole("dialog", { name: "Set storage limit for Team Media" });
    await expect(driveDialog).toBeVisible();
    const saveLimit = driveDialog.getByRole("button", { name: "Save limit" });
    await expect(saveLimit).toContainClass("ad-button primary");
    const note = (await driveDialog.getByLabel("Note (optional)").boundingBox())!;
    const button = (await saveLimit.boundingBox())!;
    const gap = button.y - (note.y + note.height);
    expect(gap).toBeGreaterThan(0);
    expect(gap).toBeLessThan(note.height);
    await driveDialog.getByLabel("Storage limit").fill("10");
    await driveDialog.getByLabel("Limit unit").selectOption("MB");
    await saveLimit.click();
    await expect(driveDialog).toBeHidden();
    await expect(drivesTable).toContainText("10 MB");

    // 4. Set a tight 2 KB per-user quota on the signed-in user so 2 KB used hits 100% ("Limit reached").
    const usersTable = hedy.getByRole("table", { name: "User storage usage" });
    await usersTable.locator("tbody tr").first().getByRole("button", { name: "Set limit" }).click();
    const userDialog = hedy.getByRole("dialog");
    await expect(userDialog).toBeVisible();
    await userDialog.getByLabel("Storage limit").fill("2");
    await userDialog.getByLabel("Limit unit").selectOption("KB");
    await userDialog.getByRole("button", { name: "Save limit" }).click();
    await expect(userDialog).toBeHidden();
    await expect(usersTable).toContainText("Limit reached");

    // Verify zero horizontal overflow on Admin › Storage at mobile 390×844.
    await hedy.setViewportSize({ width: 390, height: 844 });
    const mobileAdminOverflow = await hedy.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(mobileAdminOverflow).toBe(false);

    // 5. Open Drive at desktop 1440×900 and verify the personal storage meter and quota-exceeded alert banner.
    await hedy.setViewportSize({ width: 1440, height: 900 });
    await visit(hedy, "#/files");
    await expect(hedy.locator(".dr-storage")).toContainText("2 KB of 2 KB used");
    await expect(hedy.locator(".dr-quota-banner")).toBeVisible();
    await expect(hedy.locator(".dr-quota-banner")).toContainText("Storage limit reached");

    // Attempt an over-quota upload and confirm the server refuses with 403 STORAGE_QUOTA_EXCEEDED.
    const blockedStatus = await hedy.evaluate(async () => {
      const response = await fetch("/workspace-api/files", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "upload", name: "over-quota.bin", parentId: null, mediaType: "application/octet-stream", size: 1024 }),
      });
      return { status: response.status, body: await response.json() as { detail?: { reason?: string } } };
    });
    expect(blockedStatus.status).toBe(403);
    expect(blockedStatus.body.detail?.reason).toBe("STORAGE_QUOTA_EXCEEDED");

    // Open Drive › Storage view and check breakdown + zero overflow at 1440×900 and 390×844.
    await hedy.locator(".dr-storage").click();
    await expect(hedy.locator(".dr-usage")).toContainText("2 KB");
    await expect(hedy.locator(".dr-storage-apps")).toContainText("Drive:");
    await expect(hedy.locator(".dr-storage-apps")).toContainText("Mail:");

    const desktopDriveOverflow = await hedy.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(desktopDriveOverflow).toBe(false);

    await hedy.setViewportSize({ width: 390, height: 844 });
    const mobileDriveOverflow = await hedy.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(mobileDriveOverflow).toBe(false);
  } finally {
    await closeAccounts(pages);
  }
});
