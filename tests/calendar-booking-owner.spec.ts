import { expect, test } from "@playwright/test";
import type { AppointmentSchedule } from "@open-workspace/calendar-contracts/booking";
import { CORE, freshServer, makeAdministrator, skipStarterPack } from "./support/first-run";

test("BP2: an organizer creates, publishes, updates and withdraws a booking page from Calendar", async ({ page, browser }, info) => {
  test.setTimeout(90_000);
  const server = await freshServer(`${CORE},calendar,todos`);
  const visitor = await browser.newContext();
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await skipStarterPack(page);
    await expect(page.getByRole("heading", { name: "Your workspace is ready" })).toBeVisible();
    const event = await page.request.post(`${server.origin}/workspace-api/capabilities/calendar.event.create`, { data: {
      title: "Private review", time: { kind: "zoned", start: "2026-12-16T12:00", end: "2026-12-16T13:00", timeZone: "UTC" },
    } });
    expect(event.ok()).toBe(true);
    await page.goto(`${server.origin}/?ref=private-calendar#/calendar/week/2026-12-16`);
    await page.getByRole("button", { name: "Create", exact: true }).click();
    await page.getByRole("menuitem", { name: "Appointment schedule" }).focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog");
    await expect(dialog).toHaveAccessibleName("Create appointment schedule");
    await dialog.getByLabel("Schedule title").fill("Book a review");
    const next = dialog.getByRole("button", { name: "Next", exact: true });
    const preview = dialog.getByRole("region", { name: "Weekly preview" });
    const periods = preview.locator(".cs-band");
    await dialog.getByLabel("Time zone").selectOption("UTC");
    await expect(preview.locator(".cs-busy")).toHaveText("Busy");
    await expect(preview).not.toContainText("Private review");
    await preview.getByRole("button", { name: "Next week" }).click();
    await expect(preview.locator(".cs-busy")).toHaveCount(0);
    await preview.getByRole("button", { name: "Previous week" }).click();
    await expect(preview.locator(".cs-busy")).toHaveText("Busy");
    await expect(periods).toHaveCount(5);
    await expect(dialog.getByLabel("Appointment duration", { exact: true })).toHaveValue("60");
    await expect(dialog.getByLabel("From", { exact: true })).toHaveCount(5);
    for (let index = 0; index < 5; index++) {
      await expect(dialog.getByLabel("From", { exact: true }).nth(index)).toHaveValue("09:00");
      await expect(dialog.getByLabel("Until", { exact: true }).nth(index)).toHaveValue("17:00");
    }
    expect((await dialog.locator(".cs-panel").boundingBox())?.width).toBe(448);
    await info.attach("organizer-schedule", { body: await page.screenshot(), contentType: "image/png" });
    for (let index = 0; index < 5; index++) await dialog.getByRole("button", { name: "Remove time period" }).last().click();
    await expect(periods).toHaveCount(0);
    await dialog.getByLabel("Appointment duration", { exact: true }).selectOption("30");
    await dialog.getByText("Scheduling window", { exact: true }).click();
    await expect(dialog.getByLabel("Maximum advance (days)")).toHaveValue("60");
    await dialog.getByLabel("Maximum advance (days)").fill("21");
    await dialog.getByText("Booked appointment settings").click();
    await dialog.getByLabel("Daily limit").fill("2");
    await dialog.getByLabel("Buffer between appointments").fill("15");
    const tuesday = dialog.getByRole("group", { name: "Tue", exact: true });
    await tuesday.getByRole("button", { name: "Add a time period" }).click();
    await dialog.getByLabel("From", { exact: true }).fill("20:00");
    await next.click();
    await expect(dialog.getByRole("alert")).toContainText("ends after");
    await dialog.getByLabel("Until", { exact: true }).fill("00:00");
    await tuesday.getByRole("button", { name: "Add a time period" }).click();
    await expect(tuesday.getByLabel("From", { exact: true }).last()).toHaveValue("09:00");
    await tuesday.getByRole("button", { name: "Remove time period" }).last().click();
    await dialog.getByRole("group", { name: "Thu", exact: true }).getByRole("button", { name: "Add a time period" }).click();
    await expect(periods).toHaveCount(2);
    await expect(preview).toContainText("UTC");
    expect((await periods.first().boundingBox())?.height).toBe(192);
    await dialog.getByText("Calendar", { exact: true }).click();
    const calendar = await dialog.getByRole("combobox", { name: "Calendar", exact: true }).inputValue();
    await next.click();
    await dialog.getByText("Booking page name").click();
    await dialog.getByLabel("Public host name").fill("Ada Lovelace");
    await dialog.getByLabel("Add description").fill("A short meeting with the organizer");
    await dialog.getByRole("button", { name: "Back", exact: true }).click();
    await expect(dialog.getByLabel("From", { exact: true }).first()).toHaveValue("20:00");
    await next.click();
    await expect(dialog.getByLabel("Public host name")).toHaveValue("Ada Lovelace");
    const list = async (): Promise<AppointmentSchedule[]> => {
      const res = await page.request.post(`${server.origin}/workspace-api/capabilities/calendar.appointment.list`, { data: { calendar } });
      expect(res.ok()).toBe(true);
      return res.json();
    };
    const create = "**/workspace-api/capabilities/calendar.appointment.create";
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let committed = false;
    await page.route(create, async route => {
      expect((await route.fetch()).ok()).toBe(true);
      committed = true;
      await held;
      await route.abort("failed");
    }, { times: 1 });
    await dialog.getByRole("button", { name: "Save draft" }).click();
    try {
      await expect.poll(() => committed).toBe(true);
      await expect(dialog.getByLabel("Schedule title")).toBeDisabled();
      await expect(dialog.getByRole("button", { name: "Back", exact: true })).toBeDisabled();
    } finally { release(); }
    await expect(dialog.getByRole("alert")).toBeVisible();
    await expect(dialog.getByLabel("Schedule title")).toBeDisabled();
    await dialog.getByRole("button", { name: "Retry the same change" }).click();
    await expect(dialog.getByText("Draft", { exact: true })).toBeVisible();
    const drafts = await list();
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ title: "Book a review", durationMinutes: 30, dailyLimit: 2, bufferMinutes: 15, minimumLeadMinutes: 240, advanceDays: 21,
      windows: [{ weekday: 2, startMinute: 1200, endMinute: 1440 }, { weekday: 4, startMinute: 540, endMinute: 1020 }] });
    await dialog.getByRole("button", { name: "Publish booking page" }).click();
    const link = dialog.getByRole("link", { name: "Open booking page" });
    await expect(link).toBeVisible();
    const publicUrl = new URL((await link.getAttribute("href"))!, server.origin).href;
    expect(new URL(publicUrl).search).toBe("");
    const share = dialog.getByLabel("Public link for anyone to book");
    await expect(share).toHaveValue(publicUrl);
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", { value: { writeText: async (value: string) => { document.body.dataset.copied = value; } } });
    });
    await dialog.getByRole("button", { name: "Copy link" }).click();
    await expect(page.locator("body")).toHaveAttribute("data-copied", publicUrl);
    await expect(dialog.getByRole("button", { name: "Link copied" })).toBeVisible();
    await info.attach("booking-share", { body: await page.screenshot(), contentType: "image/png" });
    await share.focus();
    expect(await share.evaluate((field: HTMLInputElement) => field.value.slice(field.selectionStart ?? 0, field.selectionEnd ?? 0))).toBe(publicUrl);
    const guest = await visitor.newPage();
    await guest.goto(publicUrl);
    await expect(guest.getByRole("heading", { name: "Book a review" })).toBeVisible();
    await expect(guest.getByRole("heading", { name: "Ada Lovelace" })).toBeVisible();
    await dialog.getByRole("button", { name: "Edit schedule" }).click();
    await dialog.getByLabel("Schedule title").fill("Updated review");
    // Another authorized client changed the same live schedule after the form opened.
    const [saved] = await list();
    const later = await page.request.post(`${server.origin}/workspace-api/capabilities/calendar.appointment.update`, { data: {
      calendar, id: saved.id, expectedVersion: saved.version, settings: { title: "Another editor's review", description: saved.description,
        timeZone: saved.timeZone, windows: saved.windows, durationMinutes: saved.durationMinutes, minimumLeadMinutes: saved.minimumLeadMinutes,
        advanceDays: saved.advanceDays, bufferMinutes: saved.bufferMinutes, dailyLimit: saved.dailyLimit } } });
    expect(later.ok()).toBe(true);
    await next.click();
    await dialog.getByRole("button", { name: "Update public page" }).click();
    await expect(dialog.getByRole("alert")).toBeVisible();
    expect((await list())[0].title).toBe("Another editor's review");
    await dialog.getByRole("button", { name: "Reload booking pages" }).click();
    await dialog.getByRole("button", { name: "Edit schedule" }).click();
    await expect(dialog.getByLabel("Schedule title")).toHaveValue("Another editor's review");
    await dialog.getByLabel("Schedule title").fill("Updated review");
    await dialog.getByRole("button", { name: "Remove time period" }).last().click();
    await next.click();
    await dialog.getByRole("button", { name: "Update public page" }).click();
    await expect(dialog.getByText("Updated review", { exact: true })).toBeVisible();
    await guest.reload();
    await expect(guest.getByRole("heading", { name: "Updated review" })).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await dialog.getByRole("button", { name: "Withdraw page" }).click();
    await expect(dialog.getByRole("button", { name: "Withdraw this page" })).toBeInViewport();
    expect((await dialog.boundingBox())?.width).toBe(366);
    await info.attach("organizer-schedule-phone", { body: await page.screenshot(), contentType: "image/png" });
    await dialog.getByRole("button", { name: "Withdraw this page" }).click();
    await expect(dialog.getByText("Draft", { exact: true })).toBeVisible();
    await guest.reload();
    await expect(guest.getByText("This booking link is unavailable.")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await page.getByRole("button", { name: "Booking pages", exact: true }).click();
    await dialog.getByRole("button", { name: "Publish booking page" }).click();
    await expect(link).toBeVisible();
    expect(new URL((await link.getAttribute("href"))!, server.origin).href).not.toBe(publicUrl);
  } finally {
    try { await visitor.close(); } finally {
      try { await page.close(); } finally { await server.stop(); }
    }
  }
});

test("BP2: published working hours follow the visitor's viewport, month and keyboard selection", async ({ page, browser }, info) => {
  test.setTimeout(90_000);
  const server = await freshServer(`${CORE},calendar,todos`);
  const visitor = await browser.newContext({ locale: "en-US", timezoneId: "Asia/Shanghai", viewport: { width: 1280, height: 780 } });
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await skipStarterPack(page);
    await expect(page.getByRole("heading", { name: "Your workspace is ready" })).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${server.origin}/#/calendar`);
    await page.getByRole("button", { name: "Main menu" }).click();
    await page.getByRole("button", { name: "Create appointment schedule", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Schedule title").fill("Discard this draft");
    await dialog.getByLabel("Appointment duration", { exact: true }).selectOption("custom");
    const minutes = dialog.getByLabel("Appointment duration (minutes)");
    await minutes.fill("1441");
    await dialog.getByRole("button", { name: "Next", exact: true }).click();
    await expect(minutes).toBeFocused();
    await minutes.fill("25");
    await dialog.getByRole("button", { name: "Next", exact: true }).click();
    await dialog.getByRole("button", { name: "Back", exact: true }).click();
    await expect(minutes).toHaveValue("25");
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await page.getByRole("button", { name: "Discard", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await page.getByRole("button", { name: "Create appointment schedule", exact: true }).click();
    await expect(dialog.getByLabel("Schedule title")).toHaveValue("");
    await dialog.getByLabel("Schedule title").fill("Product consultation");
    await dialog.getByLabel("Time zone").selectOption("Asia/Shanghai");
    const monday = dialog.getByRole("group", { name: "Mon", exact: true });
    await monday.getByRole("button", { name: "Copy hours to other days" }).click();
    await monday.getByRole("checkbox", { name: "Sat" }).check();
    await monday.getByRole("button", { name: "Apply" }).click();
    await expect(dialog.locator(".cs-band")).toHaveCount(6);
    expect(await dialog.locator(".cs-scroll").evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await info.attach("schedule-mobile", { body: await page.screenshot(), contentType: "image/png" });
    await dialog.getByRole("button", { name: "Weekly preview" }).click();
    await expect(dialog.getByRole("region", { name: "Weekly preview" })).toBeVisible();
    await expect(dialog.locator(".cs-band").first()).toBeInViewport();
    await info.attach("schedule-preview-mobile", { body: await page.screenshot(), contentType: "image/png" });
    await dialog.getByRole("button", { name: "Back" }).click();
    await expect(dialog.getByLabel("Schedule title")).toHaveValue("Product consultation");
    await expect(dialog.getByLabel("From", { exact: true })).toHaveCount(6);
    await page.keyboard.press("Escape");
    await page.getByRole("dialog", { name: "Discard unsaved changes?" }).getByRole("button", { name: "Cancel" }).click();
    await expect(dialog.getByLabel("Time zone")).toHaveValue("Asia/Shanghai");
    await dialog.getByRole("button", { name: "Weekly preview" }).click();
    await page.setViewportSize({ width: 1440, height: 900 });
    await dialog.getByRole("button", { name: "Next", exact: true }).click();
    await expect(dialog.getByLabel("Video conferencing")).toBeVisible();
    await info.attach("schedule-details", { body: await page.screenshot(), contentType: "image/png" });
    await dialog.getByText("Booking page name").click();
    await dialog.getByLabel("Public host name").fill("Ada Lovelace");
    await dialog.getByText("Booking confirmations").click();
    await dialog.getByLabel("Video conferencing").selectOption("none");
    await dialog.getByLabel("Confirmation email").selectOption("invite");
    await info.attach("booking-settings", { body: await page.screenshot(), contentType: "image/png" });
    await dialog.getByRole("button", { name: "Save draft" }).click();
    await dialog.getByRole("button", { name: "Publish booking page" }).click();
    const guest = await visitor.newPage();
    const publicUrl = await dialog.getByLabel("Public link for anyone to book").inputValue();
    await guest.goto(publicUrl);
    await expect(guest.locator(".cb-slots button").first()).toBeVisible();
    await expect(guest.locator(".cb-day")).toHaveCount(7);
    await expect(guest.locator(".cb-zone")).toContainText("GMT+08:00");
    // Check the copied Saturday against the published slots, including the conversion from Shanghai to UTC.
    const saturday = new Date(Date.now() + 4 * 86_400_000);
    saturday.setUTCDate(saturday.getUTCDate() + 6 - saturday.getUTCDay());
    const date = saturday.toISOString().slice(0, 10);
    const booking = publicUrl.replace("/#/", "/workspace-api/");
    const response = await visitor.request.get(`${booking}?date=${date}&timeZone=Asia%2FShanghai&gridStart=${date}`);
    expect(response.ok()).toBe(true);
    const published = await response.json();
    expect(published.slots).toHaveLength(8);
    expect(Date.parse(published.slots[0].start)).toBe(Date.parse(`${date}T01:00:00Z`));
    expect(published.following[0].slots).toHaveLength(0);
    await info.attach("weekly-desktop", { body: await guest.screenshot(), contentType: "image/png" });
    const slot = guest.locator(".cb-slots button").first();
    await slot.click();
    await expect(guest.getByLabel("First name")).toBeFocused();
    await expect(guest.getByLabel(/Verification: What is/)).toBeVisible();
    await info.attach("weekly-dialog", { body: await guest.screenshot(), contentType: "image/png" });
    await guest.keyboard.press("Escape");
    await expect(guest.getByRole("dialog")).toHaveCount(0);
    for (const [width, count] of [[1024, 5], [768, 3], [390, 2]]) {
      await guest.setViewportSize({ width, height: 844 });
      await expect(guest.locator(".cb-day")).toHaveCount(count);
      expect(await guest.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }
    await info.attach("weekly-phone", { body: await guest.screenshot({ fullPage: true }), contentType: "image/png" });
    const selected = guest.locator(".cb-month [aria-pressed=true]");
    const current = await selected.getAttribute("data-date");
    await guest.getByRole("button", { name: "Next month" }).click();
    await expect(selected).not.toHaveAttribute("data-date", current!);
    await expect(selected).toHaveAttribute("data-date", /-01$/);
    await selected.focus();
    await guest.keyboard.press("ArrowRight");
    await expect(selected).toHaveAttribute("data-date", /-02$/);
    await expect(selected).toBeFocused();
  } finally {
    try { await visitor.close(); } finally { await server.stop(); }
  }
});
