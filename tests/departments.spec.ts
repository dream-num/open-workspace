import { randomBytes } from "node:crypto";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { openAdminPage } from "./support/admin";
import { api, call, closeAccounts, PAGE, prepareAccounts, visit, workIn } from "./support/accounts";

/*
 * BP51 Step A — Admin › Directory › Departments (DAT-04; DEP-030).
 * Uses an isolated organization so other tests on the shared accounts server are unaffected.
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

test("DAT-04: an administrator builds a 3-level department tree, assigns heads, primary/secondary membership and profile, and moves a subtree", async ({ browser }) => {
  test.setTimeout(120_000);
  const pages = await prepareAccounts(browser);
  const [hedy] = pages;
  const invitedIds: string[] = [];
  try {
    const stamp = Date.now();
    const org = await call<{ id: string }>(hedy, "organization.organization.create", {
      name: `Departments Org ${stamp}`,
    });
    await workIn(hedy, org.id);

    const grace = await inviteMember(browser, hedy, `grace.dept.${stamp}@example.com`, "Grace Hopper");
    invitedIds.push(grace.id);

    // Open Admin › Directory › Departments
    await visit(hedy, "#/admin");
    await openAdminPage(hedy, "Directory", "Departments");
    await expect(hedy.getByRole("heading", { name: "Departments", level: 1 })).toBeVisible();
    await expect(hedy.getByText("No departments yet.")).toBeVisible();

    // Create top-level Engineering
    await hedy.getByRole("button", { name: "Add department" }).click();
    let dialog = hedy.getByRole("dialog", { name: "Add department" });
    await dialog.getByLabel("Name").fill("Engineering");
    await dialog.getByLabel("Department code (optional)").fill("ENG");
    await dialog.getByRole("button", { name: "Create" }).click();
    await expect(dialog).toBeHidden();
    await expect(hedy.getByRole("heading", { name: "Engineering", level: 2 })).toBeVisible();

    // Add sub-department Platform under Engineering (level 2)
    await hedy.getByRole("button", { name: "Add sub-department" }).click();
    dialog = hedy.getByRole("dialog", { name: "Add sub-department under Engineering" });
    await dialog.getByLabel("Name").fill("Platform");
    await dialog.getByRole("button", { name: "Create" }).click();
    await expect(dialog).toBeHidden();
    await expect(hedy.getByText("/Engineering/Platform")).toBeVisible();

    // Add sub-department Core under Platform (level 3)
    await hedy.getByRole("button", { name: "Add sub-department" }).click();
    dialog = hedy.getByRole("dialog", { name: "Add sub-department under Platform" });
    await dialog.getByLabel("Name").fill("Core");
    await dialog.getByRole("button", { name: "Create" }).click();
    await expect(dialog).toBeHidden();
    await expect(hedy.getByText("/Engineering/Platform/Core")).toBeVisible();

    // Create second top-level department Sales
    await hedy.getByRole("button", { name: "Add department" }).click();
    dialog = hedy.getByRole("dialog", { name: "Add department" });
    await dialog.getByLabel("Name").fill("Sales");
    await dialog.getByLabel("Department code (optional)").fill("SLS");
    await dialog.getByRole("button", { name: "Create" }).click();
    await expect(dialog).toBeHidden();
    await expect(hedy.getByRole("heading", { name: "Sales", level: 2 })).toBeVisible();

    // Select Engineering in tree and assign Hedy as department head
    const tree = hedy.getByRole("tree", { name: "Department tree" });
    await tree.getByRole("button", { name: /^Engineering\b/ }).click();
    await expect(hedy.getByRole("heading", { name: "Engineering", level: 2 })).toBeVisible();
    await hedy.getByRole("button", { name: "Manage heads" }).click();
    dialog = hedy.getByRole("dialog", { name: "Heads of Engineering" });
    await dialog.getByRole("checkbox", { name: /Hedy/ }).check();
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toBeHidden();
    await expect(hedy.locator(".og-dept-heads")).toContainText("Hedy");

    // Select Core and assign Grace with primary=Core and secondary=Sales
    await tree.getByRole("button", { name: /^Core\b/ }).click();
    await expect(hedy.getByText("/Engineering/Platform/Core")).toBeVisible();
    await hedy.getByRole("button", { name: "Assign member" }).click();
    dialog = hedy.getByRole("dialog", { name: "Assign member" });
    await dialog.getByLabel("Member").selectOption(grace.id);
    await dialog.getByLabel("Primary department").selectOption({ label: "/Engineering/Platform/Core" });
    await dialog.getByRole("checkbox", { name: "/Sales" }).check();
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toBeHidden();

    // Grace appears in Core with Primary badge and "No manager" before manager assignment; edit her title and manager
    const membersTable = hedy.getByRole("table", { name: "Members" });
    const graceRow = membersTable.getByRole("row").filter({ hasText: "Grace Hopper" });
    await expect(graceRow).toContainText("Primary");
    await expect(graceRow).toContainText("No manager");
    await expect(hedy.getByRole("heading", { name: "Department administrators" })).toBeVisible();
    await expect(tree.locator("[draggable='true']").first()).toBeVisible();
    await graceRow.getByRole("button", { name: "Edit profile" }).click();
    dialog = hedy.getByRole("dialog", { name: "Profile for Grace Hopper" });
    await dialog.getByLabel("Job title").fill("Staff Engineer");
    await dialog.getByLabel("Manager").selectOption({ index: 1 });
    await dialog.getByLabel("Employee ID").fill("E-42");
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toBeHidden();
    await expect(graceRow).toContainText("Staff Engineer");
    await expect(graceRow).toContainText("Hedy");

    // Verify Include sub-departments toggle on Engineering
    await tree.getByRole("button", { name: /^Engineering\b/ }).click();
    await expect(hedy.getByRole("table", { name: "Members" })).toContainText("Grace Hopper");
    await hedy.getByLabel("Include sub-departments").uncheck();
    await expect(hedy.getByText("No members in this view.")).toBeVisible();
    await hedy.getByLabel("Include sub-departments").check();
    await expect(hedy.getByRole("table", { name: "Members" })).toContainText("Grace Hopper");

    // Move Platform subtree under Sales and verify rewritten paths
    await tree.getByRole("button", { name: /^Platform\b/ }).click();
    await hedy.getByRole("button", { name: "Move" }).click();
    dialog = hedy.getByRole("dialog", { name: "Move Platform" });
    await dialog.getByLabel("Destination parent").selectOption({ label: "/Sales" });
    await dialog.getByRole("button", { name: "Move" }).click();
    await expect(dialog).toBeHidden();
    await expect(hedy.getByText("/Sales/Platform", { exact: true })).toBeVisible();

    await tree.getByRole("button", { name: /^Core\b/ }).click();
    await expect(hedy.locator(".og-dept-meta")).toContainText("/Sales/Platform/Core");

    // Search filters the tree
    await hedy.getByLabel("Search departments").fill("Core");
    await expect(tree.getByRole("button", { name: /^Core\b/ })).toBeVisible();
    await expect(tree.getByRole("button", { name: /^Engineering\b/ })).toBeHidden();
  } finally {
    await workIn(hedy, "default").catch(() => undefined);
    for (const userId of invitedIds) {
      await call(hedy, "organization.member.remove", { userId }).catch(() => undefined);
    }
    await closeAccounts(pages);
  }
});
