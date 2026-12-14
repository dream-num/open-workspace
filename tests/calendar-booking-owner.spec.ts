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
    await page.goto(`${server.origin}/?ref=private-calendar#/calendar`);
    await page.getByRole("button", { name: "Create", exact: true }).click();
    await page.getByRole("menuitem", { name: "Appointment schedule" }).focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog");
    await expect(dialog).toHaveAccessibleName("Create appointment schedule");
    await dialog.getByLabel("Schedule title").fill("Book a review");
    await dialog.getByLabel("Public host name").fill("Ada Lovelace");
    await dialog.getByLabel("Add description").fill("A short meeting with the organizer");
    await expect(dialog.getByLabel("Appointment duration (minutes)")).toHaveValue("60");
    await expect(dialog.getByLabel("Maximum advance (days)")).toHaveValue("60");
    const weekdays = dialog.getByRole("combobox", { name: "Day", exact: true });
    await expect(weekdays).toHaveCount(5);
    for (let index = 0; index < 5; index++) {
      await expect(weekdays.nth(index)).toHaveValue(String(index + 1));
      await expect(dialog.getByLabel("From", { exact: true }).nth(index)).toHaveValue("09:00");
      await expect(dialog.getByLabel("Until", { exact: true }).nth(index)).toHaveValue("17:00");
    }
    for (let index = 0; index < 5; index++) await dialog.getByRole("button", { name: "Remove time period" }).last().click();
    await dialog.getByLabel("Appointment duration (minutes)").fill("30");
    await dialog.getByLabel("Maximum advance (days)").fill("21");
    await dialog.getByLabel("Daily limit").fill("2");
    await dialog.getByLabel("Buffer between appointments").fill("15");
    await dialog.getByLabel("Time zone").selectOption("UTC");
    await dialog.getByRole("button", { name: "Add a time period" }).click();
    await dialog.getByRole("combobox", { name: "Day", exact: true }).selectOption("2");
    await dialog.getByLabel("From", { exact: true }).fill("20:00");
    await dialog.getByLabel("Until", { exact: true }).fill("00:00");
    await dialog.getByRole("button", { name: "Add a time period" }).click();
    await dialog.getByRole("combobox", { name: "Day", exact: true }).last().selectOption("4");
    const desktop = await dialog.boundingBox();
    expect(desktop?.width).toBe(560);
    await info.attach("organizer-schedule", { body: await page.screenshot(), contentType: "image/png" });
    const calendar = await dialog.getByRole("combobox", { name: "Calendar", exact: true }).inputValue();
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
      await expect(dialog.getByRole("button", { name: "Add a time period" })).toBeDisabled();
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
    await dialog.getByRole("button", { name: "Update public page" }).click();
    await expect(dialog.getByRole("alert")).toBeVisible();
    expect((await list())[0].title).toBe("Another editor's review");
    await dialog.getByRole("button", { name: "Reload booking pages" }).click();
    await dialog.getByRole("button", { name: "Edit schedule" }).click();
    await expect(dialog.getByLabel("Schedule title")).toHaveValue("Another editor's review");
    await dialog.getByLabel("Schedule title").fill("Updated review");
    await dialog.getByRole("button", { name: "Remove time period" }).last().click();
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
    await page.goto(`${server.origin}/#/calendar`);
    await page.getByRole("button", { name: "Create appointment schedule", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Schedule title").fill("Product consultation");
    await dialog.getByLabel("Public host name").fill("Ada Lovelace");
    await dialog.getByLabel("Time zone").selectOption("Asia/Shanghai");
    await dialog.getByLabel("Video conferencing").selectOption("none");
    await dialog.getByLabel("Confirmation email").selectOption("invite");
    await info.attach("booking-settings", { body: await page.screenshot(), contentType: "image/png" });
    await dialog.getByRole("button", { name: "Save draft" }).click();
    await dialog.getByRole("button", { name: "Publish booking page" }).click();
    const guest = await visitor.newPage();
    await guest.goto(await dialog.getByLabel("Public link for anyone to book").inputValue());
    await expect(guest.locator(".cb-slots button").first()).toBeVisible();
    await expect(guest.locator(".cb-day")).toHaveCount(7);
    await expect(guest.locator(".cb-zone")).toContainText("GMT+08:00");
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
