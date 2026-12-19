import { randomBytes } from "node:crypto";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { api, call, closeAccounts, PAGE, prepareAccounts, visit, workIn } from "./support/accounts";

/*
 * BP51 Step B — Department policy layer, IT group exceptions & priority order, IT-locked groups,
 * and delegated department administrators in Admin UI (DAT-05, DAT-06, DAT-07; DEP-013 to DEP-020).
 * Uses an isolated organization so other tests on the shared accounts server are unaffected.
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

test("DAT-05, DAT-06, DAT-07: department policy inheritance/lock, IT group exception priority & lock badge, and delegated department admin lifecycle", async ({ browser }) => {
  test.setTimeout(180_000);
  const pages = await prepareAccounts(browser);
  const [hedy] = pages;
  const extraContexts: Array<Awaited<ReturnType<Browser["newContext"]>>> = [];
  const invitedIds: string[] = [];
  try {
    const stamp = Date.now();
    const org = await call<{ id: string }>(hedy, "organization.organization.create", {
      name: `Dept Policy Org ${stamp}`,
    });
    await workIn(hedy, org.id);

    const grace = await inviteAndSignIn(browser, hedy, `grace.bp51b.${stamp}@example.com`, "Grace DeptAdmin");
    extraContexts.push(grace.context);
    invitedIds.push(grace.id);

    // Business responsibility is explicit, independent of the initial administrator.
    await visit(hedy, "#/admin/p/organization.account");
    const heads = hedy.getByRole("region", { name: "Organization business heads" });
    await expect(heads).toContainText("No business heads assigned");
    await heads.getByRole("button", { name: "Manage heads" }).click();
    const headDialog = hedy.getByRole("dialog", { name: "Organization business heads" });
    await expect(headDialog.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
    await headDialog.getByRole("searchbox").fill("grace.bp51b");
    await expect(headDialog.getByRole("checkbox")).toHaveCount(1);
    await headDialog.getByRole("checkbox", { name: /Grace DeptAdmin/ }).check();
    await headDialog.getByRole("searchbox").fill("Hedy");
    await expect(headDialog.getByRole("button", { name: /Grace DeptAdmin/ })).toBeVisible();
    await headDialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(heads).toContainText("Grace DeptAdmin");
    expect((await call<{ headIds: string[] }>(hedy, "organization.organization.get", {})).headIds).toEqual([grace.id]);

    // Seed department tree (Sales -> EMEA) and groups (VIP, Pilot) via API
    const sales = await call<{ id: string }>(hedy, "organization.department.create", { name: "Sales", code: "SLS" });
    const emea = await call<{ id: string }>(hedy, "organization.department.create", { name: "EMEA", parentId: sales.id });
    const vip = await call<{ id: string }>(hedy, "organization.group.save", { name: "VIP" });
    const pilot = await call<{ id: string }>(hedy, "organization.group.save", { name: "Pilot" });

    // 1. Department Policy Editor & Lock Inheritance (DAT-05)
    await visit(hedy, `#/admin/p/organization.units/${encodeURIComponent(sales.id)}`);
    const policies = hedy.getByRole("region", { name: "Department policies" });
    await expect(policies).toBeVisible();
    await assertNoHorizontalOverflow(hedy, 1440, 900);

    // Filter to Department directory visibility and lock it on Sales
    await policies.getByRole("searchbox", { name: "Filter policies" }).fill("Department directory visibility");
    const visRow = policies.getByRole("region", { name: "Department directory visibility", exact: true });
    await expect(visRow).toBeVisible();
    await visRow.getByRole("button", { name: "Change" }).click();
    await visRow.getByRole("combobox", { name: "Department directory visibility" }).selectOption("own_and_descendants");
    await visRow.getByLabel("Lock for members with a reason").fill("Sales confidentiality");
    await visRow.getByRole("button", { name: "Save" }).click();
    await expect(visRow).toContainText("Locked by /Sales: Sales confidentiality");

    // Navigate to child department EMEA and verify inherited value + lock stops child editing
    const tree = hedy.getByRole("tree", { name: "Department tree" });
    await tree.getByRole("button", { name: /^EMEA\b/ }).click();
    await expect(hedy.getByRole("heading", { name: "EMEA", level: 2 })).toBeVisible();
    const emeaPolicies = hedy.getByRole("region", { name: "Department policies" });
    await emeaPolicies.getByRole("searchbox", { name: "Filter policies" }).fill("Department directory visibility");
    const emeaVisRow = emeaPolicies.getByRole("region", { name: "Department directory visibility", exact: true });
    await expect(emeaVisRow).toContainText("Department: /Sales");
    await expect(emeaVisRow).toContainText("Locked by /Sales: Sales confidentiality");
    await expect(emeaVisRow.getByRole("button", { name: "Change" })).toHaveCount(0);

    // 2. IT Group Exception, Priority Order, and IT-Locked Group Badge (DAT-07)
    await visit(hedy, `#/admin/p/organization.groups/${encodeURIComponent(vip.id)}`);
    const groupPolicies = hedy.getByRole("region", { name: "IT policy exceptions" });
    await expect(groupPolicies).toBeVisible();
    const budgetRow = groupPolicies.getByRole("region", { name: "Department directory visibility", exact: true });
    await expect(budgetRow).toBeVisible();
    await budgetRow.getByRole("button", { name: "Change" }).click();
    await budgetRow.getByRole("combobox", { name: "Department directory visibility" }).selectOption("selected_departments");
    await budgetRow.getByRole("button", { name: "Save" }).click();
    // The server's new setting version replaces the row, including its priority editor.
    await expect(budgetRow.getByRole("button", { name: "Use the inherited value" })).toBeVisible();

    // Open Exception priority editor and save [VIP, Pilot]
    await budgetRow.getByRole("button", { name: "Exception priority" }).click();
    const orderBox = budgetRow.getByRole("region", { name: "Exception priority" });
    await expect(orderBox).toBeVisible();
    await orderBox.getByLabel("Add group to priority list").selectOption(vip.id);
    await orderBox.getByRole("button", { name: "Add group to priority list" }).click();
    await orderBox.getByLabel("Add group to priority list").selectOption(pilot.id);
    await orderBox.getByRole("button", { name: "Add group to priority list" }).click();
    await orderBox.getByRole("button", { name: "Save" }).click();
    await expect(budgetRow).toContainText("Group exception: VIP (priority #1)");
    await expect(orderBox).toContainText("Priority order saved.");

    // Reload group page and verify IT policy lock banner names the locking setting
    await visit(hedy, `#/admin/p/organization.groups/${encodeURIComponent(vip.id)}`);
    await expect(hedy.locator(".og-lock-banner")).toContainText("organization.directoryVisibility");

    // 3. Delegated Department Administrator Assignment & Scoped Console (DAT-06)
    await visit(hedy, "#/admin/p/console.roles");
    const scopesSection = hedy.getByRole("region", { name: "Delegated department administrators" });
    await expect(scopesSection).toBeVisible();
    await scopesSection.getByRole("button", { name: "Assign department admin" }).click();
    const dialog = hedy.getByRole("dialog", { name: "Assign department admin" });
    await dialog.getByLabel("Administrator").selectOption(grace.id);
    await dialog.getByLabel("Department scope").selectOption(sales.id);
    await expect(dialog.getByRole("button", { name: "Save" })).toBeDisabled();
    await expect(dialog.getByLabel("Include sub-departments")).not.toBeChecked();
    await dialog.getByLabel("Include sub-departments").check();
    await dialog.getByLabel("Manage sub-departments").check();
    await dialog.getByLabel("Department policies").check();
    await expect(dialog.getByLabel("Manage department approval templates")).not.toBeChecked();
    await expect(dialog.getByLabel("Prepare department policy drafts")).not.toBeChecked();
    await dialog.getByLabel("Department groups & spaces").check();
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toBeHidden();
    await expect(scopesSection.getByRole("table", { name: "Delegated department administrators" })).toContainText("Grace DeptAdmin");
    await assertNoHorizontalOverflow(hedy, 1440, 900);
    await assertNoHorizontalOverflow(hedy, 390, 844);
    await hedy.setViewportSize({ width: 1440, height: 900 });

    // Sign in as Grace and verify scoped Admin console lets her manage EMEA inside Sales
    await visit(grace.page, `#/admin/p/organization.units/${encodeURIComponent(emea.id)}`);
    await expect(grace.page.getByRole("heading", { name: "EMEA", level: 2 })).toBeVisible();
    await expect(grace.page.getByRole("button", { name: "Add sub-department" })).toBeVisible();
    await expect(grace.page.getByRole("region", { name: "Department policies" })).toBeVisible();
    await grace.page.getByRole("button", { name: "Add sub-department" }).click();
    const subDialog = grace.page.getByRole("dialog", { name: "Add sub-department under EMEA" });
    await subDialog.getByLabel("Name").fill("DACH");
    await subDialog.getByRole("button", { name: "Create" }).click();
    await expect(subDialog).toBeHidden();
    await expect(grace.page.getByText("/Sales/EMEA/DACH")).toBeVisible();

    // Explicit appointments work in the scope without making the head a manager by default.
    const directory = await call<{ userId: string; role: string }[]>(hedy, "organization.member.list", {});
    const owner = directory.find(member => member.role === "owner")!;
    for (const userId of [grace.id, owner.userId]) {
      await call(hedy, "organization.member.departments.set", { userId, primaryDepartmentId: emea.id });
    }
    await call(hedy, "organization.department.update", { id: emea.id, headIds: [owner.userId] });
    await visit(grace.page, `#/admin/p/organization.units/${encodeURIComponent(emea.id)}`);
    const appoint = grace.page.getByRole("checkbox", { name: /make current department heads/ });
    await expect(appoint).toBeVisible();
    await expect(appoint).not.toBeChecked();
    await grace.page.getByRole("combobox", { name: "Owner", exact: true }).selectOption(grace.id);
    await grace.page.getByRole("button", { name: "Enable Chat space" }).click();
    await expect(grace.page.getByRole("button", { name: "Sync members" })).toBeVisible();
    const list = await call<{ departments: { id: string; chatSpaceId?: string }[] }>(hedy, "organization.department.list", {});
    const conversation = list.departments.find(entry => entry.id === emea.id)!.chatSpaceId!;
    const members = () => call<{ id: string; role: string; isOwner?: boolean }[]>(grace.page, "chat.member.list", { conversation });
    expect((await members()).find(member => member.isOwner)?.id).toBe(grace.id);
    expect((await members()).find(member => member.id === owner.userId)?.role).toBe("member");
    await appoint.check();
    await grace.page.getByRole("button", { name: "Sync members" }).click();
    await expect(appoint).not.toBeChecked();
    expect((await members()).find(member => member.id === owner.userId)?.role).toBe("manager");

    // The scoped department administrator can change the mailing address, independently of Chat.
    const mail = grace.page.locator(".og-department-mail");
    const address = mail.getByRole("textbox", { name: "Department mailing list" });
    const saveMail = mail.getByRole("button", { name: "Save", exact: true });
    await expect(saveMail).toBeDisabled();
    const email = `emea.${stamp}@example.com`;
    await address.fill(email);
    await saveMail.click();
    await expect(mail.getByRole("status")).toHaveText("Mailing list updated");
    await grace.page.reload();
    await expect(address).toHaveValue(email);
    await address.clear();
    await saveMail.click();
    const disable = grace.page.getByRole("dialog", { name: "Turn off the mailing list?" });
    await expect(disable).toContainText(email);
    await disable.getByRole("button", { name: "Save", exact: true }).click();
    await expect(disable).toBeHidden();
    await expect(mail.getByRole("status")).toHaveText("Mailing list updated");
    await grace.page.reload();
    await expect(address).toHaveValue("");
    expect((await members()).find(member => member.isOwner)?.id).toBe(grace.id);

    // Revoke Grace's scope and verify immediate loss of Admin console access
    await visit(hedy, "#/admin/p/console.roles");
    const revokeBtn = hedy.getByRole("region", { name: "Delegated department administrators" }).getByRole("button", { name: "Revoke" }).first();
    await revokeBtn.click();
    const revokeDialog = hedy.getByRole("dialog", { name: /Revoke delegated scope/ });
    await revokeDialog.getByRole("button", { name: "Revoke" }).click();
    await expect(revokeDialog).toBeHidden();

    await visit(grace.page, "#/admin");
    await expect(grace.page.getByRole("alert")).toContainText("You do not have permission to open this Admin page.");

    // A single active group owner must hand over before removal.
    const group = await call<{ id: string }>(grace.page, "organization.group.create", { name: "Delivery leads" });
    await visit(hedy, "#/admin/p/organization.users");
    await hedy.getByRole("button", { name: "More actions for Grace DeptAdmin" }).click();
    await hedy.getByRole("menuitem", { name: "Remove Grace DeptAdmin from the organization" }).click();
    const remove = hedy.getByRole("dialog", { name: "Remove Grace DeptAdmin?" });
    await expect(remove.getByRole("link", { name: "Delivery leads" })).toBeVisible();
    await expect(remove.getByText(/Only active owner/)).toBeVisible();
    const confirmRemoval = remove.getByRole("button", { name: "Remove from organization", exact: true });
    const transferDrive = remove.getByRole("checkbox", { name: /Drive and Docs/ });
    await transferDrive.uncheck();
    await expect(confirmRemoval).toBeDisabled();
    await remove.getByRole("button", { name: "Cancel" }).click();
    await call(hedy, "organization.group.member.add", { id: group.id, kind: "user", member: owner.userId, role: "owner" });
    await hedy.getByRole("button", { name: "More actions for Grace DeptAdmin" }).click();
    await hedy.getByRole("menuitem", { name: "Remove Grace DeptAdmin from the organization" }).click();
    await transferDrive.uncheck();
    await expect(confirmRemoval).toBeEnabled();
    await remove.getByRole("button", { name: "Cancel" }).click();
  } finally {
    for (const ctx of extraContexts) await ctx.close().catch(() => undefined);
    await workIn(hedy, "default").catch(() => undefined);
    for (const userId of invitedIds) {
      await call(hedy, "organization.member.remove", { userId }).catch(() => undefined);
    }
    await closeAccounts(pages);
  }
});
