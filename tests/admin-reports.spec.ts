import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { api, call, closeAccounts, prepareAccounts, visit } from "./support/accounts";
import { SERVER, startEmpty } from "./support/workspace";

/*
 * BP16: Admin Reporting › Reports (organization trend summary, app adoption, member/admin activity + CSV export),
 * Security › Alert center (evaluate, triage with assignee/note, link to filtered investigation), and
 * Reporting › Audit and investigation (free-text search & record drill-down), verified in Chrome at
 * desktop (1440x900) and phone (390x844) viewports.
 */

test("an administrator reviews organization trends, app adoption, and member activity reports and exports CSV", async ({ page, request }) => {
  await startEmpty({ request });

  // Generate Drive create + download + admin activity in the workspace.
  const made = await request.post(`${SERVER}/workspace-api/files`, {
    data: { kind: "upload", name: "Quarterly-Report.txt", parentId: null, mediaType: "text/plain", size: 8 },
  });
  expect(made.status()).toBe(201);
  const file = (await made.json()) as { id: string };
  expect((await request.put(`${SERVER}/workspace-api/files/${file.id}/bytes`, {
    data: Buffer.from("Q4-Sales"), headers: { "content-type": "application/octet-stream" },
  })).ok()).toBe(true);
  expect((await request.get(`${SERVER}/workspace-api/files/${file.id}/content`)).ok()).toBe(true);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/#/admin");
  await page.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "Reports", exact: true }).click();

  // 1. Organization trend summary tab: single-user local workspace (< S.1 minimum group size 10) suppresses aggregate trends.
  await expect(page.getByRole("heading", { name: "Reports", exact: true })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: /Fewer than 10 people/i })).toBeVisible();

  // 2. Organization-level app adoption tab: also suppressed when headcount is below the S.1 floor.
  await page.getByRole("tab", { name: "App adoption", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: /Fewer than 10 people/i })).toBeVisible();

  // 3. Member & admin activity tab + role filter + CSV download.
  await page.getByRole("tab", { name: "Member & admin activity", exact: true }).click();
  const activityTable = page.getByRole("table", { name: "Member & admin activity" });
  await expect(activityTable).toBeVisible();
  await expect(activityTable.getByRole("row").filter({ hasText: "local-user" }).first()).toBeVisible();

  const [csv] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Export CSV", exact: true }).click(),
  ]);
  expect(csv.suggestedFilename()).toMatch(/^activity-\d{4}-\d{2}-\d{2}-\d{4}-\d{2}-\d{2}\.csv$/);
  const content = await readFile(await csv.path(), "utf8");
  expect(content.split("\r\n")[0]).toBe("actor_id,actor_name,actor_kind,role,total_actions,succeeded_actions,refused_actions,admin_actions,apps_used,last_active_at");
  expect(content).toContain("local-user");

  // 4. Phone viewport (390x844) must not overflow horizontally.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator("html")).toHaveAttribute("data-form-factor", "mobile");
  await expect(activityTable).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(2);
});

test("an administrator reviews full trends and app adoption tables when organization headcount meets minimum group size", async ({ browser }) => {
  const pages = await prepareAccounts(browser, "Grace Hopper");
  const [hedy] = pages;
  const importedUserIds: string[] = [];
  try {
    const stamp = Date.now().toString(36);
    const existing = await call<{ userId: string; state: string; role: string }[]>(hedy, "organization.member.list", {});
    const activeNonGuest = existing.filter((m) => m.state === "active" && m.role !== "guest").length;
    if (activeNonGuest < 10) {
      const needed = 10 - activeNonGuest;
      const csvLines = ["email,name,role"];
      for (let i = 1; i <= needed; i++) {
        csvLines.push(`reports-cohort-${stamp}-${i}@example.com,Cohort Member ${i},member`);
      }
      const imported = await call<{ rows: { userId?: string; action: string }[] }>(hedy, "organization.member.import.csv", {
        csv: csvLines.join("\n"),
        dryRun: false,
      });
      for (const row of imported.rows) {
        if (row.userId && row.action === "create") importedUserIds.push(row.userId);
      }
    }

    const made = await hedy.request.post(api("files"), {
      data: { kind: "upload", name: `Cohort-Report-${stamp}.txt`, parentId: null, mediaType: "text/plain", size: 8 },
    });
    expect(made.status()).toBe(201);
    const file = (await made.json()) as { id: string };
    expect((await hedy.request.put(api(`files/${file.id}/bytes`), {
      data: Buffer.from("Q4-Sales"), headers: { "content-type": "application/octet-stream" },
    })).ok()).toBe(true);

    await hedy.setViewportSize({ width: 1440, height: 900 });
    await visit(hedy, "#/admin");
    await hedy.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "Reports", exact: true }).click();
    await expect(hedy.getByRole("heading", { name: "Reports", exact: true })).toBeVisible();
    await expect(hedy.getByLabel("Organization trend summary")).toBeVisible();
    await expect(hedy.getByRole("table", { name: "Daily trend" })).toBeVisible();

    await hedy.getByRole("tab", { name: "App adoption", exact: true }).click();
    const appsTable = hedy.getByRole("table", { name: "App adoption" });
    await expect(appsTable).toBeVisible();
    await expect(appsTable.getByRole("row").filter({ hasText: "Drive" }).first()).toBeVisible();
  } finally {
    for (const userId of importedUserIds) {
      await call(hedy, "organization.member.remove", { userId }).catch(() => undefined);
    }
    await closeAccounts(pages);
  }
});

test("an administrator evaluates and triages security alerts in Alert center and investigates matching audit logs", async ({ page, request }) => {
  await startEmpty({ request });

  // Trigger a security-relevant event: request an organization data export (raises data_export_requested alert).
  const exported = await request.post(`${SERVER}/workspace-api/capabilities/admin.export.create`, {
    data: { apps: ["drive"] },
  });
  expect(exported.status()).toBe(200);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/#/admin");
  await page.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "Alert center", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Alert center", exact: true })).toBeVisible();

  // Evaluate on demand so the alert appears immediately regardless of worker polling cadence.
  await page.getByRole("button", { name: "Evaluate now", exact: true }).click();
  const alertsTable = page.getByRole("table", { name: "Alert center" });
  const alertRow = alertsTable.getByRole("row").filter({ hasText: "Organization data export requested" }).first();
  await expect(alertRow).toBeVisible();

  // Triage the alert: Acknowledge with assignee & resolution note.
  await alertRow.getByRole("button", { name: "Triage", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Organization data export requested" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Triage status", { exact: true }).selectOption("acknowledged");
  await dialog.getByLabel("Assignee", { exact: true }).fill("local-user");
  await dialog.getByLabel("Resolution note", { exact: true }).fill("Verified scheduled quarterly backup export.");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(alertRow.getByText("Acknowledged", { exact: true })).toBeVisible();
  await expect(alertRow.getByText("Assigned to local-user", { exact: true })).toBeVisible();

  // Jump straight from Alert center to filtered Audit and investigation console.
  await alertRow.getByRole("link", { name: "Investigate", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Audit and investigation", exact: true })).toBeVisible();
  await expect(page.getByLabel("Kind", { exact: true })).toHaveValue("admin.export.");
  const auditTable = page.getByRole("table", { name: "Audit and investigation" });
  const exportAuditRow = auditTable.getByRole("row").filter({ hasText: "admin.export.create" }).first();
  await expect(exportAuditRow).toBeVisible();

  // Test free-text search and Inspect drill-down dialog in Investigation Console.
  await page.getByRole("textbox", { name: "Search", exact: true }).fill("admin.export.create");
  await expect(exportAuditRow).toBeVisible();
  await exportAuditRow.getByRole("button", { name: "Inspect", exact: true }).click();
  const inspectDialog = page.getByRole("dialog", { name: "admin.export.create" });
  await expect(inspectDialog).toBeVisible();
  await expect(inspectDialog.getByText("Request ID", { exact: true })).toBeVisible();
  await inspectDialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(inspectDialog).toBeHidden();

  // Phone viewport (390x844) on Alert center must not overflow horizontally.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#/admin/p/console.alerts");
  await expect(page.locator("html")).toHaveAttribute("data-form-factor", "mobile");
  await expect(page.getByRole("heading", { name: "Alert center", exact: true })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(2);
});
