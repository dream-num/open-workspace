import { expect, test } from "@playwright/test";
import { CORE, freshServer, makeAdministrator, skipStarterPack } from "./support/first-run";

// The recurrence assertions below compare the entered wall times to UTC instants.
test.use({ timezoneId: "UTC" });

test("a Calendar user chooses a repeat interval and changes their private reminder from the event", async ({ page }, info) => {
  test.setTimeout(100_000);
  const server = await freshServer(CORE + ",calendar,notifications", "embedded");
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await skipStarterPack(page);
    const call = async (id: string, input: object) => {
      const response = await page.request.post(server.origin + "/workspace-api/capabilities/" + id, { data: input });
      expect(response.ok(), id + " " + await response.text()).toBe(true);
      return response.json();
    };
    await page.getByRole("button", { name: "Open the workspace" }).click();
    await page.goto(server.origin + "/#/calendar/week/2027-01-12");
    const side = page.getByRole("complementary", { name: "Calendars" });
    await side.getByRole("button", { name: "Create", exact: true }).click();
    await side.getByRole("menuitem", { name: "Event", exact: true }).click();
    const draft = page.getByRole("dialog", { name: "New event" });
    await draft.getByLabel("Add title").fill("Coaching session");
    await draft.getByLabel("Start date").fill("2027-01-12");
    await draft.getByLabel("Start time").fill("14:00");
    await draft.getByLabel("End time").fill("14:30");
    await draft.getByLabel("Repeat", { exact: true }).selectOption("weekly");
    await draft.getByRole("spinbutton", { name: /Repeat every/ }).fill("2");
    await draft.getByLabel("My reminder").selectOption("custom");
    await draft.getByLabel("Minutes before each occurrence").fill("45");
    const screenshot = info.outputPath("private-reminder-and-repeat.png");
    await draft.screenshot({ path: screenshot });
    await info.attach("private-reminder-and-repeat", { path: screenshot, contentType: "image/png" });
    await draft.getByRole("button", { name: "Save", exact: true }).click();
    const chip = page.getByRole("button", { name: /^Coaching session, / });
    await expect(chip).toBeVisible();
    const listed = await call("calendar.event.list", { from: "2027-01-11T00:00:00Z", to: "2027-01-30T00:00:00Z" });
    expect(listed.occurrences.map((row: { recurrenceId: string }) => row.recurrenceId.slice(0, 10))).toEqual(["2027-01-12", "2027-01-26"]);
    const target = { event: listed.occurrences[0].event };
    const saved = await call("calendar.event.get", target);
    expect(saved.recurrence).toContain("INTERVAL=2");
    expect(saved.reminderMinutes).toBe(45);
    await chip.dispatchEvent("click");
    const details = page.getByRole("dialog", { name: "Coaching session" });
    await expect(details.getByLabel("Minutes before each occurrence")).toHaveValue("45");
    await details.getByLabel("My reminder").selectOption("off");
    await details.getByRole("button", { name: "Save my reminder" }).click();
    await expect.poll(async () => (await call("calendar.event.get", target)).reminderMinutes).toBeNull();
    expect((await call("calendar.event.get", target)).version).toBe(saved.version);
    await details.getByRole("button", { name: "Edit event" }).click();
    const editor = page.getByRole("dialog", { name: "Edit event" });
    await editor.getByLabel("My reminder").selectOption("10");
    await editor.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(async () => (await call("calendar.event.get", target)).reminderMinutes).toBe(10);
    expect((await call("calendar.event.get", target)).version).toBe(saved.version);

    await page.goto(server.origin + "/#/calendar/day/2027-01-13");
    await side.getByRole("button", { name: "Create", exact: true }).click();
    await side.getByRole("menuitem", { name: "Event", exact: true }).click();
    await draft.getByLabel("Add title").fill("Recurring check-in");
    await draft.getByLabel("Start date").fill("2027-01-13");
    await draft.getByLabel("Start time").fill("09:00");
    await draft.getByLabel("End time").fill("09:15");
    const repeat = draft.getByLabel("Repeat", { exact: true });
    await repeat.selectOption("minutely");
    await draft.getByLabel("All day", { exact: true }).check();
    await expect(repeat).toHaveValue("none");
    await expect(repeat.locator("option[value=hourly], option[value=minutely]")).toHaveCount(0);
    await draft.getByLabel("All day", { exact: true }).uncheck();
    await repeat.selectOption("hourly");
    await draft.getByRole("spinbutton", { name: /Repeat every/ }).fill("2");
    await draft.getByRole("button", { name: "Save", exact: true }).click();
    await expect(draft).toHaveCount(0);
    const hours = await call("calendar.event.list", { from: "2027-01-13T08:00:00Z", to: "2027-01-13T14:00:00Z" });
    expect(hours.occurrences.filter((row: { title: string }) => row.title === "Recurring check-in").map((row: { start: string }) => row.start.slice(11, 16))).toEqual(["09:00", "11:00", "13:00"]);

    // The user's selection is also delivered by this server's live worker with no Calendar tab open.
    const now = Date.now();
    const item = await call("calendar.event.create", { title: "Starting soon", reminderMinutes: 5,
      time: { kind: "instant", start: new Date(now + 2 * 60_000).toISOString(), end: new Date(now + 30 * 60_000).toISOString() } });
    await page.goto(server.origin + "/#/notifications");
    await expect.poll(async () => (await call("notifications.notification.list", { app: "calendar" })).notifications
      .filter((row: { resource?: { id: string }; category: string }) => row.resource?.id === item.id && row.category === "reminder").length, { timeout: 20_000 }).toBe(1);
    await expect(page.getByRole("main").getByText("Starting soon", { exact: true })).toBeVisible();
  } finally { await server.stop(); }
});
