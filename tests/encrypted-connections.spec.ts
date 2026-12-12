import { expect, test } from "@playwright/test";
import { openAdminPage } from "./support/admin";
import { api, call, closeAccounts, prepareAccounts, visit, workIn } from "./support/accounts";

/*
 * Encrypted connections (BP18; ADP-030), as an administrator enables it in Admin › Security › Encrypted connections
 * and as unencrypted calls in that organization are refused with the reason. Uses an isolated organization so the
 * test server's default organization remains reachable over plain HTTP for other tests. The full proxy, OAuth, MCP
 * and HSTS matrix on both databases is apps/api/src/encrypted-connections.test.ts.
 */

test("an administrator requires encrypted connections in Admin, and an unencrypted API call is refused with the reason", async ({ browser }) => {
  test.setTimeout(120_000);
  const pages = await prepareAccounts(browser);
  const [hedy] = pages;
  try {
    const organization = await call<{ id: string }>(hedy, "organization.organization.create", {
      name: `Encrypted Org ${Date.now()}`,
    });
    await workIn(hedy, organization.id);

    await visit(hedy, "#/admin");
    await openAdminPage(hedy, "Security", "Data protection", "Encrypted connections");
    await expect(hedy.getByRole("heading", { name: "Encrypted connections", level: 1 })).toBeVisible();

    const posture = hedy.getByRole("table", { name: "Current connection and trusted proxies" });
    await expect(posture).toContainText("Not encrypted (plain HTTP)");
    await expect(posture).toContainText("None configured");

    const checkbox = hedy.getByRole("checkbox", { name: /Require encrypted connections/ });
    await expect(checkbox).not.toBeChecked();
    await checkbox.check();
    await expect(hedy.getByRole("status").filter({ hasText: "Saved." })).toBeVisible();
    await expect(checkbox).toBeChecked();

    // Unencrypted capability and file API calls in this organization are now refused with the reason.
    const expected = "Your organization requires encrypted connections (HTTPS). Connect over TLS and try again.";
    const refusedCap = await hedy.request.post(api("capabilities/drive.file.list"), { data: {} });
    expect(refusedCap.status()).toBe(403);
    expect((await refusedCap.json() as { message: string }).message).toBe(expected);

    const refusedFiles = await hedy.request.get(api("files"));
    expect(refusedFiles.status()).toBe(403);
    expect((await refusedFiles.json() as { message: string }).message).toBe(expected);
  } finally {
    await closeAccounts(pages);
  }
});
