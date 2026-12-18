import { randomBytes } from "node:crypto";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { api, call, closeAccounts, PAGE, prepareAccounts, sessionUserId, visit, workIn } from "./support/accounts";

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
    await expect(grace.page.getByRole("heading", { name: /My groups/ })).toBeVisible();
    await assertNoHorizontalOverflow(grace.page, 1440, 900);

    await grace.page.getByRole("button", { name: "Create group" }).click();
    const dialog = grace.page.getByRole("dialog", { name: /Create group/ });
    await dialog.getByLabel("Name").fill("Support Inbox");
    await dialog.locator('.grp-photo input[type="file"]').setInputFiles("public/avatars/fluent/129.webp");
    await expect(dialog.locator('.grp-photo [data-mode="cover"] img')).toHaveAttribute("src", /^data:image\/png;base64,/);
    await dialog.getByLabel("Group email").fill(`support.${stamp}@example.com`);
    await dialog.getByLabel("Description").fill("Customer support collaborative inbox");
    await dialog.getByRole("button", { name: "Next" }).click();
    await dialog.getByLabel("Who can join").selectOption("ask");
    await dialog.getByLabel("Message moderation").selectOption("all_messages");
    await dialog.getByLabel("Enable Collaborative Inbox").check();
    await dialog.getByRole("button", { name: "Next" }).click();
    await dialog.getByRole("combobox", { name: "Who to add" }).fill("Carol");
    await grace.page.getByRole("option", { name: /Carol Member/ }).click();
    await dialog.getByRole("button", { name: carol.name, exact: true }).locator(".pp-avatar").hover();
    const invitee = dialog.getByRole("dialog", { name: carol.name });
    await expect(invitee).toContainText(carol.email);
    await expect(invitee).toBeInViewport({ ratio: 1 });
    await grace.page.mouse.move(1, 1);
    await expect(invitee).toBeHidden();
    await dialog.getByRole("button", { name: "Create", exact: true }).click();

    await expect(grace.page.getByRole("heading", { name: "Support Inbox" })).toBeVisible();
    await expect(grace.page.locator('.grp-identity [data-mode="cover"] img')).toHaveAttribute("src", /^data:image\/png;base64,/);
    await expect(grace.page.getByText("Owner", { exact: true })).toBeVisible();
    await expect(grace.page.getByText("Collaborative inbox", { exact: true }).first()).toBeVisible();

    // 2. Bob browses All Groups in #/groups, searches for Support Inbox, and requests to join.
    await visit(bob.page, "#/groups");
    await bob.page.getByRole("link", { name: "All groups" }).click();
    await bob.page.getByRole("searchbox", { name: "Search groups" }).fill("Support Inbox");
    const card = bob.page.getByRole("article").filter({ hasText: "Support Inbox" });
    await expect(card).toBeVisible();
    await card.getByRole("button", { name: "Request to join" }).click();
    await expect(bob.page.getByText("Join request sent to Support Inbox.")).toBeVisible();

    // 3. Grace checks Carol's membership, approves Bob and promotes him to Manager.
    await grace.page.getByRole("tab", { name: /Members/ }).click();
    await expect(grace.page.getByRole("button", { name: carol.name, exact: true })).toBeVisible();
    await grace.page.getByRole("button", { name: "Bob Manager", exact: true }).locator(".pp-avatar").hover();
    await expect(grace.page.getByRole("dialog", { name: "Bob Manager" })).toContainText(bob.email);
    await grace.page.mouse.move(1, 1);
    await expect(grace.page.getByRole("dialog", { name: "Bob Manager" })).toBeHidden();
    await grace.page.getByRole("button", { name: "Approve" }).click();
    await expect(grace.page.getByText("Pending join requests")).toBeHidden();

    // Promote Bob to Manager in UI
    await grace.page.getByLabel("Role of Bob Manager").selectOption("manager");
    const supportId = decodeURIComponent(grace.page.url().split("#/groups/")[1]!);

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
    await bob.page.getByRole("button", { name: /Read message/ }).click();
    await expect(bob.page.getByText("Customer reports redirect loop on login.")).toBeVisible();
    await bob.page.getByRole("button", { name: "Reject" }).click();
    await bob.page.getByRole("dialog", { name: /Reject the message from Carol/ }).getByRole("button", { name: "Cancel" }).click();
    await bob.page.getByRole("button", { name: "Approve" }).click();
    await expect(bob.page.getByText("No messages waiting for moderation.")).toBeVisible();

    await bob.page.getByRole("tab", { name: "Collaborative inbox" }).click();
    await bob.page.getByRole("button", { name: /SSO login issue/ }).click();
    const author = bob.page.locator(".grp-post").getByRole("button", { name: carol.name, exact: true });
    await author.focus();
    await expect(bob.page.getByRole("dialog", { name: carol.name })).toContainText(carol.email);
    await author.press("Escape");
    const assignee = bob.page.getByRole("button", { name: "Assignee", exact: true });
    await assignee.click();
    const picker = bob.page.getByRole("dialog", { name: "Assignee" });
    await expect(picker.getByRole("searchbox")).toBeFocused();
    await picker.getByRole("searchbox").press("Escape");
    await expect(assignee).toBeFocused();
    await assignee.press("Enter");
    await picker.getByRole("searchbox").fill(carol.email);
    const carolChoice = picker.getByRole("button", { name: /Carol Member/ });
    await expect(carolChoice).toBeVisible();
    await picker.getByRole("searchbox").press("ArrowDown");
    await expect(carolChoice).toBeFocused();
    await carolChoice.press("Enter");
    await expect(assignee).toHaveText(carol.name);
    for (const selector of [".grp-inbox-controls", ".grp-reply-tools"]) {
      const heights = await bob.page.locator(selector + " > button").evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().height));
      expect(heights.length).toBeGreaterThan(1);
      expect(Math.max(...heights) - Math.min(...heights)).toBeLessThanOrEqual(1);
    }
    const status = bob.page.getByRole("button", { name: "Status", exact: true });
    await status.click();
    await bob.page.getByRole("menuitem", { name: "Resolved" }).click();
    await expect(status).toHaveText("Resolved");
    await bob.page.getByRole("button", { name: "Add note" }).click();
    await bob.page.getByLabel("Resolution note").fill("Updated ACS callback URL");
    await bob.page.getByRole("button", { name: "Save" }).click();
    await expect(bob.page.locator(".grp-note")).toHaveText("Updated ACS callback URL");
    const assigned = bob.page.locator(".grp-thread-row .grp-meta").filter({ hasText: "Assigned to Carol Member" });
    await expect(assigned.getByRole("button", { name: carol.name })).toBeVisible();

    // Post a reply in the approved conversation
    await bob.page.getByLabel("Reply", { exact: true }).fill("Verified with the customer.");
    await bob.page.getByLabel("Reply", { exact: true }).press("Control+Enter");
    await expect(bob.page.getByText("Verified with the customer.")).toBeVisible();

    // A regular assignee can update status, but cannot reassign the conversation.
    await visit(carol.page, `#/groups/${encodeURIComponent(supportId)}`);
    await carol.page.getByRole("button", { name: /SSO login issue/ }).click();
    await expect(carol.page.getByRole("button", { name: "Status", exact: true })).toHaveText("Resolved");
    await expect(carol.page.getByRole("button", { name: "Assignee", exact: true })).toHaveCount(0);
    await carol.page.getByLabel("Reply", { exact: true }).fill("The customer confirmed the fix.");
    await carol.page.getByRole("button", { name: "Send reply" }).click();
    await expect(carol.page.getByText("Your message was submitted for moderation.")).toBeVisible();
    await visit(bob.page, `#/groups/${encodeURIComponent(supportId)}`);
    await bob.page.getByRole("button", { name: /SSO login issue/ }).click();
    const response = bob.page.locator(".grp-post").filter({ hasText: "The customer confirmed the fix." });
    await response.getByRole("button", { name: "Approve" }).click();
    await expect(response).toBeVisible();
    await expect(response.getByText("Pending moderation")).toHaveCount(0);

    // Posting and archive settings also apply to members who manage the inbox.
    await call(grace.page, "organization.group.settings.update", {
      id: supportId, settings: { postPolicy: "owners", archiveVisibility: "owners_only" },
    });
    await visit(bob.page, `#/groups/${encodeURIComponent(supportId)}`);
    await expect(bob.page.getByText("Who can read these conversations?")).toBeVisible();
    await expect(bob.page.getByRole("tab", { name: /Moderation/ })).toHaveCount(0);
    await expect(bob.page.getByRole("button", { name: "New conversation" })).toHaveCount(0);
    await expect(bob.page.getByRole("tab", { name: "Settings", exact: true })).toBeVisible();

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
    const lockBanner = grace.page.getByRole("status").filter({ hasText: "Membership is managed by your organization." });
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

async function withGroupMembers(browser: Browser, names: string[], run: (page: Page, users: Awaited<ReturnType<typeof inviteAndSignIn>>[]) => Promise<void>) {
  const pages = await prepareAccounts(browser);
  const [admin] = pages;
  const users: Awaited<ReturnType<typeof inviteAndSignIn>>[] = [];
  try {
    const stamp = Date.now();
    const org = await call<{ id: string }>(admin, "organization.organization.create", { name: `Group integration ${stamp}` });
    await workIn(admin, org.id);
    for (const name of names) {
      users.push(await inviteAndSignIn(browser, admin, `${name.toLowerCase()}.${stamp}@example.com`, `Test ${name}`));
    }
    await run(admin, users);
  } finally {
    await Promise.all(users.map(user => user.context.close()));
    await closeAccounts(pages);
  }
}

test("Group portraits use visible members until a manager uploads a shared avatar and can restore the collage", async ({ browser }) => {
  await withGroupMembers(browser, ["Alice", "Morgan"], async (page, [alice, morgan]) => {
    const group = await call<{ id: string }>(page, "organization.group.create", {
      name: "Illustration", initialMembers: [{ id: alice.id, role: "manager" }, { id: morgan.id, role: "member" }],
    });
    const path = "#/groups/" + encodeURIComponent(group.id);
    await visit(alice.page, path + "/settings");
    const header = alice.page.locator(".grp-identity .og-group-face");
    const editor = alice.page.locator(".grp-photo");
    const save = alice.page.locator(".grp-settings").getByRole("button", { name: "Save", exact: true });
    await expect(header.locator('[data-mode="collage"]')).toHaveAttribute("data-collage-count", "3");
    const file = editor.locator('input[type="file"]');
    await file.setInputFiles({ name: "test.png", mimeType: "image/png", buffer: Buffer.from("broken image") });
    await expect(editor.getByRole("alert")).toBeVisible();
    await expect(save).toBeDisabled();
    await file.setInputFiles("public/avatars/fluent/129.webp");
    await expect(editor.locator('[data-mode="cover"] img')).toHaveAttribute("src", /^data:image\/png;base64,/);
    await expect(header.locator('[data-mode="collage"]')).toBeVisible();
    await save.click();
    await expect(header.locator('[data-mode="cover"]')).toBeVisible();
    const cover = await header.locator("img").getAttribute("src");
    expect(cover).toMatch(/^data:image\/png;base64,/);

    await visit(morgan.page, "#/groups");
    const preview = morgan.page.getByRole("button", { name: "Preview group Illustration" });
    await expect(preview.locator("img")).toHaveAttribute("src", cover!);
    await preview.hover();
    await expect(morgan.page.getByRole("dialog", { name: "Illustration" }).locator(".pc-head img")).toHaveAttribute("src", cover!);
    const refused = await morgan.page.request.post(api("capabilities/organization.group.settings.update"), {
      data: { id: group.id, avatarPng: null },
    });
    expect(refused.status()).toBe(403);
    const invalid = await page.request.post(api("capabilities/organization.group.settings.update"), {
      data: { id: group.id, avatarPng: Buffer.from("<svg/>").toString("base64") },
    });
    expect(invalid.status()).toBe(400);

    await visit(alice.page, path + "/settings");
    const reset = editor.getByRole("button", { name: "Use member avatars" });
    await reset.click();
    await expect(editor.locator('[data-mode="collage"]')).toBeVisible();
    await alice.page.locator(".grp-save").getByRole("button", { name: "Cancel" }).click();
    await expect(editor.locator('[data-mode="cover"]')).toBeVisible();
    await reset.click();
    await save.click();
    await expect(header.locator('[data-mode="collage"]')).toBeVisible();
    await visit(page, "#/admin/p/organization.groups");
    await expect(page.getByRole("button", { name: "Preview group Illustration" }).locator('[data-mode="collage"]'))
      .toHaveAttribute("data-collage-count", "3");
  });
});

test("Groups and Admin show the same directory cards for direct and nested members", async ({ browser }) => {
  test.setTimeout(120_000);
  await withGroupMembers(browser, ["InternationalOperationsCoordinator", "Researcher"], async (admin, [direct, nested]) => {
    const create = (name: string) => call<{ id: string }>(admin, "organization.group.create", { name });
    const parent = await create("Product Design");
    const child = await create("Research Team");
    await call(direct.page, "identity.account.avatar.set", { portraitId: 129 });
    await call(admin, "organization.group.member.add", { id: parent.id, kind: "user", member: direct.id });
    await call(admin, "organization.group.member.add", { id: child.id, kind: "user", member: nested.id });
    await call(admin, "organization.group.member.add", { id: parent.id, kind: "group", member: child.id });

    for (const path of ["#/groups/", "#/admin/p/organization.groups/"]) {
      const app = path === "#/groups/";
      await admin.setViewportSize({ width: 1440, height: 900 });
      await visit(admin, path + parent.id + (app ? "/members" : ""));
      const table = admin.getByRole("table", { name: "Members", exact: true });
      const trigger = table.getByRole("button", { name: direct.name, exact: true });
      const avatar = trigger.locator("img");
      await expect(avatar).toHaveAttribute("src", "/avatars/fluent/129.webp");
      await expect(table.getByRole("link", { name: "Research Team" })).toHaveAttribute("href", path + child.id);
      const preview = table.getByRole("button", { name: "Preview group Research Team" });
      await preview.hover();
      const groupCard = admin.getByRole("dialog", { name: "Research Team" });
      await expect(groupCard).toContainText(nested.name);
      await admin.mouse.move(1, 1);
      await expect(groupCard).toBeHidden();
      await avatar.hover();
      const card = admin.getByRole("dialog", { name: direct.name });
      await expect(card).toContainText(direct.email);
      await admin.mouse.move(1, 1);
      await expect(card).toBeHidden();

      const search = admin.getByRole("searchbox", { name: "Search members by name or email" });
      await search.fill(direct.email.toUpperCase());
      await expect(table.getByRole("row")).toHaveCount(2);
      await expect(trigger).toBeVisible();
      await search.fill(nested.name);
      await expect(admin.getByText("No members match your search.")).toBeVisible();
      await admin.getByRole("button", { name: /Expanded members/ }).click();
      const expanded = admin.getByRole("table", { name: "Expanded members" });
      await expanded.getByRole("button", { name: "Via Research Team" }).first().hover();
      await expect(groupCard).toContainText(nested.name);
      await admin.mouse.move(1, 1);
      await expect(groupCard).toBeHidden();
      const nestedName = expanded.getByRole("button", { name: nested.name, exact: true });
      await nestedName.focus();
      const nestedCard = admin.getByRole("dialog", { name: nested.name });
      await expect(nestedCard).toContainText(nested.email);
      await nestedName.press("Escape");
      await expect(nestedCard).toBeHidden();

      await search.clear();
      await admin.getByRole("button", { name: "Direct members" }).click();
      await admin.setViewportSize({ width: 320, height: 844 });
      await expect(table).toBeVisible();
      expect(await table.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
      await avatar.click();
      await expect(card).toBeInViewport({ ratio: 1 });
      await admin.keyboard.press("Escape");
      await expect(card).toBeHidden();
      const remove = table.getByRole("button", { name: `Remove ${direct.name} from the group` });
      await remove.click();
      const confirmation = admin.getByRole("dialog", { name: /Remove/ });
      await expect(confirmation).toContainText("Product Design");
      await confirmation.getByRole("button", { name: app ? "Cancel" : "Remove from group" }).click();
      await expect(confirmation).toBeHidden();
      if (app) await expect(trigger).toBeVisible();
      else await expect(trigger).toHaveCount(0);
    }

    // An account outside a restricted group cannot use the roster or search to read its people.
    await call(admin, "organization.organization.update", { groupMembers: "members" });
    await visit(direct.page, "#/groups/" + parent.id + "/members");
    await expect(direct.page.locator(".grp-members").getByRole("alert")).toBeVisible();
    await expect(direct.page.getByRole("table", { name: "Members" })).toHaveCount(0);
    await expect(direct.page.locator(".grp-members .og-group-person")).toHaveCount(0);
    await direct.page.getByRole("button", { name: "Preview group Product Design" }).hover();
    const restricted = direct.page.getByRole("dialog", { name: "Product Design" });
    await expect(restricted).toContainText("Only the people in this group see who is in it.");
    await expect(restricted).not.toContainText(nested.name);
    await expect(direct.page.locator('.grp-identity [data-mode="collage"]')).toHaveCount(0);
    await expect(restricted.locator('[data-mode="collage"]')).toHaveCount(0);
  });
});

test("Long directory names and addresses keep user actions and access review in view", async ({ browser }) => {
  await withGroupMembers(browser, ["InternationalOperationsCoordinator"], async (admin, [member]) => {
    await visit(admin, "#/admin/p/organization.users");
    const row = admin.getByRole("row").filter({ hasText: member.email });
    const review = row.getByRole("link", { name: "Review access" });
    await expect(review).toBeVisible();
    await admin.evaluate(() => document.fonts.ready);
    for (const width of [1440, 1280]) {
      await admin.setViewportSize({ width, height: 900 });
      await expect(row.getByRole("button", { name: "Assign manager" })).toBeVisible();
      await expect.poll(() => row.evaluate(element => {
        const bounds = element.closest(".og-table-wrap")!.getBoundingClientRect();
        return [...element.querySelectorAll("a, button")].flatMap(control => {
          const rect = control.getBoundingClientRect();
          if (!rect.width || (rect.left >= bounds.left && rect.right <= Math.min(bounds.right, window.innerWidth))) return [];
          return [{ control: control.textContent, left: rect.left, right: rect.right, edge: bounds.right }];
        });
      })).toEqual([]);
    }
    if (process.env.GOUT) await admin.screenshot({ animations: "disabled", path: `${process.env.GOUT}/screens/${process.env.WORKSPACE_E2E_PACK}/59-directory.png` });
    await review.click();
    await expect.poll(() => admin.url().split("#")[1]).toBe("/admin/p/organization.accessReview/person/" + encodeURIComponent(member.id));
    await expect(admin.getByRole("heading", { name: "Access review" })).toBeVisible();
  });
});

test("Nested groups across Chat, mail delivery, Drive revocation and Calendar invitations", async ({ browser }) => {
  await withGroupMembers(browser, ["Direct", "Nested", "Outside"], async (page, [direct, nested, outside]) => {
    const owner = await sessionUserId(page);
    const expected = [direct.id, nested.id, owner].sort();
    const group = await call<{ id: string }>(page, "organization.group.create", { name: "Research Lab", email: "research@example.com" });
    const child = await call<{ id: string }>(page, "organization.group.create", { name: "Core", email: "core@example.com" });
    const policy = await call<{ id: string }>(page, "organization.group.save", { name: "Research private policy", policyOnly: true });
    await call(page, "organization.group.add", { id: policy.id, kind: "user", member: outside.id });
    // One member has two independent paths into Research Lab.
    for (const [id, member] of [[group.id, direct.id], [child.id, direct.id], [child.id, nested.id]]) {
      await call(page, "organization.group.member.add", { id, kind: "user", member, role: "member" });
    }
    await call(page, "organization.group.member.add", { id: group.id, kind: "group", member: child.id });
    const dialog = page.getByRole("dialog");
    const button = (name: string) => page.getByRole("button", { name, exact: true }).first();
    const denied = async (actor: Page, action: string, data: object, status: number) => {
      const response = await actor.request.post(api(`capabilities/${action}`), { data });
      expect(response.status(), action).toBe(status);
    };

    await test.step("Create a space and compare membership from separate sessions", async () => {
      await visit(page, "#/chat");
      await button("New chat").click();
      await button("Create a space").click();
      const name = "Research review";
      await dialog.getByLabel("Space name").fill(name);
      await dialog.getByRole("textbox", { name: "Add people by name or email" }).fill("Research");
      const match = dialog.getByRole("option", { name: /Research Lab/ });
      await expect(match).toBeVisible();
      await expect(dialog).not.toContainText("Research private policy");
      await match.click();
      await expect(dialog).toContainText(nested.name);
      await dialog.getByRole("button", { name: "Create", exact: true }).click();
      await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
      const conversation = decodeURIComponent(/#\/chat\/c\/([^/]+)/.exec(page.url())![1]);
      for (const actor of [page, direct.page, nested.page]) {
        const members = await call<{ id: string }[]>(actor, "chat.member.list", { conversation });
        expect(members.map(person => person.id).sort()).toEqual(expected);
      }
      const spaces = await call<{ id: string }[]>(outside.page, "chat.conversation.list");
      expect(spaces.map(space => space.id)).not.toContain(conversation);
    });

    await test.step("Muting mail preserves Drive access until the last membership is removed", async () => {
      const recipients = async () => {
        const result = await call<{ recipients: { userId: string }[] }>(page, "organization.group.recipients", { id: group.id });
        return result.recipients.map(person => person.userId).sort();
      };
      expect(await recipients()).toEqual(expected);
      await call(direct.page, "organization.group.preference.update", { id: group.id, subscription: "none" });
      expect(await recipients()).toEqual([owner, nested.id].sort());
      const folder = await call<{ id: string }>(page, "drive.folder.create", { name: "Research notes" });
      const grant = (id: string) => ({ id: folder.id, subject: { kind: "group", id }, role: "viewer" });
      const read = (actor: Page) => call<string>(actor, "drive.file.read", { id: folder.id });
      await call(page, "drive.access.grant", grant(group.id));
      expect(await read(nested.page)).toContain("Research notes");
      expect(await read(direct.page)).toContain("Research notes");
      await denied(outside.page, "drive.file.read", { id: folder.id }, 404);
      await call(page, "organization.group.member.remove", { id: group.id, kind: "user", member: direct.id });
      expect(await read(direct.page)).toContain("Research notes");
      await call(page, "organization.group.member.remove", { id: child.id, kind: "user", member: direct.id });
      await denied(direct.page, "drive.file.read", { id: folder.id }, 404);
      expect(await read(nested.page)).toContain("Research notes");
      await denied(page, "drive.access.grant", grant(policy.id), 400);
      await denied(outside.page, "drive.file.read", { id: folder.id }, 404);
    });

    await test.step("Invite the updated membership and verify the saved event as the nested guest", async () => {
      await denied(page, "calendar.event.create", {
        title: "Policy exclusion",
        time: { kind: "zoned", start: "2027-03-03T10:00", end: "2027-03-03T11:00", timeZone: "UTC" },
        attendees: [policy.id],
      }, 404);
      await visit(page, "#/calendar/week/2027-03-03");
      await button("Create").click();
      await page.getByRole("menuitem", { name: "Event", exact: true }).click();
      await dialog.getByLabel("Add title").fill("Updated attendees");
      await dialog.getByLabel("Add guests").fill("Research");
      await dialog.getByText("Research Lab", { exact: true }).click();
      const created = page.waitForResponse(response => response.url().endsWith("/calendar.event.create"));
      await dialog.getByRole("button", { name: "Save", exact: true }).click();
      const response = await created;
      expect(response.ok(), await response.text()).toBe(true);
      const { id } = await response.json();
      const event = await call<{ attendees: { id: string }[] }>(nested.page, "calendar.event.get", { event: id });
      expect(event.attendees.map(person => person.id).filter(id => id !== owner)).toEqual([nested.id]);
    });
  });
});

test("Publish an approval template and route a request to a group member", async ({ browser }) => {
  await withGroupMembers(browser, ["Requester", "Reviewer", "Other"], async (page, [requester, reviewer, other]) => {
    const team = await call<{ id: string }>(page, "organization.group.save", { name: "Project Leads" });
    await call(page, "organization.group.add", { id: team.id, kind: "user", member: reviewer.id });
    await call(page, "organization.group.save", { name: "Project private policy", policyOnly: true });
    await visit(page, "#/approvals/templates");
    await page.locator(".ap-starter", { hasText: "Expense claim" }).getByRole("button", { name: "Customize" }).click();
    await page.getByLabel("Approver rule").first().selectOption("group");
    await page.getByRole("combobox", { name: "Group approvers" }).first().fill("Project");
    const option = page.getByRole("option", { name: /Project Leads/ }).first();
    await expect(option).toBeVisible();
    await expect(page.getByRole("option", { name: /Project private policy/ })).toHaveCount(0);
    await option.click();
    await page.getByRole("button", { name: "Save and publish", exact: true }).click();
    await expect(page.getByText("Template version published.")).toBeVisible();

    await visit(requester.page, "#/approvals");
    await requester.page.getByRole("button", { name: "New request" }).first().click();
    const modal = requester.page.getByRole("dialog");
    const name = "Research trip";
    await modal.getByLabel(/Expense title/).fill(name);
    const row = modal.locator(".ap-line-row").first();
    await row.getByLabel("Description").fill("Train");
    await row.getByLabel("Category").fill("Travel");
    await row.getByLabel("Amount").fill("90");
    await expect(modal).toContainText(reviewer.name);
    await modal.getByRole("button", { name: "Submit request" }).click();
    await expect(requester.page.locator(".ap-step-active")).toContainText(reviewer.name);

    const requests = async (userId: string) => (await call<import("@open-workspace/core/access-review").AccessReviewByPersonResult>(
      page, "authorization.review.byPerson", { userId, resourceType: "approvals.request" })).entries;
    const request = (await requests(requester.id)).find(entry => entry.name === name);
    expect(request?.actions?.read?.allowed).toBe(true);
    expect((await requests(reviewer.id)).some(entry => entry.resource.id === request!.resource.id)).toBe(true);
    expect((await requests(other.id)).some(entry => entry.resource.id === request!.resource.id)).toBe(false);

    await visit(other.page, "#/approvals");
    await expect(other.page.getByRole("heading", { name: "Awaiting me" })).toBeVisible();
    await expect(other.page.getByRole("link", { name })).toHaveCount(0);
    await visit(reviewer.page, "#/approvals");
    await reviewer.page.getByRole("link", { name }).click();
    await reviewer.page.getByRole("main").getByRole("button", { name: "Approve", exact: true }).click();
    await expect(reviewer.page.locator(".ap-pill-status-approved").first()).toBeVisible();
    await requester.page.reload();
    await expect(requester.page.locator(".ap-pill-status-approved").first()).toBeVisible();
  });
});

test("Effective access matches each reader, inherited changes and public form availability", async ({ browser }) => {
  await withGroupMembers(browser, ["Analyst", "Colleague", "Outside"], async (admin, [analyst, colleague, outsider]) => {
    const capture = async (name: string) => {
      await expect.poll(() => admin.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
      if (!process.env.GOUT) return;
      await admin.mouse.move(1, 1);
      await admin.evaluate(() => document.fonts.ready);
      await admin.screenshot({ animations: "disabled", path: `${process.env.GOUT}/screens/${process.env.WORKSPACE_E2E_PACK}/${name}.png` });
    };
    const create = (id: string, input: object) => call<{ id: string }>(admin, id, input);
    const team = await create("organization.group.create", { name: "Product Planning" });
    const group = await create("organization.group.create", { name: "Research Lab" });
    await call(admin, "organization.group.member.add", { id: group.id, kind: "user", member: analyst.id });
    await call(admin, "organization.group.member.add", { id: team.id, kind: "group", member: group.id });
    const root = await create("drive.folder.create", { name: "Research" });
    const parent = await create("drive.folder.create", { name: "Field studies", folder: root.id });
    const file = await create("drive.folder.create", { name: "Interview notes", folder: parent.id });
    const direct = { kind: "user", id: analyst.id };
    const inherited = { kind: "group", id: team.id };
    await call(admin, "drive.access.grant", { id: file.id, subject: direct, role: "viewer" });
    await call(admin, "drive.access.grant", { id: root.id, subject: inherited, role: "editor" });
    await call(admin, "drive.access.grant", { id: parent.id, subject: { kind: "user", id: colleague.id }, role: "commenter" });
    await call(admin, "drive.access.settings.update", { id: root.id, key: "take_out", value: "manager", expectedVersion: 0 });
    const inspect = async (userId: string) => {
      await visit(admin, "#/admin/p/organization.accessReview/person/" + encodeURIComponent(userId));
      await expect(admin.getByRole("heading", { name: "Reachable resources across apps" })).toBeVisible();
    };
    const actual = (page: Page) => call<import("@open-workspace/core/access").AccessExplanation>(page, "drive.access.explain", { id: file.id });
    const compare = async (page: Page) => {
      const review = await call<import("@open-workspace/core/access-review").AccessReviewByPersonResult>(
        admin, "authorization.review.byPerson", { userId: await sessionUserId(page) });
      const entry = review.entries.find(row => row.resource.id === file.id)!;
      const live = await actual(page);
      expect(entry.role).toBe(live.role);
      expect(entry.owner).toBe(live.owner);
      expect(entry.actions).toEqual(live.actions);
    };
    for (const page of [admin, analyst.page, colleague.page]) await compare(page);
    expect((await actual(analyst.page)).actions.download.allowed).toBe(false);
    await call(analyst.page, "drive.file.update", { id: file.id, name: "Interview notes v2" });
    const denied = await outsider.page.request.post(api("capabilities/drive.file.read"), { data: { id: file.id } });
    expect(denied.status()).toBe(404);

    // The public runner is separate from the form editor, its source table and the Drive file.
    await call(admin, "admin.setting.change", { key: "forms.public.allowed", value: true, expectedVersion: 0 });
    const form = await create("forms.form.create", {
      title: "Research sign-up",
      sections: [{ id: "s1", title: "Details", order: 0, nextAction: { kind: "submit" } }],
      questions: [{ id: "q1", sectionId: "s1", order: 0, type: "short_answer", title: "Topic", required: true }],
      publishing: { collectIdentity: "do_not_collect", limitOneResponse: false, allowEditAfterSubmit: false, anonymousInternal: false },
    });
    const published = await call<{ form: { publicToken: string } }>(admin, "forms.form.publish", { id: form.id, audience: { kind: "public" } });
    const anonymous = await browser.newContext();
    const url = api("forms/public/" + encodeURIComponent(published.form.publicToken));
    try {
      expect((await anonymous.request.get(url)).status()).toBe(200);
      await admin.setViewportSize({ width: 1440, height: 960 });
      await inspect(analyst.id);
      const table = admin.getByRole("table", { name: "Reachable resources across apps" });
      const row = table.getByRole("row").filter({ hasText: file.id });
      await expect(row.locator(".og-review-role")).toContainText("Editor");
      await expect(row).toContainText("Research Lab → Product Planning");
      await expect(row).toContainText("Research → Field studies → Interview notes v2");
      await expect(row).toContainText("Direct grant");
      const links = admin.getByRole("region", { name: "Public links" });
      await expect(links).toContainText("Research sign-up");
      await expect(table).not.toContainText("Research sign-up");
      await expect(admin.locator("body")).not.toContainText(published.form.publicToken);
      await table.scrollIntoViewIfNeeded();
      await capture("38-person");
      const identity = row.locator(".og-resource-id");
      await expect(identity.locator("code")).not.toBeVisible();
      await identity.locator("summary").click();
      await expect(identity.locator("code")).toContainText(file.id);
      await identity.locator("summary").click();
      const toggle = row.getByRole("button", { name: "View actions" });
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      const panel = table.locator(".og-action-panel");
      await expect(panel).toHaveId((await toggle.getAttribute("aria-controls"))!);
      const blocked = panel.locator(".og-blocked");
      await expect(blocked).toContainText("Blocked");
      await expect(blocked.locator("li").filter({ hasText: "Download" })).toContainText("Inherited from · Research");
      await expect(panel.locator(".og-allowed")).toContainText("Edit");
      await panel.scrollIntoViewIfNeeded();
      await capture("39-actions");
      await toggle.click();
      await expect(panel).toHaveCount(0);
      await admin.setViewportSize({ width: 390, height: 844 });
      const tabs = admin.locator(".og-review-tabs [role=tablist]");
      await admin.getByRole("heading", { name: "Access review", exact: true }).scrollIntoViewIfNeeded();
      expect(await tabs.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await expect(admin.getByRole("tab", { name: "By resource" })).toBeInViewport({ ratio: 1 });
      await expect(admin.getByRole("tab", { name: "By subject" })).toBeVisible();
      await capture("40-mobile-access");
      await admin.setViewportSize({ width: 1440, height: 960 });
      await row.getByRole("button", { name: "Interview notes v2" }).click();
      const people = admin.getByRole("table", { name: "People who gain access" });
      await expect(people.getByRole("row").filter({ hasText: analyst.name })).toContainText("Editor");
      await expect(people.getByRole("row").filter({ hasText: colleague.name })).toContainText("Commenter");
      await expect(people).toContainText("Owner");
      await expect(people).not.toContainText(outsider.name);
      await capture("41-sources");
      await inspect(outsider.id);
      await expect(links).toContainText("Research sign-up");
      await links.getByRole("button", { name: "Research sign-up" }).click();
      await expect(links).toContainText("Open the public form");
      await capture("42-public");
      await call(admin, "forms.form.update", { id: form.id, publishing: { acceptingResponses: false } });
      await inspect(outsider.id);
      await expect(links).toContainText("View form only · Responses closed");
      await call(admin, "forms.form.unpublish", { id: form.id });
      expect((await anonymous.request.get(url)).status()).toBe(404);
      await inspect(outsider.id);
      await expect(links).not.toContainText("Research sign-up");

      await call(admin, "drive.access.revoke", { id: root.id, subject: inherited });
      await compare(analyst.page);
      await inspect(analyst.id);
      await expect(row.locator(".og-review-role")).toContainText("Viewer");
      await expect(row).not.toContainText("Product Planning");
      expect((await analyst.page.request.post(api("capabilities/drive.file.update"), { data: { id: file.id, name: "Refused" } })).status()).toBe(403);
      await capture("43-revoked");
      await call(admin, "drive.access.revoke", { id: file.id, subject: direct });
      await inspect(analyst.id);
      await expect(admin.locator("body")).not.toContainText(file.id);
      expect((await analyst.page.request.post(api("capabilities/drive.file.read"), { data: { id: file.id } })).status()).toBe(404);

      await create("calendar.calendar.create", {
        name: "Research milestones", timeZone: "Asia/Tokyo", kind: "team", organization: "read",
      });
      await inspect(analyst.id);
      const calendar = table.getByRole("row").filter({ hasText: "calendar.calendar" }).filter({ hasText: "Research milestones" });
      await expect(calendar).toContainText("Organization-wide read access");
      await calendar.getByRole("button", { name: "Research milestones" }).click();
      await expect(people).toContainText("Owner");
      await expect(people.getByRole("row").filter({ hasText: analyst.name })).toContainText("Viewer");
      await expect(links).not.toContainText("Research milestones");
      await capture("44-calendar");
    } finally {
      await anonymous.close();
    }
  });
});

test("Access review follows list membership, protected ranges, space membership and decision sharing", async ({ browser }) => {
  test.setTimeout(150_000);
  await withGroupMembers(browser, ["Writer", "Reader", "Unrelated"], async (admin, [writer, reader, outside]) => {
    const owner = await sessionUserId(admin);
    const create = (id: string, input: object) => call<{ id: string }>(admin, id, input);
    const contents = (userId: string, resourceType?: string) => call<import("@open-workspace/core/access-review").AccessReviewByPersonResult>(
      admin, "authorization.review.byPerson", { userId, resourceType });
    const entry = async (userId: string, type: string, id: string) =>
      (await contents(userId, type)).entries.find(item => item.resource.id === id);
    const denied = async (page: Page, capability: string, data: object) => {
      const response = await page.request.post(api("capabilities/" + capability), { data });
      expect([403, 404], capability + " returned " + response.status()).toContain(response.status());
    };
    const show = async (userId: string, type: string, name: string, role: string, capture: string) => {
      await visit(admin, "#/admin/p/organization.accessReview/person/" + encodeURIComponent(userId));
      const table = admin.getByRole("table", { name: "Reachable resources across apps" });
      const row = table.getByRole("row").filter({ hasText: type }).filter({ has: admin.getByRole("button", { name, exact: true }) });
      await expect(row.locator(".og-review-role")).toContainText(role);
      await row.getByText("View actions").click();
      if (type === "forms.response") {
        const panel = table.locator(".og-action-panel");
        await expect(panel).toContainText("Resource access rules");
        await expect(panel).not.toContainText("Inherited from");
      }
      await table.locator(".og-action-panel").scrollIntoViewIfNeeded();
      if (process.env.GOUT) await admin.screenshot({ animations: "disabled", path: `${process.env.GOUT}/screens/${process.env.WORKSPACE_E2E_PACK}/${capture}.png` });
      await row.getByRole("button", { name, exact: true }).click();
      const people = admin.getByRole("table", { name: "People who gain access" });
      await expect(people).toContainText(writer.name);
      await expect(people).not.toContainText(outside.name);
    };

    await admin.setViewportSize({ width: 1440, height: 1000 });
    await visit(outside.page, "#/groups");
    await expect(outside.page.getByRole("heading", { name: "My groups" })).toBeVisible();
    await denied(outside.page, "authorization.review.byPerson", { userId: owner });
    if (process.env.WORKSPACE_E2E_PACK === "slack") {
      await expect(outside.page.getByTestId("slack-topbar-admin")).toHaveCount(0);
      await outside.page.getByLabel("Apps", { exact: true }).click();
      await expect(outside.page.locator('[data-rail-pin="admin"]')).toHaveCount(0);
      await expect(outside.page.locator(".popover.apps .popover-items")).not.toContainText("Admin");
      await visit(admin, "#/groups");
      await admin.getByLabel("Apps", { exact: true }).click();
      const toggle = admin.locator('[data-rail-pin="admin"]');
      const saved = () => admin.waitForResponse(response => response.url().endsWith("/capabilities/admin.appearance.update") && response.ok());
      if (await toggle.getAttribute("aria-pressed") === "true") await Promise.all([saved(), toggle.click()]);
      await Promise.all([saved(), toggle.click()]);
      await admin.reload();
      const pinned = admin.getByTestId("slack-rail").getByRole("link", { name: "Admin", exact: true });
      await pinned.click();
      await expect(admin).toHaveURL(/#\/admin/);
      await expect(admin.getByTestId("slack-topbar-admin")).toBeVisible();
      await admin.mouse.move(540, 350);
      await visit(admin, "#/admin/p/organization.accessReview");
      await expect(admin.getByRole("heading", { name: "Access review" })).toBeVisible();
      if (process.env.GOUT) await admin.screenshot({ animations: "disabled", path: `${process.env.GOUT}/screens/slack/admin-pinned.png` });
      await pinned.hover();
      await Promise.all([saved(), admin.getByTestId("rail-flyout-unpin-admin").click()]);
      await expect(pinned).toHaveCount(0);
    }

    const group = await create("organization.group.create", { name: "Launch team" });
    const subject = { kind: "group", id: group.id };
    await call(admin, "organization.group.member.add", { id: group.id, kind: "user", member: writer.id });
    const list = (await create("todos.list.create", { title: "Launch checklist" })).id;
    const item = (await create("todos.item.create", { list, title: "Validate sign-up" })).id;
    await call(admin, "todos.list.share", { list, subject, level: "write" });
    await call(admin, "todos.list.share", { list, subject: { kind: "user", id: reader.id }, level: "read" });
    await call(writer.page, "todos.item.update", { item, title: "Verify sign-up" });
    await call(reader.page, "todos.item.get", { item });
    await denied(reader.page, "todos.item.update", { item, title: "Blocked" });
    await denied(outside.page, "todos.item.get", { item });
    expect((await entry(writer.id, "todos.item", item))?.actions?.edit?.allowed).toBe(true);
    expect((await entry(reader.id, "todos.item", item))?.actions?.edit?.allowed).toBe(false);
    expect(await entry(outside.id, "todos.item", item)).toBeUndefined();
    expect((await entry(writer.id, "todos.list", list))?.sources.some(s => s.subjectId === group.id)).toBe(true);
    await show(writer.id, "todos.list", "Launch checklist", "Editor", "45-list");
    await call(admin, "todos.list.unshare", { list, subject });
    await denied(writer.page, "todos.item.get", { item });
    expect(await entry(writer.id, "todos.item", item)).toBeUndefined();

    const room = await create("chat.conversation.create", { kind: "space", name: "Launch room", people: [writer.id] });
    await call(writer.page, "chat.member.list", { conversation: room.id });
    expect((await entry(writer.id, "chat.conversation", room.id))?.actions?.read?.allowed).toBe(true);
    expect(await entry(outside.id, "chat.conversation", room.id)).toBeUndefined();
    await show(writer.id, "chat.conversation", "Launch room", "Editor", "46-space");

    const file = (await create("office.document.create", { kind: "sheet", name: "Budget", rows: [["Item", "Cost"], ["Desk", 100]] })).id;
    await call(admin, "drive.access.grant", { id: file, subject, role: "editor" });
    await call(admin, "drive.access.grant", { id: file, subject: { kind: "user", id: reader.id }, role: "viewer" });
    const part = (await create("office.part.protect", { file, range: "A1:B1", name: "Locked headers" })).id;
    const write = { id: file, cell: "A1", rows: [["Updated"]] };
    await denied(writer.page, "office.sheet.write", write);
    expect((await entry(writer.id, "office.part", part))?.actions?.edit?.allowed).toBe(false);
    for (const person of [reader, writer]) await call(admin, "office.part.grant", { file, part, subject: { kind: "user", id: person.id } });
    await call(writer.page, "office.sheet.write", write);
    await denied(reader.page, "office.sheet.write", write);
    expect((await entry(reader.id, "office.part", part))?.actions?.edit?.allowed).toBe(false);
    expect((await entry(writer.id, "office.part", part))?.actions?.edit?.allowed).toBe(true);
    expect(await entry(outside.id, "office.part", part)).toBeUndefined();
    await show(reader.id, "office.part", "Locked headers", "Viewer", "47-part");

    const projectId = (await create("projects.project.create", { title: "Launch approval" })).id;
    await call(admin, "projects.project.share.grant", { projectId, subject, role: "viewer" });
    await call(writer.page, "projects.project.get", { projectId });
    await denied(writer.page, "projects.project.update", { projectId, title: "Blocked" });
    await denied(outside.page, "projects.project.get", { projectId });
    expect((await entry(writer.id, "projects.project", projectId))?.actions?.edit?.allowed).toBe(false);
    await show(writer.id, "projects.project", "Launch approval", "Viewer", "48-goal");
    await call(admin, "projects.project.share.revoke", { projectId, subject });
    await denied(writer.page, "projects.project.get", { projectId });
    expect(await entry(writer.id, "projects.project", projectId)).toBeUndefined();

    const calendar = (await create("calendar.calendar.create", { name: "Launch slots", timeZone: "UTC", organization: "none" })).id;
    const guest = { kind: "user", id: writer.id };
    const access = async (page: Page) => (await call<{ id: string; access: string }[]>(page, "calendar.calendar.list", {}))
      .find(record => record.id === calendar)?.access;
    await call(admin, "calendar.access.share", { calendar, subject: guest, level: "freeBusy" });
    expect(await access(writer.page)).toBe("freeBusy");
    expect(await access(outside.page)).toBeUndefined();
    expect(await entry(writer.id, "calendar.calendar", calendar)).toBeUndefined();
    const busyOnly = await entry(writer.id, "calendar.freebusy", calendar);
    expect(busyOnly?.readScope).toBe("availability");
    expect(Object.keys(busyOnly?.actions ?? {})).toEqual(["read"]);
    await show(writer.id, "calendar.freebusy", "Launch slots", "Free/busy only", "49-freebusy");
    await call(admin, "calendar.access.remove", { calendar, subject: guest });
    expect(await access(writer.page)).toBeUndefined();
    expect(await entry(writer.id, "calendar.freebusy", calendar)).toBeUndefined();

    // A consulted participant can contribute to the decision, but cannot change its governance.
    const decision = await create("projects.decision.create", {
      question: "Select a date", deciderIds: [reader.id], consultedIds: [writer.id],
    });
    const updated = await call<{ question: string }>(writer.page, "projects.decision.update", {
      id: decision.id, question: "Select a delivery date",
    });
    expect(updated.question).toBe("Select a delivery date");
    await denied(writer.page, "projects.decision.update", { id: decision.id, deciderIds: [writer.id] });
    await denied(outside.page, "projects.decision.get", { id: decision.id });
    expect((await entry(writer.id, "projects.decision", decision.id))?.actions?.edit?.allowed).toBe(true);
    expect(await entry(outside.id, "projects.decision", decision.id)).toBeUndefined();
    await show(writer.id, "projects.decision", updated.question, "Commenter", "50-decision");

    const form = await create("forms.form.create", {
      title: "Delivery survey",
      sections: [{ id: "s1", title: "Details", order: 0, nextAction: { kind: "submit" } }],
      questions: [{ id: "q1", sectionId: "s1", order: 0, type: "short_answer", title: "Topic", required: true }],
      publishing: { collectIdentity: "verified", limitOneResponse: false, allowEditAfterSubmit: false, anonymousInternal: false },
    });
    await call(admin, "forms.form.publish", { id: form.id, audience: { kind: "organization" } });
    const { response } = await call<{ response: { id: string } }>(writer.page, "forms.response.submit", {
      formId: form.id, answers: { q1: "Private response text" },
    });
    await call(writer.page, "forms.response.get", { id: response.id });
    await denied(outside.page, "forms.response.get", { id: response.id });
    await denied(writer.page, "forms.response.delete", { id: response.id });
    const own = await entry(writer.id, "forms.response", response.id);
    expect(own?.actions?.delete?.allowed).toBe(false);
    expect(own?.limitNames?.[response.id]).toBeUndefined();
    expect(await entry(outside.id, "forms.response", response.id)).toBeUndefined();
    await show(writer.id, "forms.response", "Delivery survey", "Viewer", "51-response");
  });
});

test("Group space sync previews changes and preserves independent Chat memberships", async ({ browser }) => {
  // This flow signs in four accounts and crosses Groups, Admin and Chat twice.
  test.setTimeout(120_000);
  await withGroupMembers(browser, ["Designer", "Partner", "Researcher"], async (admin, [designer, partner, researcher]) => {
    const capture = async (name: string) => {
      await expect.poll(() => admin.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
      if (!process.env.GOUT) return;
      await admin.mouse.move(1, 1);
      await admin.evaluate(() => document.fonts.ready);
      await admin.screenshot({ animations: "disabled", path: `${process.env.GOUT}/screens/${process.env.WORKSPACE_E2E_PACK}/${name}.png` });
    };
    const create = (id: string, input: object) => call<{ id: string }>(admin, id, input);
    const group = await create("organization.group.create", { name: "Product Design" });
    const change = (member: string, action: "add" | "remove") =>
      call(admin, "organization.group.member." + action, { id: group.id, kind: "user", member });
    await change(designer.id, "add");
    const room = await create("chat.conversation.create", { kind: "space", name: "Design Studio", people: [partner.id] });
    const members = (page: Page) => call<{ id: string; sources?: { groups: string[]; manual: boolean } }[]>(page, "chat.member.list", { conversation: room.id });
    const roster = async () => (await members(partner.page)).map(user => user.id);
    const settings = "#/groups/" + group.id + "/settings";
    const panel = admin.locator(".og-spaces");
    const button = (name: string) => panel.getByRole("button", { name, exact: true });
    await admin.setViewportSize({ width: 1440, height: 960 });
    await visit(admin, settings);
    await button("Link a space").click();
    const destination = panel.getByRole("combobox", { name: "Space", exact: true });
    await expect(destination).toHaveValue("");
    await expect(button("Preview changes")).toBeDisabled();
    await destination.selectOption(room.id);
    await capture("01-link");
    await button("Preview changes").click();
    await expect(panel.locator("dd")).toHaveText(["1", "1", "1", "0"]);
    await capture("02-impact");
    await change(researcher.id, "add");
    await button("Confirm sync").click();
    await expect(panel.getByRole("alert")).toContainText("Membership has changed");
    expect(await roster()).not.toContain(designer.id);
    await button("Preview changes").click();
    await expect(panel.locator("dd")).toHaveText(["1", "2", "1", "0"]);
    await button("Confirm sync").click();
    await expect(button("Sync settings")).toBeVisible();
    expect((await members(designer.page)).find(user => user.id === designer.id)?.sources?.manual).toBe(false);
    expect((await members(partner.page)).find(user => user.id === partner.id)?.sources?.manual).toBe(true);
    await capture("03-linked");
    await visit(admin, "#/admin/p/organization.groups/" + group.id);
    await expect(button("Sync settings")).toBeVisible();
    await capture("04-admin");
    await panel.getByRole("link", { name: "Design Studio" }).click();
    await admin.locator(".ch-conversation-head").getByRole("button", { name: "View members" }).click();
    await expect(admin.locator(".ch-side .ch-member-sources").getByText("Via Product Design").first()).toBeVisible();
    await capture("09-people");
    await admin.getByRole("button", { name: "Manage members" }).click();
    const dialog = admin.getByRole("dialog", { name: /^Members/ });
    await expect(dialog.getByText("Via Product Design").first()).toBeVisible();
    await expect(dialog.getByText("Added directly").first()).toBeVisible();
    await capture("05-sources");
    await change(researcher.id, "remove");
    await expect.poll(roster, { timeout: 15000 }).not.toContain(researcher.id);
    await visit(designer.page, "#/groups/" + group.id);
    await expect(designer.page.getByRole("heading", { name: "Product Design" })).toBeVisible();
    await expect(designer.page.locator(".og-spaces")).toHaveCount(0);
    await visit(admin, settings);
    await button("Sync settings").click();
    await panel.getByRole("combobox", { name: /Membership sync/ }).selectOption("strict");
    await button("Preview changes").click();
    await expect(panel.locator(".og-space-warning")).toContainText("Test Partner");
    await expect(button("Confirm sync")).toBeDisabled();
    await capture("06-strict");
    await admin.setViewportSize({ width: 390, height: 844 });
    await admin.evaluate(() => document.fonts.ready);
    await panel.scrollIntoViewIfNeeded();
    await expect(panel.locator(".og-space-impact")).toBeInViewport({ ratio: 1 });
    await expect(button("Confirm sync")).toBeInViewport({ ratio: 1 });
    await capture("07-mobile");
    await button("Cancel").click();
    await button("Unlink").click();
    await expect(panel.locator(".og-space-warning")).toContainText("Test Designer");
    await panel.getByRole("checkbox").check();
    await button("Unlink").click();
    await expect(panel.getByRole("status")).toContainText("Space unlinked");
    await expect(panel.getByRole("status")).toHaveCount(1);
    expect(await roster()).not.toContain(designer.id);
    expect(await roster()).toContain(partner.id);
    await admin.setViewportSize({ width: 1440, height: 960 });
    await visit(admin, "#/groups");
    await admin.getByRole("button", { name: "Create group" }).click();
    const wizard = admin.getByRole("dialog");
    await wizard.getByLabel("Name").fill("Research Lab");
    await wizard.getByRole("button", { name: "Next" }).click();
    await wizard.getByRole("button", { name: "Next" }).click();
    await expect(wizard.getByRole("combobox", { name: /Chat spaces/ })).toHaveValue("none");
    await wizard.getByRole("combobox", { name: /Chat spaces/ }).selectOption("new");
    await capture("08-create");
    await wizard.getByRole("button", { name: "Create", exact: true }).click();
    await expect(panel.getByLabel("Space name")).toHaveValue("Research Lab");
    await button("Preview changes").click();
    await button("Confirm sync").click();
    await expect(panel.getByRole("link", { name: "Research Lab" })).toBeVisible();

    const locale = async () => (await call<{ preferences: { uiLocale: { value: string; version: number; own?: string } } }>(
      admin, "localization.preferences.get", {})).preferences.uiLocale;
    const initial = await locale();
    await call(admin, "localization.preferences.update", { changes: { uiLocale: { value: "zh-CN", expectedVersion: initial.version } } });
    try {
      await visit(admin, settings);
      await button("关联聊天室").click();
      await panel.getByRole("combobox", { name: "选择聊天室" }).selectOption(room.id);
      await capture("10-zh");
      await button("预览变动").click();
      await expect(panel.locator("dd")).toHaveText(["1", "1", "1", "0"]);
      await admin.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
      await capture("11-zh-dark");
      await change(researcher.id, "add");
      await button("确认同步").click();
      await expect(panel.getByRole("alert")).toContainText("成员名单已变化");
      await panel.getByRole("combobox", { name: "成员同步方式" }).selectOption("strict");
      await button("预览变动").click();
      await expect(panel.locator(".og-space-warning")).toContainText("Test Partner");
      await expect(button("确认同步")).toBeDisabled();
      await capture("12-zh-strict");
      await panel.getByRole("checkbox").check();
      const finalSync = admin.waitForResponse(response => response.url().endsWith("/capabilities/chat.spacegroup.apply"));
      await button("确认同步").click();
      const result = await finalSync;
      expect(result.status(), await result.text()).toBe(200);
      await expect(panel.locator(".og-space-linked").getByText("仅限群组成员", { exact: true })).toBeVisible();
      expect((await members(researcher.page)).map(member => member.id)).not.toContain(partner.id);
      const response = await partner.page.request.post(api("capabilities/chat.member.list"), { data: { conversation: room.id } });
      expect(response.status()).toBe(404);
    } finally {
      const current = await locale();
      if (initial.own === undefined) await call(admin, "localization.preferences.reset", { expectedVersions: { uiLocale: current.version } });
      else await call(admin, "localization.preferences.update", { changes: { uiLocale: { value: initial.value, expectedVersion: current.version } } });
    }
  });
});
