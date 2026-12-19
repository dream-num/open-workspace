import { expect, test, type Page } from "@playwright/test";
import { api, call, closeAccounts, prepareAccounts, sessionUserId, setAccountLanguage, visit, workTogetherInNewOrganization } from "./support/accounts";

const management = "#/workbench?view=management";

async function capture(page: Page, name: string) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  if (!process.env.GOUT) return;
  await page.mouse.move(1, 1);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ animations: "disabled", path: `${process.env.GOUT}/screens/${process.env.WORKSPACE_E2E_PACK ?? "google"}/${name}.png` });
}

test("management links open the original app controls in the selected language", async ({ browser }) => {
  test.setTimeout(140_000);
  const pages = await prepareAccounts(browser, "Grace Hopper");
  const [admin, member] = pages;
  try {
    await workTogetherInNewOrganization(admin, member, "Meridian");
    const me = await sessionUserId(admin);
    const userId = await sessionUserId(member);
    const create = (id: string, input: object) => call<{ id: string }>(admin, id, input);
    const finance = await create("organization.department.create", { name: "财务部" });
    const group = await create("organization.group.create", { name: "年度预算工作组", email: "budget@example.com", initialMembers: [{ id: userId, role: "member" }] });
    await create("chat.conversation.create", { kind: "space", name: "客户续约沟通", people: [userId] });
    const calendar = await create("calendar.calendar.create", { name: "财务共享日历", timeZone: "Asia/Shanghai", kind: "team", organization: "read" });
    await create("drive.drive.create", { name: "季度经营资料" });
    await create("projects.project.create", { title: "远川科技年度续约" });
    await create("approvals.template.create", {
      name: "差旅报销", category: "finance", scopeDepartmentId: finance.id,
      formSchema: { fields: [{ id: "amount", label: "报销金额", type: "short_text", required: true }] },
      chainSpec: { nodes: [{ id: "s1", kind: "step", label: "财务审核", mode: "any_one", target: { kind: "users", userIds: [me] } }] },
      publish: true,
    });
    await create("automation.flow.create", { definition: {
      document: { dsl: "1.0.0", namespace: "default", name: "quarterly", version: "1.0.0", title: "季度报告汇总" },
      do: [{ report: { set: { title: "季度经营报告", department: "财务部" } } }],
    } });
    await create("identity.sharedagent.create", { name: "财务助手", departmentId: finance.id, responsible: me, purpose: "整理费用明细与月度报表" });
    const folder = await create("drive.folder.create", { name: "续约报价依据" });
    await call(member, "drive.access.request", { id: folder.id, role: "viewer", message: "请协助核对报价" });
    await setAccountLanguage(admin, "zh-CN");
    await visit(admin, "#/workbench");
    const entry = admin.getByRole("link", { name: /管理职责/ });
    await expect(entry).toBeVisible();
    await expect(admin.locator(".wb-refresh")).toBeEnabled({ timeout: 15000 });
    await expect(entry.getByRole("img", { name: "待我处理" })).toBeVisible();
    await capture(admin, "01-workbench");
    await entry.click();
    const ready = async () => {
      await expect(admin.locator(".wb-management .wb-refresh")).toBeEnabled({ timeout: 15000 });
      await expect(admin.locator(".wb-management").getByRole("alert")).toHaveCount(0);
    };
    await ready();
    await capture(admin, "10-management");
    await admin.setViewportSize({ width: 390, height: 844 });
    await capture(admin, "11-management-mobile");
    await admin.setViewportSize({ width: 1440, height: 900 });
    const open = async (label: string, selector: string, name: string) => {
      await ready();
      await admin.locator(".wb-management").getByRole("link", { name: new RegExp(label) }).click();
      await expect(admin.locator(selector).first()).toBeVisible({ timeout: 10000 });
      await capture(admin, name);
      await visit(admin, management);
    };
    await open("年度预算工作组", ".grp-settings", "12-groups");
    await open("客户续约沟通", ".ch-members-dialog .ch-members li", "13-chat");
    await open("财务共享日历", ".cal-sharing .sh-people", "14-calendar");
    await open("季度经营资料", '[role="dialog"]', "15-drive");
    await ready();
    const template = admin.locator(".wb-management").getByRole("link", { name: /差旅报销/ });
    await template.click();
    const rule = admin.getByRole("combobox", { name: "审批人规则" });
    const picker = admin.getByRole("combobox", { name: "指定成员" });
    const approvers = admin.locator(".ap-form .ap-pill");
    const original = approvers.filter({ hasText: "Hedy Lamarr" });
    const publish = admin.getByRole("button", { name: "保存并发布" });
    await expect(rule).toHaveValue("users");
    await expect(picker).toHaveAttribute("placeholder", "搜索组织成员…");
    await expect(original).toBeVisible();
    await expect(admin.locator(".ap-form")).not.toContainText("approval SLA benchmark");
    await capture(admin, "16-templates");
    await original.getByRole("button", { name: "移除" }).click();
    await expect(publish).toBeDisabled();
    await picker.fill("Grace");
    await admin.getByRole("option", { name: /Grace Hopper/ }).click();
    await publish.click();
    await expect(admin.getByText("新版本模板已发布。")).toBeVisible();
    await visit(admin, management);
    await ready();
    await template.click();
    await expect(rule).toHaveValue("users");
    await expect(approvers.filter({ hasText: "Grace Hopper" })).toBeVisible();
    await expect(original).toHaveCount(0);
    await picker.evaluate(element => element.scrollIntoView({ block: "center" }));
    await capture(admin, "31-approvers");
    await visit(admin, management);
    await open("季度报告汇总", ".fl-editor-bar .fl-name", "17-flows");
    await open("财务助手", 'input[value="财务助手"]', "18-agents");
    await open("远川科技年度续约", "h1:has-text('远川科技年度续约')", "19-projects");
    await open("授权申请", ".rq-decision", "20-requests");
    await ready();
    const filter = admin.getByRole("combobox", { name: "按应用筛选" });
    await expect(filter.getByRole("option", { name: "群组（1）" })).toHaveCount(1);
    await filter.selectOption("groups");
    await expect(admin.locator(".wb-primary .wb-duty")).toHaveCount(1);
    await expect(admin.locator(".wb-primary .wb-duty")).toHaveAttribute("href", "#/groups/" + group.id + "/settings");
    await call(admin, "calendar.access.share", { calendar: calendar.id, subject: { kind: "user", id: userId }, level: "manage" });
    await visit(member, management);
    const duty = member.getByRole("link", { name: /财务共享日历/ });
    await expect(duty).toBeVisible();
    await expect(member.getByRole("link", { name: /年度预算工作组|差旅报销|财务助手|Admin console/ })).toHaveCount(0);
    await duty.click();
    await expect(member.locator(".cal-sharing")).toBeVisible();
    await call(admin, "calendar.access.share", { calendar: calendar.id, subject: { kind: "user", id: userId }, level: "read" });
    await visit(member, "#/calendar?manage=" + encodeURIComponent(calendar.id));
    await expect(member).toHaveURL(/#\/calendar$/);
    await expect(member.locator(".cal-sharing")).toHaveCount(0);
    await visit(member, management);
    await expect(member.locator(".wb-management .wb-refresh")).toBeEnabled();
    await expect(duty).toHaveCount(0);
    await capture(member, "21-empty");
    await call(admin, "organization.group.settings.update", {
      id: group.id, settings: { moderationPolicy: "all_messages", postPolicy: "members", archiveVisibility: "members" },
    });
    await call(member, "organization.group.topic.create", { groupId: group.id, subject: "预算调整申请", body: "请核对年度预算。" });
    await visit(admin, management);
    await ready();
    await admin.getByRole("link", { name: /待审帖子/ }).click();
    await expect(admin.getByText("预算调整申请", { exact: true }).first()).toBeVisible();
    await expect(admin.getByRole("button", { name: "通过", exact: true })).toBeEnabled();
    await capture(admin, "29-moderation");
  } finally {
    await closeAccounts(pages);
  }
});

test("a member's scoped and direct responsibilities stay independent through revocation and departure", async ({ browser }) => {
  test.setTimeout(100_000);
  const pages = await prepareAccounts(browser, "Grace Hopper");
  const [admin, member] = pages;
  try {
    await workTogetherInNewOrganization(admin, member, "Northwind");
    const userId = await sessionUserId(member);
    const owner = await sessionUserId(admin);
    const create = (id: string, input: object) => call<{ id: string }>(admin, id, input);
    const finance = await create("organization.department.create", { name: "Finance" });
    const support = await create("organization.department.create", { name: "Support" });
    await call(admin, "organization.member.departments.set", { userId, primaryDepartmentId: support.id });
    const agent = await create("identity.sharedagent.create", { name: "Expense review", purpose: "Review submitted expenses", departmentId: finance.id, responsible: owner });
    await call(admin, "identity.sharedagent.update", { id: agent.id, expectedVersion: 1, addMaintainer: userId });
    const group = await create("organization.group.create", { name: "Budget planning" });
    await call(admin, "organization.group.member.add", { id: group.id, kind: "user", member: userId, role: "manager" });
    const route = "#/admin/p/console.roles/person/" + encodeURIComponent(userId);
    await visit(admin, "#/admin/p/organization.users");
    const row = admin.getByRole("row").filter({ hasText: "Grace Hopper" }).first();
    await expect(row.getByRole("link", { name: "Member permissions" })).toBeVisible();
    await capture(admin, "25-directory");
    await row.getByRole("link", { name: "Member permissions" }).click();
    await expect(admin.getByRole("heading", { name: "Grace Hopper" })).toBeVisible();
    await admin.getByRole("button", { name: "Assign department admin" }).click();
    const grant = admin.getByRole("dialog", { name: "Assign department admin" });
    await expect(grant.getByText("Grace Hopper", { exact: true })).toBeVisible();
    await grant.getByLabel("Department scope").selectOption(finance.id);
    await grant.getByLabel("Manage department approval templates").check();
    await grant.getByLabel("Manage shared agents (no credentials)").check();
    await capture(admin, "02-assign");
    await grant.getByRole("button", { name: "Save" }).click();
    await expect(grant).toBeHidden();
    const summary = admin.getByRole("article").filter({ hasText: "Finance" });
    await expect(summary).toContainText("No delegation in this grant");
    await expect(admin.getByRole("link", { name: "Expense review" })).toBeVisible();
    await capture(admin, "03-grants");
    await admin.getByRole("button", { name: "Assign admin role" }).click();
    const role = admin.getByRole("dialog", { name: "Assign admin role" });
    await role.getByRole("combobox").first().selectOption("prebuilt:super_admin");
    await expect(role.getByText(/also allows its holder/)).toBeVisible();
    await capture(admin, "26-role");
    await role.getByRole("button", { name: "Cancel" }).click();
    await expect(role).toBeHidden();
    await admin.setViewportSize({ width: 390, height: 844 });
    await capture(admin, "04-grants-mobile");
    await admin.setViewportSize({ width: 1440, height: 900 });
    const template = await create("approvals.template.create", {
      name: "Expense approval", category: "finance", scopeDepartmentId: finance.id,
      formSchema: { fields: [{ id: "amount", label: "Amount", type: "short_text", required: true }] },
      chainSpec: { nodes: [{ id: "s1", kind: "step", label: "Sign-off", mode: "any_one", target: { kind: "users", userIds: [owner] } }] },
    });
    await visit(member, management);
    await expect(member.getByRole("link", { name: /Expense approval/ })).toBeVisible();
    await expect(member.getByRole("link", { name: /Expense review/ })).toBeVisible();
    await expect(member.getByRole("link", { name: /Admin console/ })).toBeVisible();
    await capture(member, "05-department");
    await summary.getByRole("button", { name: "Revoke" }).click();
    const revoke = admin.getByRole("dialog");
    await capture(admin, "06-revoke");
    await revoke.getByRole("button", { name: "Revoke" }).click();
    await expect(summary).toHaveCount(0);
    await visit(member, management);
    await expect(member.getByRole("link", { name: /Expense review/ })).toContainText("Maintainer");
    await expect(member.getByRole("link", { name: /Expense approval|Admin console/ })).toHaveCount(0);
    await capture(member, "27-revoked");
    await visit(member, "#/approvals/templates?edit=" + template.id);
    await expect(member.locator(".ap-templates, .ap-panel, .ap-main").first()).toBeVisible();
    await expect(member.locator('input[value="Expense approval"]')).toHaveCount(0);
    await call(admin, "identity.sharedagent.update", { id: agent.id, expectedVersion: 2, removeMaintainer: userId });
    await visit(member, management);
    await expect(member.getByRole("link", { name: /Budget planning/ })).toBeVisible();
    await expect(member.getByRole("link", { name: /Expense review/ })).toHaveCount(0);
    await call(admin, "identity.sharedagent.update", { id: agent.id, expectedVersion: 3, responsible: userId });
    await visit(admin, "#/admin/p/organization.users");
    const actions = row.getByRole("button", { name: /More actions for/ });
    await actions.press("Enter");
    await expect(admin.getByRole("menuitem", { name: "Mark as departed" })).toBeVisible();
    await admin.keyboard.press("Escape");
    await expect(actions).toBeFocused();
    await actions.click();
    await capture(admin, "28-user-menu");
    await admin.getByRole("menuitem", { name: "Mark as departed" }).click();
    const offboard = admin.getByRole("dialog");
    await expect(offboard.getByRole("link", { name: "Expense review" })).toBeVisible();
    await expect(offboard.getByRole("button", { name: "Mark as departed" })).toBeDisabled();
    await capture(admin, "07-departure");
    await call(admin, "organization.member.update", { userId, state: "suspended" });
    await visit(admin, management);
    await expect(admin.getByRole("link", { name: /Expense review.*Reassign owner/ })).toBeVisible();
    await capture(admin, "08-handover");
    await call(admin, "drive.admin.owner.transfer", { from: userId, to: owner });
    await call(admin, "organization.member.offboard", { userId });
    await visit(admin, route);
    await expect(admin.getByText("This member is unavailable.")).toBeVisible();
    await visit(admin, management);
    await expect(admin.getByRole("link", { name: /Expense review.*Owner/ })).toBeVisible();
    await expect(admin.getByText("Reassign owner")).toHaveCount(0);
    await capture(admin, "09-transferred");
  } finally {
    await closeAccounts(pages);
  }
});

test("inherited and direct grants are explained separately in the directory", async ({ browser }) => {
  test.setTimeout(90_000);
  const pages = await prepareAccounts(browser, "Grace Hopper");
  const [admin, member] = pages;
  try {
    await workTogetherInNewOrganization(admin, member, "Orion");
    await setAccountLanguage(admin, "zh-CN");
    const userId = await sessionUserId(member);
    const create = (id: string, input: object) => call<{ id: string }>(admin, id, input);
    const unit = await create("organization.department.create", { name: "市场部" });
    await create("organization.department.create", { name: "产品部" });
    const group = await create("organization.group.save", { name: "区域运营" });
    const child = await create("organization.group.save", { name: "华东运营" });
    await call(admin, "organization.group.add", { id: child.id, kind: "user", member: userId });
    await call(admin, "organization.group.add", { id: group.id, kind: "group", member: child.id });
    const scopes = [{ departmentId: unit.id, includeDescendants: false }];
    const custom = await create("admin.role.create", { name: "模板维护", description: "维护本部门审批模板", privileges: ["approvals.templates.manage"] });
    const inherited = await create("admin.role.assignment.assign", {
      roleId: custom.id, principalKind: "group", principalId: group.id, scopeKind: "department", scopes,
    });
    const direct = await create("organization.adminscope.assign", {
      principalKind: "user", principalId: userId, role: "运营管理",
      privileges: ["adminscopes.manage", "approvals.templates.manage", "groups.department"], scopes,
    });
    await visit(admin, "#/admin/p/console.roles/person/" + encodeURIComponent(userId));
    const via = admin.getByRole("article").filter({ hasText: "来自群组 区域运营" });
    await expect(via).toHaveCount(1);
    await expect(via.getByRole("button", { name: "撤回" })).toHaveCount(0);
    await expect(admin.getByRole("article")).toHaveCount(2);
    await capture(admin, "22-inherited");
    await admin.getByRole("button", { name: "分配部门管理员" }).click();
    await admin.getByRole("dialog").getByLabel("管理部门范围").selectOption(unit.id);
    await expect(admin.getByRole("checkbox", { name: "允许在本次授权范围内继续委派" })).not.toBeChecked();
    await capture(admin, "23-delegation");
    const operations = await create("organization.group.save", { name: "智能体运营" });
    const protectedGrant = await create("organization.adminscope.assign", {
      principalKind: "group", principalId: operations.id, role: "智能体运维",
      privileges: ["identity.sharedagents.manage"], scopes,
    });
    await visit(member, "#/admin/p/console.roles");
    const protectedRow = member.getByRole("row").filter({ hasText: "智能体运维" });
    await expect(protectedRow).toBeVisible();
    await expect(protectedRow.getByRole("button", { name: "Revoke" })).toHaveCount(0);
    const denied = await member.request.post(api("capabilities/organization.adminscope.revoke"), { data: { id: protectedGrant.id } });
    expect(denied.status()).toBe(403);
    const delegate = member.getByRole("button", { name: "Assign department admin" });
    await expect(delegate).toBeEnabled();
    await delegate.click();
    const dialog = member.getByRole("dialog");
    await expect(dialog.getByLabel("Department scope")).toHaveValue(unit.id);
    await expect(dialog.getByLabel("Department scope").getByRole("option", { name: /产品部/ })).toHaveCount(0);
    await expect(dialog.getByLabel("Include sub-departments")).toBeDisabled();
    await expect(dialog.getByLabel("Manage shared agents (no credentials)")).toHaveCount(0);
    await expect(member.getByText(/You do not hold/)).toHaveCount(0);
    const kind = dialog.getByRole("combobox", { name: "Type", exact: true });
    await expect(kind).toBeVisible();
    await kind.selectOption("group");
    const recipient = dialog.getByRole("combobox", { name: "Administrator", exact: true });
    await expect(recipient.getByRole("option", { name: /智能体运营/ })).toHaveCount(1);
    await recipient.selectOption(operations.id);
    const permit = dialog.getByLabel("Manage department approval templates");
    await expect(permit).toBeEnabled();
    await permit.check();
    await expect(dialog.getByRole("button", { name: "Save" })).toBeEnabled();
    await capture(member, "24-scoped");
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toBeHidden();
    const added = member.getByRole("row").filter({ hasText: "智能体运营" }).filter({ hasText: "Manage department approval templates" });
    await expect(added).toBeVisible();
    await added.getByRole("button", { name: "Revoke" }).click();
    await member.getByRole("dialog").getByRole("button", { name: "Revoke" }).click();
    await expect(added).toHaveCount(0);
    await expect(protectedRow).toBeVisible();
    await call(admin, "organization.adminscope.revoke", { id: direct.id });
    const remaining = await call<{ privileges: string[] }>(member, "admin.me");
    expect(remaining.privileges).toEqual(["approvals.templates.manage"]);
    await call(admin, "admin.role.assignment.revoke", { id: inherited.id });
    expect((await call<{ hasAnyAdminAccess: boolean }>(member, "admin.me")).hasAnyAdminAccess).toBe(false);

    // An organization-wide grant needs no department membership. Visibility still does not confer revocation.
    const manager = await create("admin.role.create", { name: "Delegations", privileges: ["adminscopes.manage", "approvals.templates.manage"] });
    const appointment = await create("admin.role.assignment.assign", {
      roleId: manager.id, principalKind: "user", principalId: userId, scopeKind: "organization",
    });
    await visit(member, "#/admin/p/console.roles");
    await expect(delegate).toBeEnabled();
    await expect(protectedRow).toBeVisible();
    await expect(protectedRow.getByRole("button", { name: "Revoke" })).toHaveCount(0);
    const granted = await call<{ id: string }>(member, "organization.adminscope.assign", {
      principalKind: "group", principalId: operations.id, privileges: ["approvals.templates.manage"], scopes,
    });
    await member.reload();
    await expect(added).toBeVisible();
    await added.getByRole("button", { name: "Revoke" }).click();
    await member.getByRole("dialog").getByRole("button", { name: "Revoke" }).click();
    await expect(added).toHaveCount(0);
    const listed = await call<{ scopes: { id: string }[] }>(member, "organization.adminscope.list");
    expect(listed.scopes.map(scope => scope.id)).not.toContain(granted.id);
    await call(admin, "admin.role.assignment.revoke", { id: appointment.id });
    expect((await member.request.post(api("capabilities/organization.adminscope.list"), { data: {} })).status()).toBe(403);

    const roleManager = await create("admin.role.create", { name: "Role manager", privileges: ["admin.roles.manage", "approvals.templates.manage"] });
    await create("admin.role.assignment.assign", {
      roleId: roleManager.id, principalKind: "user", principalId: userId, scopeKind: "department", scopes,
    });
    await visit(member, "#/admin/p/console.roles");
    await member.getByRole("button", { name: "Assign admin role" }).click();
    const role = dialog.getByRole("combobox", { name: "Role", exact: true });
    await expect(role.getByRole("option", { name: "Super administrator" })).toHaveCount(0);
    await role.selectOption(custom.id);
    const scope = dialog.getByRole("combobox", { name: "Scope", exact: true });
    await expect(scope).toHaveValue("department");
    await expect(scope).toBeDisabled();
    await expect(dialog.getByLabel("Department scope")).toHaveValue(unit.id);
    await expect(dialog.getByLabel("Department scope").getByRole("option", { name: /产品部/ })).toHaveCount(0);
    await expect(dialog.getByLabel("Include sub-departments")).toBeDisabled();
    await capture(member, "30-scoped-role");
  } finally {
    await closeAccounts(pages);
  }
});
