import { expect, test } from "@playwright/test";
import { instant } from "../platform/intl/src/time";
import { SERVER, madeSheet, openProduct, startEmpty, tool } from "./support/workspace";

test.beforeEach(startEmpty);

test("Workbench opens real tasks and projects without a secretary and isolates a failed section", async ({ page, request }) => {
  const project = await tool(request, "projects_project_create", { title: "Renewal portfolio" });
  const task = await tool(request, "todos_item_create", { title: "Check renewal terms", due: "2001-01-01" });
  await openProduct(page, "Workbench");
  await expect(page.getByRole("heading", { name: "My work", level: 1 })).toBeVisible();
  const taskLink = page.getByRole("link", { name: /Check renewal terms/ });
  await expect(taskLink).toHaveAttribute("href", "#/tasks/item/" + task.id);
  const projectLink = page.getByRole("link", { name: /Renewal portfolio/ });
  await expect(projectLink).toHaveAttribute("href", "#/projects/p/" + project.id);
  await expect(page.getByRole("textbox", { name: "Ask the secretary" })).toHaveCount(0);
  const filter = page.getByRole("combobox", { name: "Filter work" });
  await filter.selectOption("approvals");
  await expect(taskLink).toHaveCount(0);
  await filter.selectOption("all");
  await expect(taskLink).toBeVisible();
  await page.getByRole("button", { name: "Mail", exact: true }).click();
  await expect(page.getByRole("button", { name: "Mail", exact: true })).toHaveAttribute("aria-pressed", "true");
  const search = page.getByRole("searchbox", { name: "Search this workbench" });
  await search.fill("portfolio");
  await expect(page.getByRole("heading", { name: "Workbench results" })).toBeVisible();
  await expect(taskLink).toHaveCount(0);
  await expect(projectLink).toBeVisible();
  await search.clear();
  await expect(taskLink).toBeVisible();
  const calendar = page.getByRole("region", { name: "Next 7 days" });
  await expect(calendar.getByText("Loading…")).toHaveCount(0);
  await expect(calendar.getByText(/Couldn’t load/)).toHaveCount(0);
  await page.route("**/capabilities/calendar.event.list", route => route.fulfill({ status: 503, json: {} }));
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(calendar.getByRole("status")).toHaveText("Couldn’t load this section. Refresh to try again.");
  await expect(taskLink).toBeVisible();
  await page.unroute("**/capabilities/calendar.event.list");
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(calendar.getByText(/Couldn’t load/)).toHaveCount(0);
  await projectLink.click();
  await expect(page.getByTestId("goal-dashboard-title")).toHaveText("Renewal portfolio");
});

test("personal activity drills into a date, a category and a project without changing upcoming work", async ({ page, request }) => {
  const project = await tool(request, "projects_project_create", { title: "Support renewal" });
  const completed = await tool(request, "todos_item_create", { title: "Reconcile service credits" });
  await tool(request, "todos_item_complete", { item: completed.id });
  await tool(request, "projects_project_bind", {
    projectId: project.id, resource: { workspace: project.workspaceId, type: "todos.item", id: completed.id },
    bindingRole: "supporting",
  });
  const now = Date.now();
  const day = 86400000;
  for (const [title, start] of [["Earlier pricing review", now - 14 * day], ["Next handoff", now + day]] as const) {
    await tool(request, "calendar_event_create", {
      title, time: { kind: "instant", start: instant(start), end: instant(start + 1800000) },
    });
  }
  await page.goto("/#/workbench");
  const feed = page.getByRole("region", { name: "Work history" });
  const stats = page.getByRole("region", { name: "Personal overview" });
  const bars = feed.getByRole("group", { name: "Activity by day" }).getByRole("button");
  const next = page.getByRole("region", { name: "Next 7 days" }).getByText("Next handoff");
  await expect(next).toBeVisible();
  await expect(page.getByRole("button", { name: "This week", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("combobox", { name: "More date ranges" }).selectOption("thirty");
  await expect(bars).toHaveCount(30);
  await stats.getByRole("button", { name: /Scheduled events/ }).click();
  await expect(bars.nth(15)).toHaveAccessibleName(/ · [1-9]/);
  await bars.nth(15).click();
  await expect(feed.getByText("Earlier pricing review")).toBeVisible();
  await expect(feed.getByText("Next handoff")).toHaveCount(0);
  await page.getByRole("button", { name: "Today", exact: true }).click();
  await expect(bars).toHaveCount(0);
  await expect(feed.getByText("Earlier pricing review")).toHaveCount(0);
  await stats.getByRole("button", { name: /Tasks completed/ }).click();
  const task = feed.getByRole("link", { name: /Reconcile service credits/ });
  await expect(task).toHaveAttribute("href", "#/tasks/item/" + completed.id);
  await page.getByRole("article").filter({ hasText: "Support renewal" }).getByRole("button").click();
  await expect(task).toBeVisible();
  await feed.getByRole("button", { name: /Clear filter/ }).click();
  await feed.getByRole("button", { name: /Support renewal/ }).click();
  await expect(task).toBeVisible();
  await expect(next).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(stats.getByRole("button", { name: /Tasks completed/ })).toBeVisible();
  expect(await feed.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
});

test("the communication summary prioritizes unread personal mail and counts beyond the first page", async ({ page }) => {
  const address = "member@example.test";
  const now = Date.now();
  const boxes = [
    { address: "team@example.test", kind: "shared", rights: { read: true } },
    { address, kind: "personal", rights: { read: true } },
  ];
  await page.route("**/capabilities/mail.mailbox.list", route => route.fulfill({ json: { mailboxes: boxes } }));
  await page.route("**/capabilities/mail.message.search", route => {
    const { mailbox, folder, position, limit } = route.request().postDataJSON();
    expect(mailbox).toBe(address);
    const messages = folder === "sent" ? [] : Array.from({ length: 65 }, (_, index) => ({
      id: "note-" + index, from: "team@example.test", to: [address], subject: "Budget update " + index,
      receivedAt: now - index, unread: index === 10, preview: "Keep this body out of the dashboard",
    }));
    return route.fulfill({ json: { mailbox, messages: messages.slice(position, position + limit), total: messages.length } });
  });
  await page.goto("/#/workbench");
  const summary = page.getByRole("region", { name: "Recent communication" });
  const first = summary.getByRole("link", { name: /Budget update/ }).first();
  await expect(first).toContainText("Budget update 10");
  await expect(first).toHaveAttribute("href", "#/mail/member%40example.test/all/note-10");
  const mail = page.getByRole("button", { name: /Mail in and out/ });
  await expect(mail).toContainText("65");
  await mail.click();
  const history = page.getByRole("region", { name: "Work history" });
  await expect(history.getByText(/65 records/)).toBeVisible();
  await expect(history.getByRole("link").first()).toContainText("Budget update 0");
  await expect(page.getByText(/Keep this body/)).toHaveCount(0);
});

test("personal activity filters real Drive files by kind and keeps the original links", async ({ page, request }) => {
  const { book } = await madeSheet(request);
  await tool(request, "office_document_create", { kind: "doc", name: "Quote notes", text: "Review" });
  await page.goto("/#/workbench");
  await page.getByRole("region", { name: "Personal overview" }).getByRole("button", { name: /File activity/ }).click();
  const feed = page.getByRole("region", { name: "Work history" });
  const sheet = feed.getByRole("button", { name: /Spreadsheet/ });
  await expect(feed.getByText("Quote notes")).toBeVisible();
  await sheet.click();
  await expect(feed.getByText("Quote notes")).toHaveCount(0);
  const file = feed.getByRole("link", { name: /Budget/ });
  expect(await file.getAttribute("href")).toContain(book.id);
  await sheet.click();
  await expect(feed.getByText("Quote notes")).toBeVisible();
});

test("Workbench history retains a completion after reopening and agrees over HTTP and MCP", async ({ request }) => {
  const from = Date.now() - 100;
  const task = await tool(request, "todos_item_create", { title: "Check the renewal" });
  await tool(request, "todos_item_complete", { item: task.id });
  await tool(request, "todos_item_reopen", { item: task.id });
  const input = { sources: ["tasks"], from, to: Date.now() + 1 };
  const response = await request.post(SERVER + "/workspace-api/capabilities/workbench.activity.list", { data: input });
  expect(response.ok()).toBe(true);
  const result = await response.json();
  expect(result.partial).toEqual([]);
  expect(result.facts).toEqual([expect.objectContaining({ action: "completed", id: task.id })]);
  expect(await tool(request, "workbench_activity_list", input)).toEqual(result);
  const invalid = await request.post(SERVER + "/workspace-api/capabilities/workbench.activity.list", { data: { ...input, actorId: "another" } });
  expect(invalid.ok()).toBe(false);
});

test("Workbench follows the organization's activity window independently of subscription replay", async ({ page, request }) => {
  const key = "workspace.events.storageDays";
  const settings = async () => {
    const response = await request.post(SERVER + "/workspace-api/capabilities/admin.setting.list", { data: { scope: "organization" } });
    expect(response.ok()).toBe(true);
    const rows = await response.json() as { key: string; own: { version: number; value?: string } }[];
    return rows.find(row => row.key === key)!.own;
  };
  const change = async (value?: string) => {
    const data = { key, value, expectedVersion: (await settings()).version };
    return request.post(SERVER + "/workspace-api/capabilities/admin.setting.change", { data });
  };
  const original = await settings();
  const input = { from: Date.now() - 45 * 86400000, to: Date.now(), sources: ["tasks"] };
  const read = () => tool(request, "workbench_activity_list", input);
  const ranges = page.getByRole("combobox", { name: "More date ranges" });
  const refresh = page.getByRole("button", { name: "Refresh", exact: true });
  try {
    await page.goto("/#/admin/workspace");
    const setting = (name: string) => page.locator(".ad-setting").filter({ has: page.getByRole("heading", { name, exact: true }) });
    const row = setting("Work activity retention");
    await expect(row.locator(".ad-value")).toHaveText("90 days");
    expect((await read()).retentionDays).toBe(90);
    await row.getByRole("button", { name: "Change", exact: true }).click();
    await row.getByRole("combobox").selectOption("30");
    await row.getByRole("button", { name: "Save", exact: true }).click();
    await expect(row.locator(".ad-value")).toHaveText("30 days");
    await expect(setting("Days events can be read back").locator(".ad-value")).toHaveText("7");
    expect(await read()).toMatchObject({ retentionDays: 30, partial: ["tasks"] });
    expect((await change("31")).ok()).toBe(false);
    await page.goto("/#/workbench");
    await expect(refresh).toBeEnabled();
    await expect(ranges.getByRole("option", { name: "Last 90 days" })).toHaveCount(0);
    await ranges.selectOption("custom");
    const from = page.getByLabel("From", { exact: true });
    await expect(from).toHaveAttribute("min", /^\d{4}-\d{2}-\d{2}$/);
    await from.fill("2001-01-01");
    const apply = page.getByRole("button", { name: "Apply", exact: true });
    await expect(apply).toBeDisabled();
    await from.fill((await from.getAttribute("min"))!);
    await apply.click();
    await expect(refresh).toBeEnabled();
    expect((await change("365")).ok()).toBe(true);
    const task = await tool(request, "todos_item_create", { title: "Verify annual results" });
    await tool(request, "todos_item_complete", { item: task.id });
    await refresh.click();
    await expect(ranges.getByRole("option", { name: "Last 365 days" })).toHaveCount(1);
    await ranges.selectOption("year");
    await expect(refresh).toBeEnabled();
    await expect(ranges).toHaveValue("year");
    const months = page.getByRole("group", { name: "Activity by month" }).getByRole("button");
    await expect(months.last()).toBeVisible();
    expect(await months.count()).toBeLessThanOrEqual(13);
    await months.last().click();
    await expect(page.getByRole("region", { name: "Work history" }).getByText("Verify annual results")).toBeVisible();
    expect((await read()).retentionDays).toBe(365);
    expect((await change("90")).ok()).toBe(true);
    await refresh.click();
    await expect(page.getByRole("button", { name: "This week", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(ranges.getByRole("option", { name: "Last 365 days" })).toHaveCount(0);
    await expect(ranges.getByRole("option", { name: "Last 90 days" })).toHaveCount(1);
  } finally {
    if ((await settings()).version !== original.version) expect((await change(original.value)).ok()).toBe(true);
  }
});

test("Workbench offers creation in the section it belongs to", async ({ page }) => {
  // The shared test workspace retains projects between scenarios. Exercise an empty membership first.
  await page.route("**/capabilities/projects.project.list", route => route.fulfill({ json: { goals: [] } }));
  await page.goto("/#/workbench");
  await expect(page.getByRole("link", { name: /Browse projects/ })).toHaveAttribute("href", "#/projects");
  await expect(page.getByRole("link", { name: /Open Drive/ })).toHaveAttribute("href", "#/files");
  await page.unroute("**/capabilities/projects.project.list");
  const pending = page.getByRole("region", { name: "Needs attention" });
  await pending.getByRole("button", { name: "Add task" }).click();
  const title = "Renewal follow-up " + Date.now();
  await pending.getByRole("textbox", { name: "Task title" }).fill(title);
  await pending.getByRole("button", { name: "Add", exact: true }).click();
  await expect(pending.getByRole("link", { name: new RegExp(title) })).toBeVisible();
  for (const [section, name, menu] of [
    ["My active projects", "New project"],
    ["Recent communication", "Start chat", "New conversation"],
    ["Next 7 days", "Schedule meeting", "Schedule an event"],
    ["My groups", "New group"],
    ["In progress", "New flow"],
  ]) {
    await expect(page.getByRole("button", { name: "Refresh", exact: true })).toBeEnabled();
    const area = page.getByRole("region", { name: section });
    if (menu) await area.getByRole("button", { name: menu, exact: true }).click();
    await (menu ? page : area).getByRole("link", { name, exact: true }).click();
    await expect(page.getByRole("dialog").first(), name).toBeVisible();
    await page.goto("/#/workbench");
  }
  await page.getByRole("region", { name: "Recent files" }).getByRole("button", { name: "New file" }).click();
  await expect(page.getByRole("button", { name: "New spreadsheet", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "New document", exact: true }).click();
  await expect(page).toHaveURL(/#\/file\//);
});
