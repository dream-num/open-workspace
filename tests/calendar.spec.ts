import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { call, closeAccounts, prepareAccounts, visit } from "./support/accounts";
import { preferences, resetPreferences } from "./support/localization";
import { SERVER, tool } from "./support/workspace";

/*
 * Open Calendar (L1, G4), after Google Calendar (docs/ui/calendar.md): the week grid, making an event by dragging,
 * its dialog, card and the page More options opens; repeating events; times that keep their meaning across zones and
 * changes of daylight saving time; free and busy for colleagues; and the same events for programs.
 */

interface Event { id: string; seriesId?: string; title: string; start: string; end: string; startInstant?: string; timeZone?: string; allDay: boolean; myResponse?: string; recurrence?: { rule: string } }

async function capability<T>(request: APIRequestContext, id: string, input: object): Promise<T> {
  const answer = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data: input });
  expect(answer.ok(), `${id}: ${await answer.text()}`).toBeTruthy();
  return await answer.json() as T;
}
async function setZone(request: APIRequestContext, value: string) {
  const { preferences: { timeZone } } = await preferences(request);
  await capability(request, "localization.preferences.update", { changes: { timeZone: { value, expectedVersion: timeZone.version } } });
}
/** Deletes every event of the year the tests use, so that each case starts from an empty calendar. */
async function clearCalendar(request: APIRequestContext) {
  const events = await capability<Event[]>(request, "calendar.event.list", { from: "2026-01-01T00:00:00Z", to: "2027-01-31T00:00:00Z" });
  for (const id of new Set(events.map((event) => event.seriesId ?? event.id))) {
    await request.post(`${SERVER}/workspace-api/capabilities/calendar.event.delete`, { data: { id, scope: "all" } });
  }
}
/** Scrolls the hours to the top, so that an hour sits at 48px a step from the column's top. */
async function column(page: Page, day: string) {
  await page.locator(".cal-scroll").evaluate((element) => { element.scrollTop = 0; });
  const box = await page.locator(".cal-columns").getByRole("gridcell", { name: day, exact: true }).boundingBox();
  if (!box) throw new Error(`No column for ${day}`);
  return { x: box.x + box.width / 2, at: (hours: number) => box.y + hours * 48 + 2 };
}
async function drag(page: Page, x: number, from: number, to: number) {
  await page.mouse.move(x, from);
  await page.mouse.down();
  await page.mouse.move(x, (from + to) / 2, { steps: 4 });
  await page.mouse.move(x, to, { steps: 4 });
  await page.mouse.up();
}

test.describe("on the server without accounts", () => {
  test.beforeEach(async ({ request }) => { await resetPreferences({ request }); await clearCalendar(request); });
  test.afterEach(async ({ request }) => { await clearCalendar(request); await resetPreferences({ request }); });

  test("makes an event by dragging in the week, shows it, changes it in More options and deletes it, as Google Calendar does (L1)", async ({ page, request }) => {
    await setZone(request, "America/New_York");
    await page.goto("/#/calendar/r/week/2026/11/16");
    await expect(page.getByRole("heading", { name: "November 2026" })).toBeVisible();
    await expect(page.getByRole("region", { name: "My calendars" })).toContainText("Local user");
    await expect(page.getByRole("button", { name: "Tasks, not available yet" })).toBeDisabled();
    await expect(page.locator(".cal-zone")).toHaveText("GMT-05");
    const friday = await column(page, "Friday, November 20, 2026");
    await drag(page, friday.x, friday.at(9), friday.at(10.5) - 6);
    const dialog = page.getByRole("dialog", { name: "New event" });
    await expect(dialog).toContainText("Friday, November 20");
    await expect(dialog).toContainText(/9:00\s*–\s*10:30\s*AM/);
    await page.screenshot({ path: "test-results/calendar-dialog.png" });
    await dialog.getByPlaceholder("Add title").fill("Design review");
    await dialog.getByRole("button", { name: "Add location" }).click();
    await dialog.getByPlaceholder("Add location").fill("Room 4");
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    const block = page.getByRole("button", { name: /^Design review, 9:00\s*–\s*10:30\s*AM, November 20, 2026/ });
    await expect(block).toBeVisible();
    await page.screenshot({ path: "test-results/calendar-week.png" });
    const [made] = await capability<Event[]>(request, "calendar.event.list", { from: "2026-11-16T00:00:00Z", to: "2026-11-23T00:00:00Z" });
    expect([made.start, made.end, made.timeZone, made.startInstant]).toEqual(["2026-11-20T09:00:00", "2026-11-20T10:30:00", "America/New_York", "2026-11-20T14:00:00.000Z"]);

    await block.click();
    const card = page.getByRole("dialog", { name: "Design review" });
    await expect(card).toContainText("Room 4");
    await page.screenshot({ path: "test-results/calendar-card.png" });
    await card.getByRole("button", { name: "Edit event" }).click();
    await expect(page.getByRole("tab", { name: "Event details" })).toHaveAttribute("aria-selected", "true");
    await page.getByLabel("Add title").fill("Design review, moved");
    await page.getByLabel("Start time").fill("11:00");
    await expect(page.getByLabel("End time")).toHaveValue("12:30");
    await page.screenshot({ path: "test-results/calendar-editor.png" });
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("button", { name: /^Design review, moved, 11:00\s*AM\s*–\s*12:30\s*PM, November 20, 2026/ })).toBeVisible();

    // The views of the menu, and the small month moving them.
    await page.getByRole("button", { name: "View: Week" }).click();
    await page.getByRole("menuitemradio", { name: /Month/ }).click();
    await expect(page.locator(".cal-month").getByRole("gridcell", { name: "Friday, November 20, 2026" })).toContainText("Design review, moved");
    await page.getByRole("button", { name: "View: Month" }).click();
    await page.getByRole("menuitemradio", { name: /Schedule/ }).click();
    await expect(page.getByRole("region", { name: "Friday, November 20, 2026" })).toContainText("Design review, moved");
    await page.getByRole("button", { name: "View: Schedule" }).click();
    await page.getByRole("menuitemradio", { name: /Day/ }).click();
    await page.getByRole("region", { name: "Month" }).getByRole("button", { name: "Friday, November 20, 2026" }).click();
    await expect(page).toHaveURL(/#\/calendar\/r\/day\/2026\/11\/20$/);
    await page.getByRole("button", { name: /^Design review, moved/ }).click();
    await page.getByRole("dialog", { name: "Design review, moved" }).getByRole("button", { name: "Delete event" }).click();
    await expect(page.getByRole("button", { name: /^Design review, moved/ })).toHaveCount(0);
    expect(await capability<Event[]>(request, "calendar.event.list", { from: "2026-11-16T00:00:00Z", to: "2026-11-23T00:00:00Z" })).toEqual([]);
  });

  test("GAT-14 an all-day birthday made in Tokyo is on the same day in New York, and its end is the day after", async ({ page, request }) => {
    await setZone(request, "Asia/Tokyo");
    const birthday = await capability<Event>(request, "calendar.event.create", { title: "Grace's birthday", start: "2026-12-09", recurrence: { rule: "FREQ=YEARLY" } });
    expect([birthday.allDay, birthday.start, birthday.end, birthday.startInstant]).toEqual([true, "2026-12-09", "2026-12-10", undefined]);
    for (const zone of ["Asia/Tokyo", "America/New_York"]) {
      await setZone(request, zone);
      await page.goto("about:blank");
      await page.goto("/#/calendar/r/week/2026/12/6");
      const bar = page.getByRole("button", { name: "Grace's birthday, December 9, 2026" });
      await expect(bar).toBeVisible();
      const [barBox, dayBox] = [await bar.boundingBox(), await page.locator(".cal-heads").getByRole("button", { name: "Wednesday, December 9, 2026" }).boundingBox()];
      expect(Math.abs((barBox!.x + barBox!.width / 2) - (dayBox!.x + dayBox!.width / 2))).toBeLessThan(20);
      await page.goto("/#/calendar/r/month/2027/12/1");
      await expect(page.locator(".cal-month").getByRole("gridcell", { name: "Thursday, December 9, 2027" })).toContainText("Grace's birthday");
    }
  });

  test("GAT-15 a start the clocks skip or pass twice asks which time is meant, and iCalendar keeps its zones, rules and exceptions", async ({ page, request }) => {
    await setZone(request, "America/New_York");
    await page.goto("/#/calendar/r/week/2026/3/8");
    const sunday = await column(page, "Sunday, March 8, 2026");
    await page.mouse.click(sunday.x, sunday.at(2.5));
    const dialog = page.getByRole("dialog", { name: "New event" });
    await dialog.getByPlaceholder("Add title").fill("Too early");
    await expect(dialog.getByRole("alert")).toContainText(/does not exist on March 8, 2026/);
    await expect(dialog.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
    await dialog.getByRole("button", { name: /^Start at 3:30\s*AM$/ }).click();
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("button", { name: /^Too early, 3:30\s*–\s*4:30\s*AM, March 8, 2026/ })).toBeVisible();

    await page.goto("/#/calendar/r/week/2026/11/1");
    const back = await column(page, "Sunday, November 1, 2026");
    await page.mouse.click(back.x, back.at(1.5));
    await page.getByRole("dialog", { name: "New event" }).getByPlaceholder("Add title").fill("Twice");
    await expect(page.getByRole("dialog", { name: "New event" }).getByRole("alert")).toContainText(/happens twice/);
    await page.getByRole("button", { name: "The second (-05:00)" }).click();
    await page.getByRole("dialog", { name: "New event" }).getByRole("button", { name: "Save", exact: true }).click();
    const twice = (await capability<Event[]>(request, "calendar.event.list", { from: "2026-11-01T00:00:00Z", to: "2026-11-02T00:00:00Z" })).find((event) => event.title === "Twice")!;
    expect([twice.start, twice.startInstant]).toEqual(["2026-11-01T01:30:00", "2026-11-01T06:30:00.000Z"]);

    // An iCalendar file from elsewhere, through the calendar's settings: Berlin's nine thirty stays nine thirty there.
    await page.getByRole("button", { name: "Options for Local user" }).click();
    await page.getByRole("menuitem", { name: "Settings and sharing" }).click();
    const settings = page.getByRole("dialog", { name: "Settings for Local user" });
    await settings.getByLabel("Import a file (.ics)").setInputFiles({
      name: "team.ics", mimeType: "text/calendar", buffer: Buffer.from([
        "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Example//Test//EN",
        "BEGIN:VEVENT", "UID:standup-e2e@example.com", "DTSTART;TZID=Europe/Berlin:20261019T093000", "DTEND;TZID=Europe/Berlin:20261019T094500",
        "RRULE:FREQ=WEEKLY;BYDAY=MO", "EXDATE;TZID=Europe/Berlin:20261102T093000", "SUMMARY:Berlin stand-up", "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT5M", "END:VALARM", "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n")),
    });
    await expect(settings.getByRole("status")).toContainText("Imported: 1 new, 0 updated, 1 kept without some of their parts, 0 skipped.");
    await settings.getByRole("button", { name: "Close" }).click();
    const imported = (await capability<Event[]>(request, "calendar.event.list", { from: "2026-10-19T00:00:00Z", to: "2026-11-17T00:00:00Z", timeZone: "Europe/Berlin" })).filter((event) => event.title === "Berlin stand-up");
    expect(imported.map((event) => [event.start, event.startInstant])).toEqual([
      ["2026-10-19T09:30:00", "2026-10-19T07:30:00.000Z"], ["2026-10-26T09:30:00", "2026-10-26T08:30:00.000Z"], ["2026-11-09T09:30:00", "2026-11-09T08:30:00.000Z"], ["2026-11-16T09:30:00", "2026-11-16T08:30:00.000Z"],
    ]);
    await page.goto("/#/calendar/r/week/2026/10/25");
    await expect(page.getByRole("button", { name: /^Berlin stand-up, 4:30\s*–\s*4:45\s*AM, October 26, 2026/ })).toBeVisible();
  });

  test("GAT-16 a weekly meeting at nine in New York stays at nine after the clocks change, and one occurrence moves alone", async ({ page, request }) => {
    await setZone(request, "America/New_York");
    await page.goto("/#/calendar/r/week/2026/10/25");
    const monday = await column(page, "Monday, October 26, 2026");
    await drag(page, monday.x, monday.at(9), monday.at(9.5) - 6);
    const dialog = page.getByRole("dialog", { name: "New event" });
    await dialog.getByPlaceholder("Add title").fill("Weekly sync");
    await dialog.getByRole("button", { name: /Monday, October 26/ }).click();
    await dialog.getByLabel("Repeat").selectOption({ label: "Weekly on Monday" });
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("button", { name: /^Weekly sync, 9:00\s*–\s*9:30\s*AM, October 26, 2026/ })).toBeVisible();
    await page.getByRole("button", { name: "Next week" }).click();
    const after = page.getByRole("button", { name: /^Weekly sync, 9:00\s*–\s*9:30\s*AM, November 2, 2026/ });
    await expect(after).toBeVisible();
    const series = await capability<Event[]>(request, "calendar.event.list", { from: "2026-10-26T00:00:00Z", to: "2026-11-10T00:00:00Z" });
    expect(series.map((event) => event.startInstant)).toEqual(["2026-10-26T13:00:00.000Z", "2026-11-02T14:00:00.000Z", "2026-11-09T14:00:00.000Z"]);

    // Moved an hour later on its own: the others stay at nine.
    const box = (await after.boundingBox())!;
    await drag(page, box.x + box.width / 2, box.y + 8, box.y + 8 + 48);
    await page.getByRole("dialog", { name: "Edit recurring event" }).getByRole("radio", { name: "This event" }).check();
    await page.getByRole("dialog", { name: "Edit recurring event" }).getByRole("button", { name: "OK" }).click();
    await expect(page.getByRole("button", { name: /^Weekly sync, 10:00\s*–\s*10:30\s*AM, November 2, 2026/ })).toBeVisible();
    const moved = await capability<Event[]>(request, "calendar.event.list", { from: "2026-10-26T00:00:00Z", to: "2026-11-10T00:00:00Z" });
    expect(moved.map((event) => event.start)).toEqual(["2026-10-26T09:00:00", "2026-11-02T10:00:00", "2026-11-09T09:00:00"]);
    expect(moved[1].id).toBe(series[1].id);
  });

  test("GAT-13 instants, dates and local times come back as they went in through HTTP, MCP and the command line", async ({ request }) => {
    const made = await capability<Event>(request, "calendar.event.create", { title: "Standup", start: "2026-11-20T09:00", end: "2026-11-20T09:15", timeZone: "Asia/Tokyo" });
    const overMcp = await tool(request, "calendar_event_get", { id: made.id }) as Event;
    const home = mkdtempSync(join(tmpdir(), "workspace-calendar-cli-"));
    try {
      const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", "apps/cli/src/main.ts", "call", "calendar.event.get", JSON.stringify({ id: made.id })], {
        env: { ...process.env, XDG_CONFIG_HOME: home, WORKSPACE_SERVER: SERVER },
      });
      let out = "";
      child.stdout.on("data", (chunk) => { out += String(chunk); });
      expect(await new Promise<number>((resolve) => child.on("close", (code) => resolve(code ?? 1)))).toBe(0);
      const overCli = JSON.parse(out) as Event;
      for (const event of [made, overMcp, overCli]) {
        expect([event.start, event.end, event.timeZone, event.startInstant]).toEqual(["2026-11-20T09:00:00", "2026-11-20T09:15:00", "Asia/Tokyo", "2026-11-20T00:00:00.000Z"]);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
    const refused = await request.post(`${SERVER}/workspace-api/capabilities/calendar.event.create`, { data: { title: "Guess", start: "11/20/2026 9:00 AM" } });
    expect(refused.status()).toBe(400);
  });

  test("GAT-17 and GAT-18: business calendars by version list what a change would do, in Admin and over HTTP, and the zone rules in use are told", async ({ page, request }) => {
    const calendar = {
      id: `e2e-${Date.now()}`, name: "Acme Shanghai", timeZone: "Asia/Shanghai", weekdays: [1, 2, 3, 4, 5], hours: [{ start: "09:00", end: "18:00" }],
      holidays: [{ date: "2026-10-01", name: "National Day" }], workdays: [{ date: "2026-09-27", name: "Shifted working day" }], source: { provider: "manual" },
    };
    await capability(request, "calendar.business.save", { ...calendar, expectedVersion: 0 });
    const deadline = await capability<{ date: string; calendar: { version: number } }>(request, "calendar.workday.add", { from: "2026-09-25", days: 3, calendar: calendar.id });
    expect([deadline.date, deadline.calendar.version]).toEqual(["2026-09-29", 1]);
    await capability(request, "calendar.business.save", { ...calendar, holidays: [...calendar.holidays, { date: "2026-09-29", name: "Company day" }], workdays: [], expectedVersion: 1 });
    const [effect] = await capability<{ recalculated: { date: string }; changed: boolean }[]>(request, "calendar.workday.effects", { calendar: calendar.id, deadlines: [deadline] });
    expect([effect.recalculated.date, effect.changed]).toEqual(["2026-10-02", true]);
    const zones = await capability<{ rules: string; environment: { implementation: string } }>(request, "calendar.zone.list", {});
    expect(zones.rules).toMatch(/^\d{4}[a-z]$/);

    // The same in Admin › Apps › Business calendars: a deadline names its version, and a new version says what it would change.
    await page.goto("/#/admin/p/calendar.business");
    await expect(page.getByRole("heading", { name: "Business calendars" })).toBeVisible();
    await page.getByRole("button", { name: "Add a business calendar" }).click();
    const form = page.getByRole("form", { name: "Business calendar" });
    await form.getByLabel("Short id").fill(`ui-${Date.now()}`);
    await form.getByLabel("Name", { exact: true }).fill("Acme Berlin");
    await form.getByLabel("Time zone").selectOption("Europe/Berlin");
    await form.getByRole("button", { name: "Save a new version" }).click();
    await expect(page.getByText("Acme Berlin is saved as version 1.")).toBeVisible();
    const work = page.getByRole("form", { name: "Work out a deadline" });
    await work.getByLabel("From").fill("2026-12-23");
    await work.getByLabel("Working days after it").fill("2");
    await work.getByRole("button", { name: "Work it out" }).click();
    await expect(work).toContainText("The deadline is Friday, December 25, 2026, on version 1.");
    await form.getByRole("button", { name: "Add a holiday" }).click();
    await form.getByLabel("Date", { exact: true }).fill("2026-12-25");
    await form.getByLabel("What the day is").fill("Christmas Day");
    await form.getByRole("button", { name: "Save a new version" }).click();
    await expect(work).toContainText("A deadline of Friday, December 25, 2026 would be Monday, December 28, 2026 on version 2.");
  });
});

test.describe("between people of one organization", () => {
  let accounts: Page[];
  test.beforeAll(async ({ browser }) => { accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper"); });
  test.afterAll(async () => { await closeAccounts(accounts ?? []); });

  test("AT-36 a colleague's calendar shows only when they are busy, an invitation is answered in the card, and it opens no file", async () => {
    const [, ada, grace] = accounts;
    const members = await call<{ userId: string; name: string }[]>(ada, "organization.member.list");
    const graceId = members.find((member) => member.name === "Grace Hopper")!.userId;
    const secret = await call<Event>(ada, "calendar.event.create", { title: "Merger talks", start: "2026-11-18T10:00", timeZone: "UTC" });
    const invitation = await call<Event>(ada, "calendar.event.create", { title: "Planning with Grace", start: "2026-11-19T13:00", timeZone: "UTC", attendees: [graceId] });
    try {
      await visit(grace, "#/calendar/r/week/2026/11/16");
      await grace.getByRole("combobox", { name: "Search for people" }).fill("Ada");
      await grace.getByRole("option", { name: /Ada Lovelace/ }).click();
      await expect(grace.getByRole("region", { name: "Other calendars" })).toContainText("Ada Lovelace");
      await expect(grace.getByRole("button", { name: /^Busy \(Ada Lovelace\)/ }).first()).toBeVisible();
      await expect(grace.getByText("Merger talks")).toHaveCount(0);
      await grace.screenshot({ path: "test-results/calendar-busy.png" });
      await grace.getByRole("button", { name: /^Planning with Grace, .*Awaiting/ }).click();
      const card = grace.getByRole("dialog", { name: "Planning with Grace" });
      await expect(card).toContainText("2 guests");
      await card.getByRole("button", { name: "Yes", exact: true }).click();
      await expect.poll(async () => (await call<Event>(grace, "calendar.event.get", { id: invitation.id })).myResponse).toBe("accepted");
      const refused = await grace.request.post(`${grace.url().split("/#")[0]}/workspace-api/capabilities/calendar.event.get`, { data: { id: secret.id } });
      expect(refused.status()).toBe(403);
    } finally {
      for (const event of [secret, invitation]) await call(ada, "calendar.event.delete", { id: event.id });
      const list = await call<{ id: string; access: string }[]>(grace, "calendar.calendar.list");
      for (const entry of list.filter((calendar) => calendar.access !== "owner")) await call(grace, "calendar.list.remove", { calendar: entry.id });
    }
  });
});
