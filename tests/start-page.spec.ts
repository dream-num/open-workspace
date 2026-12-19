import { expect, test } from "@playwright/test";
import { openAdminPage } from "./support/admin";
import { call, closeAccounts, PAGE, prepareAccounts, visit } from "./support/accounts";

/*
 * HP1: Configurable workspace start page (HOME-001 to HOME-004, acceptance scenarios 33–37):
 * - Admin › Account › Start page configures organization default, per-group overrides, and personal allowance.
 * - Settings › General lets a member choose their own start page when allowed and hides the selector when disabled.
 * - Opening `#/` resolves the effective start page, while deep links (`#/files`, `#/mail`) always win.
 */

test("the launcher gives Workbench the entire footer for a member without Admin", async ({ browser }, info) => {
  const pages = await prepareAccounts(browser, "Ada Lovelace");
  const [, member] = pages;
  try {
    await visit(member, "?pack=google#/workbench");
    await member.getByRole("button", { name: "Apps", exact: true }).click();
    const card = member.locator(".apps-card");
    const footer = card.locator('[data-variant="row"]:last-child');
    const workbench = footer.getByRole("link", { name: "Workbench", exact: true });
    await expect(workbench).toHaveAttribute("aria-current", "page");
    await expect(card.getByRole("link", { name: "Admin", exact: true })).toHaveCount(0);
    await expect(footer.getByRole("link")).toHaveCount(1);
    await expect(workbench.locator(":scope > svg")).toHaveCount(0);
    await expect(workbench).toHaveCSS("justify-content", "center");
    await workbench.scrollIntoViewIfNeeded();
    expect(await workbench.evaluate(link => link.clientWidth / link.parentElement!.clientWidth)).toBeGreaterThan(0.97);
    await info.attach("launcher-member", { body: await footer.screenshot(), contentType: "image/png" });
  } finally {
    await closeAccounts(pages);
  }
});

test("HP1 Admin Start page, Settings personal choice, root landing, and deep-link precedence", async ({ browser }) => {
  test.slow();
  const pages = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [hedy, ada, grace] = pages;
  const stamp = Date.now().toString(36);
  const groupName = `Sales ${stamp}`;
  let groupId = "";

  try {
    // Look up Grace's user id and create a Sales group containing Grace.
    const members = await call<{ userId: string; name: string }[]>(hedy, "organization.member.list");
    const graceId = members.find((member) => member.name === "Grace Hopper")?.userId;
    expect(graceId).toBeTruthy();

    const createdGroup = await call<{ id: string }>(hedy, "organization.group.save", { name: groupName });
    groupId = createdGroup.id;
    await call(hedy, "organization.group.add", { id: groupId, kind: "user", member: graceId });

    // Start from a clean default start-page state.
    await call(hedy, "workspace.startpage.set", { scope: "organization", target: null, personalAllowed: true });
    await call(ada, "workspace.startpage.set", { scope: "personal", target: null });
    await call(grace, "workspace.startpage.set", { scope: "personal", target: null });

    // Step 1. Admin opens Admin › Account › Start page and sets org default to Chat + Sales group override to Mail.
    await visit(hedy, "#/admin");
    await openAdminPage(hedy, "Account", "Start page");
    await expect(hedy.getByRole("heading", { name: "Start page", level: 1 })).toBeVisible();
    await expect(hedy.getByText("Where people land after signing in")).toBeVisible();

    const orgSelect = hedy.locator("#ad-startpage-org-select");
    await expect(orgSelect).toBeVisible();
    for (const label of ["Drive", "Chat", "Mail", "Calendar", "Meet", "Sites", "Workbench"]) {
      await expect(orgSelect.locator("option", { hasText: label }).first()).toBeAttached();
    }

    await orgSelect.selectOption("workbench");
    await hedy.getByRole("button", { name: "Save", exact: true }).click();
    await expect(hedy.getByText("Start page settings saved.")).toBeVisible();
    const taskTitle = `Review member budget ${stamp}`;
    const own = await call<{ id: string }>(ada, "todos.item.create", { title: taskTitle });
    await call(ada, "todos.item.complete", { item: own.id });
    await ada.goto("about:blank");
    await ada.goto(`${PAGE}/#/`);
    await expect(ada).toHaveURL(/#\/workbench$/);
    await expect(ada.getByRole("heading", { name: "My work", level: 1 })).toBeVisible();
    await expect(ada.getByRole("region", { name: "Work history" }).getByText(taskTitle)).toBeVisible();
    await grace.goto("about:blank");
    await grace.goto(`${PAGE}/#/`);
    await expect(grace).toHaveURL(/#\/workbench$/);
    const sales = grace.getByRole("region", { name: "My groups" }).getByRole("link", { name: groupName });
    await expect(sales).toHaveAttribute("href", "#/groups/" + groupId);
    await expect(grace.getByRole("button", { name: "Refresh", exact: true })).toBeEnabled();
    await expect(grace.getByRole("region", { name: "Work history" })).not.toContainText(taskTitle);
    const otherGroups = ada.getByRole("region", { name: "My groups" });
    await expect(otherGroups).toBeVisible();
    await expect(otherGroups.getByRole("progressbar", { includeHidden: true })).toHaveCount(0);
    await expect(otherGroups).not.toContainText(groupName);

    await orgSelect.selectOption("chat");
    await hedy.getByRole("button", { name: "Save", exact: true }).click();
    await expect(hedy.getByText("Start page settings saved.")).toBeVisible();

    // Add per-group override for Sales -> Mail.
    await hedy.getByLabel("Select a group").selectOption(groupId);
    await hedy.getByLabel("Select a start page").selectOption("mail");
    await hedy.getByRole("button", { name: "Add group override" }).click();
    await expect(hedy.locator("table.ad-table")).toContainText(groupName);

    // Step 2. Ada (not in Sales) opens `#/` and lands on Chat (`#/chat`).
    await ada.goto("about:blank");
    await ada.goto(`${PAGE}/#/`);
    await expect(ada).toHaveURL(/#\/chat$/);

    // Deep link always wins for Ada: opening `#/files` stays on `#/files`.
    await ada.goto("about:blank");
    await ada.goto(`${PAGE}/#/files`);
    await expect(ada).toHaveURL(/#\/files$/);

    // Grace (in Sales) opens `#/` and lands on Mail (`#/mail`).
    await grace.goto("about:blank");
    await grace.goto(`${PAGE}/#/`);
    await expect(grace).toHaveURL(/#\/mail$/);

    // Step 3. Ada sets personal start page to Calendar in Settings › General.
    await visit(ada, "#/settings");
    const personalSelect = ada.locator("#startPage");
    await expect(personalSelect).toBeVisible();
    await expect(personalSelect.locator("option", { hasText: "Use my organization's start page" })).toBeAttached();
    await personalSelect.selectOption("calendar");
    await expect(ada.getByText("Start page preference saved.")).toBeVisible();

    // Reloading `#/` brings Ada to Calendar (`#/calendar`), while `#/files` deep link still wins.
    await ada.goto("about:blank");
    await ada.goto(`${PAGE}/#/`);
    await expect(ada).toHaveURL(/#\/calendar$/);

    await ada.goto("about:blank");
    await ada.goto(`${PAGE}/#/files`);
    await expect(ada).toHaveURL(/#\/files$/);

    // Step 4. Admin turns off personal start page selection; selector disappears in Settings and Ada returns to Chat.
    const personalToggle = hedy.locator("#ad-startpage-personal-toggle");
    await expect(personalToggle).toBeChecked();
    await personalToggle.click();
    await expect(personalToggle).not.toBeChecked();

    await visit(ada, "#/settings");
    await expect(ada.getByRole("heading", { name: "Language and region", level: 1 })).toBeVisible();
    await expect(ada.locator("#startPage")).toHaveCount(0);

    await ada.goto("about:blank");
    await ada.goto(`${PAGE}/#/`);
    await expect(ada).toHaveURL(/#\/chat$/);
  } finally {
    // Restore clean workspace defaults so later tests are unaffected.
    await call(hedy, "workspace.startpage.set", { scope: "organization", target: null, personalAllowed: true }).catch(() => {});
    if (groupId) {
      await call(hedy, "workspace.startpage.set", { scope: "group", groupId, target: null }).catch(() => {});
    }
    await call(ada, "workspace.startpage.set", { scope: "personal", target: null }).catch(() => {});
    await call(grace, "workspace.startpage.set", { scope: "personal", target: null }).catch(() => {});
    await closeAccounts(pages);
  }
});
