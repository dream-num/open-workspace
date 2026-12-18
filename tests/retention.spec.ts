import { expect, test } from "@playwright/test";
import { openAdminPage } from "./support/admin";
import { call, closeAccounts, prepareAccounts, visit, workIn } from "./support/accounts";

/*
 * Retention rules and legal holds (BP21; RET-001 to RET-006, RET-AT-01 to RET-AT-03), as an organization
 * administrator configures a retention rule in Admin › Security › Retention, creates an active legal hold,
 * verifies policy deletion is refused while the hold is active, releases the hold, verifies policy deletion
 * is allowed again, checks mobile layout overflow, and deletes the rule.
 */

test("an administrator configures retention rules, places and releases a legal hold, and verifies policy deletion checks in Admin", async ({ browser }) => {
  test.setTimeout(120_000);
  const pages = await prepareAccounts(browser);
  const [hedy] = pages;
  try {
    const stamp = Date.now();
    const organization = await call<{ id: string }>(hedy, "organization.organization.create", {
      name: `Retention Org ${stamp}`,
    });
    await workIn(hedy, organization.id);

    // Open Admin › Security › Retention.
    await visit(hedy, "#/admin");
    await openAdminPage(hedy, "Security", "Data protection", "Retention");
    await expect(hedy.getByRole("heading", { name: "Retention", level: 1 })).toBeVisible();
    await expect(hedy.getByText("No retention rules have been configured yet.")).toBeVisible();
    await expect(hedy.getByText("No legal holds have been placed yet.")).toBeVisible();

    // 1. Create a 30-day Chat expiry retention rule.
    await hedy.getByRole("button", { name: "Add retention rule" }).click();
    const ruleDialog = hedy.getByRole("dialog", { name: "Add retention rule" });
    await expect(ruleDialog).toBeVisible();
    const saveRule = ruleDialog.getByRole("button", { name: "Save rule" });
    await expect(saveRule).toBeInViewport({ ratio: 1 });
    await ruleDialog.getByLabel("Name").fill("Chat 30-day expiry");
    await ruleDialog.getByLabel("App").selectOption("chat");
    await ruleDialog.getByLabel("Action").selectOption("expire");
    await ruleDialog.getByLabel("Retention days").fill("30");
    await saveRule.click();
    await expect(ruleDialog).toBeHidden();

    const rulesTable = hedy.getByRole("table", { name: "Retention rules" });
    await expect(rulesTable).toContainText("Chat 30-day expiry");
    await expect(rulesTable).toContainText("30 days");

    // 2. Verify policy deletion check blocks a 10-day-old message and allows a 45-day-old message.
    await hedy.getByLabel("Resource ID").fill("msg-100");
    await hedy.getByLabel("Item age (days)").fill("10");
    await hedy.getByRole("button", { name: "Check policy" }).click();
    await expect(hedy.getByText("Blocked by retention rule", { exact: true })).toBeVisible();

    await hedy.getByLabel("Item age (days)").fill("45");
    await hedy.getByRole("button", { name: "Check policy" }).click();
    await expect(hedy.getByText("Policy deletion allowed", { exact: true })).toBeVisible();

    // 3. Create an active legal hold covering Chat and verify it overrides the 30-day expiry rule.
    await hedy.getByRole("button", { name: "Create legal hold" }).click();
    const holdDialog = hedy.getByRole("dialog", { name: "Create legal hold" });
    await expect(holdDialog).toBeVisible();
    const placeHold = holdDialog.getByRole("button", { name: "Place hold" });
    await expect(placeHold).toBeInViewport({ ratio: 1 });
    await holdDialog.getByLabel("Name").fill("Litigation Hold 2026");
    await holdDialog.getByLabel("App").selectOption("chat");
    await holdDialog.getByLabel("Reason").fill("Preserve Chat messages for legal review");
    await placeHold.click();
    await expect(holdDialog).toBeHidden();

    const holdsTable = hedy.getByRole("table", { name: "Legal holds" });
    await expect(holdsTable).toContainText("Litigation Hold 2026");
    await expect(holdsTable).toContainText("Active");

    // Re-run policy check on the 45-day-old message — active legal hold MUST block deletion.
    await hedy.getByRole("button", { name: "Check policy" }).click();
    const verdict = hedy.locator(".ret-verdict");
    await expect(verdict).toContainText("Blocked by active legal hold");
    await expect(verdict).toContainText("Preserve Chat messages for legal review");

    // 4. Release the legal hold and verify policy deletion is allowed again.
    await holdsTable.locator("tbody tr").first().getByRole("button", { name: "Release" }).click();
    const releaseDialog = hedy.getByRole("dialog", { name: "Release legal hold?" });
    await expect(releaseDialog).toBeVisible();
    await releaseDialog.getByLabel("Release reason").fill("Legal matter closed");
    await releaseDialog.getByRole("button", { name: "Release hold" }).click();
    await expect(releaseDialog).toBeHidden();

    await expect(holdsTable).toContainText("Released");
    await expect(holdsTable).toContainText("Legal matter closed");

    await hedy.getByRole("button", { name: "Check policy" }).click();
    await expect(hedy.getByText("Policy deletion allowed", { exact: true })).toBeVisible();

    // 5. Verify mobile viewport layout does not overflow horizontally.
    await hedy.setViewportSize({ width: 390, height: 844 });
    const overflow = await hedy.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(overflow).toBe(false);
    await hedy.setViewportSize({ width: 1280, height: 800 });

    // 6. Delete the retention rule and confirm empty state returns.
    await rulesTable.locator("tbody tr").first().getByRole("button", { name: "Delete" }).click();
    const deleteDialog = hedy.getByRole("dialog", { name: "Delete retention rule?" });
    await expect(deleteDialog).toBeVisible();
    await deleteDialog.getByRole("button", { name: "Delete" }).click();
    await expect(deleteDialog).toBeHidden();
    await expect(hedy.getByText("No retention rules have been configured yet.")).toBeVisible();
  } finally {
    await closeAccounts(pages);
  }
});
