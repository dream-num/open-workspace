import { expect, test, type Locator } from "@playwright/test";
import { instant } from "../platform/intl/src/time";
import { madeSheet, openProduct, SERVER, startEmpty, tool } from "./support/workspace";

test.beforeEach(startEmpty);

async function expectSingleFocusRing(field: Locator) {
  await field.focus();
  await expect(field).toBeFocused();
  const wrapper = field.locator("..");
  await expect(wrapper).toHaveCSS("outline-style", "solid");
  await expect(wrapper).toHaveCSS("outline-width", "2px");
  await expect(field).toHaveCSS("border-top-width", "0px");
  await expect(field).toHaveCSS("outline-style", "none");
  await expect(field).toHaveCSS("box-shadow", "none");
  await field.press("Tab");
  await expect(wrapper).toHaveCSS("outline-style", "none");
}

test("project search fields show a single focus ring and standalone fields keep their border", async ({ page, request }) => {
  const project = await tool(request, "projects_project_create", { title: "Launch preparation" });
  // The graph only offers search once it has more than six objects.
  for (let i = 0; i < 7; i++) {
    const task = await tool(request, "todos_item_create", { title: "Review " + i });
    await tool(request, "projects_project_bind", {
      projectId: project.id, resource: { workspace: project.workspaceId, type: "todos.item", id: task.id }, bindingRole: "supporting",
    });
  }
  await page.goto("/#/projects");
  await expectSingleFocusRing(page.locator(".prj-search input"));
  await page.getByRole("button", { name: "New project", exact: true }).click();
  const name = page.getByLabel("Project name", { exact: true });
  await name.fill("Another launch");
  await expect(name).toHaveCSS("border-top-width", "1px");
  await expect(name).not.toHaveCSS("box-shadow", "none");
  await page.keyboard.press("Escape");
  await page.goto("/#/projects/p/" + project.id + "?section=progress");
  await expectSingleFocusRing(page.locator(".pt-search input"));
  await page.goto("/#/projects/p/" + project.id + "?section=graph");
  const search = page.locator(".pg-search input");
  await search.fill("Review 4");
  await expectSingleFocusRing(search);
  await expect(search).toHaveValue("Review 4");
});

test("the project counts all readable linked tasks and keeps restricted tasks out of drilldowns", async ({ page, request }) => {
  const project = await tool(request, "projects_project_create", { title: "Milestone review" });
  const task = async (title: string, due?: string) => {
    const item = await tool(request, "todos_item_create", { title, due });
    await tool(request, "projects_project_bind", {
      projectId: project.id, resource: { workspace: project.workspaceId, type: "todos.item", id: item.id }, bindingRole: "supporting",
    });
    return item.id;
  };
  const finished = await task("Draft completed");
  await tool(request, "todos_item_complete", { item: finished });
  await task("Undated follow-up");
  await task("Old deadline", "2001-01-01");
  const hidden = await task("Restricted notes");
  // Simulate loss of the task after the initial project read. The project may no
  // longer include a schedule, and an individual retry is denied as well.
  await page.route("**/capabilities/projects.project.get", async route => {
    const response = await route.fetch();
    const payload = await response.json();
    for (const binding of payload.bindings) if (binding.resource.id === hidden) delete binding.taskSchedule;
    await route.fulfill({ response, json: payload });
  });
  await page.route("**/capabilities/todos.item.get", route => route.request().postDataJSON().item === hidden
    ? route.fulfill({ status: 403, json: {} }) : route.continue());
  await page.goto("/#/projects/p/" + project.id);
  const card = page.getByRole("region", { name: "Task status" });
  await expect(card.getByRole("status")).toBeVisible();
  await expect(card).toBeInViewport();
  await expect(card.locator(".po-bands i")).toHaveCount(3);
  await expect(page.getByText("Restricted notes")).toHaveCount(0);
  for (const [status, title] of [["Pending", "Undated follow-up"], ["Overdue", "Old deadline"], ["Done", "Draft completed"]]) {
    const button = card.getByRole("button", { name: new RegExp(status) });
    await expect(button).toContainText("1");
    await button.click();
    await expect(card.getByRole("link")).toHaveCount(1);
    await expect(card.getByRole("link")).toContainText(title);
  }
});

test("the overview reads and posts in a linked space, respects removal and never previews a personal chat", async ({ page, request }) => {
  const call = async (id: string, data: object) => {
    const result = await request.post(SERVER + "/workspace-api/capabilities/" + id, { data });
    expect(result.ok(), id).toBeTruthy();
    return result.json();
  };
  const project = await tool(request, "projects_project_create", { title: "Team review" });
  const bind = (id: string) => tool(request, "projects_project_bind", {
    projectId: project.id, resource: { workspace: project.workspaceId, type: "chat.conversation", id }, bindingRole: "chat_space",
  });
  const room = await call("chat.conversation.create", { kind: "space", name: "Team updates", people: [] });
  const message = await call("chat.message.send", { conversation: room.id, text: "Please check the agenda" });
  await bind(room.id);
  await page.goto("/#/projects/p/" + project.id);
  const chat = page.getByRole("region", { name: "Project chat" });
  await expect(chat.getByText("Please check the agenda")).toBeVisible();
  const reply = chat.getByRole("textbox", { name: "Message Team updates" });
  await reply.fill("Agenda checked");
  await expectSingleFocusRing(reply);
  await chat.getByRole("button", { name: "Send message" }).click();
  await expect(chat.getByText("Agenda checked")).toBeVisible();
  await call("chat.message.remove", { conversation: room.id, message: message.id });
  await page.reload();
  await expect(chat.getByText("Agenda checked")).toBeVisible();
  await expect(chat.getByText("Please check the agenda")).toHaveCount(0);
  // Only spaces and groups carry a room projection. A direct conversation
  // must also remain private when a legacy source needs an individual read.
  await page.route("**/capabilities/projects.project.get", async route => {
    const response = await route.fetch();
    const project = await response.json();
    for (const binding of project.bindings) delete binding.space;
    await route.fulfill({ response, json: project });
  });
  await page.route("**/capabilities/chat.conversation.get", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), kind: "direct" } });
  });
  const timeline: string[] = [];
  page.on("request", request => { if (request.url().endsWith("/chat.message.list")) timeline.push(request.url()); });
  await page.reload();
  await expect(page.getByRole("button", { name: "Link chat", exact: true })).toBeVisible();
  await expect(page.getByText("Agenda checked")).toHaveCount(0);
  expect(timeline).toEqual([]);
});

test("the overview counts a calendar event only once and keeps project actions in view on a phone", async ({ page, request }) => {
  const project = await tool(request, "projects_project_create", { title: "Partner schedule review" });
  // The overview shows only three upcoming events. Keep earlier runs off this calendar.
  const calendar = await tool(request, "calendar_calendar_create", { name: "Partner reviews", timeZone: "UTC" });
  const title = "Confirm next steps " + Date.now();
  const now = Date.now();
  const event = await tool(request, "calendar_event_create", {
    calendar: calendar.id, title, time: { kind: "instant", start: instant(now + 60000), end: instant(now + 3600000) },
  });
  expect(event.calendar).toBe(calendar.id);
  for (const [type, id] of [["calendar.event", event.id], ["calendar.calendar", event.calendar]]) {
    await tool(request, "projects_project_bind", {
      projectId: project.id, resource: { workspace: project.workspaceId, type, id }, bindingRole: "supporting",
    });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#/projects/p/" + project.id);
  await expect(page.getByRole("link", { name: new RegExp(title) })).toHaveCount(1);
  await expect(page.getByTestId("goal-archive-btn")).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("button", { name: "More", exact: true })).toBeInViewport();
  await page.getByRole("button", { name: "Progress", exact: true }).click();
  await expect(page.locator(".pt-entry").filter({ hasText: title })).toHaveCount(1);
  await page.locator(".pt-sources button").first().click();
  await expect(page.getByRole("button", { name: /Unlink/ })).toHaveCount(2);
});

test("a scheduled project reminder runs in the worker without a model or an open project", async ({ page, request }) => {
  const project = await tool(request, "projects_project_create", { title: "Renewal review" });
  const projectId = project.id;
  expect(projectId).toBeTruthy();
  const watch = await tool(request, "projects_project_watch_create", {
    projectId, kind: "date", target: { triggerAt: new Date(Date.now() + 500).toISOString() }, conditionSummary: "Check the reply",
  });
  expect(watch.status).toBe("watching");
  await expect.poll(async () => {
    const result = await tool(request, "projects_project_watch_list", { projectId, status: "triggered" });
    return result.watches?.map((row: { id: string }) => row.id);
  }, { timeout: 20000 }).toEqual([watch.id]);
  await page.goto("/#/projects/p/" + projectId);
  await expect(page.getByTestId("goal-watch-triggered")).toContainText("Check the reply");
});

test("a project keeps its chosen sheet, shows one action for the latest revision and can be reopened and found", async ({ page, request }) => {
  test.slow();
  const { book, read } = await madeSheet(request);
  expect(await read("A1")).toBe("Item");

  const title = `Annual renewal ${Date.now()}`;
  const updated = `${title} reviewed`;
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const heading = page.getByRole("heading", { level: 1 });
  const projectName = page.getByLabel("Project name", { exact: true });

  await openProduct(page, "Projects");
  await button("New project").click();
  await projectName.fill(title);
  await page.getByLabel("Description", { exact: true }).fill("Confirm the renewal budget.");
  await button("Create").click();
  await expect(heading.filter({ hasText: title })).toBeVisible();

  await button("Add file").click();
  const picker = page.getByRole("dialog", { name: "Choose a file" });
  await picker.getByRole("option", { name: /Budget/ }).click();
  await picker.getByRole("button", { name: "Next", exact: true }).click();
  await button("Add to project").click();
  const view = page.getByRole("link", { name: "View file", exact: true });
  await expect(view).toHaveCount(1);
  await expect(view).toBeVisible();
  expect(await view.getAttribute("href")).toContain(book.id);

  await button("Add reminder").click();
  await page.getByPlaceholder("What needs follow-up?").fill("Review the quote");
  await expect(button("Save reminder")).toBeDisabled();
  await page.getByLabel("Reminder time").fill("2040-10-01T09:30");
  await button("Save reminder").click();
  const reminder = page.getByTestId("goal-watch-watching").filter({ hasText: "Review the quote" });
  await expect(reminder).toContainText("Date check");

  await button("Edit project").click();
  await projectName.fill(updated);
  await button("Save").click();
  await expect(heading.filter({ hasText: updated })).toBeVisible();
  await button("Archive").click();
  await button("Reopen").click();
  await expect(button("Archive")).toBeVisible();
  await button("Back to projects").or(page.getByRole("link", { name: "Back to projects", exact: true })).click();

  const search = page.getByLabel("Search projects", { exact: true }).or(page.getByPlaceholder("Search projects", { exact: true }));
  const result = page.getByRole("link", { name: new RegExp(updated) });
  await expect(result).toBeVisible();
  await search.fill("No matching renewal");
  await expect(result).toHaveCount(0);
  await search.fill(updated);
  await result.click();
  await expect(heading.filter({ hasText: updated })).toBeVisible();
  await expect(view).toHaveCount(1);
  expect(await view.getAttribute("href")).toContain(book.id);

  const original = await view.getAttribute("href");
  await tool(request, "office_sheet_write", { id: book.id, cell: "A1", rows: [["Revised terms"]] });
  await page.reload();
  await expect(reminder).toContainText("Date check");
  const linked = page.getByRole("link", { name: "View linked version", exact: true });
  await expect(linked).toHaveAttribute("href", original!);
  await expect(page.getByRole("link", { name: "View latest", exact: true })).toBeVisible();
  await expect(view).toHaveCount(0);
  const resume = Promise.withResolvers<void>();
  await page.route("**/MaterialPreview-*.js", async route => {
    await resume.promise;
    await route.continue();
  });
  const opening = page.locator(".ow-loading-dialog").getByRole("progressbar", { name: "Loading…" });
  try {
    await button("Compare versions").click();
    await expect(opening).toBeVisible();
  } finally { resume.resolve(); }
  const comparison = page.getByRole("dialog", { name: "Compare versions" });
  await expect(comparison.getByTestId("readonly-workbook-view")).toHaveCount(2, { timeout: 30000 });
  await expect(opening).toHaveCount(0);
  await comparison.getByRole("button", { name: /^A1\b/ }).click();
  await expect(comparison.getByTestId("base-workbook-diff-fx-text")).toHaveText("Item");
  await expect(comparison.getByTestId("target-workbook-diff-fx-text")).toHaveText("Revised terms");
  await comparison.getByRole("button", { name: "Close", exact: true }).click();
  await button("Unlink").click();
  await expect(linked).toHaveCount(0);
  await button("Add file").click();
  await picker.getByRole("option", { name: /Budget/ }).click();
  await picker.getByRole("button", { name: "Next", exact: true }).click();
  const versions = page.getByRole("combobox", { name: "File version" });
  await versions.selectOption({ label: "Revision 1" }, { timeout: 10000 });
  await button("Add to project").click();
  await expect(linked).toHaveAttribute("href", original!);
  await button("Archive").click();
  await button("Delete project").click();
  await page.getByRole("dialog", { name: "Delete project" }).getByRole("button", { name: "Delete project" }).click();
  await expect(button("New project")).toBeVisible();
  expect(await read("A1")).toBe("Revised terms");
});

test("a project can reuse a previous checklist and follow tasks without mandatory approval or an agent", async ({ page }) => {
  test.slow();
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const name = page.getByLabel("Project name", { exact: true });
  const previous = "Previous renewal " + Date.now();
  await openProduct(page, "Projects");
  await button("New project").click();
  await name.fill(previous);
  await button("Create").click();
  await button("Archive").click();
  await expect(button("Reopen")).toBeVisible();
  await button("Back to projects").click();
  await button("New project").click();
  await name.fill("Renewal this year");
  await page.getByText("Use a past project as a reference").click();
  await button(previous).click();
  await expect(page.getByText("Checklist based on " + previous)).toBeVisible();
  await button("Create").click();
  const more = button("More");
  await expect(more).toBeVisible();
  const overview = await button("Overview").boundingBox();
  const overflow = await more.boundingBox();
  expect(overflow?.height).toEqual(overview?.height);
  if (page.viewportSize()!.width > 860) expect(overflow?.y).toEqual(overview?.y);
  await expect(button("Past projects")).toHaveCount(0);
  await more.click();
  await button("Past projects").click();
  await expect(page.getByText("Checklist based on " + previous)).toBeVisible();
  await button("Communication").click();
  await expect(button("Link meeting")).toBeVisible();
  await button("Stakeholders").click();
  await expect(page.getByTestId("goal-dashboard-title")).toHaveText("Renewal this year");
  await button("Progress").click();
  await expect(button("List")).toHaveAttribute("aria-pressed", "true");
  await button("Calendar").click();
  await page.locator(".pt-add button").click();
  await button("Link schedule").click();
  await expect(button("Select events")).toHaveAttribute("aria-pressed", "true");
  await button("Entire calendar").click();
  await expect(page.getByText(/current and future events/)).toBeVisible();
  await page.keyboard.press("Escape");
  await button("Next week").click();
  await button("Today").click();
  await button("Gantt").click();
  await expect(button("Gantt")).toHaveAttribute("aria-pressed", "true");
  await page.locator(".pt-add button").click();
  await button("Create task").click();
  await page.getByLabel("Task name").fill("Confirm budget");
  await page.getByRole("dialog").getByRole("button", { name: "Create task" }).click();
  await button("List").click();
  await expect(page.getByRole("link", { name: /Confirm budget/ }).first()).toBeVisible();
  await page.reload();
  await expect(page.getByRole("link", { name: /Confirm budget/ }).first()).toBeVisible();
  await button("Overview").click();
  const distribution = page.getByRole("region", { name: "Task status" });
  await expect(distribution.getByRole("button", { name: /1\s*Pending/ })).toBeVisible();
  await expect(distribution.getByRole("button", { name: /0\s*Done/ })).toBeDisabled();
  await expect(page.getByRole("link", { name: /Confirm budget/ })).toBeVisible();
  await more.click();
  await button("Related projects").click();
  await expect(button("Add dependency")).toBeVisible();
  await button("Approvals").click();
  await expect(page.getByRole("heading", { name: "Project approvals" })).toBeVisible();
  await more.click();
  await button("Automation").click();
  await expect(button("Link workflow")).toBeVisible();
  await button("Automation").click();
  await button("Retrospective").click();
  await expect(button("Draft review document")).toBeVisible();
  await button("Archive").click();
  await expect(button("Reopen")).toBeVisible();
});

test("shared drives stay separate and a project can create a team calendar, group and chat space", async ({ page }) => {
  test.slow();
  await page.goto("/#/shared-drives");
  await expect(page.getByRole("heading", { name: "Shared drives" }).first()).toBeVisible();
  await openProduct(page, "Projects");
  const title = "Renewal committee " + Date.now();
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("New project").click();
  await page.getByLabel("Project name", { exact: true }).fill(title);
  await expect(page.getByText(/A project calendar is included/)).toBeVisible();
  await page.getByRole("checkbox", { name: /Create a group with/ }).check();
  await expect(page.getByRole("checkbox", { name: /Create a Chat space/ })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: /Enable group email/ })).toBeChecked();
  await button("Create").click();
  await expect(page.getByTestId("goal-dashboard-title")).toHaveText(title, { timeout: 20000 });
  await button("Stakeholders").click();
  const stakeholder = page.locator(".prj-team .pc-chip").first();
  await expect(stakeholder.locator(".pp-avatar").first()).toBeVisible();
  await stakeholder.locator(".pc-trigger").hover();
  await expect(stakeholder.locator(".pc-popup")).toBeInViewport();
  await page.mouse.move(2, 2);
  await expect(stakeholder.locator(".pc-popup")).toBeHidden();
  await expect(page.locator('main a[href^="#/groups/"]').filter({ hasText: title })).toHaveCount(1);
  await expect(page.locator('main a[href^="#/chat/"]').filter({ hasText: title })).toHaveCount(1);
  await button("Progress").click();
  await page.locator(".pt-switch button").last().click();
  const projectCalendar = page.locator(".cal-embedded .cal-nav a");
  await expect(projectCalendar).toHaveAttribute("href", /projectCalendar=project%3A/);
  const offset = await projectCalendar.evaluate(link => {
    const text = document.createRange();
    text.selectNodeContents(link);
    const label = text.getBoundingClientRect();
    const control = link.getBoundingClientRect();
    return Math.abs(label.y + label.height / 2 - control.y - control.height / 2);
  });
  expect(offset).toBeLessThanOrEqual(1);
  const projectRoute = page.url();
  await projectCalendar.click();
  await expect(page.locator(".cal-project-filter")).toContainText(title);
  await page.goto(projectRoute);
  await expect(page.getByTestId("goal-dashboard-title")).toHaveText(title);
  await button("Archive").click();
  await expect(button("Reopen")).toBeVisible();
  await page.getByTestId("goal-share-btn").click();
  await page.getByTestId("goal-share-tab-members").click();
  await page.getByTestId("goal-share-add-btn").click();
  await expect(page.getByTestId("goal-share-grant-members")).toBeVisible();
});
