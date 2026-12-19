import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { call, closeAccounts, prepareAccounts, visit } from "./support/accounts";
import { clearAttention } from "./support/workspace";

/*
 * To-dos in Open Calendar (L2; CAL-001 to CAL-007, CAL-020 to CAL-032), after Google Calendar's tasks and Google Tasks
 * as Calendar shows them (docs/ui/calendar.md): the Calendar and Tasks switch, the Tasks view with its measures, a
 * to-do confirmed, planned in the grid, finished there and seen done in Tasks (LAT-01 with a to-do made by hand), the
 * block dragged and stretched without its due date (LAT-03), the due date moved apart from the block (LAT-04),
 * "Remove from calendar" (LAT-05), done on one page seen on another (LAT-06), a due time as a mark (LAT-14), steps
 * (LAT-16), and with accounts, a to-do shared with @ and assigned (LAT-17) and a planned block as busy (LAT-12).
 * The week shown is November 22 to 28, 2026, in UTC: Wednesday the 25th, Thursday the 26th, Friday the 27th.
 */

test.use({ timezoneId: "UTC", locale: "en-US" });

interface Todo { id: string; title: string; state: string; version: number; due?: { date: string; time?: string }; planned?: { start: string; end: string; afterDue: boolean }; parent?: string; steps: { total: number; done: number } }
const capability = async <T,>(request: APIRequestContext, id: string, input: object): Promise<T> => {
  const response = await request.post(`/workspace-api/capabilities/${id}`, { data: input });
  expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
  return response.json() as Promise<T>;
};
/** Deletes every to-do the person has, so that a case starts with none. */
async function clear(request: APIRequestContext) {
  const { items } = await capability<{ items: Todo[] }>(request, "todos.item.list", { timeZone: "UTC" });
  for (const item of items.filter((todo) => !todo.parent)) await capability(request, "todos.item.delete", { item: item.id });
}
const dialog = (page: Page, name: string) => page.getByRole("dialog", { name, exact: true });
const snackbar = (page: Page, text: string) => page.getByRole("status").filter({ hasText: text });
const block = (page: Page, title: string) => page.getByRole("button", { name: new RegExp(`^${title}, (completed, )?planned `) });
const dueMark = (page: Page, title: string) => page.getByRole("button", { name: new RegExp(`^Due: ${title}, `) });
const WEEK = "/#/calendar/week/2026-11-26";

test.beforeEach(async ({ request }) => { await clear(request); });

// Keep the draft scenarios away from overdue reminders in the shared browser workspace.
const draftWeek = "/#/calendar/week/2037-11-26";

test("quick creation plans a timed task without adding a deadline at its start", async ({ page }) => {
  await page.goto(draftWeek);
  await page.locator('.cal-column[data-day="2037-11-26"]').click({ position: { x: 20, y: 10 * 48 } });
  await dialog(page, "New event").getByRole("tab", { name: "Task" }).click();
  const task = dialog(page, "New task");
  await task.getByLabel("Add title").fill("Check figures");
  await task.getByRole("button", { name: "Save" }).click();
  await expect(block(page, "Check figures")).toBeVisible();
  await expect(dueMark(page, "Check figures")).toHaveCount(0);

  await page.locator(".cal-allday-cell").last().click();
  await dialog(page, "New event").getByRole("tab", { name: "Task" }).click();
  await task.getByLabel("Add title").fill("File report");
  await task.getByRole("button", { name: "Save" }).click();
  await expect(dueMark(page, "File report")).toBeVisible();
  await expect(block(page, "File report")).toHaveCount(0);
});

test("a deadline at the planned start stays beside the task and moves independently", async ({ page, request }) => {
  const start = "2037-11-26T10:30";
  await capability(request, "todos.item.create", { title: "Send report", due: start, dueTimeZone: "UTC",
    planned: { start, end: "2037-11-26T11:30", timeZone: "UTC" } });
  await page.goto(draftWeek);
  const mark = dueMark(page, "Send report");
  const planned = page.locator(".cal-task-block", { hasText: "Send report" });
  await expect(mark).toBeVisible();
  await expect(planned).toBeVisible();
  const label = (await mark.boundingBox())!;
  const card = (await planned.boundingBox())!;
  expect(label.x + label.width <= card.x || card.x + card.width <= label.x).toBe(true);
  await mark.press("ArrowRight");
  await expect(page.locator('[data-day="2037-11-27"]').getByRole("button", { name: /^Due: Send report/ })).toBeVisible();
  await expect(planned).toHaveCSS("top", `${10.5 * 48}px`);
  expect((await planned.boundingBox())!.width).toBeGreaterThan(card.width);
});

for (const pack of ["google", "slack"]) {
  test(`${pack} an overflowing Tasks board keeps its scroll position across a calendar visit`, async ({ page, request }) => {
    for (let i = 1; i <= 14; i++) await capability(request, "todos.item.create", { title: `Scroll task ${i}` });
    await page.setViewportSize({ width: 1440, height: 480 });
    await page.goto(`/?pack=${pack}#/calendar/tasks`);
    const modes = page.getByRole("group", { name: "Calendar and Tasks" });
    const board = page.getByRole("main", { name: "Tasks" });
    await expect(board.getByRole("button", { name: /^Scroll task \d+$/ })).toHaveCount(14);
    await board.evaluate(el => { el.scrollTop = 150; });
    await expect(board).toHaveJSProperty("scrollTop", 150);
    await modes.getByRole("link", { name: "Calendar" }).click();
    await expect(page.getByRole("rowgroup", { name: "Schedule grid" })).toBeVisible();
    await modes.getByRole("link", { name: "Tasks" }).click();
    await expect(board).toHaveJSProperty("scrollTop", 150);
  });

  test(`${pack} Calendar and Tasks keep the header, schedule scroll and task filter across switches (CAL-001)`, async ({ page }) => {
    const week = WEEK.replace("/#", `/?pack=${pack}#`);
    await page.goto(week);
    const modes = page.getByRole("group", { name: "Calendar and Tasks" });
    const calendar = modes.getByRole("link", { name: "Calendar" });
    const tasks = modes.getByRole("link", { name: "Tasks" });
    const grid = page.getByRole("rowgroup", { name: "Schedule grid" });
    const filters = page.getByRole("navigation", { name: "Filters" });
    const starred = filters.getByRole("button", { name: "Starred" });
    await expect(grid).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    await grid.evaluate(el => { el.scrollTop = 125; });
    const switcher = await modes.elementHandle();
    const position = await modes.boundingBox();
    await tasks.click();
    await expect(tasks).toHaveAttribute("aria-current", "page");
    expect(await switcher.evaluate(el => el.isConnected)).toBe(true);
    await expect(tasks).toBeFocused();
    expect(await modes.boundingBox()).toEqual(position);
    const all = (await filters.getByRole("button", { name: "All tasks" }).boundingBox())!;
    expect((await starred.boundingBox())!.y - all.y - all.height).toBe(4);
    await starred.click();
    await calendar.click();
    await expect(page).toHaveURL(week);
    await expect(grid).toHaveJSProperty("scrollTop", 125);
    await tasks.click();
    await expect(starred).toHaveAttribute("aria-current", "page");
    expect(await switcher.evaluate(el => el.isConnected)).toBe(true);
    for (const width of [1024, 900, 768, 390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(modes).toBeInViewport({ ratio: 1 });
      const before = await modes.boundingBox();
      await calendar.click();
      await expect(grid).toBeVisible();
      expect(await modes.boundingBox()).toEqual(before);
      const label = page.getByRole("button", { name: /^View:/ }).getByText("Week", { exact: true });
      expect(await label.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      if (width === 1024) await page.getByRole("button", { name: "Main menu", exact: true }).click();
      const calendarPosition = await modes.boundingBox();
      await tasks.click();
      await expect(tasks).toHaveAttribute("aria-current", "page");
      expect(await modes.boundingBox()).toEqual(calendarPosition);
      await expect(starred).toHaveAttribute("aria-current", "page");
    }
  });
}

test("An active project leaves the Calendar and Tasks controls reachable on phones and laptops (CAL-001)", async ({ page, request }) => {
  const project = await capability<{ id: string }>(request, "projects.project.create", { title: "Customer support renewal and contract review" });
  try {
    await page.goto("/?pack=google#/calendar/tasks");
    const indicator = page.getByTestId("shell-goal-indicator");
    const modes = page.getByRole("group", { name: "Calendar and Tasks" });
    for (const width of [320, 1160, 1400]) {
      await page.setViewportSize({ width, height: 844 });
      for (const destination of ["Calendar", "Tasks"]) {
        await expect(indicator).toBeInViewport({ ratio: 1 });
        await expect(modes).toBeInViewport({ ratio: 1 });
        await page.getByRole("button", { name: "Main menu", exact: true }).click({ trial: true });
        await page.getByRole("button", { name: /^Account:/ }).click({ trial: true });
        const link = modes.getByRole("link", { name: destination });
        await link.click();
        await expect(link).toHaveAttribute("aria-current", "page");
      }
    }
  } finally {
    await capability(request, "projects.project.archive", { projectId: project.id });
  }
});

test("The Tasks sidebar and launcher entry follow Google Tasks' measures without a right-side panel (CAL-001, CAL-004)", async ({ page, request }) => {
  await clearAttention(request);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(WEEK);
  const modes = page.getByRole("group", { name: "Calendar and Tasks" });
  await expect(modes).toBeVisible();
  // Tasks opens as a full-page app from the launcher or switcher and has no right-side panel.
  await expect(page.locator('button[data-panel="calendar"]')).toHaveCount(0);

  await page.getByLabel("Apps").click();
  await expect(page.locator(".apps-panels")).toHaveCount(0);
  await expect(page.locator(".apps-card").getByRole("link", { name: "Tasks", exact: true })).toHaveAttribute("href", "#/tasks");
  await page.keyboard.press("Escape");

  await expect(page.getByRole("complementary", { name: "Calendars" }).getByRole("link", { name: "Tasks", exact: true })).toHaveCount(0);
  await modes.getByRole("link", { name: "Tasks" }).click();
  await expect(page).toHaveURL(/#\/calendar\/tasks$/);
  await expect(page.getByRole("heading", { level: 1, name: "Tasks" })).toBeVisible();
  const side = page.getByRole("complementary", { name: "Tasks" });
  await expect(side.getByRole("link", { name: "Back to Calendar" })).toHaveCount(0);
  const create = side.getByRole("button", { name: "Create", exact: true });
  await expect(create).toHaveCSS("width", "116px");
  await expect(create).toHaveCSS("height", "56px");
  const all = side.getByRole("button", { name: "All tasks" });
  await expect(all).toHaveAttribute("aria-current", "page");
  await expect(all).toHaveCSS("background-color", "rgb(194, 231, 255)");
  await expect(all).toHaveCSS("height", "32px");
  for (const filter of ["Starred", "To confirm", "Overdue", "Today", "Upcoming", "No date", "Assigned to me", "Shared with me", "Completed"]) {
    await expect(side.getByRole("button", { name: filter, exact: true })).toBeVisible();
  }
  // Other specs can leave project lists in this workspace. Measure the single-list layout.
  const lists = side.getByRole("region", { name: "Lists" });
  await expect(lists.getByRole("checkbox", { name: "My Tasks", exact: true })).toBeChecked();
  for (const box of await lists.getByRole("checkbox", { name: /^(?!My Tasks$)/ }).all()) {
    await box.uncheck();
  }
  const card = page.getByRole("region", { name: "My Tasks" });
  await expect(card).toHaveCSS("width", "680px");
  await expect(card).toHaveCSS("border-top-left-radius", "16px");
  // Added via Google Tasks inline composer (Title + Details + Today pill), it appears with its ring and notes preview.
  await card.getByRole("button", { name: "Add a task" }).click();
  await card.getByLabel("Title").fill("Water the plants");
  await card.getByLabel("Details").fill("Monstera and ferns");
  await card.getByRole("button", { name: "Today", exact: true }).click();
  await card.getByLabel("Title").press("Enter");
  await expect(card.getByRole("button", { name: "Water the plants", exact: true })).toBeVisible();
  await expect(card.getByText("Monstera and ferns")).toBeVisible();
  await expect(card.getByRole("button", { name: "Mark completed: Water the plants" })).toHaveCSS("width", "18px");
  await modes.getByRole("link", { name: "Calendar" }).click();
  await expect(page.getByRole("banner").getByRole("button", { name: "Today", exact: true })).toBeVisible();
});

test("a wide Tasks board starts at My Tasks and all its lists remain reachable", async ({ page, request }) => {
  const created: string[] = [];
  try {
    for (let i = 1; i <= 5; i++) {
      const list = await capability<{ id: string }>(request, "todos.list.create", { title: "Wide board " + i });
      created.push(list.id);
    }
    await page.goto("/#/calendar/tasks");
    const first = page.getByRole("region", { name: "My Tasks", exact: true });
    const add = first.getByRole("button", { name: "Add a task" });
    await expect(add).toBeInViewport({ ratio: 1 });
    const last = page.locator(".cal-board-cards.multi-column .cal-card").last();
    await last.scrollIntoViewIfNeeded();
    await expect(last).toBeInViewport();
    await expect(first).not.toBeInViewport();
    await add.click();
    await expect(first.getByRole("textbox", { name: "Title" })).toBeInViewport();
  } finally {
    for (const list of created) await capability(request, "todos.list.delete", { list });
  }
});

test("LAT-01 with a to-do made by hand: confirmed, planned on Thursday, finished in the calendar, done in Tasks, its source one click away", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const fileName = `Weekly sync minutes ${Date.now()}`;
  const minutes = await capability<{ id: string }>(request, "office.document.create", { kind: "doc", name: fileName, text: "Finish the weekly report." });
  await capability(request, "todos.item.create", { title: "Finish the weekly report", due: "2026-11-27", proposed: true, source: { type: "drive.file", id: minutes.id, anchor: { kind: "action", id: "a1" } } });
  await page.goto("/#/calendar/tasks");
  // Pending: at the top with its count, and nowhere in the calendar until confirmed (CAL-010).
  const pending = page.getByRole("region", { name: "1 task to confirm" });
  await expect(pending).toBeVisible();
  const source = pending.getByRole("link", { name: fileName });
  await expect(source).toHaveAttribute("href", `#/file/${minutes.id}?anchor=a1`);
  await expect(source.locator("svg")).toBeVisible();
  await test.info().attach("doc-source", { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
  await source.click();
  await expect(page.getByRole("textbox", { name: "File name", exact: true })).toHaveValue(fileName, { timeout: 30_000 });
  await test.info().attach("doc-return", { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
  await page.goBack();
  await pending.getByRole("button", { name: "Confirm" }).click();
  await expect(snackbar(page, "Task confirmed")).toBeVisible();

  await page.goto(WEEK);
  await expect(dueMark(page, "Finish the weekly report")).toBeVisible();
  await dueMark(page, "Finish the weekly report").click();
  const panel = dialog(page, "Task");
  await expect(panel).toHaveCSS("width", "496px");
  await expect(panel.getByRole("link", { name: "Open where it came from" })).toHaveAttribute("href", `#/file/${minutes.id}?anchor=a1`);
  await test.info().attach("doc-calendar", { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
  await panel.getByLabel("Start date of task").fill("2026-11-26");
  await panel.getByLabel("Task start time").fill("14:00");
  await panel.getByLabel("Task end time").fill("15:00");
  await panel.getByRole("button", { name: "Save", exact: true }).click();
  await expect(block(page, "Finish the weekly report")).toHaveAccessibleName("Finish the weekly report, planned 2:00 PM – 3:00 PM");
  // Friday shows the Due mark, Thursday the block: two things, one to-do.
  await expect(dueMark(page, "Finish the weekly report")).toBeVisible();

  // Finished from the block's ring, as Google Calendar's task chip is.
  await page.getByRole("button", { name: "Mark completed: Finish the weekly report" }).click();
  await expect(snackbar(page, "Task completed")).toBeVisible();
  await expect(block(page, "Finish the weekly report")).toHaveAccessibleName(/completed, planned/);
  const modes = page.getByRole("group", { name: "Calendar and Tasks" });
  await modes.getByRole("link", { name: "Tasks" }).click();
  await page.getByRole("complementary", { name: "Tasks" }).getByRole("button", { name: "Completed", exact: true }).click();
  await expect(page.getByRole("region", { name: "Completed" }).getByRole("button", { name: "Finish the weekly report", exact: true })).toBeVisible();
  await modes.getByRole("link", { name: "Calendar" }).click();
  await expect(page).toHaveURL(WEEK);
});

test("LAT-03 to LAT-05: the block is dragged and stretched, the due date moved in the panel, and the block removed, each without the other", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const made = await capability<Todo>(request, "todos.item.create", { title: "Prepare the slides", due: "2026-11-27", planned: { start: "2026-11-26T14:00", end: "2026-11-26T15:00", timeZone: "UTC" } });
  await page.goto(WEEK);
  const chip = block(page, "Prepare the slides");
  await expect(chip).toBeVisible();
  // LAT-03: dragged a day back and four hours up, to Wednesday 10:00.
  const box = (await page.locator(".cal-task-block").boundingBox())!;
  const column = (await page.locator(".cal-columns").boundingBox())!.width / 7;
  const scheduled = page.waitForResponse((response) => response.url().includes("/todos.item.schedule"));
  await page.mouse.move(box.x + box.width / 2, box.y + 10);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 - column / 2, box.y + 10 - 96, { steps: 5 });
  await page.mouse.move(box.x + box.width / 2 - column, box.y + 10 - 192, { steps: 5 });
  await page.mouse.up();
  await scheduled;
  await expect(chip).toHaveAccessibleName("Prepare the slides, planned 10:00 AM – 11:00 AM");
  // Stretched to two hours from the keyboard, a quarter of an hour at a time.
  for (let quarter = 0; quarter < 4; quarter++) {
    const stretched = page.waitForResponse((response) => response.url().includes("/todos.item.schedule"));
    await chip.focus();
    await chip.press("Shift+ArrowDown");
    await stretched;
    await expect(chip).toHaveAccessibleName(`Prepare the slides, planned 10:00 AM – ${["11:15 AM", "11:30 AM", "11:45 AM", "12:00 PM"][quarter]}`);
  }
  let now = await capability<Todo>(request, "todos.item.get", { item: made.id });
  expect([now.planned?.start, now.planned?.end, now.due]).toEqual(["2026-11-25T10:00:00", "2026-11-25T12:00:00", { date: "2026-11-27" }]);

  // LAT-04: back to Thursday; the due date moved to Wednesday in the panel; the block stays, marked as after it.
  await capability(request, "todos.item.schedule", { item: made.id, start: "2026-11-26T14:00", end: "2026-11-26T15:00", timeZone: "UTC" });
  await page.reload();
  await chip.click();
  const panel = dialog(page, "Task");
  await panel.getByLabel("Due date", { exact: true }).fill("2026-11-25");
  await panel.getByRole("button", { name: "Save", exact: true }).click();
  await expect(snackbar(page, "Task saved")).toBeVisible();
  await expect(chip).toHaveAccessibleName("Prepare the slides, planned 2:00 PM – 3:00 PM, After the due date");
  await expect(page.locator(".cal-allday-days .cal-due")).toHaveCSS("grid-column-start", "4");

  // LAT-05: "Remove from calendar" takes the block; the to-do stays with its due date.
  await chip.click();
  await dialog(page, "Task").getByRole("button", { name: "Remove from calendar" }).click();
  await expect(snackbar(page, "Removed from calendar")).toBeVisible();
  await expect(chip).toHaveCount(0);
  await expect(dueMark(page, "Prepare the slides")).toBeVisible();
  now = await capability<Todo>(request, "todos.item.get", { item: made.id });
  expect([now.planned, now.due, now.state]).toEqual([undefined, { date: "2026-11-25" }, "open"]);
});

test("LAT-06: finishing in Tasks shows done on the calendar open in another window within two seconds, and undoing it opens it there again", async ({ page, request, context }) => {
  await capability(request, "todos.item.create", { title: "Send the agenda", due: "2026-11-26", planned: { start: "2026-11-26T09:00", end: "2026-11-26T10:00", timeZone: "UTC" } });
  await page.goto(WEEK);
  await expect(block(page, "Send the agenda")).toHaveAccessibleName("Send the agenda, planned 9:00 AM – 10:00 AM");
  const other = await context.newPage();
  try {
    await other.goto("/#/calendar/tasks");
    await other.getByRole("button", { name: "Mark completed: Send the agenda" }).click();
    await expect(block(page, "Send the agenda")).toHaveAccessibleName(/^Send the agenda, completed, planned/, { timeout: 2_000 });
    await other.getByRole("complementary", { name: "Tasks" }).getByRole("button", { name: "Completed", exact: true }).click();
    await other.getByRole("button", { name: "Mark uncompleted: Send the agenda" }).click();
    await expect(block(page, "Send the agenda")).toHaveAccessibleName("Send the agenda, planned 9:00 AM – 10:00 AM", { timeout: 2_000 });
  } finally {
    await other.close();
  }
});

test("LAT-14 and LAT-16: a due time is a mark at its time that takes none; steps are counted and finishing asks about the open one", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await capability(request, "todos.item.create", { title: "Submit expenses", due: "2026-11-27T17:00", dueTimeZone: "UTC" });
  const offsite = await capability<Todo>(request, "todos.item.create", { title: "Plan the offsite" });
  for (const [index, title] of ["Pick a date", "Book rooms", "Send invitations"].entries()) {
    await capability(request, "todos.item.create", { title, parent: offsite.id, ...(index === 2 ? { due: "2026-11-25" } : {}) });
  }
  await page.goto(WEEK);
  const mark = dueMark(page, "Submit expenses");
  await expect(mark).toHaveAccessibleName("Due: Submit expenses, 5:00 PM");
  // At 17:00 on a 48px hour, as a line, not a block.
  await expect(page.locator(".cal-due-line")).toHaveCSS("top", `${17 * 48}px`);
  await expect(page.locator(".cal-task-block")).toHaveCount(0);
  // The step due on Wednesday has its own mark.
  await expect(dueMark(page, "Send invitations")).toBeVisible();

  await page.goto("/#/calendar/tasks");
  const card = page.getByRole("region", { name: "My Tasks" });
  await card.getByRole("button", { name: "Mark completed: Pick a date" }).click();
  await expect(snackbar(page, "Task completed")).toBeVisible();
  await card.getByRole("button", { name: "Mark completed: Book rooms" }).click();
  await expect(card.getByLabel("2 of 3")).toBeVisible();
  // Finishing it with a step open asks first.
  await card.getByRole("button", { name: "Plan the offsite", exact: true }).click();
  const panel = dialog(page, "Task");
  await expect(panel.getByRole("region", { name: "Steps" })).toContainText("2 of 3");
  await panel.getByRole("button", { name: "Mark completed", exact: true }).click();
  const asked = panel.getByRole("alertdialog", { name: "This task has 1 open step. Complete it too?" });
  await expect(asked).toBeVisible();
  await asked.getByRole("button", { name: "Complete all" }).click();
  await expect(snackbar(page, "Task completed")).toBeVisible();
  const done = await capability<Todo>(request, "todos.item.get", { item: offsite.id });
  expect([done.state, done.steps]).toEqual(["done", { total: 3, done: 3 }]);
});

test("a member creates, reorders, moves tasks across, hides, and deletes personal task lists", async ({ page, request }) => {
  await page.goto("/#/calendar/tasks");
  const side = page.getByRole("complementary", { name: "Tasks" });
  const listName = `Sprint Planning ${Date.now().toString(36)}`;

  // 1. Create a new personal list from the Tasks sidebar.
  await side.getByRole("button", { name: "Create new list" }).click();
  const listInput = side.getByRole("textbox", { name: "Name of the new list" });
  await listInput.fill(listName);
  await listInput.press("Enter");
  const customCard = page.getByRole("region", { name: listName });
  await expect(customCard).toBeVisible();

  // 2. Add two tasks to the new list and reorder them via keyboard (Alt+ArrowUp).
  await customCard.getByRole("button", { name: "Add a task" }).click();
  const addField = customCard.getByRole("textbox", { name: "Title" });
  await addField.fill("First milestone");
  await addField.press("Enter");
  await expect(customCard.getByRole("button", { name: "First milestone", exact: true })).toBeVisible();
  await addField.fill("Second milestone");
  await addField.press("Enter");
  await expect(customCard.getByRole("button", { name: "Second milestone", exact: true })).toBeVisible();

  await expect.poll(async () => customCard.locator(".cal-todo-open").count()).toBe(2);
  const beforeOrder = await customCard.locator(".cal-todo-open").allTextContents();
  const secondBtn = customCard.getByRole("button", { name: beforeOrder[1], exact: true });
  await secondBtn.focus();
  await page.keyboard.press("Alt+ArrowUp");
  await expect(snackbar(page, "Task moved")).toBeVisible();
  await expect.poll(async () => customCard.locator(".cal-todo-open").allTextContents()).toEqual([beforeOrder[1], beforeOrder[0]]);

  // 3. Create a task in "My Tasks" and move it into the custom list via the task panel.
  const myCard = page.getByRole("region", { name: "My Tasks" });
  await myCard.getByRole("button", { name: "Add a task" }).click();
  const myField = myCard.getByRole("textbox", { name: "Title" });
  await myField.fill("Moved to sprint");
  await myField.press("Enter");
  await myCard.getByRole("button", { name: "Moved to sprint", exact: true }).click();
  const panel = dialog(page, "Task");
  await panel.getByLabel("List").selectOption({ label: listName });
  await panel.getByRole("button", { name: "Save" }).click();
  await expect(customCard.getByRole("button", { name: "Moved to sprint", exact: true })).toBeVisible();
  await expect(myCard.getByRole("button", { name: "Moved to sprint", exact: true })).toHaveCount(0);

  // 4. Hide and show the custom list via its sidebar checkbox.
  const checkbox = side.getByRole("checkbox", { name: listName });
  await checkbox.uncheck();
  await expect(customCard).toHaveCount(0);
  await checkbox.check();
  await expect(customCard).toBeVisible();

  // 5. Rename via todos.list.update (capability check) and delete the custom list from the List options menu.
  const lists = await capability<{ id: string; title: string; version: number }[]>(request, "todos.list.list");
  const created = lists.find((entry) => entry.title === listName)!;
  expect(created).toBeTruthy();
  const renamedName = `${listName} Renamed`;
  await capability(request, "todos.list.update", { list: created.id, title: renamedName, expectedVersion: created.version });
  await page.reload();
  const renamedCard = page.getByRole("region", { name: renamedName });
  await expect(renamedCard).toBeVisible();
  // With 2 lists checked, Tasks displays a multi-column board.
  await expect(page.locator(".cal-board-cards.multi-column")).toBeVisible();
  await renamedCard.getByRole("button", { name: "List options", exact: true }).click();
  await renamedCard.getByRole("menuitem", { name: `Delete the list ${renamedName}` }).click();
  await expect(snackbar(page, "List deleted")).toBeVisible();
  await expect(renamedCard).toHaveCount(0);
});

test("on a phone Tasks keeps its filters and cards and returns to Calendar through the header", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#/calendar/tasks");
  await expect(page.getByRole("button", { name: "All tasks" })).toBeVisible();
  await expect(page.getByRole("region", { name: "My Tasks" })).toBeVisible();
  await page.getByRole("group", { name: "Calendar and Tasks" }).getByRole("link", { name: "Calendar" }).click();
  await expect(page.getByRole("button", { name: "Today", exact: true })).toBeVisible();
});

test("Google Tasks inline editor, List options sorting/renaming, and Undo completion snackbar", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await capability(request, "todos.item.create", { title: "Zebra audit", due: "2026-11-28" });
  await capability(request, "todos.item.create", { title: "Alpha spec" });

  await page.goto("/#/calendar/tasks");
  const card = page.getByRole("region", { name: "My Tasks" });

  // Sort by Title via List options menu.
  await card.getByRole("button", { name: "List options", exact: true }).click();
  await card.getByRole("menuitemradio", { name: "Title" }).click();
  await expect(card.locator(".cal-todo-open").first()).toHaveText("Alpha spec");

  // Open inline editor from task options menu, add details, and save.
  const alphaRow = card.locator(".cal-todo-row", { hasText: "Alpha spec" });
  await alphaRow.hover();
  await alphaRow.getByRole("button", { name: "Task options", exact: true }).click();
  await alphaRow.getByRole("menuitem", { name: "Edit", exact: true }).click();
  const expandedRow = card.locator(".cal-todo-row.expanded");
  await expandedRow.getByLabel("Details").fill("Drafted with API contract");
  await expandedRow.getByRole("button", { name: "Save", exact: true }).click();
  await expect(card.getByText("Drafted with API contract")).toBeVisible();

  // Complete task and click Undo in the snackbar.
  await card.getByRole("button", { name: "Mark completed: Alpha spec" }).click();
  const status = snackbar(page, "Task completed");
  await expect(status).toBeVisible();
  await status.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(card.getByRole("button", { name: "Alpha spec", exact: true })).toBeVisible();
});

test("tasks can be starred and unstarred from rows and the detail panel, viewed in Starred, and persist across reload", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const projectList = await capability<{ id: string }>(request, "todos.list.create", { title: "Launch" });
  try {
    await capability(request, "todos.item.create", { title: "Finalize pricing" });
    await capability(request, "todos.item.create", { title: "Draft release notes", list: projectList.id });
    await capability(request, "todos.item.create", { title: "Clean up backlog" });

    await page.goto("/#/calendar/tasks");
    const myTasks = page.getByRole("region", { name: "My Tasks" });
    const launchCard = page.getByRole("region", { name: "Launch" });

    // Star one task from its row button.
    const starRow = myTasks.getByRole("button", { name: "Add to Starred: Finalize pricing", exact: true });
    await expect(starRow).toHaveAttribute("aria-pressed", "false");
    await starRow.click();
    await expect(snackbar(page, "Added to Starred")).toBeVisible();
    await expect(myTasks.getByRole("button", { name: "Remove from Starred: Finalize pricing", exact: true })).toHaveAttribute("aria-pressed", "true");

    // Star a second task (in another list) from its detail panel.
    await launchCard.getByRole("button", { name: "Draft release notes", exact: true }).click();
    const panel = dialog(page, "Task");
    const panelStar = panel.getByRole("button", { name: "Add to Starred", exact: true });
    await expect(panelStar).toHaveAttribute("aria-pressed", "false");
    await panelStar.click();
    await expect(panel.getByRole("button", { name: "Remove from Starred", exact: true })).toHaveAttribute("aria-pressed", "true");
    await panel.getByRole("button", { name: "Close", exact: true }).click();

    // Switch to the Starred filter: both starred tasks across lists appear, unstarred does not.
    const side = page.getByRole("complementary", { name: "Tasks" });
    await side.getByRole("button", { name: "Starred", exact: true }).click();
    const starredCard = page.getByRole("region", { name: "Starred" });
    await expect(starredCard.getByRole("button", { name: "Finalize pricing", exact: true })).toBeVisible();
    await expect(starredCard.getByRole("button", { name: "Draft release notes", exact: true })).toBeVisible();
    await expect(starredCard.getByRole("button", { name: "Clean up backlog", exact: true })).toHaveCount(0);

    // Reload and verify starred state persists.
    await page.reload();
    await page.getByRole("complementary", { name: "Tasks" }).getByRole("button", { name: "Starred", exact: true }).click();
    const reloaded = page.getByRole("region", { name: "Starred" });
    await expect(reloaded.getByRole("button", { name: "Finalize pricing", exact: true })).toBeVisible();
    await expect(reloaded.getByRole("button", { name: "Draft release notes", exact: true })).toBeVisible();

    // Unstar from the Starred view removes it immediately.
    await reloaded.getByRole("button", { name: "Remove from Starred: Finalize pricing", exact: true }).click();
    await expect(snackbar(page, "Removed from Starred")).toBeVisible();
    await expect(reloaded.getByRole("button", { name: "Finalize pricing", exact: true })).toHaveCount(0);
    await expect(reloaded.getByRole("button", { name: "Draft release notes", exact: true })).toBeVisible();
  } finally {
    await capability(request, "todos.list.delete", { list: projectList.id });
  }
});

test.describe("with accounts", () => {
  test("LAT-17 and LAT-12: a to-do shared with @ and assigned reaches Grace without its source; its planned block is busy, never its title", async ({ browser }) => {
    const pages = await prepareAccounts(browser, "Grace Hopper");
    const [hedy, grace] = pages;
    try {
      const stamp = Date.now().toString(36);
      const [hers] = await call<{ owner: { id: string } }[]>(grace, "calendar.calendar.list");
      const minutes = await call<{ id: string }>(hedy, "drive.folder.create", { name: `Board minutes ${stamp}` });
      const title = `Draft the press release ${stamp}`;
      const made = await call<Todo>(hedy, "todos.item.create", { title, due: "2027-03-05", source: { type: "drive.file", id: minutes.id }, related: [hers.owner.id] });
      const planned = await call<Todo>(hedy, "todos.item.create", { title: `Quiet work ${stamp}`, planned: { start: "2027-03-03T12:00", end: "2027-03-03T13:00", timeZone: "UTC" } });
      try {
        // Being mentioned follows the task without putting someone else's deadline on Grace's calendar.
        await visit(grace, "#/calendar/week/2027-03-05");
        await grace.locator(".cal-view-btn").click();
        const followed = grace.getByRole("menuitemcheckbox", { name: "Tasks I follow" });
        await expect(followed).toHaveAttribute("aria-checked", "false");
        await expect(dueMark(grace, title)).toHaveCount(0);
        await followed.click();
        await expect(dueMark(grace, title)).toBeVisible();
        await followed.click();
        await expect(dueMark(grace, title)).toHaveCount(0);
        // Grace finds it under "Shared with me", without its source.
        await visit(grace, "#/calendar/tasks");
        await grace.getByRole("complementary", { name: "Tasks" }).getByRole("button", { name: "Shared with me", exact: true }).click();
        await grace.getByRole("button", { name: title, exact: true }).click();
        const panel = dialog(grace, "Task");
        await expect(panel.getByText("Where it came from cannot be opened", { exact: true })).toBeVisible();
        await expect(panel.getByRole("link", { name: "Open where it came from" })).toHaveCount(0);
        await panel.getByRole("button", { name: "Close" }).click();

        // Hedy gives it to her: it waits in her pending, and is hers once she confirms.
        await visit(hedy, "#/calendar/tasks");
        await hedy.getByRole("button", { name: title, exact: true }).click();
        const assign = dialog(hedy, "Task").getByRole("combobox", { name: "Assign to" });
        await assign.focus();
        await expect(dialog(hedy, "Task").getByRole("listbox")).toHaveCount(0);
        await assign.fill("grace@example.com");
        await dialog(hedy, "Task").getByRole("option", { name: /Grace Hopper/ }).click();
        await expect(hedy.getByText("Assigned to Grace Hopper", { exact: true })).toBeVisible();
        await visit(grace, "#/calendar/tasks");
        const pending = grace.getByRole("region", { name: /to confirm$/ });
        await expect(pending).toContainText(title);
        await pending.getByRole("button", { name: "Confirm" }).click();
        await expect(grace.getByRole("region", { name: "My Tasks" }).getByRole("button", { name: title, exact: true })).toBeVisible();

        // LAT-12: Grace looks at Hedy's free and busy: the planned block is busy, with no title.
        await visit(grace, "#/calendar/week/2027-03-03");
        await grace.getByRole("combobox", { name: "Search for people" }).fill("Hedy Lamarr");
        await grace.getByRole("combobox", { name: "Search for people" }).press("Enter");
        await expect(grace.getByLabel("Hedy Lamarr is busy")).toBeVisible();
        await expect(grace.locator("body")).not.toContainText(`Quiet work ${stamp}`);
      } finally {
        for (const [page, item] of [[grace, made.id], [hedy, planned.id]] as const) {
          await call(page, "todos.item.delete", { item });
        }
      }
    } finally {
      await closeAccounts(pages);
    }
  });
});
