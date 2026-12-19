import { expect, test } from "@playwright/test";
import { instant } from "../platform/intl/src/time";
import { preferences, resetPreferences } from "./support/localization";
import { SERVER, madeSheet, openProduct, startEmpty, tool } from "./support/workspace";

test.beforeEach(startEmpty);

test("workbench and project counts and date ranges follow the format region independently of the UI language", async ({ page, request }) => {
  const { preferences: initial } = await preferences(request);
  const project = await tool(request, "projects_project_create", { title: "International customer support renewal and contract review" });
  const task = await tool(request, "todos_item_create", { title: "Check contract terms" });
  await tool(request, "todos_item_complete", { item: task.id });
  await tool(request, "projects_project_bind", {
    projectId: project.id, resource: { workspace: project.workspaceId, type: "todos.item", id: task.id }, bindingRole: "supporting",
  });
  try {
    const saved = await request.post(SERVER + "/workspace-api/capabilities/localization.preferences.update", { data: { changes: {
      uiLocale: { value: "zh-CN", expectedVersion: initial.uiLocale.version },
      formatLocale: { value: "en-US-u-nu-arab", expectedVersion: initial.formatLocale.version },
      timeZone: { value: "America/Los_Angeles", expectedVersion: initial.timeZone.version },
    } } });
    expect(saved.ok()).toBeTruthy();
    await page.goto("/#/workbench");
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    const metric = page.getByRole("region", { name: "个人工作概览" }).getByRole("button", { name: /完成任务/ });
    await expect(metric.locator("strong")).toHaveText(/^[\u0661-\u0669][\u0660-\u0669]*$/);
    await expect(page.locator(".wb-tone-tasks.wb-metric")).toContainText(/待办 [\u0660-\u0669]+ · 逾期 [\u0660-\u0669]+/);
    const ranges = page.getByRole("combobox", { name: "更多时间范围" });
    await ranges.selectOption("thirty");
    await expect(page.locator(".wb-feed-info > small")).toHaveText(/^[A-Za-z]+ [\u0660-\u0669]+, [\u0660-\u0669]{4} – .* · [\u0660-\u0669]+ 条记录$/);
    await ranges.selectOption("custom");
    await expect(page.getByLabel("开始日期", { exact: true })).toHaveValue(/^\d{4}-\d{2}-\d{2}$/);
    await page.getByRole("main").getByRole("button", { name: "应用", exact: true }).click();
    await expect(page.locator(".wb-dates > button")).toContainText(/[\u0660-\u0669]{4} – /);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.locator(".wb-main").evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    await page.goto("/#/projects/p/" + project.id);
    const distribution = page.getByRole("region", { name: "任务状态分布" });
    await expect(distribution.getByRole("button", { name: /已完成/ })).toContainText("\u0661");
    await expect(distribution).toContainText("未完成 \u0660 项");
    expect(await page.locator(".po-summary").evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    const missing = await page.evaluate(() =>
      (globalThis as unknown as { openWorkspaceMessages: { missing(locale: string): { id: string }[] } }).openWorkspaceMessages.missing("zh-CN"));
    expect(missing.filter(({ id }) => /^(workbench|projects)\./.test(id))).toEqual([]);
  } finally {
    await resetPreferences({ request });
  }
});

test("a busy agenda and project list can be explored beyond the first screen", async ({ page }) => {
  const now = Date.now();
  await page.route("**/capabilities/projects.project.list", route => route.fulfill({ json: {
    goals: Array.from({ length: 13 }, (_, i) => ({
      id: "project-" + i, title: "Workstream " + i, participants: [], bindings: [], updatedAt: instant(now - i),
    })),
  } }));
  await page.route("**/capabilities/calendar.event.list", route => {
    const { from } = route.request().postDataJSON();
    const occurrences = Array.from({ length: 13 }, (_, i) => ({
      calendar: "schedule", event: "session-" + i, title: "Session " + i, recurrenceId: "single", invited: true,
      start: instant(Date.parse(from) + (i + 1) * 3600000), end: instant(Date.parse(from) + (i + 1) * 3600000 + 60000),
      time: { kind: "instant" },
    }));
    return route.fulfill({ json: { occurrences } });
  });
  await page.route("**/capabilities/calendar.event.get", route => route.fulfill({ json: { attendees: [] } }));
  await page.goto("/#/workbench");
  for (const [name, title] of [["Next 7 days", "Session 12"], ["My active projects", "Workstream 12"]]) {
    const section = page.getByRole("region", { name });
    await section.getByRole("button", { name: "Show more" }).click();
    const last = section.getByRole("link", { name: new RegExp(title) });
    await last.scrollIntoViewIfNeeded();
    await expect(last).toBeInViewport();
    await expect(section.getByRole("button", { name: "Show more" })).toHaveCount(0);
  }
});

test("Slack keeps task dates and empty states readable on light and dark navigation palettes", async ({ page }) => {
  await page.route("**/capabilities/todos.item.list", route => route.fulfill({ json: { items: [] } }));
  await page.goto("/?pack=slack#/workbench");
  const card = page.getByRole("region", { name: "Task status" });
  await expect(card.getByRole("button", { name: "Add a task with a due date" })).toBeVisible();
  for (const theme of ["light", "dark"]) {
    for (const palette of ["emerald", "slate", "plum"]) {
      const ink = await card.evaluate((element, { theme, palette }) => {
        const root = document.documentElement;
        root.dataset.theme = theme;
        root.dataset.palette = palette;
        return getComputedStyle(element).color;
      }, { theme, palette });
      await expect(card.locator("small")).toHaveCSS("color", ink);
      await expect(card.locator("p")).toHaveCSS("color", ink);
    }
  }
});

test("a due task moves between status lists while completion history survives reopening", async ({ page, request }) => {
  const name = "Due for review " + Date.now();
  // Resetting Drive does not discard tasks left by other scenarios in this workspace.
  await page.route("**/capabilities/todos.item.list", async route => {
    const response = await route.fetch();
    const result = await response.json();
    await route.fulfill({ response, json: { ...result, items: result.items.filter((task: { title: string }) => task.title === name) } });
  });
  await page.goto("/#/workbench");
  await page.getByRole("button", { name: "Today", exact: true }).click();
  const distribution = page.getByRole("region", { name: "Task status" });
  const pending = page.getByRole("region", { name: "Needs attention" });
  await distribution.getByRole("button", { name: "Add a task with a due date" }).click();
  await pending.getByRole("textbox", { name: "Task title" }).fill(name);
  await expect(pending.getByLabel("Due date")).toHaveValue(/^\d{4}-\d{2}-\d{2}$/);
  await pending.getByRole("button", { name: "Add", exact: true }).click();
  const link = pending.getByRole("link", { name: new RegExp(name) });
  await expect(link).toBeVisible();
  const id = (await link.getAttribute("href"))!.split("/").at(-1);
  const refresh = page.getByRole("button", { name: "Refresh", exact: true });
  const done = distribution.getByRole("button", { name: /Done/ });
  const open = distribution.getByRole("button", { name: /Pending/ });
  await expect(open).toContainText("1");
  await expect(done).toBeDisabled();
  await tool(request, "todos_item_complete", { item: id });
  await refresh.click();
  await done.click();
  await expect(link).toBeVisible();
  await expect(open).toBeDisabled();
  await tool(request, "todos_item_reopen", { item: id });
  await refresh.click();
  await open.click();
  await expect(link).toBeVisible();
  await expect(done).toBeDisabled();
  await expect(page.getByRole("region", { name: "Work history" }).getByText(name)).toBeVisible();
  await page.route("**/capabilities/todos.item.list", route => route.fulfill({ status: 503, json: {} }));
  await refresh.click();
  await expect(distribution.getByRole("status")).toContainText("Couldn’t load");
  await expect(distribution.getByRole("button")).toHaveCount(0);
});

test("approval highlights use final approval time, show overflow only on confirmation and drill into the original", async ({ page, request }) => {
  const { ownerId } = await tool(request, "projects_project_create", { title: "Approval review" });
  let hasMore = false;
  await page.route("**/capabilities/approvals.request.list", async route => {
    const { view, state, completedFrom, completedBefore, limit } = route.request().postDataJSON();
    expect({ view, state, limit }).toEqual({ view: "sent", state: "approved", limit: 200 });
    const items = Array.from({ length: limit }, (_, i) => ({
      id: "request-" + i, title: "Approved budget " + i, link: "#/approvals/request-" + i,
      requester: { id: ownerId }, status: "approved", completedAt: completedBefore - 1, createdAt: completedFrom - 86400000,
    }));
    await route.fulfill({ json: { items, hasMore } });
  });
  await page.goto("/#/workbench");
  const counter = page.getByRole("button", { name: /My requests approved/ });
  await expect(counter).toHaveAccessibleName("My requests approved · 200");
  await counter.click();
  await expect(page.getByRole("link", { name: /Approved budget 199/ })).toHaveAttribute("href", "#/approvals/request-199");
  await page.keyboard.press("Escape");
  hasMore = true;
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(counter).toHaveAccessibleName("My requests approved · 200+");
});

test("Workbench opens real tasks and projects without a secretary and isolates a failed section", async ({ page, request }) => {
  const run = Date.now();
  const projectTitle = "Renewal portfolio " + run;
  const taskTitle = "Check renewal terms " + run;
  const project = await tool(request, "projects_project_create", { title: projectTitle });
  const task = await tool(request, "todos_item_create", { title: taskTitle, due: "2001-01-01" });
  await openProduct(page, "Workbench");
  await expect(page.getByRole("heading", { name: "My work", level: 1 })).toBeVisible();
  const taskLink = page.getByRole("link", { name: new RegExp(taskTitle) });
  await expect(taskLink).toHaveAttribute("href", "#/tasks/item/" + task.id);
  const projectLink = page.getByRole("link", { name: new RegExp(projectTitle) });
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
  await expect(calendar.getByRole("progressbar", { includeHidden: true })).toHaveCount(0);
  await expect(calendar.getByText(/Couldn’t load/)).toHaveCount(0);
  await page.route("**/capabilities/calendar.event.list", route => route.fulfill({ status: 503, json: {} }));
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(calendar.getByRole("status")).toHaveText("Couldn’t load this section. Refresh to try again.");
  await expect(taskLink).toBeVisible();
  await page.unroute("**/capabilities/calendar.event.list");
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(calendar.getByText(/Couldn’t load/)).toHaveCount(0);
  await projectLink.click();
  await expect(page.getByTestId("goal-dashboard-title")).toHaveText(projectTitle);
});

test("personal activity drills into a date, a category and a project without changing upcoming work", async ({ page, request }) => {
  const now = Date.now();
  const projectTitle = "Support renewal " + now;
  const taskTitle = "Reconcile service credits " + now;
  const past = "Earlier pricing review " + now;
  const future = "Next handoff " + now;
  const project = await tool(request, "projects_project_create", { title: projectTitle });
  const completed = await tool(request, "todos_item_create", { title: taskTitle });
  await tool(request, "todos_item_complete", { item: completed.id });
  await tool(request, "projects_project_bind", {
    projectId: project.id, resource: { workspace: project.workspaceId, type: "todos.item", id: completed.id },
    bindingRole: "supporting",
  });
  const day = 86400000;
  for (const [title, start] of [[past, now - 14 * day], ["Follow-up", now - 3 * day], [future, now + day]] as const) {
    await tool(request, "calendar_event_create", {
      title, time: { kind: "instant", start: instant(start), end: instant(start + 1800000) },
    });
  }
  await page.goto("/#/workbench");
  const feed = page.getByRole("region", { name: "Work history" });
  const stats = page.getByRole("region", { name: "Personal overview" });
  const panel = page.getByRole("dialog", { name: "Scheduled events" });
  const bars = panel.getByRole("group", { name: "Activity by day" }).getByRole("button");
  const next = page.getByRole("region", { name: "Next 7 days" }).getByText(future);
  await expect(next).toBeVisible();
  await expect(stats).toBeInViewport({ ratio: 1 });
  expect((await stats.boundingBox())!.y).toBeLessThan((await next.boundingBox())!.y);
  await expect(page.getByRole("button", { name: "This week", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("combobox", { name: "More date ranges" }).selectOption("thirty");
  const eventButton = stats.getByRole("button", { name: /Scheduled events/ });
  const before = (await stats.boundingBox())!.y;
  await eventButton.click();
  await expect(panel).toBeInViewport();
  await expect(bars).toHaveCount(30);
  await expect(bars.nth(15)).toHaveAccessibleName(/ · [1-9]/);
  await bars.nth(15).click();
  await expect(panel.getByRole("link", { name: new RegExp(past) })).toHaveAttribute("href", /#\/calendar\?.*event=/);
  await expect(panel.getByText(future)).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(eventButton).toBeFocused();
  expect((await stats.boundingBox())!.y).toBeCloseTo(before);
  await stats.getByRole("group", { name: "Scheduled events" }).getByRole("button").nth(15).click();
  await expect(bars.nth(15)).toHaveAttribute("aria-pressed", "true");
  await expect(panel.getByRole("link", { name: new RegExp(past) })).toBeVisible();
  await expect(panel.getByText("Follow-up", { exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await stats.getByRole("button", { name: /ahead in 7 days/ }).click();
  await expect(page.getByRole("dialog").getByText(future)).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "Today", exact: true }).click();
  await expect(feed.getByRole("group", { name: "Activity by day" })).toHaveCount(0);
  await expect(feed.getByText(past)).toHaveCount(0);
  await stats.getByRole("button", { name: /Tasks completed/ }).click();
  const details = page.getByRole("dialog", { name: "Tasks completed" });
  await expect(details.getByRole("link", { name: new RegExp(taskTitle) })).toHaveAttribute("href", "#/tasks/item/" + completed.id);
  await details.getByRole("button", { name: "Close" }).click();
  const task = feed.getByRole("link", { name: new RegExp(taskTitle) });
  await page.getByRole("article").filter({ hasText: projectTitle }).getByRole("button").click();
  await expect(task).toBeVisible();
  await feed.getByRole("button", { name: /Clear filter/ }).click();
  await feed.getByRole("button", { name: new RegExp(projectTitle) }).click();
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
  const history = page.getByRole("dialog", { name: "Mail in and out" });
  await expect(history.getByText(/65 records/)).toBeVisible();
  await expect(history.getByRole("link").first()).toContainText("Budget update 0");
  await expect(page.getByText(/Keep this body/)).toHaveCount(0);
});

test("personal activity filters real Drive files by kind and keeps the original links", async ({ page, request }) => {
  const { book } = await madeSheet(request);
  await tool(request, "office_document_create", { kind: "doc", name: "Quote notes", text: "Review" });
  await page.goto("/#/workbench");
  await page.getByRole("region", { name: "Personal overview" }).getByRole("button", { name: /File activity/ }).click();
  const feed = page.getByRole("dialog", { name: "File activity" });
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
