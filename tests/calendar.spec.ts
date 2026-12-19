import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { openAdminPage } from "./support/admin";
import { call, closeAccounts, prepareAccounts, visit } from "./support/accounts";

/*
 * Calendar (L1), as Google Calendar lays it out (docs/ui/calendar.md): the week grid and its measures, making,
 * opening, changing and deleting an event, a repeating one by its occurrences, a time the clocks skip, the month, a
 * phone, a calendar shared for free and busy only (AT-36), and a guest of one occurrence who answers for it (G7).
 * Events are kept on the server between cases, so each case starts by clearing the days it uses.
 */

type Occurrence = { event: string; title: string; recurring: boolean };
const capability = async <T,>(request: APIRequestContext, id: string, input: object): Promise<T> => {
  const response = await request.post(`/workspace-api/capabilities/${id}`, { data: input });
  expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
  return response.json() as Promise<T>;
};
/** Deletes every event the person has between two instants, so that a case finds its days empty. */
async function clear(request: APIRequestContext, from: string, to: string) {
  const { occurrences } = await capability<{ occurrences: Occurrence[] }>(request, "calendar.event.list", { from, to, timeZone: "UTC" });
  for (const event of new Set(occurrences.map((occurrence) => occurrence.event))) await capability(request, "calendar.event.delete", { event });
}
const dialog = (page: Page, name: string) => page.getByRole("dialog", { name, exact: true });
const snackbar = (page: Page, text: string) => page.getByRole("status").filter({ hasText: text });
const side = (page: Page) => page.getByRole("complementary", { name: "Calendars" });
/** Moves to the next or the previous period, and waits for its events: until they come, the grid is the one left. */
async function move(page: Page, name: string) {
  const listed = page.waitForResponse((response) => response.url().includes("/calendar.event.list"));
  await page.getByRole("button", { name }).click();
  await listed;
}

test.beforeEach(async ({ request }) => {
  await clear(request, "2026-11-08T00:00:00.000Z", "2026-12-14T00:00:00.000Z");
  await clear(request, "2026-03-01T00:00:00.000Z", "2026-03-15T00:00:00.000Z");
});

test("the week is laid out with Google Calendar's measures", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/#/calendar/week/2026-11-20");
  await expect(page.getByRole("heading", { level: 1, name: "November 2026" })).toBeVisible();
  const today = page.getByRole("button", { name: "Today", exact: true });
  await expect(today).toHaveCSS("height", "40px");
  await expect(today).toHaveCSS("border-radius", "20px");
  const create = side(page).getByRole("button", { name: "Create", exact: true });
  await expect(create).toHaveCSS("width", "136px");
  await expect(create).toHaveCSS("height", "56px");
  await expect(create).toHaveCSS("border-radius", "16px");
  await expect(page.locator(".cal-heads")).toHaveCSS("height", "84px");
  await expect(page.locator(".cal-hours span").first()).toHaveCSS("height", "48px");
  await expect(page.locator(".cal-mini")).toHaveCSS("width", "215px");
  await expect(page.locator(".cal-panel")).toHaveCSS("border-top-left-radius", "28px");
  // Seven days, from the region's first day of the week, each with its date to open.
  await expect(page.getByRole("main").getByRole("columnheader")).toHaveCount(7);
  await expect(page.getByRole("button", { name: /^Friday, November 20$/ })).toBeVisible();
  // The arrows go a week at a time, and the Material 3 view menu changes the view.
  await move(page, "Next week");
  await expect(page).toHaveURL(/#\/calendar\/week\/2026-11-27$/);
  await page.getByRole("button", { name: /^View:/ }).click();
  await page.getByRole("menuitem", { name: /^Month/ }).click();
  await expect(page).toHaveURL(/#\/calendar\/month\/2026-11-27$/);
  await expect(page.getByRole("heading", { level: 1, name: "November 2026" })).toBeVisible();
  await expect(page.locator(".cal-month-row")).toHaveCount(5);
});

test("Calendar search keeps the original view, finds occurrences across years and opens their details", async ({ page, request }) => {
  const record = await capability<{ id: string }>(request, "calendar.event.create", {
    title: "Orion review", description: "Navigation acceptance", location: "Room Orion",
    time: { kind: "allDay", start: "2028-04-17", end: "2028-04-18" }, recurrence: "FREQ=YEARLY;COUNT=2",
  });
  try {
    await page.goto("/#/calendar/month/2026-11-20");
    const modes = page.getByRole("group", { name: "Calendar and Tasks" });
    await modes.getByRole("link", { name: "Tasks", exact: true }).click();
    await expect(page).toHaveURL(/#\/calendar\/tasks$/);
    await modes.getByRole("link", { name: "Calendar", exact: true }).click();
    await expect(page).toHaveURL(/month\/2026-11-20$/);
    await page.getByRole("button", { name: "Search", exact: true }).click();
    const field = page.getByRole("searchbox", { name: "Search" });
    await expect(field).toBeFocused();
    await page.getByRole("button", { name: "Search options" }).click();
    await page.getByLabel("Where", { exact: true }).fill("orion");
    await field.fill("navigation acceptance");
    await field.press("Enter");
    const results = page.getByRole("button", { name: /Orion review/ });
    await expect(results).toHaveCount(2);
    await results.last().click();
    await expect(dialog(page, "Orion review")).toBeVisible();
    await page.keyboard.press("Escape");
    await field.fill("no-such-event-4762");
    await field.press("Enter");
    await expect(page.getByRole("status").filter({ hasText: "No results found" })).toBeVisible();
    await page.getByRole("button", { name: "Back to Calendar" }).click();
    await expect(page).toHaveURL(/month\/2026-11-20$/);
  } finally {
    await capability(request, "calendar.event.delete", { event: record.id });
  }
});

test("a second grid press dismisses quick create before another slot can open it", async ({ page }) => {
  await page.goto("/#/calendar/week/2026-11-20");
  const quick = dialog(page, "New event");
  const thursday = page.locator('.cal-column[data-day="2026-11-19"]');
  const friday = page.locator('.cal-column[data-day="2026-11-20"]');
  const slot = { position: { x: 20, y: 10 * 48 } };
  await thursday.click(slot);
  await expect(quick).toBeVisible();
  await quick.getByLabel("Add title").fill("Unsaved");
  await friday.click(slot);
  await expect(quick).toHaveCount(0);
  await expect(page.getByTestId("cal-ghost-timed")).toHaveCount(0);
  await friday.click(slot);
  await expect(quick.getByLabel("Add title")).toHaveValue("");
  await expect(quick.getByLabel("Start date")).toHaveValue("2026-11-20");
  await friday.click(slot);
  await expect(quick).toHaveCount(0);

  const allDay = page.locator(".cal-allday-cell").last();
  await allDay.click();
  await expect(page.getByTestId("cal-ghost-allday")).toBeVisible();
  await expect(quick.getByRole("tab")).toHaveCount(6);
  await allDay.click();
  await expect(quick).toHaveCount(0);
  await expect(page.getByTestId("cal-ghost-allday")).toHaveCount(0);

  await page.goto("/#/calendar/month/2026-11-20");
  const cell = page.locator('[data-month-day="2026-11-20"]');
  await cell.click();
  await expect(quick.getByRole("tab")).toHaveText(["Event", "Task", "Out of office", "Focus time"]);
  await cell.click();
  await expect(quick).toHaveCount(0);
  await expect(page.getByTestId("cal-ghost-month")).toHaveCount(0);
});

test("dragging the quick-create header moves only the form and keeps the draft in place", async ({ page }) => {
  await page.goto("/#/calendar/week/2026-11-20");
  const friday = page.locator('.cal-column[data-day="2026-11-20"]');
  const slot = { position: { x: 20, y: 10 * 48 } };
  await friday.click(slot);
  const quick = dialog(page, "New event");
  const header = quick.locator(".cal-dialog-head");
  const title = quick.getByLabel("Add title");
  await title.fill("Design review");
  await expect(header).toHaveCSS("height", "42px");
  const background = await header.evaluate(element => getComputedStyle(element).backgroundColor);
  await header.hover();
  await expect(header).toHaveCSS("cursor", "move");
  await expect(header).not.toHaveCSS("background-color", background);
  const ghost = page.getByTestId("cal-ghost-timed");
  const selected = await ghost.boundingBox();
  const initial = (await quick.boundingBox())!;
  await page.mouse.move(initial.x + 120, initial.y + 23);
  await page.mouse.down();
  await page.mouse.move(initial.x + 300, initial.y - 87, { steps: 5 });
  await expect(quick).toHaveCSS("left", `${initial.x + 180}px`);
  await expect(quick).toHaveCSS("top", `${initial.y - 110}px`);
  await page.mouse.up();
  await page.mouse.move(10, 10);
  await expect(header).toHaveCSS("background-color", background);
  await expect(title).toBeFocused();
  await quick.locator("summary").click();
  await expect(quick.getByLabel("Start time")).toHaveValue("10:00");
  await expect(title).toHaveValue("Design review");
  await expect(quick).toHaveCSS("left", `${initial.x + 180}px`);
  expect(await ghost.boundingBox()).toEqual(selected);

  await header.hover();
  await page.mouse.down();
  await page.mouse.move(0, 0);
  await page.mouse.up();
  await expect(quick).toHaveCSS("left", "0px");
  await expect(quick).toHaveCSS("top", "0px");
  await quick.getByRole("button", { name: "Close", exact: true }).click();
  await expect(quick).toHaveCount(0);
  await friday.click(slot);
  await expect(quick).toHaveCSS("left", `${initial.x}px`);
  await expect(quick).toHaveCSS("top", `${initial.y}px`);
});

test("dock, undock and More options keep one draft and save the expanded event settings", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/#/calendar/week/2026-11-20");
  await page.locator('.cal-column[data-day="2026-11-20"]').click({ position: { x: 20, y: 10 * 48 } });
  const form = dialog(page, "New event");
  const title = form.getByLabel("Add title");
  await title.fill("Project review");
  await form.getByLabel("Add location").fill("Studio");
  await form.getByRole("button", { name: "Dock to sidebar" }).click();
  await expect(form.locator(".cal-quick-popover")).toHaveCSS("width", "448px");
  await expect(form.locator(".cs-column")).toHaveCount(1);
  await form.getByRole("button", { name: "Week", exact: true }).click();
  await expect(form.locator(".cs-column")).toHaveCount(7);
  await form.getByRole("button", { name: "Day", exact: true }).click();
  await form.locator(".cs-column").click({ position: { x: 20, y: 12 * 48 } });
  await form.getByLabel("Show as").selectOption("free");
  await form.getByLabel("Visibility", { exact: true }).selectOption("private");
  const color = form.getByLabel("Select event color");
  const swatch = form.locator(".cal-event-color .cal-swatch-mini");
  await expect(swatch).toHaveCSS("width", "18px");
  await expect(swatch).toHaveCSS("height", "18px");
  await expect(swatch).toHaveCSS("border-radius", "50%");
  await color.focus();
  await expect(form.locator(".cal-event-color")).not.toHaveCSS("box-shadow", "none");
  await color.fill("#0b8043");
  await expect(swatch).toHaveCSS("background-color", "rgb(11, 128, 67)");
  await form.getByRole("button", { name: "Undock sidebar" }).click();
  await expect(title).toHaveValue("Project review");
  await expect(form.locator("summary")).toContainText("12:00");
  await expect(page.getByTestId("cal-ghost-timed")).toHaveCSS("top", "576px");
  await expect(form.locator(".cal-options-summary")).toContainText("Free · Private");
  await form.getByRole("button", { name: "More options" }).click();
  await expect(form).toHaveCSS("width", "1440px");
  await expect(form).toHaveCSS("height", "900px");
  await expect(form.getByLabel("Add location")).toHaveValue("Studio");
  await expect(form.getByLabel("Start time")).toHaveValue("12:00");
  await expect(swatch).toHaveCSS("background-color", "rgb(11, 128, 67)");
  await form.getByRole("tab", { name: "Find a time" }).click();
  await expect(form.locator(".cal-selected-time")).toBeVisible();
  await form.getByRole("tab", { name: "Event details" }).click();
  await expect(form.getByRole("button", { name: "Add a Drive attachment" })).toBeVisible();
  await expect(form.getByRole("tab", { name: "Suggested times" })).toHaveCount(0);
  await form.getByRole("tab", { name: "Guests", exact: true }).click();
  await expect(form.getByLabel("Modify event")).not.toBeChecked();
  await expect(form.getByLabel("Invite others")).toBeChecked();
  await expect(form.getByLabel("See guest list")).toBeChecked();
  await form.getByLabel("See guest list").uncheck();
  const description = form.getByRole("textbox", { name: "Add description" });
  await description.fill("Read the plan");
  await description.selectText();
  await form.getByRole("button", { name: "Bold", exact: true }).click();
  const created = page.waitForResponse(response => response.url().endsWith("/calendar.event.create"));
  await form.getByRole("button", { name: "Save", exact: true }).click();
  const response = await created;
  expect(response.ok(), await response.text()).toBe(true);
  const { id } = await response.json();
  expect(await capability(request, "calendar.event.get", { event: id })).toMatchObject({
    title: "Project review", color: "#0b8043", visibility: "private", busy: false, location: "Studio",
    guestPermissions: { modify: false, invite: true, seeList: false }, description: "Read the plan", descriptionLines: [{ runs: [{ text: "Read the plan", bold: true }] }],
  });
  await page.getByRole("button", { name: /^Project review, / }).click();
  await expect(dialog(page, "Project review").locator("b")).toHaveText("Read the plan");
});

test("the month draft docks on its selected date and closes without leaving an overlay", async ({ page }) => {
  await page.goto("/#/calendar/month/2026-11-20");
  const cell = page.locator('[data-month-day="2026-11-20"]');
  await cell.click();
  const form = dialog(page, "New event");
  await form.getByRole("button", { name: "Dock to sidebar" }).click();
  await expect(form.locator(".cs-dates")).toContainText("20");
  await expect(form.locator(".cs-dates")).toContainText("All day");
  await form.getByRole("button", { name: "More options" }).click();
  await expect(form.getByLabel("All day")).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(form).toHaveCount(0);
  await expect(page.getByTestId("cal-ghost-month")).toHaveCount(0);
  await cell.click();
  await expect(form.getByRole("tab")).toHaveCount(4);
});

test("time grids offer working location and appointment scheduling for the selected date", async ({ page }) => {
  const quick = dialog(page, "New event");
  for (const view of ["week", "fourDays", "day"]) {
    await page.goto(`/#/calendar/${view}/2026-11-18`);
    const day = view === "day" ? "2026-11-18" : "2026-11-20";
    await page.locator(`.cal-column[data-day="${day}"]`).click({ position: { x: 20, y: 10 * 48 } });
    const tabs = quick.getByRole("tab");
    await expect(tabs).toHaveText(["Event", "Task", "Out of office", "Focus time", "Working location", "Appointment schedule"]);
    expect(await tabs.evaluateAll(items => items.every(item => item.offsetTop === items[0].offsetTop))).toBe(true);
    if (view === "fourDays") {
      await quick.getByRole("tab", { name: "Appointment schedule" }).click();
      await expect(dialog(page, "Create appointment schedule")).toBeVisible();
    } else {
      await quick.getByRole("tab", { name: "Working location" }).click();
      await expect(dialog(page, "Working location").getByLabel("Date", { exact: true })).toHaveValue(day);
    }
    await expect(quick).toHaveCount(0);
    await expect(page.getByTestId("cal-ghost-timed")).toHaveCount(0);
    await page.keyboard.press("Escape");
  }
});

test("drag-to-select multi-time and multi-day spans, move/resize timed events, and switch all 6 views with shortcuts", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/#/calendar/week/2026-11-20");
  await expect(page.getByRole("heading", { level: 1, name: "November 2026" })).toBeVisible();

  // 1. Vertical drag-to-select across 2 hours (10:00–12:00) on Friday Nov 20 -> live ghost -> Quick-Create Popover.
  const col = page.locator('.cal-column[data-day="2026-11-20"]');
  const colBox = (await col.boundingBox())!;
  await page.mouse.move(colBox.x + colBox.width / 2, colBox.y + 10 * 48);
  await page.mouse.down();
  await page.mouse.move(colBox.x + colBox.width / 2, colBox.y + 12 * 48, { steps: 6 });
  await expect(page.getByTestId("cal-ghost-timed")).toBeVisible();
  await page.mouse.up();

  const quick = dialog(page, "New event");
  await expect(quick).toBeVisible();
  await expect(quick.getByLabel("Start time")).toBeHidden();
  await quick.locator("summary").focus();
  await page.keyboard.press("Enter");
  await expect(quick.getByLabel("Start time")).toBeVisible();
  await expect(quick.getByLabel("Start time")).toHaveValue("10:00");
  await expect(quick.getByLabel("End time")).toHaveValue("12:00");
  await quick.getByLabel("Add title").fill("Sprint planning");
  await quick.getByRole("button", { name: "Save", exact: true }).click();
  await expect(snackbar(page, "Event saved")).toBeVisible();
  const sprintBtn = page.getByRole("button", { name: /^Sprint planning, / });
  await expect(sprintBtn).toBeVisible();

  // 2. Drag the bottom resize handle down by 1 hour (48px) -> 10:00–13:00.
  const resizeHandle = page.locator(".cal-event", { hasText: "Sprint planning" }).locator(".cal-event-resize");
  const handleBox = (await resizeHandle.boundingBox())!;
  const updated = page.waitForResponse((res) => res.url().includes("/calendar.event.update"));
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2 + 48, { steps: 4 });
  await page.mouse.up();
  await updated;
  await expect(snackbar(page, "Event updated")).toBeVisible();

  // 3. Switch to Month view via keyboard shortcut "m" and drag across 3 days (Nov 18–20).
  await page.keyboard.press("m");
  await expect(page).toHaveURL(/#\/calendar\/month\/2026-11-20$/);
  const startCell = page.locator('[data-month-day="2026-11-18"]');
  const endCell = page.locator('[data-month-day="2026-11-20"]');
  const startBox = (await startCell.boundingBox())!;
  const endBox = (await endCell.boundingBox())!;
  await page.mouse.move(startBox.x + startBox.width / 2, startBox.y + startBox.height - 16);
  await page.mouse.down();
  await page.mouse.move(endBox.x + endBox.width / 2, endBox.y + endBox.height - 16, { steps: 6 });
  await expect(page.getByTestId("cal-ghost-month")).toBeVisible();
  await page.mouse.up();

  const multiQuick = dialog(page, "New event");
  await expect(multiQuick).toBeVisible();
  await expect(multiQuick.getByLabel("All day")).toBeChecked();
  await expect(multiQuick.getByLabel("Start date")).toHaveValue("2026-11-18");
  await expect(multiQuick.getByLabel("End date")).toHaveValue("2026-11-20");
  await multiQuick.getByLabel("Add title").fill("Offsite retreat");
  await multiQuick.getByRole("button", { name: "Save", exact: true }).click();
  await expect(snackbar(page, "Event saved")).toBeVisible();

  // 4. Verify all 6 views (Year, Schedule, 4 days, Day, Week) + Show weekends toggle.
  await page.keyboard.press("y");
  await expect(page).toHaveURL(/#\/calendar\/year\/2026-11-20$/);
  await expect(page.locator(".cal-year-month")).toHaveCount(12);

  await page.keyboard.press("a");
  await expect(page).toHaveURL(/#\/calendar\/schedule\/2026-11-20$/);
  await expect(page.locator(".cal-schedule-row", { hasText: "Sprint planning" })).toBeVisible();

  await page.keyboard.press("x");
  await expect(page).toHaveURL(/#\/calendar\/fourDays\/2026-11-20$/);
  await expect(page.getByRole("main").getByRole("columnheader")).toHaveCount(4);

  await page.keyboard.press("w");
  await expect(page).toHaveURL(/#\/calendar\/week\/2026-11-20$/);
  await expect(page.getByRole("main").getByRole("columnheader")).toHaveCount(7);
  await page.getByRole("button", { name: /^View:/ }).click();
  await page.getByRole("menuitemcheckbox", { name: "Show weekends" }).click();
  await expect(page.getByRole("main").getByRole("columnheader")).toHaveCount(5);
  await page.getByRole("menuitemcheckbox", { name: "Show weekends" }).click();
  await expect(page.getByRole("main").getByRole("columnheader")).toHaveCount(7);
});

test("an event is made from the grid, opened, changed and deleted, and the dialog follows Google Calendar's", async ({ page }) => {
  await page.goto("/#/calendar/week/2026-11-20");
  await side(page).getByRole("button", { name: "Create", exact: true }).click();
  await side(page).getByRole("menuitem", { name: "Event", exact: true }).click();
  const made = dialog(page, "New event");
  await expect(made.locator(".cal-editor-columns")).toHaveCSS("display", "grid");
  await expect(made).toHaveCSS("border-radius", "28px");
  await made.getByLabel("Add title").fill("Design review");
  await made.getByLabel("Repeat", { exact: true }).press("Space");
  await page.keyboard.press("Escape");
  await expect(made.getByLabel("Add title")).toHaveValue("Design review");
  await made.getByLabel("Start date").fill("2026-11-20");
  await made.getByLabel("Start time").fill("10:00");
  await made.getByLabel("End time").fill("11:00");
  await made.getByLabel("Add location").fill("Room 4");
  await made.getByRole("button", { name: "Save", exact: true }).click();
  await expect(snackbar(page, "Event saved")).toBeVisible();
  const chip = page.getByRole("button", { name: /^Design review, / });
  await expect(chip).toBeVisible();

  await chip.click();
  const details = dialog(page, "Design review");
  await expect(details).toHaveCSS("width", "496px");
  await expect(details.getByText("Room 4")).toBeVisible();
  await details.getByRole("button", { name: "Edit event" }).click();
  const editing = dialog(page, "Edit event");
  await editing.getByLabel("Add title").fill("Design review, round two");
  await editing.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("button", { name: /^Design review, round two, / })).toBeVisible();

  await page.getByRole("button", { name: /^Design review, round two, / }).click();
  await dialog(page, "Design review, round two").getByRole("button", { name: "Delete event" }).click();
  await expect(snackbar(page, "Event deleted")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Design review/ })).toHaveCount(0);
});

test("a repeating event is changed and deleted one occurrence at a time, as Google Calendar asks", async ({ page }) => {
  await page.goto("/#/calendar/week/2026-11-20");
  await side(page).getByRole("button", { name: "Create", exact: true }).click();
  await side(page).getByRole("menuitem", { name: "Event", exact: true }).click();
  const made = dialog(page, "New event");
  await made.getByLabel("Add title").fill("Weekly sync");
  await made.getByLabel("Start date").fill("2026-11-20");
  await made.getByLabel("Start time").fill("14:00");
  await made.getByLabel("End time").fill("14:30");
  await made.getByLabel("Repeat").selectOption("weekly");
  await made.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("button", { name: /^Weekly sync, / })).toBeVisible();
  await move(page, "Next week");
  // The occurrence of the next week is opened once it is drawn, not while the week left is still on the page.
  const next = page.getByRole("button", { name: /^Weekly sync, / });
  await expect(next).toBeVisible();
  await next.dispatchEvent("click");
  await dialog(page, "Weekly sync").getByRole("button", { name: "Delete event" }).click();
  const scope = dialog(page, "Delete recurring event");
  await scope.getByRole("radio", { name: "This event" }).check();
  await scope.getByRole("button", { name: "OK" }).click();
  await expect(snackbar(page, "Event deleted")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Weekly sync, / })).toHaveCount(0);
  // The week after keeps its occurrence, and so does the first.
  await move(page, "Next week");
  await expect(page.getByRole("button", { name: /^Weekly sync, / })).toBeVisible();
  await move(page, "Previous week");
  await move(page, "Previous week");
  await expect(page.getByRole("button", { name: /^Weekly sync, / })).toBeVisible();
});

test("a time the clocks skip is explained with its choices before the event is saved (GAT-15)", async ({ page }) => {
  await page.goto("/#/calendar/week/2026-03-08");
  await side(page).getByRole("button", { name: "Create", exact: true }).click();
  await side(page).getByRole("menuitem", { name: "Event", exact: true }).click();
  const made = dialog(page, "New event");
  await made.getByLabel("Add title").fill("Night shift handover");
  await made.getByLabel("Start date").fill("2026-03-08");
  await made.getByLabel("Start time").fill("02:30");
  await made.getByLabel("End time").fill("03:30");
  await made.getByLabel("Time zone").selectOption("America/New_York");
  await made.getByRole("button", { name: "Save", exact: true }).click();
  const choices = made.getByRole("group", { name: "What to do with a time the clocks skip or repeat" });
  await expect(choices).toContainText("does not exist in America/New_York");
  // Skipping the only start would leave no event, so the one choice is to start once the clocks have moved.
  await expect(choices.getByRole("radio")).toHaveCount(1);
  await expect(choices.getByRole("radio", { name: "Start when the clocks have moved forward" })).toBeChecked();
  await made.getByRole("button", { name: "Save", exact: true }).click();
  await expect(snackbar(page, "Event saved")).toBeVisible();
  await page.getByRole("button", { name: /^Night shift handover, / }).click();
  await expect(dialog(page, "Night shift handover").getByText("Its start falls in the hour the clocks skip")).toBeVisible();
});

test("an all-day event spans its days in the week and in the month, the same dates in any zone (GAT-14)", async ({ page, request }) => {
  await capability(request, "calendar.event.create", { title: "Offsite", time: { kind: "allDay", start: "2026-11-18", end: "2026-11-21" } });
  await page.goto("/#/calendar/week/2026-11-20");
  const bar = page.locator(".cal-allday").getByRole("button", { name: "Offsite, All day" });
  await expect(bar).toBeVisible();
  // Wednesday to Friday: three of the seven columns.
  await expect(bar).toHaveCSS("grid-column-end", "span 3");
  await page.goto("/#/calendar/month/2026-11-20");
  await expect(page.getByRole("button", { name: "Offsite, All day" })).toHaveCount(3);
});

test("on a phone the side column is a drawer over the grid", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#/calendar/day/2026-11-20");
  await expect(page.getByRole("heading", { level: 1, name: "November 20, 2026" })).toBeVisible();
  await expect(side(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Main menu" }).click();
  await expect(side(page).getByRole("button", { name: "Create", exact: true })).toBeVisible();
  await expect(page.getByRole("main").getByRole("columnheader")).toHaveCount(1);
  const settings = ["Working location", "Events from Mail", "External calendars"];
  for (const name of settings) await expect(side(page).getByRole("button", { name, exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Main menu" }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  for (const name of settings) await expect(page.getByRole("button", { name, exact: true })).toBeInViewport();
});

test.describe("with accounts", () => {
  test("a calendar shared for free and busy only shows when its owner is busy, never what with (AT-36)", async ({ browser }) => {
    const pages = await prepareAccounts(browser, "Grace Hopper");
    const [hedy, grace] = pages;
    try {
      const stamp = Date.now().toString(36);
      const [hers] = await call<{ id: string; version: number; owner: { id: string } }[]>(grace, "calendar.calendar.list");
      const [mine] = await call<{ owner: { id: string } }[]>(hedy, "calendar.calendar.list");
      const made = await call<{ id: string }>(grace, "calendar.event.create", {
        title: `Salary review ${stamp}`, description: "Numbers", time: { kind: "instant", start: "2027-03-03T12:00:00.000Z", end: "2027-03-03T13:00:00.000Z" },
      });
      const now = (await call<{ version: number }[]>(grace, "calendar.calendar.list"))[0];
      await call(grace, "calendar.calendar.update", { calendar: hers.id, expectedVersion: now.version, organization: "none" });
      await call(grace, "calendar.access.share", { calendar: hers.id, subject: { kind: "user", id: mine.owner.id }, level: "freeBusy" });
      try {
        await visit(hedy, "#/calendar/week/2027-03-03");
        await expect(side(hedy).getByRole("region", { name: "Other calendars" })).toContainText("See only free/busy (hide details)");
        await expect(hedy.getByLabel("Grace Hopper is busy")).toBeVisible();
        await expect(hedy.locator("body")).not.toContainText(`Salary review ${stamp}`);
        // Searching for her shows the same, and nothing more.
        await hedy.getByRole("combobox", { name: "Search for people" }).fill("Grace Hopper");
        await hedy.getByRole("combobox", { name: "Search for people" }).press("Enter");
        await expect(side(hedy).getByRole("list", { name: "People shown" })).toContainText("Grace Hopper");
        await expect(hedy.locator("body")).not.toContainText("Numbers");
        const search = { from: "2022-01-01T00:00:00Z", to: "2032-01-01T00:00:00Z", timeZone: "UTC", search: { words: stamp } };
        expect((await call<{ occurrences: Occurrence[] }>(hedy, "calendar.event.list", search)).occurrences).toEqual([]);
        await call(grace, "calendar.event.update", { event: made.id, expectedVersion: 1, visibility: "private" });
        await call(grace, "calendar.access.share", { calendar: hers.id, subject: { kind: "user", id: mine.owner.id }, level: "read" });
        expect((await call<{ occurrences: Occurrence[] }>(hedy, "calendar.event.list", search)).occurrences).toEqual([]);
        expect((await call<{ occurrences: Occurrence[] }>(grace, "calendar.event.list", search)).occurrences).toHaveLength(1);
      } finally {
        await call(grace, "calendar.event.delete", { event: made.id });
        await call(grace, "calendar.access.remove", { calendar: hers.id, subject: { kind: "user", id: mine.owner.id } });
      }
    } finally {
      await closeAccounts(pages);
    }
  });
});

test.describe("with accounts, one occurrence", () => {
  test("a guest invited to one occurrence of a repeating event sees that one alone and answers for it alone (G7)", async ({ browser }) => {
    const pages = await prepareAccounts(browser, "Grace Hopper");
    const [hedy, grace] = pages;
    try {
      const title = `Design review ${Date.now().toString(36)}`;
      const named = new RegExp(`^${title}, `);
      const made = await call<{ id: string }>(hedy, "calendar.event.create", {
        title, time: { kind: "zoned", start: "2027-04-01T10:00", end: "2027-04-01T11:00", timeZone: "UTC" }, recurrence: "FREQ=WEEKLY;COUNT=3",
      });
      try {
        // Hedy adds Grace to the second occurrence only, as Google Calendar does with This event.
        await visit(hedy, "#/calendar/week/2027-04-08");
        await hedy.getByRole("button", { name: named }).click();
        await dialog(hedy, title).getByRole("button", { name: "Edit event" }).click();
        const editing = dialog(hedy, "Edit event");
        await editing.getByLabel("Add guests").fill("Grace Hopper");
        await editing.getByLabel("Add guests").press("Enter");
        await expect(editing.getByRole("list", { name: "Guests" })).toContainText("Grace Hopper");
        await editing.getByRole("button", { name: "Save", exact: true }).click();
        const scope = dialog(hedy, "Edit recurring event");
        await scope.getByRole("radio", { name: "This event" }).check();
        await scope.getByRole("button", { name: "OK" }).click();
        await expect(snackbar(hedy, "Event saved")).toBeVisible();

        // Grace has that occurrence in her calendar, and answers it without being asked about the others.
        await visit(grace, "#/calendar/week/2027-04-08");
        const hers = grace.getByRole("button", { name: named });
        await expect(hers).toBeVisible();
        await hers.click();
        const details = dialog(grace, title);
        await expect(details.getByRole("list", { name: "Guests" })).toContainText("Grace Hopper");
        const going = details.getByRole("group", { name: "Going?" });
        await going.getByRole("button", { name: "Yes", exact: true }).click();
        await expect(going.getByRole("button", { name: "Yes", exact: true })).toHaveAttribute("aria-pressed", "true");
        await expect(grace.getByRole("dialog", { name: "RSVP to recurring event" })).toHaveCount(0);
        const listed = await call<{ occurrences: { event: string; recurrenceId: string; response?: string }[] }>(grace, "calendar.event.list",
          { from: "2027-03-29T00:00:00.000Z", to: "2027-04-26T00:00:00.000Z", timeZone: "UTC" });
        expect(listed.occurrences.filter((entry) => entry.event === made.id).map((entry) => [entry.recurrenceId, entry.response])).toEqual([["2027-04-08T10:00:00", "accepted"]]);
        // The week before holds nothing of it for her.
        await visit(grace, "#/calendar/week/2027-04-01");
        await expect(grace.getByRole("button", { name: "Next week" })).toBeVisible();
        await expect(grace.getByRole("button", { name: named })).toHaveCount(0);
      } finally {
        await call(hedy, "calendar.event.delete", { event: made.id });
      }
    } finally {
      await closeAccounts(pages);
    }
  });
});

test("an event planned in another time zone names its own time and zone in its details (G7)", async ({ page, request }) => {
  // Kiritimati is UTC+14: no reader of these tests is on its clock. Noon there is 22:00 UTC the day before.
  await capability(request, "calendar.event.create", {
    title: "Line Islands sync", time: { kind: "zoned", start: "2026-11-20T12:00", end: "2026-11-20T13:00", timeZone: "Pacific/Kiritimati" },
  });
  await page.goto("/#/calendar/week/2026-11-20");
  await page.getByRole("button", { name: /^Line Islands sync, / }).click();
  const details = dialog(page, "Line Islands sync");
  const own = details.getByTestId("event-own-time");
  await expect(own).toContainText("Event time zone Pacific/Kiritimati:");
  await expect(own).toContainText("Friday, November 20");
  await expect(own).toContainText("GMT+14");
});

test("an event attaches Open Meet video conferencing on save, opens the meeting, and removes it on edit without dropping other attachments", async ({ page, request }) => {
  const before = await capability<{ meetings: { id: string }[] }>(request, "meet.meeting.list", {});
  await page.goto("/#/calendar/week/2026-11-20");

  // Cancelling after toggling Open Meet must never create an orphan meeting.
  await side(page).getByRole("button", { name: "Create", exact: true }).click();
  await side(page).getByRole("menuitem", { name: "Event", exact: true }).click();
  const cancelled = dialog(page, "New event");
  await cancelled.getByRole("button", { name: "Add Open Meet video conferencing", exact: true }).click();
  await expect(cancelled.getByText("Open Meet video conferencing will be added when saved")).toBeVisible();
  await cancelled.getByRole("button", { name: "Close", exact: true }).click();
  const afterCancel = await capability<{ meetings: { id: string }[] }>(request, "meet.meeting.list", {});
  expect(afterCancel.meetings.length).toBe(before.meetings.length);

  // Create an event with Open Meet video conferencing attached on save.
  await side(page).getByRole("button", { name: "Create", exact: true }).click();
  await side(page).getByRole("menuitem", { name: "Event", exact: true }).click();
  const made = dialog(page, "New event");
  await made.getByLabel("Add title").fill("Product sync");
  await made.getByLabel("Start date").fill("2026-11-20");
  await made.getByLabel("Start time").fill("11:00");
  await made.getByLabel("End time").fill("12:00");
  await made.getByRole("button", { name: "Add Open Meet video conferencing", exact: true }).click();
  await expect(made.getByText("Open Meet video conferencing will be added when saved")).toBeVisible();
  await made.getByRole("button", { name: "Save", exact: true }).click();
  await expect(snackbar(page, "Event saved")).toBeVisible();

  // Open event details, verify the Open Meet link, and follow it to Open Meet.
  const chip = page.getByRole("button", { name: /^Product sync, / });
  await expect(chip).toBeVisible();
  await chip.click();
  const details = dialog(page, "Product sync");
  const openMeeting = details.getByRole("link", { name: "Open meeting", exact: true });
  await expect(openMeeting).toBeVisible();
  const href = (await openMeeting.getAttribute("href"))!;
  expect(href).toMatch(/^#\/meet\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/);
  await openMeeting.click();
  await expect(page).toHaveURL(new RegExp(`${href.replace("/", "\\/")}$`));
  // The Calendar dialog has the same title while the Meet lobby is still loading.
  await expect(page.getByRole("heading", { level: 1, name: "Product sync", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Join now", exact: true })).toBeVisible();

  // Attach a Drive file to verify removing Open Meet preserves non-meeting attachments.
  const { occurrences } = await capability<{ occurrences: Occurrence[] }>(request, "calendar.event.list", { from: "2026-11-19T00:00:00.000Z", to: "2026-11-22T00:00:00.000Z", timeZone: "UTC" });
  const eventId = occurrences.find((entry) => entry.title === "Product sync")!.event;
  const loaded = await capability<{ version: number; attachments: { type: string; id: string }[] }>(request, "calendar.event.get", { event: eventId });
  const doc = await capability<{ id: string }>(request, "drive.folder.create", { name: `Sync notes ${Date.now()}` });
  await capability(request, "calendar.event.update", { event: eventId, expectedVersion: loaded.version, attachments: [...loaded.attachments, { type: "drive.file", id: doc.id }] });

  // Edit the event to remove Open Meet conferencing; the Drive attachment stays.
  await page.goto("/#/calendar/week/2026-11-20");
  await page.getByRole("button", { name: /^Product sync, / }).click();
  const withBoth = dialog(page, "Product sync");
  await expect(withBoth.getByRole("link", { name: "Open meeting", exact: true })).toBeVisible();
  await expect(withBoth.getByRole("list", { name: "Attachments" }).getByRole("link", { name: "Open file" })).toBeVisible();
  await withBoth.getByRole("button", { name: "Edit event" }).click();
  const editing = dialog(page, "Edit event");
  await expect(editing.getByText("Open Meet video conferencing")).toBeVisible();
  await editing.getByRole("button", { name: "Remove video conferencing", exact: true }).click();
  await expect(editing.getByRole("button", { name: "Add Open Meet video conferencing", exact: true })).toBeVisible();
  await editing.getByRole("button", { name: "Save", exact: true }).click();
  await expect(snackbar(page, "Event saved")).toBeVisible();

  await page.getByRole("button", { name: /^Product sync, / }).click();
  const afterRemove = dialog(page, "Product sync");
  await expect(afterRemove.getByRole("link", { name: "Open meeting" })).toHaveCount(0);
  await expect(afterRemove.getByRole("list", { name: "Attachments" }).getByRole("link", { name: "Open file" })).toBeVisible();
});

test.describe("with accounts, default conferencing policy", () => {
  test("an administrator enables default video conferencing in Admin › Calendar and new events with guests auto-attach Open Meet unless removed", async ({ browser }) => {
    const pages = await prepareAccounts(browser, "Grace Hopper", "Ada Lovelace");
    const [hedy, grace] = pages;
    const stamp = Date.now().toString(36);
    const createdEvents: string[] = [];
    let restoreSetting = false;
    try {
      // (a) Admin enables calendar.defaultConferencing in Admin › Calendar.
      await visit(hedy, "#/admin");
      await openAdminPage(hedy, "Apps", "Mail, chat & calendar", "Calendar");
      const setting = hedy.getByRole("region", { name: "Default video conferencing" });
      await expect(setting).toBeVisible();
      await setting.getByRole("button", { name: "Change" }).click();
      await setting.getByRole("checkbox").check();
      await setting.getByRole("button", { name: "Save" }).click();
      await expect(setting.locator(".ad-value")).toHaveText("On");
      restoreSetting = true;

      // A guest selected on the grid and the default Meet policy survive the handoff to the full editor.
      await visit(grace, "#/calendar/week/2027-05-06");
      await grace.locator('.cal-column[data-day="2027-05-06"]').click({ position: { x: 20, y: 480 } });
      const autoDialog = dialog(grace, "New event");
      const autoTitle = `Policy sync ${stamp}`;
      await autoDialog.getByLabel("Add title").fill(autoTitle);
      await autoDialog.getByLabel("Add guests").fill("Hedy Lamarr");
      await autoDialog.getByRole("option", { name: /Hedy Lamarr/ }).click();
      await expect(autoDialog.getByText("Open Meet video conferencing will be added when saved")).toBeVisible();
      await autoDialog.getByRole("button", { name: "More options" }).click();
      await expect(autoDialog.getByRole("list", { name: "Guests" })).toContainText("Hedy Lamarr");
      await expect(autoDialog.getByText("Open Meet video conferencing will be added when saved")).toBeVisible();
      await autoDialog.getByRole("button", { name: "Save", exact: true }).click();
      await expect(snackbar(grace, "Event saved")).toBeVisible();

      const autoChip = grace.getByRole("button", { name: new RegExp(`^${autoTitle}, `) });
      await expect(autoChip).toBeVisible();
      await autoChip.click();
      const autoDetails = dialog(grace, autoTitle);
      const openMeeting = autoDetails.getByRole("link", { name: "Open meeting", exact: true });
      await expect(openMeeting).toBeVisible();
      const href = (await openMeeting.getAttribute("href"))!;
      expect(href).toMatch(/^#\/meet\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/);
      await openMeeting.click();
      await expect(grace).toHaveURL(new RegExp(`${href.replace("/", "\\/")}$`));
      await expect(grace.getByRole("heading", { name: autoTitle })).toBeVisible();

      // (c) Member can click Remove to opt out of conferencing, and adding another guest does not re-add it.
      await visit(grace, "#/calendar/week/2027-05-06");
      await side(grace).getByRole("button", { name: "Create", exact: true }).click();
      await side(grace).getByRole("menuitem", { name: "Event", exact: true }).click();
      const optOutDialog = dialog(grace, "New event");
      const optOutTitle = `In-person chat ${stamp}`;
      await optOutDialog.getByLabel("Add title").fill(optOutTitle);
      await optOutDialog.getByLabel("Start date").fill("2027-05-06");
      await optOutDialog.getByLabel("Start time").fill("14:00");
      await optOutDialog.getByLabel("End time").fill("15:00");
      // The first invitation also recorded this colleague in Other contacts. One address must still yield one guest.
      await optOutDialog.getByLabel("Add guests").fill("Hedy Lamarr");
      await expect(optOutDialog.getByRole("option", { name: /Hedy Lamarr/ })).toHaveCount(1);
      await optOutDialog.getByLabel("Add guests").press("Enter");
      await expect(optOutDialog.getByText("Open Meet video conferencing will be added when saved")).toBeVisible();
      await optOutDialog.getByRole("button", { name: "Remove video conferencing", exact: true }).click();
      await expect(optOutDialog.getByRole("button", { name: "Add Open Meet video conferencing", exact: true })).toBeVisible();
      await optOutDialog.getByLabel("Add guests").fill("Ada Lovelace");
      await optOutDialog.getByLabel("Add guests").press("Enter");
      await expect(optOutDialog.getByRole("list", { name: "Guests" })).toContainText("Ada Lovelace");
      await expect(optOutDialog.getByRole("button", { name: "Add Open Meet video conferencing", exact: true })).toBeVisible();
      await optOutDialog.getByRole("button", { name: "Save", exact: true }).click();
      await expect(snackbar(grace, "Event saved")).toBeVisible();

      const optOutChip = grace.getByRole("button", { name: new RegExp(`^${optOutTitle}, `) });
      await expect(optOutChip).toBeVisible();
      await optOutChip.click();
      const optOutDetails = dialog(grace, optOutTitle);
      await expect(optOutDetails.getByRole("link", { name: "Open meeting" })).toHaveCount(0);

      const { occurrences } = await call<{ occurrences: Occurrence[] }>(grace, "calendar.event.list", {
        from: "2027-05-05T00:00:00.000Z", to: "2027-05-08T00:00:00.000Z", timeZone: "UTC",
      });
      for (const title of [autoTitle, optOutTitle]) {
        const found = occurrences.find((entry) => entry.title === title);
        if (found) createdEvents.push(found.event);
      }
    } finally {
      for (const eventId of createdEvents) {
        try { await call(grace, "calendar.event.delete", { event: eventId }); } catch { /* best-effort cleanup */ }
      }
      if (restoreSetting) {
        try {
          const listed = await call<{ key: string; own?: { version: number } }[]>(hedy, "admin.setting.list", { scope: "organization" });
          const current = listed.find((entry) => entry.key === "calendar.defaultConferencing");
          await call(hedy, "admin.setting.change", {
            key: "calendar.defaultConferencing",
            value: false,
            expectedVersion: current?.own?.version ?? 0,
          });
        } catch { /* best-effort restore */ }
      }
      await closeAccounts(pages);
    }
  });
});
