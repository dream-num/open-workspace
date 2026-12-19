import { randomBytes } from "node:crypto";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { api, call, closeAccounts, PAGE, prepareAccounts, setAccountLanguage, visit, workIn } from "./support/accounts";

/*
 * The Admin console of a member who was given an admin role over the whole organization (BP57, ROL-BP-003): the pages
 * the role reaches are offered, each opens without a refusal, and the others are neither offered nor opened.
 */

const NO_ACCESS = "You do not have permission to open this Admin page.";

async function memberWithRole(browser: Browser, admin: Page, role: string) {
  const email = `${role.replace("_", "")}.${Date.now()}@example.com`;
  const invited = await call<{ link: string }>(admin, "organization.invitation.create", { email, role: "member", link: true });
  const token = /#\/join\/([\w-]+)/.exec(invited.link)![1];
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const created = await page.request.post(api("account/create"), {
    data: { token, name: `Holder of ${role}`, password: `${randomBytes(24).toString("base64url")}A1!` },
    headers: { origin: PAGE },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const { principal } = await (await page.request.get(api("session"))).json() as { principal: { user: { id: string } } };
  const assignment = await call<{ id: string }>(admin, "admin.role.assignment.assign", {
    roleId: `prebuilt:${role}`, principalKind: "user", principalId: principal.user.id, scopeKind: "organization",
  });
  return { page, context, assignment: assignment.id, id: principal.user.id, email };
}

const offered = async (page: Page) => {
  await visit(page, "#/admin");
  await expect(page.locator("nav.ad-nav a[href^='#/admin/']").first()).toBeAttached();
  return page.locator("nav.ad-nav a[href^='#/admin/']").evaluateAll((links) => links.map((link) => link.getAttribute("href")!));
};

test("a member given an admin role finds the pages the role reaches, and no others", async ({ browser }) => {
  test.setTimeout(600_000);
  const pages = await prepareAccounts(browser);
  const [hedy] = pages;
  const organization = await call<{ id: string }>(hedy, "organization.organization.create", { name: `Role pages ${Date.now()}` });
  await workIn(hedy, organization.id);

  const expected: Record<string, { has: string[]; not: string[] }> = {
    user_management: {
      has: ["organization.users", "organization.csvImport", "organization.units", "organization.account", "organization.domains"],
      not: ["console.roles", "console.audit", "chat.settings", "identity.authentication", "console.apps"],
    },
    help_desk: { has: ["organization.users", "identity.sessions"], not: ["console.roles", "organization.account", "identity.authentication"] },
    security: {
      has: ["identity.authentication", "identity.sso", "console.alerts", "console.audit", "console.roles", "security.apps"],
      not: ["organization.users", "chat.settings", "console.brand"],
    },
    services: { has: ["console.apps", "chat.settings", "mail.settings", "models.ai", "copilot.agents", "console.brand"], not: ["organization.users", "console.roles", "identity.authentication"] },
    audit_reader: { has: ["console.audit", "console.reports", "console.access"], not: ["organization.users", "console.roles", "chat.settings"] },
  };

  // The Workspace Agent page is only offered when the organization has a model.
  const connection = await call<{ id: string }>(hedy, "models.connection.create", {
    preset: "self-hosted", name: "Role pages stand-in", address: "http://127.0.0.1:1/v1", models: ["stub-chat"], private: true,
  });
  try {
    await visit(hedy, "#/admin/p/copilot.agents");
    await expect(hedy.getByRole("heading", { name: "Organization agents" })).toBeVisible();

    for (const [role, { has, not }] of Object.entries(expected)) {
      const holder = await memberWithRole(browser, hedy, role);
      const { page } = holder;
      const links = await offered(page);
      for (const id of has) expect(links, `${role} is offered ${id}`).toContain(`#/admin/p/${id}`);
      for (const id of not) expect(links, `${role} is not offered ${id}`).not.toContain(`#/admin/p/${id}`);
      // What nothing has built yet is for the organization's administrators to see.
      expect(links).not.toContain("#/admin/p/devices.endpoints");

      for (const href of links) await test.step(`${role} opens ${href}`, async () => {
        await visit(page, href);
        await expect(page.locator(".ad-main h1").first()).toBeVisible();
        await page.waitForTimeout(400);
        await expect(page.locator(".ad-main [role=alert]")).toHaveCount(0);
        if (role === "services" && href === "#/admin/p/copilot.agents") {
          await expect(page.getByRole("heading", { name: "Organization agents" })).toHaveCount(0);
        }
        if (role === "services" && href === "#/admin/p/mail.settings") {
          await page.getByRole("tab", { name: "Domains", exact: true }).click();
          await expect(page.locator("main")).toContainText("Ask an administrator who manages domains");
          await expect(page.locator('main a[href="#/admin/p/organization.domains"]')).toHaveCount(0);
        }
      });

      await visit(page, `#/admin/p/${not[0]}`);
      await expect(page.getByRole("alert")).toHaveText(NO_ACCESS);

      if (role === "user_management") {
        await visit(page, "#/admin/p/organization.users");
        await expect(page.getByRole("link", { name: "Bulk CSV import" }).first()).toBeVisible();
        // Editing another's directory profile and name reading is refused to every assigned role, and is not offered.
        await expect(page.getByRole("button", { name: "Directory profile" })).toHaveCount(0);
        // The role does not make administrators, and is not offered to.
        const own = page.getByRole("combobox", { name: "Role of Holder of user_management" });
        await expect(own).toBeVisible();
        await expect(page.getByRole("combobox", { name: /^Role of/ })).toHaveCount(1);
        await page.getByRole("button", { name: "Invite new user" }).click();
        const dialog = page.getByRole("dialog");
        await expect(dialog).toBeVisible();
        await expect(dialog).not.toContainText("Workspace mail");
        const invitee = `invitee.${Date.now()}@example.com`;
        await dialog.getByRole("textbox").first().fill(invitee);
        await dialog.getByRole("button", { name: /^(Create link|Send invitation)/ }).click();
        await expect.poll(async () => (await call<{ email: string }[]>(hedy, "organization.invitation.list")).some((entry) => entry.email === invitee)).toBe(true);
      }
      if (role === "user_management") {
        // Its holder removes a member without the step that hands over files, which is Drive's to allow.
        const other = await memberWithRole(browser, hedy, "audit_reader");
        await call(hedy, "admin.role.assignment.revoke", { id: other.assignment });
        await other.context.close();
        await page.reload();
        await page.getByRole("button", { name: "More actions for Holder of audit_reader" }).click();
        await page.getByRole("menuitem", { name: "Remove Holder of audit_reader from the organization" }).click();
        const removal = page.getByRole("dialog");
        await expect(removal).toContainText("Your admin role cannot hand over files.");
        await removal.getByRole("button", { name: "Remove from organization" }).click();
        await expect(page.getByRole("dialog")).toHaveCount(0);
        await expect.poll(async () => (await call<{ userId: string; state: string }[]>(hedy, "organization.member.list")).some((entry) => entry.userId === other.id && entry.state === "active")).toBe(false);
      }
      if (role === "security") {
        // The policy is shown as it stands, though this role cannot change it.
        await call(hedy, "admin.setting.change", { key: "organization.trustedDomainsOnly", value: true, expectedVersion: 0 });
        await visit(page, "#/admin/p/organization.trustedDomains");
        await expect(page.locator(".ad-main input[type=checkbox]").first()).toBeChecked();
      }
      if (role === "audit_reader") {
        await call(hedy, "admin.role.assignment.revoke", { id: holder.assignment });
        await visit(page, "#/admin");
        await page.reload();
        await expect(page.locator("nav.ad-nav a[href='#/admin/p/console.audit']")).toHaveCount(0);
        await visit(page, "#/admin/p/console.audit");
        await expect(page.getByRole("alert")).toHaveText(NO_ACCESS);
      }
      await holder.context.close();
    }
  } finally {
    await call(hedy, "models.connection.remove", { id: connection.id });
    await closeAccounts(pages);
  }
});

test("a member given the Super administrator role works in the whole console, in both languages", async ({ browser }) => {
  test.setTimeout(240_000);
  const pages = await prepareAccounts(browser);
  const [hedy] = pages;
  const organization = await call<{ id: string }>(hedy, "organization.organization.create", { name: `Assigned super ${Date.now()}` });
  await workIn(hedy, organization.id);
  const holder = await memberWithRole(browser, hedy, "super_admin");
  const { page } = holder;
  try {
    const links = await offered(page);
    for (const id of ["organization.users", "organization.groups", "chat.settings", "identity.authentication", "console.audit", "console.roles", "organization.account"]) {
      expect(links).toContain(`#/admin/p/${id}`);
    }
    // The deployment's own pages stay with its administrators.
    expect(links).not.toContain("#/admin/p/organization.organizations");

    await visit(page, "#/admin/p/console.roles");
    await expect(page.getByRole("heading", { level: 1, name: "Admin roles" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Administrator roles" })).toBeVisible();
    await expect(page.locator(".ad-main [role=alert]")).toHaveCount(0);

    await visit(page, "#/admin/p/console.roles/person/" + encodeURIComponent(holder.id));
    const permissions = page.getByRole("region", { name: "Member permissions" });
    await expect(permissions.getByRole("article")).toHaveCount(1);
    await expect(page.locator(".ad-main [role=alert]")).toHaveCount(0);

    // A setting saved here is the organization's.
    await visit(page, "#/admin/p/organization.account");
    const name = page.getByRole("textbox", { name: "Organization name" });
    await expect(name).toBeEnabled();

    if (process.env.WORKSPACE_E2E_PACK === "slack") {
      await setAccountLanguage(page, "zh-CN");
    } else {
      await page.locator("button.ph-language").click();
      await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    }
    await visit(page, "#/admin/p/organization.users");
    await expect(page.getByRole("heading", { level: 1, name: "用户" })).toBeVisible();
    await visit(page, "#/admin/p/organization.organizations");
    await expect(page.getByRole("alert")).toHaveText("您没有权限打开这个管理页面。");
  } finally {
    await holder.context.close();
    await closeAccounts(pages);
  }
});
