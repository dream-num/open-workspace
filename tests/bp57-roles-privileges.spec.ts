import { randomBytes } from "node:crypto";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { api, call, closeAccounts, PAGE, prepareAccounts, visit, workIn } from "./support/accounts";

/*
 * BP57 Steps A & B E2E — Admin › Account › Admin roles (8 prebuilt roles, custom role creation with
 * module-grouped privilege picker, scoped department assignment, scoped console access, revocation)
 * and Admin › Directory › Organization roles (functional role with DoA approval limit, department
 * holder with inheritance, interactive resolution test, Separation of Duties conflict enforcement),
 * desktop (1440x900) & mobile (390x844) layout checks, and zh-CN labels (ROL-BP-AT-01 to ROL-BP-AT-04).
 */

const madePassword = () => `${randomBytes(24).toString("base64url")}A1!`;

async function inviteAndSignIn(browser: Browser, admin: Page, email: string, name: string) {
  const invited = await call<{ link: string }>(admin, "organization.invitation.create", { email, role: "member", link: true });
  const token = /#\/join\/([\w-]+)/.exec(invited.link)![1];
  const context = await browser.newContext();
  const page = await context.newPage();
  const created = await page.request.post(api("account/create"), {
    data: { token, name, password: madePassword() },
    headers: { origin: PAGE },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const session = await (await page.request.get(api("session"))).json() as { principal: { user: { id: string } } };
  return { id: session.principal.user.id, name, email, page, context };
}

async function assertNoHorizontalOverflow(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await page.waitForTimeout(150);
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(metrics.scrollWidth, `Horizontal overflow at ${width}x${height}`).toBeLessThanOrEqual(metrics.innerWidth + 1);
}

test("ROL-BP-AT-01 to ROL-BP-AT-04: prebuilt & custom admin roles, scoped assignments, organization roles, inheritance resolution and SoD enforcement", async ({ browser }) => {
  test.setTimeout(180_000);
  const pages = await prepareAccounts(browser);
  const [hedy] = pages;
  const extraContexts: Array<Awaited<ReturnType<Browser["newContext"]>>> = [];
  try {
    const stamp = Date.now();
    const org = await call<{ id: string }>(hedy, "organization.organization.create", {
      name: `BP57 Roles Org ${stamp}`,
    });
    await workIn(hedy, org.id);

    const grace = await inviteAndSignIn(browser, hedy, `grace.bp57.${stamp}@example.com`, "Grace SalesOps");
    const alice = await inviteAndSignIn(browser, hedy, `alice.bp57.${stamp}@example.com`, "Alice Finance");
    extraContexts.push(grace.context, alice.context);

    // Seed department tree: /Sales -> /Sales/East
    const sales = await call<{ id: string }>(hedy, "organization.department.create", { name: "Sales", code: "SLS" });
    const east = await call<{ id: string }>(hedy, "organization.department.create", { name: "East", parentId: sales.id });

    // =========================================================================
    // 1. Admin › Account › Admin roles — 8 prebuilt roles, custom role, scoped assign & revoke
    // =========================================================================
    await visit(hedy, "#/admin/p/console.roles");
    const adminRolesSection = hedy.getByRole("region", { name: "Administrator roles" });
    await expect(adminRolesSection).toBeVisible();
    const adminRolesTable = adminRolesSection.getByRole("table", { name: "Administrator roles" });
    for (const prebuiltName of [
      "Super administrator",
      "User management",
      "Groups",
      "Help desk",
      "Security",
      "Services",
      "Audit reader",
      "Department administrator",
    ]) {
      await expect(adminRolesTable).toContainText(prebuiltName);
    }

    // Create custom role `Sales Chat Ops` with `chat.policy.manage` + `audit.read`
    await adminRolesSection.getByRole("button", { name: "Create custom role" }).click();
    const roleDialog = hedy.getByRole("dialog", { name: "Create custom role" });
    await roleDialog.getByRole("textbox", { name: "Name", exact: true }).fill("Sales Chat Ops");
    await roleDialog.getByRole("textbox", { name: "Description", exact: true }).fill("Chat policy and Sales audit");
    await roleDialog.getByRole("searchbox", { name: "Filter privileges", exact: true }).fill("chat.policy.manage");
    await roleDialog.getByRole("checkbox").first().check();
    await roleDialog.getByRole("searchbox", { name: "Filter privileges", exact: true }).fill("audit.read");
    await roleDialog.getByRole("checkbox").first().check();
    await roleDialog.getByRole("button", { name: "Save" }).click();
    await expect(roleDialog).toBeHidden();
    await expect(adminRolesTable).toContainText("Sales Chat Ops");

    // Assign `Sales Chat Ops` to Grace scoped to /Sales and below
    const assignmentsSection = hedy.getByRole("region", { name: "Administrator role assignments" });
    await assignmentsSection.getByRole("button", { name: "Assign admin role" }).click();
    const assignDialog = hedy.getByRole("dialog", { name: "Assign admin role" });
    await assignDialog.getByRole("combobox", { name: "Role", exact: true }).selectOption({ label: "Sales Chat Ops" });
    await assignDialog.getByRole("combobox", { name: "Administrator", exact: true }).selectOption(grace.id);
    await assignDialog.getByRole("combobox", { name: "Scope", exact: true }).selectOption("department");
    await assignDialog.getByRole("combobox", { name: "Department scope", exact: true }).selectOption(sales.id);
    await assignDialog.getByRole("button", { name: "Save" }).click();
    await expect(assignDialog).toBeHidden();
    const assignTable = assignmentsSection.getByRole("table", { name: "Administrator role assignments" });
    await expect(assignTable).toContainText("Grace SalesOps");
    await expect(assignTable).toContainText("Sales Chat Ops");
    await expect(assignTable).toContainText("/Sales");

    // Grace can open Admin Audit page through her custom admin role!
    await visit(grace.page, "#/admin/p/console.audit");
    await expect(grace.page.getByRole("heading", { name: /Audit/i }).first()).toBeVisible();

    // Check desktop & mobile responsive layout on Admin roles
    await assertNoHorizontalOverflow(hedy, 1440, 900);
    await assertNoHorizontalOverflow(hedy, 390, 844);
    await hedy.setViewportSize({ width: 1440, height: 900 });

    // Revoke Grace's assignment
    const graceRow = assignTable.locator("tr", { hasText: "Grace SalesOps" });
    await graceRow.getByRole("button", { name: "Revoke" }).click();
    const revokeDialog = hedy.getByRole("dialog", { name: /Revoke role assignment/i });
    await revokeDialog.getByRole("button", { name: "Revoke" }).click();
    await expect(revokeDialog).toBeHidden();
    await expect(assignmentsSection).toContainText("No scoped administrator role assignments yet.");

    // =========================================================================
    // 2. Admin › Directory › Organization roles — roles, DoA limit, holders,
    //    inheritance resolution tester, and Separation of Duties (SoD)
    // =========================================================================
    await visit(hedy, "#/admin/p/organization.orgRoles");
    await expect(hedy.getByRole("heading", { name: "Organization roles", level: 1 })).toBeVisible();

    // Create `Finance partner` with $50,000 USD approval limit
    await hedy.getByRole("button", { name: "Create organization role" }).click();
    const orgRoleDialog = hedy.getByRole("dialog", { name: "Create organization role" });
    await orgRoleDialog.getByRole("textbox", { name: "Name", exact: true }).fill("Finance partner");
    await orgRoleDialog.getByRole("textbox", { name: "Description", exact: true }).fill("Regional finance reviewer");
    await orgRoleDialog.getByRole("spinbutton", { name: "Approval limit amount (optional)", exact: true }).fill("50000");
    await orgRoleDialog.getByRole("textbox", { name: "Currency (ISO 4217)", exact: true }).fill("USD");
    await orgRoleDialog.getByRole("button", { name: "Save" }).click();
    await expect(orgRoleDialog).toBeHidden();

    // Create `Budget owner`
    await hedy.getByRole("button", { name: "Create organization role" }).click();
    const budgetDialog = hedy.getByRole("dialog", { name: "Create organization role" });
    await budgetDialog.getByRole("textbox", { name: "Name", exact: true }).fill("Budget owner");
    await budgetDialog.getByRole("textbox", { name: "Description", exact: true }).fill("Department budget owner");
    await budgetDialog.getByRole("button", { name: "Save" }).click();
    await expect(budgetDialog).toBeHidden();

    const defsTable = hedy.getByRole("table", { name: "Role definitions" });
    await expect(defsTable).toContainText("Finance partner");
    await expect(defsTable).toContainText("50,000 USD");
    await expect(defsTable).toContainText("Budget owner");

    // Assign Alice as Finance partner at /Sales (Department and below)
    const holdersSection = hedy.getByRole("region", { name: "Department holders" });
    await holdersSection.getByRole("button", { name: "Assign role holder" }).click();
    const holderDialog = hedy.getByRole("dialog", { name: "Assign role holder" });
    await holderDialog.getByRole("combobox", { name: "Role", exact: true }).selectOption({ label: "Finance partner" });
    await holderDialog.getByRole("combobox", { name: "Person", exact: true }).selectOption(alice.id);
    await holderDialog.getByRole("combobox", { name: "Department", exact: true }).selectOption(sales.id);
    await holderDialog.getByRole("combobox", { name: "Inheritance", exact: true }).selectOption("department_and_below");
    await holderDialog.getByRole("button", { name: "Save" }).click();
    await expect(holderDialog).toBeHidden();
    await expect(holdersSection.getByRole("table", { name: "Department holders" })).toContainText("Alice Finance");

    // Test resolution for Finance partner in /Sales/East -> Inherited from ancestor (/Sales), Alice Finance
    const resolveSection = hedy.getByRole("region", { name: "Test role resolution" });
    await resolveSection.getByRole("combobox", { name: "Role", exact: true }).selectOption({ label: "Finance partner" });
    await resolveSection.getByRole("combobox", { name: "Department", exact: true }).selectOption(east.id);
    await resolveSection.getByRole("button", { name: "Resolve" }).click();
    await expect(resolveSection).toContainText("Inherited from ancestor");
    await expect(resolveSection).toContainText("Alice Finance");
    await expect(resolveSection).toContainText("50,000 USD");

    // Add SoD conflict rule between Finance partner and Budget owner
    const sodSection = hedy.getByRole("region", { name: "Separation of duties (SoD)" });
    await sodSection.getByRole("button", { name: "Add conflict rule" }).click();
    const sodDialog = hedy.getByRole("dialog", { name: "Add conflict rule" });
    await sodDialog.getByRole("combobox", { name: "First role", exact: true }).selectOption({ label: "Finance partner" });
    await sodDialog.getByRole("combobox", { name: "Conflicting role", exact: true }).selectOption({ label: "Budget owner" });
    await sodDialog.getByRole("textbox", { name: "Reason", exact: true }).fill("Dual control");
    await sodDialog.getByRole("button", { name: "Save" }).click();
    await expect(sodDialog).toBeHidden();
    await expect(sodSection.getByRole("table", { name: "Separation of duties (SoD)" })).toContainText("Dual control");

    // Attempt to assign Alice as Budget owner in /Sales/East -> UI displays Separation of duties conflict alert!
    await holdersSection.getByRole("button", { name: "Assign role holder" }).click();
    const conflictAttempt = hedy.getByRole("dialog", { name: "Assign role holder" });
    await conflictAttempt.getByRole("combobox", { name: "Role", exact: true }).selectOption({ label: "Budget owner" });
    await conflictAttempt.getByRole("combobox", { name: "Person", exact: true }).selectOption(alice.id);
    await conflictAttempt.getByRole("combobox", { name: "Department", exact: true }).selectOption(east.id);
    await conflictAttempt.getByRole("button", { name: "Save" }).click();
    await expect(conflictAttempt.getByRole("alert")).toContainText(/Separation of duties/i);
    await conflictAttempt.getByRole("button", { name: "Cancel" }).click();

    // Check desktop & mobile responsive layout on Organization roles
    await assertNoHorizontalOverflow(hedy, 1440, 900);
    await assertNoHorizontalOverflow(hedy, 390, 844);
    await hedy.setViewportSize({ width: 1440, height: 900 });

    // Verify zh-CN renders cleanly on Organization roles & Admin roles without raw message keys
    await hedy.locator("button.ph-language").click();
    await expect(hedy.locator("html")).toHaveAttribute("lang", "zh-CN");
    await expect(hedy.getByRole("heading", { name: "组织角色", level: 1 })).toBeVisible();
    await expect(hedy.getByRole("heading", { name: "职责分离（SoD）", level: 2 })).toBeVisible();
    await visit(hedy, "#/admin/p/console.roles");
    await expect(hedy.getByRole("heading", { name: "管理员角色列表", level: 2 })).toBeVisible();
    await hedy.locator("button.ph-language").click();
    await expect(hedy.locator("html")).toHaveAttribute("lang", "en-US");
  } finally {
    for (const ctx of extraContexts) await ctx.close().catch(() => {});
    await closeAccounts(pages);
  }
});
