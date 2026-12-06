import { expect, test } from "@playwright/test";
import { api, call, closeAccounts, make, prepareAccounts, remove, visit } from "./support/accounts";

/*
 * BP55 Step 1 — Drive File Approvals end-to-end acceptance scenarios (Part B.1, Part F):
 *   - Request sequential approval on a Sheet via Drive's Request approval modal (2 approvers in order);
 *   - Sequential enforcement in UI (Approver 2 cannot decide until Approver 1 approves);
 *   - Edit between approvals automatically resets Approver 1's approval and bumps to Version 2;
 *   - Both approvers approve Version 2 -> permanent stamp & automatic file lock + Locked badge in Drive;
 *   - Editor unlocks file with audited reason, subsequent edit creates Version 3 while Version 2 keeps
 *     "Approved by … on …, version 2" permanently in Version history.
 */

test("BP55-AT-01: sequential Sheet approval, reset on edit, auto-lock, audited unlock, and version history stamp", async ({ browser }) => {
  test.slow();
  const pages = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [hedy, ada, grace] = pages;
  const sheetName = `Q4 Budget Approval ${Date.now()}`;
  let sheetId: string | undefined;

  try {
    // Look up member IDs for sharing.
    const members = await call<{ userId: string; name: string }[]>(hedy, "organization.member.list", {});
    const adaMember = members.find((m) => m.name === "Ada Lovelace");
    const graceMember = members.find((m) => m.name === "Grace Hopper");
    expect(adaMember && graceMember).toBeTruthy();

    // Hedy creates a Sheet, writes initial data, and shares editor access with Ada (Approver 1) and Grace (Approver 2).
    sheetId = await make(hedy, "sheet", sheetName);
    await call(hedy, "office.sheet.write", { id: sheetId, cell: "A1", rows: [["Item", "Cost"], ["Cloud", 500]] });
    await call(hedy, "drive.access.grant", { id: sheetId, subject: { kind: "user", id: adaMember!.userId }, role: "editor" });
    await call(hedy, "drive.access.grant", { id: sheetId, subject: { kind: "user", id: graceMember!.userId }, role: "editor" });

    // Step 1: Hedy opens Drive, opens actions menu -> Request approval modal, adds Ada then Grace in sequential order.
    await visit(hedy, "#/files");
    const hedyRow = hedy.locator(".dr-item", { hasText: sheetName }).first();
    await expect(hedyRow).toBeVisible();
    await hedyRow.getByRole("button", { name: `Actions for ${sheetName}` }).click();
    await hedy.getByRole("menuitem", { name: "Request approval" }).click();

    const modal = hedy.getByRole("dialog", { name: "Request file approval" });
    await expect(modal).toBeVisible();
    await modal.getByLabel("Select person").selectOption(adaMember!.userId);
    await modal.getByRole("button", { name: "Add", exact: true }).click();
    await modal.getByLabel("Select person").selectOption(graceMember!.userId);
    await modal.getByRole("button", { name: "Add", exact: true }).click();
    await modal.getByLabel("Approval order").selectOption("sequential");
    await modal.getByLabel("Message for approvers").fill("Please approve Q4 budget in order");
    await modal.getByRole("button", { name: "Send request" }).click();
    await expect(modal).toBeHidden();
    await expect(hedy.getByText("Approval request sent.")).toBeVisible();

    // Step 2: Grace (Step 2) opens Shared with me -> File information; Approve button is NOT yet actionable.
    await visit(grace, "#/shared");
    const graceRow = grace.locator(".dr-item", { hasText: sheetName }).first();
    await expect(graceRow).toBeVisible();
    await graceRow.getByRole("button", { name: `Actions for ${sheetName}` }).click();
    await grace.getByRole("menuitem", { name: "Version history & approvals" }).click();
    const graceDialog = grace.getByRole("dialog");
    await expect(graceDialog.getByText("Please approve Q4 budget in order")).toBeVisible();
    await expect(graceDialog.getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);
    await graceDialog.getByRole("button", { name: "Close" }).click();

    // Step 3: Ada (Step 1) opens Shared with me -> Version history & approvals, approves Step 1.
    await visit(ada, "#/shared");
    const adaRow = ada.locator(".dr-item", { hasText: sheetName }).first();
    await expect(adaRow).toBeVisible();
    await adaRow.getByRole("button", { name: `Actions for ${sheetName}` }).click();
    await ada.getByRole("menuitem", { name: "Version history & approvals" }).click();
    const adaDialog = ada.getByRole("dialog");
    await expect(adaDialog.getByRole("button", { name: "Approve", exact: true })).toBeVisible();
    await adaDialog.getByLabel("Approval comment").fill("First pass looks good");
    await adaDialog.getByRole("button", { name: "Approve", exact: true }).click();
    await expect(adaDialog.getByText("Approval recorded.")).toBeVisible();
    await expect(adaDialog.locator(".dr-approval-decision-approved")).toContainText("Approved");
    await adaDialog.getByRole("button", { name: "Close" }).click();

    // Step 4: Hedy edits the Sheet BEFORE Grace approves -> resets Ada's approval and bumps to Version 2!
    await call(hedy, "office.sheet.write", { id: sheetId, cell: "B2", rows: [[650]] });
    await visit(hedy, "#/files");
    const hedyRowAfterEdit = hedy.locator(".dr-item", { hasText: sheetName }).first();
    await hedyRowAfterEdit.getByRole("button", { name: `Actions for ${sheetName}` }).click();
    await hedy.getByRole("menuitem", { name: "Version history & approvals" }).click();
    const hedyResetDialog = hedy.getByRole("dialog");
    await expect(hedyResetDialog.getByText(/Reset 1 time\(s\) after edits — now reviewing version 2/)).toBeVisible();
    await expect(hedyResetDialog.locator(".dr-approval-decision-pending")).toHaveCount(2);
    await hedyResetDialog.getByRole("button", { name: "Close" }).click();

    // Step 5: Ada re-approves Version 2, then Grace approves Version 2 -> completes & locks automatically!
    await visit(ada, "#/shared");
    await ada.locator(".dr-item", { hasText: sheetName }).first().getByRole("button", { name: `Actions for ${sheetName}` }).click();
    await ada.getByRole("menuitem", { name: "Version history & approvals" }).click();
    const adaV2Dialog = ada.getByRole("dialog");
    await adaV2Dialog.getByLabel("Approval comment").fill("Updated 650 approved");
    await adaV2Dialog.getByRole("button", { name: "Approve", exact: true }).click();
    await expect(adaV2Dialog.getByText("Approval recorded.")).toBeVisible();
    await adaV2Dialog.getByRole("button", { name: "Close" }).click();

    await visit(grace, "#/shared");
    await grace.locator(".dr-item", { hasText: sheetName }).first().getByRole("button", { name: `Actions for ${sheetName}` }).click();
    await grace.getByRole("menuitem", { name: "Version history & approvals" }).click();
    const graceV2Dialog = grace.getByRole("dialog");
    await expect(graceV2Dialog.getByRole("button", { name: "Approve", exact: true })).toBeVisible();
    await graceV2Dialog.getByLabel("Approval comment").fill("Final sign-off");
    await graceV2Dialog.getByRole("button", { name: "Approve", exact: true }).click();
    await expect(graceV2Dialog.getByText("Locked after approval")).toBeVisible();
    await expect(graceV2Dialog.locator(".dr-approval-stamp").first()).toContainText(/Approved by Ada Lovelace, Grace Hopper on .*, version 2/);
    await graceV2Dialog.getByRole("button", { name: "Close" }).click();

    // Step 6: Hedy sees the Locked badge in Drive, unlocks with an audited reason, then edits to Version 3.
    await visit(hedy, "#/files");
    const lockedRow = hedy.locator(".dr-item", { hasText: sheetName }).first();
    await expect(lockedRow.locator(".dr-lock-badge")).toContainText("Locked");

    // Verify edit is blocked while locked.
    const blockedWrite = await hedy.request.post(api("capabilities/office.sheet.write"), {
      data: { id: sheetId, cell: "B2", rows: [[999]] },
    });
    expect(blockedWrite.status()).toBe(409);

    await lockedRow.getByRole("button", { name: `Actions for ${sheetName}` }).click();
    await hedy.getByRole("menuitem", { name: "Version history & approvals" }).click();
    const unlockDialog = hedy.getByRole("dialog");
    await expect(unlockDialog.getByText("Locked after approval")).toBeVisible();
    await unlockDialog.getByLabel("Reason for unlocking").fill("Applying Q4 tax adjustment");
    await unlockDialog.getByRole("button", { name: "Unlock file" }).click();
    await expect(unlockDialog.getByText("File unlocked and recorded in the audit log.")).toBeVisible();
    await expect(unlockDialog.getByText("Locked after approval")).toHaveCount(0);
    await unlockDialog.getByRole("button", { name: "Close" }).click();

    // Edit after unlock creates Version 3 while Version 2 keeps its permanent approval stamp!
    await call(hedy, "office.sheet.write", { id: sheetId, cell: "B2", rows: [[700]] });
    await visit(hedy, "#/files");
    const unlockedRow = hedy.locator(".dr-item", { hasText: sheetName }).first();
    await expect(unlockedRow.locator(".dr-lock-badge")).toHaveCount(0);
    await unlockedRow.getByRole("button", { name: `Actions for ${sheetName}` }).click();
    await hedy.getByRole("menuitem", { name: "Version history & approvals" }).click();
    const versionsDialog = hedy.getByRole("dialog");
    const versionItems = versionsDialog.locator(".dr-version-item");
    await expect(versionItems.filter({ hasText: "Version 3" })).toBeVisible();
    const v2Item = versionItems.filter({ hasText: "Version 2" });
    await expect(v2Item).toBeVisible();
    await expect(v2Item.locator(".dr-approval-stamp")).toContainText(/Approved by Ada Lovelace, Grace Hopper on .*, version 2/);
    await versionsDialog.getByRole("button", { name: "Close" }).click();
  } finally {
    if (sheetId) {
      await call(hedy, "drive.file.unlock", { id: sheetId, reason: "Test cleanup" }).catch(() => undefined);
      await remove(hedy, sheetId).catch(() => undefined);
    }
    await closeAccounts(pages);
  }
});
