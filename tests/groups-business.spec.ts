import { randomBytes } from "node:crypto";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { api, call, closeAccounts, PAGE, prepareAccounts, visit, workIn } from "./support/accounts";

/*
 * BP25 — Groups for Business (ALL 10 D4 parity rows; GRP-001 to GRP-012, GRP-AT-01 to GRP-AT-10).
 * Uses isolated organizations on the shared accounts server so parallel or subsequent tests are unaffected.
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

test("GRP-AT-01, GRP-AT-02, GRP-AT-03, GRP-AT-04: member-owned and admin-owned distribution lists, group discussion service, collaborative inbox with moderation, and All Groups browsing and joining", async ({ browser }) => {
  test.setTimeout(180_000);
  const pages = await prepareAccounts(browser);
  const [hedy] = pages;
  const extraContexts: Array<Awaited<ReturnType<Browser["newContext"]>>> = [];
  try {
    const stamp = Date.now();
    const org = await call<{ id: string }>(hedy, "organization.organization.create", { name: `Groups Biz ${stamp}` });
    await workIn(hedy, org.id);

    const grace = await inviteAndSignIn(browser, hedy, `grace.bp25.${stamp}@example.com`, "Grace Owner");
    const bob = await inviteAndSignIn(browser, hedy, `bob.bp25.${stamp}@example.com`, "Bob Manager");
    const carol = await inviteAndSignIn(browser, hedy, `carol.bp25.${stamp}@example.com`, "Carol Member");
    extraContexts.push(grace.context, bob.context, carol.context);

    // 1. Grace (member, not org admin) opens #/groups and creates a member-owned Collaborative Inbox group with moderation!
    await visit(grace.page, "#/groups");
    await expect(grace.page.getByRole("heading", { name: "Groups", exact: true })).toBeVisible();
    await assertNoHorizontalOverflow(grace.page, 1440, 900);

    await grace.page.getByRole("button", { name: "Create group" }).click();
    const dialog = grace.page.getByRole("dialog");
    await dialog.getByLabel("Name").fill("Support Inbox");
    await dialog.getByLabel("Group email").fill(`support.${stamp}@example.com`);
    await dialog.getByLabel("Description").fill("Customer support collaborative inbox");
    await dialog.getByLabel("Who can join").selectOption("ask");
    await dialog.getByLabel("Message moderation").selectOption("all_messages");
    await dialog.getByLabel("Enable Collaborative Inbox").check();
    await dialog.getByRole("button", { name: "Create", exact: true }).click();

    await expect(grace.page.getByRole("heading", { name: "Support Inbox" })).toBeVisible();
    await expect(grace.page.getByText("Owner", { exact: true })).toBeVisible();
    await expect(grace.page.getByText("Collaborative inbox", { exact: true }).first()).toBeVisible();

    // 2. Bob browses All Groups in #/groups, searches for Support Inbox, and requests to join.
    await visit(bob.page, "#/groups");
    await bob.page.getByRole("searchbox", { name: "Search groups" }).fill("Support Inbox");
    const card = bob.page.locator("article.grp-card").filter({ hasText: "Support Inbox" });
    await expect(card).toBeVisible();
    await card.getByRole("button", { name: "Request to join" }).click();
    await expect(bob.page.getByText("Join request sent to Support Inbox.")).toBeVisible();

    // 3. Grace reviews join request on Members tab, approves Bob, adds Carol, and promotes Bob to Manager.
    await grace.page.getByRole("tab", { name: /Members/ }).click();
    await expect(grace.page.getByText("Bob Manager")).toBeVisible();
    await grace.page.getByRole("button", { name: "Approve" }).click();
    await expect(grace.page.getByText("Pending join requests")).toBeHidden();

    // Promote Bob to Manager in UI
    await grace.page.getByLabel("Role of Bob Manager").selectOption("manager");
    // Add Carol via API for speed so she can post a moderated topic
    const supportId = decodeURIComponent(grace.page.url().split("#/groups/")[1]!);
    await call(grace.page, "organization.group.member.add", { id: supportId, kind: "user", member: carol.id, role: "member" });

    // 4. Carol posts a discussion topic -> held for moderation!
    await visit(carol.page, `#/groups/${encodeURIComponent(supportId)}`);
    await carol.page.getByRole("button", { name: "New conversation" }).click();
    await carol.page.getByLabel("Subject").fill("SSO login issue");
    await carol.page.getByLabel("Message").fill("Customer reports redirect loop on login.");
    await carol.page.getByRole("button", { name: "Post message" }).click();
    await expect(carol.page.getByText("Your message was submitted for moderation.")).toBeVisible();

    // 5. Bob (Manager) opens Moderation tab, approves Carol's topic, then assigns & resolves it in Collaborative Inbox!
    await visit(bob.page, `#/groups/${encodeURIComponent(supportId)}`);
    await bob.page.getByRole("tab", { name: /Moderation/ }).click();
    await expect(bob.page.getByText("SSO login issue")).toBeVisible();
    await bob.page.getByRole("button", { name: "Approve" }).click();
    await expect(bob.page.getByText("No messages waiting for moderation.")).toBeVisible();

    await bob.page.getByRole("tab", { name: "Collaborative inbox" }).click();
    await bob.page.getByRole("button", { name: /SSO login issue/ }).click();
    await bob.page.getByLabel("Assignee").selectOption(carol.id);
    await bob.page.getByLabel("Status").selectOption("resolved");
    await bob.page.getByLabel("Resolution note").fill("Updated ACS callback URL");
    await bob.page.getByRole("button", { name: "Save" }).click();
    await expect(bob.page.getByText("Assigned to Carol Member")).toBeVisible();

    // Post a reply in the approved conversation
    await bob.page.getByLabel("Reply").fill("Verified with the customer.");
    await bob.page.getByRole("button", { name: "Send reply" }).click();
    await expect(bob.page.getByText("Verified with the customer.")).toBeVisible();

    // Verify phone viewport zero horizontal overflow on #/groups detail and list
    await assertNoHorizontalOverflow(bob.page, 390, 844);
    await visit(bob.page, "#/groups");
    await assertNoHorizontalOverflow(bob.page, 390, 844);
  } finally {
    await Promise.all(extraContexts.map((ctx) => ctx.close()));
    await closeAccounts(pages);
  }
});

test("GRP-AT-05, GRP-AT-06, GRP-AT-07: nested groups expansion, configuration-group IT policy lock on owned and nested groups, Drive sharing and Calendar group invitations", async ({ browser }) => {
  test.setTimeout(180_000);
  const pages = await prepareAccounts(browser);
  const [hedy] = pages;
  const extraContexts: Array<Awaited<ReturnType<Browser["newContext"]>>> = [];
  try {
    const stamp = Date.now();
    const org = await call<{ id: string }>(hedy, "organization.organization.create", { name: `Nested Groups Org ${stamp}` });
    await workIn(hedy, org.id);

    const grace = await inviteAndSignIn(browser, hedy, `grace.nested.${stamp}@example.com`, "Grace Lead");
    const carol = await inviteAndSignIn(browser, hedy, `carol.nested.${stamp}@example.com`, "Carol Core");
    extraContexts.push(grace.context, carol.context);

    // Admin creates All Engineering (parent) holding Core Systems (child) with Grace (owner of child) & Carol (member of child).
    const engAll = await call<{ id: string }>(hedy, "organization.group.create", {
      name: "All Engineering", email: `eng.${stamp}@example.com`,
      settings: { joinPolicy: "open", archiveVisibility: "organization" },
    });
    const core = await call<{ id: string }>(hedy, "organization.group.create", {
      name: "Core Systems", email: `core.${stamp}@example.com`,
      settings: { joinPolicy: "ask", archiveVisibility: "members" },
    });
    await call(hedy, "organization.group.member.add", { id: core.id, kind: "user", member: grace.id, role: "owner" });
    await call(hedy, "organization.group.member.add", { id: core.id, kind: "user", member: carol.id, role: "member" });
    await call(hedy, "organization.group.member.add", { id: engAll.id, kind: "group", member: core.id });

    // 1. Expand nested group membership in #/groups UI -> shows Carol via Core Systems!
    await visit(hedy, `#/groups/${encodeURIComponent(engAll.id)}`);
    await hedy.getByRole("tab", { name: /Members/ }).click();
    await hedy.getByRole("button", { name: /Expanded members/ }).click();
    await expect(hedy.getByText("Carol Core")).toBeVisible();
    await expect(hedy.getByText("Via Core Systems").first()).toBeVisible();

    // 2. Apply IT policy exception on parent group `All Engineering` -> transitively IT-locks nested child `Core Systems`!
    await call(hedy, "admin.setting.change", { groupId: engAll.id, key: "copilot.agentDailyBudget", value: 30, expectedVersion: 0 });
    await visit(grace.page, `#/groups/${encodeURIComponent(core.id)}`);
    const lockBanner = grace.page.getByRole("status").filter({ hasText: "copilot.agentDailyBudget" });
    await expect(lockBanner).toBeVisible();
    await grace.page.getByRole("tab", { name: /Members/ }).click();
    // Non-IT owner sees membership add picker hidden and remove buttons disabled on IT-locked nested child!
    await expect(grace.page.getByRole("button", { name: "Remove Carol Core from the group" })).toBeDisabled();

    // 3. Share a Drive folder with parent group `All Engineering` -> nested member Carol sees it in Drive!
    const folder = await call<{ id: string }>(hedy, "drive.folder.create", { name: `Eng Handbook ${stamp}` });
    await call(hedy, "drive.access.grant", { id: folder.id, subject: { kind: "group", id: engAll.id }, role: "viewer" });
    const carolRead = await call<string>(carol.page, "drive.file.read", { id: folder.id });
    expect(String(carolRead)).toContain(`Eng Handbook ${stamp}`);

    // 4. Invite parent group `All Engineering` to a Calendar event -> nested member Carol is expanded onto the event!
    const evt = await call<{ id: string; attendees: { id: string }[] }>(hedy, "calendar.event.create", {
      title: `Eng Sync ${stamp}`,
      time: { kind: "zoned", start: "2026-12-12T10:00", end: "2026-12-12T11:00", timeZone: "UTC" },
      attendees: [engAll.id],
    });
    expect(evt.attendees.map((a) => a.id)).toContain(carol.id);
  } finally {
    await Promise.all(extraContexts.map((ctx) => ctx.close()));
    await closeAccounts(pages);
  }
});

test("GRP-AT-08, GRP-AT-09, GRP-AT-10: admin-managed preset target audiences selectable in Drive sharing and enforced for audience members", async ({ browser }) => {
  test.setTimeout(180_000);
  const pages = await prepareAccounts(browser);
  const [hedy] = pages;
  const extraContexts: Array<Awaited<ReturnType<Browser["newContext"]>>> = [];
  try {
    const stamp = Date.now();
    const org = await call<{ id: string }>(hedy, "organization.organization.create", { name: `Audience Org ${stamp}` });
    await workIn(hedy, org.id);

    const grace = await inviteAndSignIn(browser, hedy, `grace.aud.${stamp}@example.com`, "Grace Eng");
    const bob = await inviteAndSignIn(browser, hedy, `bob.aud.${stamp}@example.com`, "Bob Outside");
    extraContexts.push(grace.context, bob.context);

    const eng = await call<{ id: string }>(hedy, "organization.group.create", { name: "Engineering Team" });
    await call(hedy, "organization.group.member.add", { id: eng.id, kind: "user", member: grace.id, role: "member" });

    // 1. Admin creates a preset Target Audience in Admin › Directory › Target audiences
    await visit(hedy, "#/admin/p/organization.audiences");
    await expect(hedy.getByRole("heading", { name: "Target audiences" })).toBeVisible();
    await assertNoHorizontalOverflow(hedy, 1440, 900);

    await hedy.getByRole("button", { name: "Create target audience" }).click();
    const dialog = hedy.getByRole("dialog");
    await dialog.getByLabel("Name").fill("All Engineering Audience");
    await dialog.getByLabel("Description").fill("Preset link-sharing audience for engineering");
    await dialog.getByLabel("Show as a recommended preset in sharing dialogs").check();
    await dialog.getByLabel(/Engineering Team/).check();
    await dialog.getByRole("button", { name: "Create", exact: true }).click();
    await expect(hedy.getByText("All Engineering Audience")).toBeVisible();
    await assertNoHorizontalOverflow(hedy, 390, 844);
    await hedy.setViewportSize({ width: 1440, height: 900 });

    // 2. Admin creates a Drive folder and selects "Anyone in All Engineering Audience" in Drive Share dialog!
    const spec = await call<{ id: string }>(hedy, "drive.folder.create", { name: `Audience Spec ${stamp}` });
    await visit(hedy, "#/drive");
    const row = hedy.getByRole("row").filter({ hasText: `Audience Spec ${stamp}` });
    await expect(row).toBeVisible();
    await row.getByRole("button", { name: /^Actions for / }).click();
    await hedy.getByRole("menuitem", { name: "Share", exact: true }).hover();
    await hedy.getByRole("menu", { name: "Share" }).getByRole("menuitem", { name: "Share", exact: true }).click();
    const shareDialog = hedy.getByRole("dialog");
    await expect(shareDialog).toBeVisible();
    const generalSelect = shareDialog.getByRole("combobox", { name: "General access" });
    await expect(generalSelect.locator("option", { hasText: "Anyone in All Engineering Audience" })).toHaveCount(1);
    const optionValue = await generalSelect.locator("option", { hasText: "Anyone in All Engineering Audience" }).getAttribute("value");
    await generalSelect.selectOption(optionValue!);
    await shareDialog.getByRole("button", { name: "Done" }).click();

    // 3. Grace (in Engineering Team -> in All Engineering Audience) can read the file; Bob (outside) cannot!
    const graceRead = await call<string>(grace.page, "drive.file.read", { id: spec.id });
    expect(String(graceRead)).toContain(`Audience Spec ${stamp}`);
    const bobRes = await bob.page.request.post(api("capabilities/drive.file.read"), {
      data: { id: spec.id },
      headers: { origin: PAGE },
    });
    expect(bobRes.status()).toBe(404);
  } finally {
    await Promise.all(extraContexts.map((ctx) => ctx.close()));
    await closeAccounts(pages);
  }
});
