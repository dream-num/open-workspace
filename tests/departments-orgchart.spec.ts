import { randomBytes } from "node:crypto";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { api, call, closeAccounts, PAGE, prepareAccounts, visit, workIn } from "./support/accounts";

/*
 * BP51 Step C — Org chart, PersonCard reporting chain, auto-synced department groups, and CSV dry-run import UI
 * (DEP-022, DEP-024, DEP-026, DEP-030; DAT-10, DAT-12) at 1440×900 desktop and 390×844 phone viewports in EN & zh-CN.
 */

const madePassword = () => `${randomBytes(24).toString("base64url")}A1!`;

async function inviteMember(browser: Browser, admin: Page, email: string, name: string) {
  const invited = await call<{ link: string }>(admin, "organization.invitation.create", { email, role: "member", link: true });
  const token = /#\/join\/([\w-]+)/.exec(invited.link)![1];
  const context = await browser.newContext();
  const page = await context.newPage();
  const created = await page.request.post(api("account/create"), { data: { token, name, password: madePassword() }, headers: { origin: PAGE } });
  expect(created.ok(), await created.text()).toBe(true);
  const session = await (await page.request.get(api("session"))).json() as { principal: { user: { id: string } } };
  await context.close();
  return { id: session.principal.user.id, name, email };
}

test("BP51 Step C: Org chart navigation, PersonCard reporting chain, auto-synced department groups and CSV dry-run import at desktop and mobile", async ({ browser }) => {
  test.setTimeout(180_000);
  const pages = await prepareAccounts(browser);
  const [hedy] = pages;
  const invitedIds: string[] = [];
  try {
    const stamp = Date.now();
    const org = await call<{ id: string }>(hedy, "organization.organization.create", {
      name: `OrgChart Org ${stamp}`,
    });
    await workIn(hedy, org.id);

    const elena = await inviteMember(browser, hedy, `elena.oc.${stamp}@example.com`, "Elena Vance");
    const marcus = await inviteMember(browser, hedy, `marcus.oc.${stamp}@example.com`, "Marcus Chen");
    invitedIds.push(elena.id, marcus.id);
    const me = await call<{ userId: string; email?: string }[]>(hedy, "organization.member.list");
    const hedyMember = me.find((m) => m.userId !== elena.id && m.userId !== marcus.id)!;

    // 1. Open Admin › Directory › Departments and run CSV Dry-Run Import UI!
    await visit(hedy, "#/admin/p/organization.units");
    await expect(hedy.getByRole("heading", { name: "Departments", level: 1 })).toBeVisible();

    await hedy.getByRole("button", { name: "Import CSV" }).click();
    const csvDialog = hedy.getByRole("dialog", { name: "Import departments & members (CSV)" });
    await expect(csvDialog).toBeVisible();

    const csvText = [
      "department_path,department_code,email,title,manager_id,employee_id,cost_center",
      `/Sales,SLS,${hedyMember.email ?? ""},VP Sales,,E-100,CC-SLS`,
      `/Sales/East,SLS-E,${elena.email},Sales Director,${hedyMember.userId},E-101,CC-SLS`,
      `/Sales/East,SLS-E,${marcus.email},Account Executive,${elena.id},E-102,CC-SLS`,
    ].join("\n");
    await csvDialog.getByLabel("CSV content").fill(csvText);

    // Dry run preview first: zero writes yet!
    await csvDialog.getByRole("button", { name: "Preview dry run" }).click();
    await expect(csvDialog.getByText(/Dry-run preview: 2 to create/)).toBeVisible();
    await expect(csvDialog.getByRole("table", { name: "Planned changes" })).toContainText("/Sales/East");

    // Apply import!
    await csvDialog.getByRole("button", { name: "Apply import" }).click();
    await expect(csvDialog.getByText(/Import applied: 2 created/)).toBeVisible();
    await csvDialog.getByRole("button", { name: "Cancel" }).click();
    await expect(csvDialog).toBeHidden();

    // Verify imported tree and auto-synced department groups card!
    const tree = hedy.getByRole("tree", { name: "Department tree" });
    await expect(tree).toContainText("Sales");
    await tree.getByRole("button", { name: /^Sales\b/ }).click();
    await expect(hedy.getByRole("heading", { name: "Sales", level: 2 })).toBeVisible();
    await expect(hedy.getByText("Auto-synced · Read-only")).toBeVisible();

    // 2. Hover/focus Elena Vance's name to verify enhanced PersonCard (title, dept path, manager, direct reports)!
    const membersTable = hedy.getByRole("table", { name: "Members" });
    await expect(membersTable).toContainText("Elena Vance");
    const elenaTrigger = membersTable.getByText("Elena Vance", { exact: true }).first();
    await elenaTrigger.focus();
    const personCard = hedy.getByRole("dialog", { name: "Elena Vance" });
    await expect(personCard).toBeVisible();
    await expect(personCard).toContainText("Sales Director");
    await expect(personCard).toContainText("Department: /Sales/East");
    await expect(personCard).toContainText("Reports to Hedy Lamarr");
    await expect(personCard).toContainText("1 direct report");
    await hedy.keyboard.press("Escape");
    await expect(personCard).toBeHidden();

    // 3. Follow the auto-synced "This department and below" group link -> Groups page shows read-only Department badge!
    await hedy.getByRole("link", { name: "This department and below" }).click();
    await expect(hedy.getByRole("heading", { name: "Sales and below", level: 1 })).toBeVisible();
    await expect(hedy.getByText("This group is automatically synchronized from the department tree.")).toBeVisible();
    await expect(hedy.getByRole("table", { name: "Members" })).toContainText("Elena Vance");
    await expect(hedy.getByRole("table", { name: "Members" })).toContainText("Marcus Chen");
    // No manual Edit/Delete buttons for department groups.
    await expect(hedy.getByRole("button", { name: "Delete group" })).toHaveCount(0);

    // 4. Open interactive Org Chart (`#/admin/p/organization.orgchart`) at 1440×900 desktop!
    await hedy.setViewportSize({ width: 1440, height: 900 });
    await visit(hedy, `#/admin/p/organization.orgchart/${encodeURIComponent(marcus.id)}`);
    await expect(hedy.getByRole("heading", { name: "Org chart", level: 1 })).toBeVisible();
    await expect(hedy.getByRole("article", { name: "Marcus Chen" })).toContainText("Account Executive");
    await expect(hedy.getByRole("article", { name: "Marcus Chen" })).toContainText("/Sales/East");
    await expect(hedy.getByRole("article", { name: "Marcus Chen" })).toContainText("E-102");

    // Reporting chain shows Hedy Lamarr -> Elena Vance above Marcus; click Elena to navigate up!
    const chain = hedy.getByRole("region", { name: "Reporting chain" });
    await expect(chain).toContainText("Hedy Lamarr");
    await expect(chain).toContainText("Elena Vance");
    await chain.getByRole("button", { name: /Elena Vance/ }).click();
    await expect(hedy.getByRole("article", { name: "Elena Vance" })).toBeVisible();
    await expect(hedy.getByRole("region", { name: "Direct reports" })).toContainText("Marcus Chen");

    // Collapse & expand direct reports!
    await hedy.getByRole("button", { name: "Hide direct reports" }).click();
    await expect(hedy.getByRole("region", { name: "Direct reports" })).not.toContainText("Marcus Chen");
    await hedy.getByRole("button", { name: "Show direct reports" }).click();
    await expect(hedy.getByRole("region", { name: "Direct reports" })).toContainText("Marcus Chen");

    // Filter by department!
    await hedy.getByLabel("Filter by department").selectOption({ label: "/Sales/East" });
    await expect(hedy.getByRole("heading", { name: "Org chart", level: 1 })).toBeVisible();

    // 5. Mobile viewport 390×844 layout & zero horizontal overflow!
    await hedy.setViewportSize({ width: 390, height: 844 });
    await expect(hedy.getByRole("heading", { name: "Org chart", level: 1 })).toBeVisible();
    const overflow = await hedy.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(4);

    // 6. Verify Simplified Chinese (`zh-CN`) localization on Org Chart!
    const beforeLocale = (await call<{ preferences: { uiLocale: { version: number } } }>(hedy, "localization.preferences.get", {})).preferences;
    await call(hedy, "localization.preferences.update", { changes: { uiLocale: { value: "zh-CN", expectedVersion: beforeLocale.uiLocale.version } } });
    await hedy.reload();
    await expect(hedy.getByRole("heading", { name: "组织架构图", level: 1 })).toBeVisible();
    await expect(hedy.getByLabel("按部门筛选")).toBeVisible();
  } finally {
    const afterLocale = (await call<{ preferences: { uiLocale: { version: number } } }>(hedy, "localization.preferences.get", {}).catch(() => undefined))?.preferences;
    if (afterLocale?.uiLocale) {
      await call(hedy, "localization.preferences.update", { changes: { uiLocale: { value: "en-US", expectedVersion: afterLocale.uiLocale.version } } }).catch(() => undefined);
    }
    await workIn(hedy, "default").catch(() => undefined);
    for (const userId of invitedIds) {
      await call(hedy, "organization.member.remove", { userId }).catch(() => undefined);
    }
    await closeAccounts(pages);
  }
});
