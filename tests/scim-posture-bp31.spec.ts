import { expect, test } from "@playwright/test";
import { call, closeAccounts, prepareAccounts, visit, workIn } from "./support/accounts";

const SCIM_CONTENT_TYPE = "application/scim+json";
const SCIM_BASE = "/workspace-api/scim/v2";
const SCIM_USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
const SCIM_ENTERPRISE_SCHEMA = "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User";

/*
 * BP31 end-to-end browser acceptance (IDP-AT-01 to IDP-AT-04):
 *  1. Admin › Security › SCIM provisioning: create bearer token (one-time dialog), verify live SCIM 2.0
 *     provisioning call, and revoke token immediately.
 *  2. Admin › Directory › Bulk CSV import: paste CSV with valid rows and a formula-injection row,
 *     preview dry run, apply import, and confirm onboarded member in Users.
 *  3. Admin › Security › Security posture: inspect score gauge and prioritized recommendations, follow
 *     deep link, harden 2-Step Verification, re-evaluate, and observe score increase.
 *  4. Verify zero horizontal overflow on both desktop (1440x900) and mobile (390x844) viewports.
 */

async function assertNoOverflow(page: import("@playwright/test").Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(2);
}

test("BP31: an administrator manages SCIM 2.0 tokens, runs a bulk CSV import with dry run, and improves live Security posture score", async ({ browser }) => {
  test.setTimeout(120_000);
  const stamp = Date.now();
  const pages = await prepareAccounts(browser);
  const [hedy] = pages;

  try {
    // Isolate test state in a fresh organization.
    const organization = await call<{ id: string }>(hedy, "organization.organization.create", {
      name: `BP31 Org ${stamp}`,
    });
    await workIn(hedy, organization.id);

    // 1. Admin › Security › SCIM provisioning (desktop 1440x900)
    await hedy.setViewportSize({ width: 1440, height: 900 });
    await visit(hedy, "#/admin");
    await hedy.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "SCIM provisioning", exact: true }).click();
    await expect(hedy.getByRole("heading", { name: "SCIM provisioning", level: 1 })).toBeVisible();
    await expect(hedy.getByLabel("SCIM 2.0 base URL", { exact: true })).toContainText(SCIM_BASE);
    await expect(hedy.getByRole("heading", { name: "Department tree ownership" })).toBeVisible();
    await expect(hedy.getByLabel("SCIM manages the department tree")).toBeVisible();
    await assertNoOverflow(hedy);

    // Create a SCIM bearer token and capture one-time secret from dialog.
    await hedy.getByRole("button", { name: "Create SCIM token" }).click();
    const createDialog = hedy.getByRole("dialog", { name: "Create SCIM bearer token" });
    await createDialog.getByLabel("Token name", { exact: true }).fill("Okta E2E");
    await createDialog.getByRole("button", { name: "Create SCIM token" }).click();

    const issuedDialog = hedy.getByRole("dialog", { name: "SCIM token for Okta E2E" });
    await expect(issuedDialog.getByRole("alert")).toContainText("shown only this once");
    const bearerToken = (await issuedDialog.getByLabel("SCIM bearer token", { exact: true }).textContent())!.trim();
    expect(bearerToken).toMatch(/^owscim_[a-f0-9]{16}_/);
    const scimBaseUrl = (await hedy.getByLabel("SCIM 2.0 base URL", { exact: true }).textContent())!.trim();
    await issuedDialog.getByRole("button", { name: "Done" }).click();
    // Raw bearer token must disappear once dialog closes.
    await expect(hedy.getByText(bearerToken)).toHaveCount(0);

    // Exercise live SCIM 2.0 /ServiceProviderConfig and POST /Users using the issued token.
    const spcRes = await hedy.request.get(`${scimBaseUrl}/ServiceProviderConfig`, {
      headers: { Authorization: `Bearer ${bearerToken}` },
    });
    expect(spcRes.status()).toBe(200);
    expect(spcRes.headers()["content-type"]).toContain(SCIM_CONTENT_TYPE);

    const scimUserEmail = `scim-user-${stamp}@acme.example`;
    const postUserRes = await hedy.request.post(`${scimBaseUrl}/Users`, {
      headers: { Authorization: `Bearer ${bearerToken}`, "Content-Type": SCIM_CONTENT_TYPE },
      data: JSON.stringify({
        schemas: [SCIM_USER_SCHEMA, SCIM_ENTERPRISE_SCHEMA],
        externalId: `ext-${stamp}`,
        userName: scimUserEmail,
        displayName: "Scim Synced User",
        title: "Solutions Architect",
        active: true,
        [SCIM_ENTERPRISE_SCHEMA]: { department: "/Solutions/West" },
      }),
    });
    expect(postUserRes.status()).toBe(201);

    // Revoke SCIM token in UI and verify immediate 401 rejection.
    await hedy.getByRole("button", { name: "Revoke Okta E2E" }).click();
    const revokeDialog = hedy.getByRole("dialog", { name: "Revoke Okta E2E?" });
    await revokeDialog.getByRole("button", { name: "Revoke" }).click();
    await expect(hedy.getByRole("table", { name: "Bearer tokens" })).toContainText("Revoked");

    const afterRevokeRes = await hedy.request.get(`${scimBaseUrl}/ServiceProviderConfig`, {
      headers: { Authorization: `Bearer ${bearerToken}` },
    });
    expect(afterRevokeRes.status()).toBe(401);

    // 2. Admin › Directory › Bulk CSV import wizard
    await hedy.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "Bulk CSV import", exact: true }).click();
    await expect(hedy.getByRole("heading", { name: "Bulk CSV import", level: 1 })).toBeVisible();
    await assertNoOverflow(hedy);

    const csvEmail = `csv-member-${stamp}@acme.example`;
    const csvContent = [
      "email,name,role,status,title,department,groups",
      `${csvEmail},CSV Onboarded User,member,active,Product Manager,/Product/Core,Product;Launch`,
      `bad-${stamp}@acme.example,=SUM(A1:A2),member,active,Bad,/Product,`,
    ].join("\n");
    await hedy.getByLabel("CSV content", { exact: true }).fill(csvContent);
    await hedy.getByRole("button", { name: "Preview import (dry run)" }).click();

    await expect(hedy.getByRole("heading", { name: "Dry-run preview" })).toBeVisible();
    const previewTable = hedy.getByRole("table", { name: "Dry-run preview" });
    await expect(previewTable).toContainText(csvEmail);
    await expect(previewTable).toContainText("Create");
    await expect(previewTable).toContainText("Error");
    await expect(previewTable).toContainText("formula");

    await hedy.getByRole("button", { name: "Apply 1 change(s)" }).click();
    await expect(hedy.getByRole("heading", { name: "Import applied" })).toBeVisible();

    // Confirm both SCIM-provisioned and CSV-imported users appear in Admin › Directory › Users.
    await hedy.getByRole("link", { name: "Back to Users" }).click();
    const usersTable = hedy.getByRole("table", { name: "Users" });
    await expect(usersTable).toContainText("Scim Synced User");
    await expect(usersTable).toContainText("CSV Onboarded User");

    // 3. Admin › Security › Security posture dashboard
    await hedy.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "Security posture", exact: true }).click();
    await expect(hedy.getByRole("heading", { name: "Security posture", level: 1 })).toBeVisible();
    await assertNoOverflow(hedy);

    const gauge = hedy.locator(".sp-gauge-value");
    await expect(gauge).toBeVisible();
    const initialScore = Number.parseInt((await gauge.textContent())!.trim(), 10);
    expect(initialScore).toBeGreaterThanOrEqual(0);
    expect(initialScore).toBeLessThan(100);

    // Follow remediation deep link on the MFA recommendation card.
    const mfaCard = hedy.locator(".sp-card", { hasText: "Enforce 2-Step Verification" });
    await expect(mfaCard).toContainText("Action needed");
    await mfaCard.getByRole("link", { name: "Review & fix" }).click();
    await expect(hedy.getByRole("heading", { name: "Authentication", level: 1 })).toBeVisible();

    // Harden 2-Step Verification and return to Security posture to verify score increases.
    await call(hedy, "admin.setting.change", { key: "identity.secondStep", value: "required", expectedVersion: 0 });
    await visit(hedy, "#/admin/p/console.posture");
    await expect(hedy.getByRole("heading", { name: "Security posture", level: 1 })).toBeVisible();
    await hedy.getByRole("button", { name: "Re-evaluate" }).click();
    await expect(hedy.locator(".sp-card", { hasText: "Enforce 2-Step Verification" })).toContainText("Pass");
    const updatedScore = Number.parseInt((await gauge.textContent())!.trim(), 10);
    expect(updatedScore).toBeGreaterThan(initialScore);

    // 4. Mobile 390x844 viewport check across all three BP31 Admin pages: zero horizontal overflow.
    await hedy.setViewportSize({ width: 390, height: 844 });
    for (const route of ["#/admin/p/console.posture", "#/admin/p/identity.scim", "#/admin/p/organization.csvImport"]) {
      await visit(hedy, route);
      await expect(hedy.locator(".ad-main h1")).toBeVisible();
      await assertNoOverflow(hedy);
    }
  } finally {
    await closeAccounts(pages);
  }
});
