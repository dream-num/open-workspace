import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { expect, test, type Page } from "@playwright/test";
import { call, closeAccounts, make, prepareAccounts, sessionUserId, visit, workIn } from "./support/accounts";

async function capture(page: Page, name: string) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  await expect.poll(() => page.locator(".grp-main").evaluateAll(nodes =>
    nodes.every(node => node.scrollWidth <= node.clientWidth + 1))).toBe(true);
  if (!process.env.GOUT) return;
  await page.mouse.move(1, 1);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ animations: "disabled", path: `${process.env.GOUT}/screens/${process.env.WORKSPACE_E2E_PACK}/${name}.png` });
}

test("Group purposes, subscriptions, departmental mail and effective policy previews", async ({ browser }) => {
  test.setTimeout(180_000);
  const pages = await prepareAccounts(browser);
  const [page] = pages;
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const open = async (route: string) => visit(page, `#/${route}`);
  const create = (id: string, input: object) => call<{ id: string }>(page, id, input);
  try {
    await page.setViewportSize({ width: 1440, height: 920 });
    const org = await create("organization.organization.create", { name: "Northwind Studio" });
    await workIn(page, org.id);
    const userId = await sessionUserId(page);
    const support = await create("organization.group.create", {
      name: "Customer Care", email: "care@example.com", description: "Customer requests and follow-ups",
      settings: { collaborativeInbox: true, joinPolicy: "ask" },
    });
    await create("organization.group.create", { name: "Release Team", email: "release@example.com", description: "Weekly release planning" });
    const policy = await create("organization.group.save", { name: "Early access", policyOnly: true });
    await call(page, "organization.group.add", { id: policy.id, kind: "user", member: userId });
    await open("admin/p/organization.groups");
    await expect(page.getByText("Customer Care", { exact: true })).toBeVisible();
    await expect(button("Department groups")).toHaveCount(0);
    await capture(page, "01-no-departments");
    await page.getByRole("searchbox", { name: "Search groups" }).fill("no-such-list");
    await expect(page.getByText("No matching groups.")).toBeVisible();
    await button("Clear search and filters").click();
    await expect(page.getByRole("link", { name: "Customer Care" })).toBeVisible();
    await open("contacts");
    await button("Directory").click();
    await page.locator(".ct-dir-row .pc-trigger").first().focus();
    await expect(page.locator(".pc-popup .pc-card")).toBeVisible();
    await expect(page.getByLabel("Department", { exact: true })).toHaveCount(0);
    await expect(page.locator(".pc-popup .pc-card")).not.toContainText("Early access");
    await capture(page, "00-profile");

    const design = await create("organization.department.create", { name: "Design" });
    const studio = await create("organization.department.create", { name: "Studio", parentId: design.id });
    await call(page, "organization.member.departments.set", { userId, primaryDepartmentId: studio.id });
    const directory = await call<{ id: string; departmentId?: string; includeDescendants?: boolean }[]>(page, "organization.group.list");
    const dept = directory.find(g => g.departmentId === design.id && g.includeDescendants)!;
    await call(page, "organization.group.settings.update", { id: dept.id, email: "design@example.com" });
    await call(page, "admin.setting.change", { departmentId: studio.id, key: "copilot.agentDailyBudget", expectedVersion: 0, value: 200 });
    await call(page, "organization.group.topic.create", {
      groupId: support.id, subject: "Onboarding checklist", body: "Can we add a quick guide to the next welcome email?", distribute: false,
    });
    await open("groups");
    const row = page.locator("article.grp-record").filter({ hasText: "Customer Care" });
    await expect(row).toBeVisible();
    await expect(page.locator("article.grp-record")).toHaveCount(3);
    await expect(page.getByText("Early access")).toHaveCount(0);
    await row.locator("button[aria-pressed]").click();
    await expect(row.locator("button[aria-pressed]")).toHaveAttribute("aria-pressed", "true");
    await row.getByRole("combobox").selectOption("digest");
    await expect(row.getByRole("combobox")).toHaveValue("digest");
    await capture(page, "02-my-groups");
    const select = row.getByRole("checkbox");
    await select.check();
    await expect(row).toHaveAttribute("data-selected", "true");
    await expect(page.locator(".grp-columns input")).toHaveJSProperty("indeterminate", true);
    await capture(page, "60-selected");
    await select.uncheck();
    await expect(page.locator(".grp-columns input")).toHaveJSProperty("indeterminate", false);
    await page.setViewportSize({ width: 390, height: 844 });
    await capture(page, "03-mobile");
    await page.setViewportSize({ width: 320, height: 844 });
    const all = page.locator(".grp-columns").getByRole("checkbox");
    await all.check();
    await expect(page.locator("article[data-selected]")).toHaveCount(3);
    await all.uncheck();
    await expect(page.locator("article[data-selected]")).toHaveCount(0);
    await all.check();
    await expect(page.getByText("3 groups selected")).toBeVisible();
    await capture(page, "61-bulk-mobile");
    await page.getByRole("combobox", { name: "Edit subscriptions" }).selectOption("abridged");
    await expect(page.getByText("Updated subscriptions for 3 groups.")).toBeVisible();
    await expect(page.locator("article[data-selected]")).toHaveCount(0);
    await expect(row.getByRole("combobox")).toHaveValue("abridged");
    const filter = page.getByRole("combobox", { name: "Filter groups" });
    await filter.selectOption("favorite");
    await expect(page.locator("article.grp-record")).toHaveCount(1);
    await expect(row).toBeVisible();
    await filter.selectOption("my_groups");
    await expect(page.locator("article.grp-record")).toHaveCount(3);
    await page.setViewportSize({ width: 1440, height: 920 });
    await button("Create group").click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Name").fill("Field research");
    await dialog.getByLabel("Group email").fill("research@example.com");
    await capture(page, "04-create");
    await dialog.getByRole("button", { name: "Next" }).click();
    await capture(page, "05-privacy");
    await dialog.getByRole("button", { name: "Next" }).click();
    await capture(page, "06-invite");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await row.locator("a.grp-name").click();
    await expect(page.getByText("Onboarding checklist").first()).toBeVisible();
    await page.locator(".grp-topic-item").first().click();
    await expect(page.getByText("Can we add a quick guide to the next welcome email?", { exact: true })).toBeVisible();
    await capture(page, "07-conversations");
    await page.setViewportSize({ width: 320, height: 844 });
    await expect(page.locator(".grp-topics")).toBeHidden();
    await capture(page, "62-mobile-thread");
    await page.locator(".grp-reply textarea").fill("A draft for this topic");
    await button("Add note").click();
    await page.getByLabel("Resolution note").fill("Unfinished note");
    await button("Back to conversations").click();
    await expect(page.locator(".grp-topics")).toBeVisible();
    await expect(page.locator(".grp-topic-item").first()).toBeFocused();
    await page.locator(".grp-topic-item").first().press("Enter");
    await expect(button("Back to conversations")).toBeFocused();
    await expect(page.locator(".grp-reply textarea")).toHaveValue("A draft for this topic");
    await expect(page.getByLabel("Resolution note")).toHaveValue("Unfinished note");
    await button("Back to conversations").click();
    await button("Resolved").click();
    await expect(page.getByText("No conversations match your search.")).toBeVisible();
    await button("Clear search and filters").click();
    await expect(page.locator(".grp-topic-item")).toContainText("Onboarding checklist");
    await button("New conversation").click();
    await dialog.getByLabel("Subject").fill("Not ready to send");
    await capture(page, "63-mobile-compose");
    await page.keyboard.press("Escape");
    const discard = page.getByRole("dialog", { name: "Discard this conversation?" });
    await discard.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog.getByLabel("Subject")).toHaveValue("Not ready to send");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await discard.getByRole("button", { name: "Discard" }).click();
    await expect(dialog).toHaveCount(0);
    await page.setViewportSize({ width: 1440, height: 920 });
    for (const [i, name] of ["Collaborative inbox", "Moderation", "Members", "About", "My membership settings", "Settings"].entries()) {
      const tab = page.getByRole("tab", { name: new RegExp("^" + name) });
      await tab.click();
      await expect(tab).toHaveAttribute("aria-selected", "true");
      await capture(page, String(i + 8).padStart(2, "0") + "-" + name.replaceAll(" ", "-"));
    }
    const settings = page.locator(".grp-settings");
    const description = settings.getByLabel("Description");
    await expect(settings.getByRole("button", { name: "Save" })).toBeDisabled();
    await description.fill("Draft");
    await settings.getByRole("button", { name: "Cancel" }).click();
    await expect(description).toHaveValue("Customer requests and follow-ups");
    await description.fill("Customer support queue");
    await settings.getByRole("button", { name: "Save" }).click();
    await expect(settings.getByRole("status")).toContainText("Saved");
    await page.getByRole("tab", { name: "Collaborative inbox" }).click();
    await button("Star conversation").click();
    await expect(button("Star conversation")).toHaveAttribute("aria-pressed", "true");
    for (const [i, name] of ["Recent groups", "All groups", "Favorite groups", "Starred conversations"].entries()) {
      await page.getByRole("link", { name, exact: true }).click();
      await expect(page.getByRole("heading", { name: new RegExp(name) })).toBeVisible();
      await expect(page.getByText(name === "Starred conversations" ? "Onboarding checklist" : /Customer Care/).first()).toBeVisible();
      await capture(page, (14 + i) + "-" + name.replaceAll(" ", "-"));
    }
    await open("admin/p/organization.groups");
    for (const [i, name] of ["Collaboration groups", "Department groups", "Policy groups"].entries()) {
      await button(name).click();
      await expect(page.locator(".og-table").first()).toBeVisible();
      await capture(page, (18 + i) + "-" + name.replaceAll(" ", "-"));
    }
    await page.getByRole("link", { name: "Early access" }).click();
    const policies = page.getByRole("region", { name: "IT policy exceptions" });
    const setting = policies.getByRole("region", { name: "Department directory visibility", exact: true });
    await setting.getByRole("button", { name: "Change" }).click();
    await setting.getByRole("combobox", { name: "Department directory visibility" }).selectOption("selected_departments");
    await setting.getByRole("button", { name: "Preview" }).click();
    await expect(setting).toContainText("1 of 1");
    await setting.scrollIntoViewIfNeeded();
    await capture(page, "21-impact");
    await open("admin/p/organization.accessReview/person/" + encodeURIComponent(userId));
    await page.getByRole("searchbox", { name: "Search by setting or source" }).fill("copilot.agentDailyBudget");
    await page.locator("details.og-card summary").first().click();
    await expect(page.locator("details.og-card").first()).toContainText("200");
    await page.locator(".og-policy-list").scrollIntoViewIfNeeded();
    await capture(page, "22-effective");
    await open("admin/p/organization.units/" + encodeURIComponent(design.id));
    await expect(button("Assign member")).toBeVisible();
    await button("Assign member").click();
    await dialog.getByLabel("Primary department").selectOption(design.id);
    await button("Preview transfer").click();
    await expect(dialog).toContainText("policy changes");
    await capture(page, "23-transfer");
  } finally {
    await closeAccounts(pages);
  }
});

test("Cross-app group selection and department scope", async ({ browser }) => {
  test.setTimeout(150_000);
  const pages = await prepareAccounts(browser);
  const [page] = pages;
  const open = async (route: string) => visit(page, `#/${route}`);
  const dialog = page.getByRole("dialog");
  const button = (name: string) => page.getByRole("button", { name, exact: true }).first();
  const menu = (name: string) => page.getByRole("menuitem", { name, exact: true });
  page.setDefaultTimeout(12_000);
  const step = async (name: string, work: () => Promise<void>) => {
    await test.step(name, async () => {
      try { await work(); }
      catch (error) {
        if (process.env.GOUT) await page.screenshot({ path: process.env.GOUT + "/fail-" + name + ".png" }).catch(() => {});
        throw error;
      }
    });
  };
  try {
    await page.setViewportSize({ width: 1440, height: 920 });
    const org = await call<{ id: string }>(page, "organization.organization.create", { name: "Northwind Product" });
    await workIn(page, org.id);
    const dept = await call<{ id: string }>(page, "organization.department.create", { name: "Research" });
    await call(page, "organization.member.departments.set", { userId: await sessionUserId(page), primaryDepartmentId: dept.id });
    await call(page, "organization.group.save", { name: "Research private policy", policyOnly: true });
    // Group mail is delivered only on a domain served by this organization.
    const group = await call<{ id: string }>(page, "organization.group.create", { name: "Research Lab", email: "research@openworkspace.test" });
    const folder = await call<{ id: string }>(page, "drive.folder.create", { name: "Research notes" });
    await make(page, "sheet", "Review schedule");
    await step("Drive", async () => {
      await open("drive");
      await button("Actions for Research notes").click();
      await menu("Share").hover();
      await page.getByRole("menu", { name: "Share" }).getByRole("menuitem", { name: "Share", exact: true }).click();
      await dialog.getByPlaceholder("Add people and groups").fill("Research");
      const toggle = dialog.getByLabel("Include subdepartments");
      await expect(toggle).toBeChecked();
      await expect(dialog).not.toContainText("Research private policy");
      await capture(page, "24-drive");
      await toggle.uncheck();
      await expect(dialog).toContainText("direct only");
      await capture(page, "25-direct");
    });
    await step("FileApprovals", async () => {
      await open("drive");
      await button("Actions for Review schedule").click();
      await menu("Request approval").click();
      await dialog.locator(".dr-approval-picker select").first().selectOption("group");
      await dialog.getByLabel("Select group").selectOption(group.id);
      await expect(dialog).not.toContainText("Research private policy");
      await capture(page, "26-approval");
    });
    await step("Calendar", async () => {
      await open("calendar/week/2027-03-03");
      await button("Create").click();
      await menu("Event").click();
      await dialog.getByLabel("Add title").fill("Project sync");
      await dialog.getByLabel("Add guests").fill("Research");
      await expect(dialog.getByText("Research Lab", { exact: true })).toBeVisible();
      await expect(dialog).not.toContainText("Research private policy");
      await capture(page, "27-calendar");
    });
    await step("Mail", async () => {
      const secret = "groups-mail-test";
      const child = spawn(process.execPath, ["tests/support/native-mail-server.mjs"], {
        env: { ...process.env, PORT: "0", NATIVE_MAIL_SEED: "1", NATIVE_MAIL_SECRET: secret }, stdio: ["ignore", "pipe", "inherit"],
      });
      try {
        const line = await new Promise<string>(resolve => createInterface({ input: child.stdout! }).once("line", resolve));
        const address = "alice@openworkspace.test";
        const url = /(http:\/\/\S+)/.exec(line)![1];
        for (const [key, value] of [["mail.native.mode", "test"], ["mail.native.url", url], ["mail.native.secret", secret], ["mail.undoSendSeconds", "5"]]) {
          await call(page, "admin.setting.change", { key, value, expectedVersion: 0 });
        }
        await call(page, "mail.admin.binding.set", { user: await sessionUserId(page), address, bound: true });
        await open(`mail/${encodeURIComponent(address)}/inbox`);
        await button("Compose").click();
        await page.getByRole("textbox", { name: "To", exact: true }).fill("Research");
        await expect(page.getByRole("option", { name: /Research Lab/ })).toBeVisible();
        await capture(page, "28-mail");
        await page.getByRole("option", { name: /Research Lab/ }).click();
        const subject = "Lab schedule";
        const composer = page.locator(".ml-composer");
        await composer.getByPlaceholder("Subject").fill(subject);
        await composer.getByRole("textbox", { name: "Message", exact: true }).fill("Planning session");
        const queued = page.waitForResponse(response => response.url().endsWith("/mail.message.send"));
        await composer.getByRole("button", { name: "Send", exact: true }).click();
        const response = await queued;
        expect(response.ok(), await response.text()).toBe(true);
        await expect.poll(async () => {
          const topics = await call<{ subject: string }[]>(page, "organization.group.topic.list", { groupId: group.id });
          return topics.map(topic => topic.subject);
        }, { timeout: 25_000 }).toEqual([subject]);
      } finally { child.kill(); }
    });
    await step("Chat", async () => {
      await open("chat");
      await button("New chat").click();
      await button("Create a space").click();
      await dialog.getByLabel("Space name").fill("Field notes");
      await dialog.getByRole("textbox", { name: "Add people by name or email" }).fill("Research");
      await expect(dialog.getByRole("option", { name: /Research Lab/ })).toBeVisible();
      await capture(page, "29-chat");
    });
    await call(page, "drive.access.grant", { id: folder.id, subject: { kind: "group", id: group.id }, role: "viewer" });
    await open("admin/p/organization.accessReview/group/" + group.id);
    await expect(page.locator(".og-table").first()).toBeVisible();
    await capture(page, "30-group-access");
    await page.locator(".og-table button.og-link").first().click();
    await expect(page.getByRole("tab", { name: "By resource" })).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("details summary").filter({ hasText: "Research Lab" })).toBeVisible();
    await capture(page, "31-resource");
  } finally {
    await closeAccounts(pages);
  }
});

test("Administrator group creation, priority, audience scope and approval templates", async ({ browser }) => {
  test.setTimeout(90_000);
  const pages = await prepareAccounts(browser);
  const [page] = pages;
  const open = async (route: string) => visit(page, `#/${route}`);
  const dialog = page.getByRole("dialog");
  const button = (name: string) => page.getByRole("button", { name, exact: true }).first();
  page.setDefaultTimeout(12_000);
  try {
    await page.setViewportSize({ width: 1440, height: 920 });
    const org = await call<{ id: string }>(page, "organization.organization.create", { name: "Northwind Design" });
    await workIn(page, org.id);
    const dept = await call<{ id: string; groupId: string }>(page, "organization.department.create", { name: "Design" });
    await call(page, "organization.member.departments.set", { userId: await sessionUserId(page), primaryDepartmentId: dept.id });
    await call(page, "organization.group.create", { name: "Project Leads", email: "leads@example.com" });
    const pilot = await call<{ id: string }>(page, "organization.group.save", { name: "Pilot users", policyOnly: true });
    await open("admin/p/organization.groups");
    await button("Policy groups").click();
    await button("Create group").click();
    await expect(dialog.getByLabel("Only for IT policies")).toBeChecked();
    await dialog.getByLabel("Name").fill("Contractors");
    await capture(page, "32-admin-create");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await button("Create dynamic group").click();
    await expect(dialog.getByLabel("Only for IT policies")).toBeChecked();
    await expect(dialog.getByLabel("Group email")).toHaveCount(0);
    await capture(page, "33-dynamic");
    await open("admin/p/organization.groups/" + encodeURIComponent(dept.groupId));
    const address = page.getByLabel("Department mailing list");
    await address.fill("design@example.com");
    await button("Save").click();
    await expect(page.getByText("design@example.com", { exact: false }).first()).toBeVisible();
    await capture(page, "34-dept-mail");
    await open("admin/p/organization.groups/" + pilot.id);
    const row = page.getByRole("region", { name: "Department directory visibility", exact: true });
    await row.getByRole("button", { name: "Exception priority" }).click();
    const order = row.getByRole("region", { name: "Exception priority" });
    await order.getByLabel("Add group to priority list").selectOption(pilot.id);
    await order.getByRole("button", { name: "Add group to priority list" }).click();
    await order.scrollIntoViewIfNeeded();
    await capture(page, "35-priority");
    await open("admin/p/organization.audiences");
    await button("Create target audience").click();
    await dialog.getByLabel("Name").fill("Design partners");
    await dialog.getByLabel(/Project Leads/).check();
    await dialog.getByLabel(/Design/).check();
    await dialog.getByLabel("Include subdepartments").uncheck();
    await expect(dialog).not.toContainText("Pilot users");
    await capture(page, "36-audience");
    await open("approvals/templates");
    await page.locator(".ap-starter", { hasText: "Expense claim" }).getByRole("button", { name: "Customize" }).click();
    await page.getByLabel("Approver rule").first().selectOption("group");
    const field = page.getByRole("combobox", { name: "Group approvers" }).first();
    await field.fill("Project Leads");
    await page.getByRole("option", { name: /Project Leads/ }).first().click();
    await expect(page.getByText("Project Leads", { exact: true }).first()).toBeVisible();
    await capture(page, "37-template");
  } catch (error) {
    if (process.env.GOUT) await page.screenshot({ path: process.env.GOUT + "/fail-admin.png" }).catch(() => {});
    throw error;
  } finally {
    await closeAccounts(pages);
  }
});

test("Inbox keeps drafts and pending replies with their topic across tabs and long lists", async ({ browser }) => {
  const pages = await prepareAccounts(browser);
  const [page] = pages;
  const pending = Promise.withResolvers<void>();
  try {
    await page.setViewportSize({ width: 1440, height: 720 });
    const org = await call<{ id: string }>(page, "organization.organization.create", { name: "Help desk" });
    await workIn(page, org.id);
    const group = await call<{ id: string }>(page, "organization.group.create", {
      name: "Requests", email: "requests@example.com", settings: { collaborativeInbox: true },
    });
    for (let i = 1; i <= 12; i++) {
      await call(page, "organization.group.topic.create", {
        groupId: group.id, subject: "Request " + i, body: "Please review ticket " + i, distribute: false,
      });
    }
    await visit(page, "#/groups/" + encodeURIComponent(group.id));
    const topics = page.locator(".grp-topic-item");
    const reply = page.getByLabel("Reply", { exact: true });
    const note = page.getByLabel("Resolution note");
    const send = page.getByRole("button", { name: "Send reply" });
    await topics.last().click();
    await expect(page.locator(".grp-thread-title h2")).toBeFocused();
    await expect(page.locator(".grp-post-body")).toBeInViewport();
    const search = page.getByRole("searchbox", { name: "Search conversations" });
    await search.fill("Request x");
    await expect(topics).toHaveCount(0);
    await search.press("Backspace");
    await expect(reply).toBeVisible();
    await expect(search).toBeFocused();
    await search.clear();
    await page.getByRole("button", { name: "Add note" }).click();
    await note.fill("Check with support");
    await reply.fill("Following up");
    await page.getByRole("tab", { name: /^Members \(/ }).click();
    await page.getByRole("tab", { name: "Collaborative inbox" }).click();
    await expect(reply).toHaveValue("Following up");
    await expect(note).toHaveValue("Check with support");

    // Delay the real request until the reader has opened another topic and returned.
    await page.route("**/capabilities/organization.group.post.create", async route => {
      await pending.promise;
      await route.continue();
    });
    await send.click();
    await expect(send).toBeDisabled();
    const other = await topics.first().locator("strong").innerText();
    await topics.first().click();
    await expect(note).toHaveCount(0);
    await expect(reply).toHaveValue("");
    await reply.fill("Another draft");
    await topics.last().click();
    await expect(reply).toBeDisabled();
    await expect(send).toBeDisabled();
    await expect(note).toHaveValue("Check with support");
    pending.resolve();
    await expect(page.locator(".grp-post-body").filter({ hasText: "Following up" })).toHaveCount(1);
    await expect(reply).toHaveValue("");
    await topics.getByText(other, { exact: true }).click();
    await expect(reply).toHaveValue("Another draft");
  } finally {
    pending.resolve();
    await closeAccounts(pages);
  }
});

test("Group pagination clears the selection and subscription retries keep only unfinished groups", async ({ browser }) => {
  test.setTimeout(120_000);
  const pages = await prepareAccounts(browser);
  const [page] = pages;
  try {
    const org = await call<{ id: string }>(page, "organization.organization.create", { name: "Research labs" });
    await workIn(page, org.id);
    const ids: string[] = [];
    for (let i = 1; i <= 51; i++) {
      const group = await call<{ id: string }>(page, "organization.group.create", {
        name: "Lab " + i, email: "lab" + i + "@example.com",
      });
      ids.push(group.id);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await visit(page, "#/groups");
    const rows = page.locator("article.grp-record");
    const selected = page.locator("article.grp-record[data-selected]");
    const choose = (name: string) => page.getByRole("checkbox", { name, exact: true }).check();
    await expect(rows).toHaveCount(50);
    await expect(page.getByText("1–50 of 51")).toBeVisible();
    await choose("Select all subscriptions");
    await expect(selected).toHaveCount(50);
    await page.locator(".grp-pager").getByRole("button", { name: "Next" }).click();
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText("Lab 51");
    await expect(selected).toHaveCount(0);
    await capture(page, "64-last-page");
    await page.locator(".grp-pager").getByRole("button", { name: "Back" }).click();
    await choose("Lab 1");
    await choose("Lab 2");
    await choose("Lab 3");
    await rows.nth(3).getByRole("combobox").selectOption("digest");
    await expect(rows.nth(3).getByRole("combobox")).toHaveValue("digest");
    await expect(selected).toHaveCount(3);

    // The second group loses its mailing address after the page loads.
    await call(page, "organization.group.settings.update", { id: ids[1], email: null });
    const edit = page.getByRole("combobox", { name: "Edit subscriptions" });
    await edit.selectOption("digest");
    await expect(page.locator(".grp-main").getByRole("alert")).toBeVisible();
    await expect(rows.first().getByRole("combobox")).toHaveValue("digest");
    await expect(selected).toHaveCount(2);
    await expect(selected.first()).toContainText("Lab 2");
    await expect(selected.last()).toContainText("Lab 3");
    await capture(page, "65-subscription-retry");

    await call(page, "organization.group.settings.update", { id: ids[1], email: "lab2@example.com" });
    await edit.selectOption("abridged");
    await expect(page.getByText("Updated subscriptions for 2 groups.")).toBeVisible();
    await expect(selected).toHaveCount(0);
    await expect(rows.first().getByRole("combobox")).toHaveValue("digest");
    await expect(rows.nth(1).getByRole("combobox")).toHaveValue("abridged");
    await expect(rows.nth(2).getByRole("combobox")).toHaveValue("abridged");
  } finally {
    await closeAccounts(pages);
  }
});
