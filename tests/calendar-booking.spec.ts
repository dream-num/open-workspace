import { expect, test } from "@playwright/test";
import type { AppointmentSchedule } from "@open-workspace/calendar-contracts/booking";
import { captureSmtp, mailText } from "../apps/api/src/testing-smtp";
import { CORE, freshServer, makeAdministrator, skipStarterPack } from "./support/first-run";

test.use({ timezoneId: "Asia/Tokyo" });

/* BP2: an organizer publishes their calendar. Two visitors see only free slots, book without an account,
 * and manage the winning reservation using the private link delivered by SMTP. */
test("BP2: a guest books a published time, receives its email and can cancel from the private link", async ({ browser, page }, info) => {
  test.setTimeout(120_000);
  const server = await freshServer(`${CORE},calendar,todos,rtc,meet,notifications,outbound`, "embedded");
  const relay = await captureSmtp();
  const visitors = await browser.newContext({ locale: "en-US", timezoneId: "UTC", viewport: { width: 1440, height: 900 } });
  const other = await browser.newContext({ locale: "en-US", timezoneId: "UTC", viewport: { width: 390, height: 844 } });
  const guest = await visitors.newPage(), phone = await other.newPage();
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await skipStarterPack(page);
    await expect(page.getByRole("heading", { name: "Your workspace is ready" })).toBeVisible();
    async function call<T>(id: string, input: object): Promise<T> {
      const response = await page.request.post(`${server.origin}/workspace-api/capabilities/${id}`, { data: input });
      expect(response.ok(), `${id} ${await response.text()}`).toBe(true);
      return response.json() as Promise<T>;
    }
    for (const [key, value] of Object.entries({ "outbound.route": "smtp", "outbound.smtp.host": "127.0.0.1", "outbound.smtp.port": relay.port,
      "outbound.smtp.security": "none", "outbound.from.address": "calendar@example.test" })) {
      await call("admin.setting.change", { key, value, expectedVersion: 0 });
    }
    const calendar = (await call<{ id: string; primary: boolean }[]>("calendar.calendar.list", {})).find(row => row.primary)!.id;
    const target = new Date(Date.now() + 4 * 86_400_000).toISOString().slice(0, 10);
    const weekday = new Date(`${target}T12:00:00Z`).getUTCDay() || 7;
    const settings = {
      title: "Office hours", includeInvitation: true, hostName: "Ada Lovelace", description: "Discuss your calendar question", timeZone: "UTC", durationMinutes: 30, minimumLeadMinutes: 0,
      advanceDays: 14, bufferMinutes: 0, windows: [{ weekday, startMinute: 540, endMinute: 570 }] };
    const schedules = () => call<AppointmentSchedule[]>("calendar.appointment.list", { calendar });
    await page.goto(`${server.origin}/#/calendar/week/${target}`);
    await page.getByRole("button", { name: "Create appointment schedule", exact: true }).click();
    const editor = page.getByRole("dialog");
    const next = editor.getByRole("button", { name: "Next", exact: true });
    await next.click();
    await expect(editor.getByLabel("Schedule title")).toBeFocused();
    await editor.getByLabel("Schedule title").fill(settings.title);
    await editor.getByLabel("Appointment duration", { exact: true }).selectOption("30");
    for (let i = 0; i < 5; i++) await editor.getByRole("button", { name: "Remove time period" }).last().click();
    const dayName = new Date(`${target}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });
    await editor.getByRole("group", { name: dayName, exact: true }).getByRole("button", { name: "Add a time period" }).click();
    await editor.getByLabel("Until", { exact: true }).fill("09:30");
    await editor.getByLabel("Time zone").selectOption("UTC");
    await editor.getByText("Scheduling window", { exact: true }).click();
    await editor.getByLabel("Minimum notice").fill("0");
    await editor.getByLabel("Maximum advance").fill("14");
    await next.click();
    await editor.getByText("Booking page name").click();
    await editor.getByLabel("Public host name").fill(settings.hostName);
    await editor.getByLabel("Add description").fill(settings.description);
    await editor.getByLabel("Video conferencing").selectOption("meet");
    await editor.getByText("Booking confirmations").click();
    await editor.getByLabel("Confirmation email").selectOption("invite");
    expect(await schedules()).toEqual([]);
    await editor.getByRole("button", { name: "Save draft" }).click();
    await expect(editor.getByText("Draft", { exact: true })).toBeVisible();
    const [draft] = await schedules();
    expect(draft).toMatchObject({ ...settings, conferencing: "meet" });
    expect(draft.publicId).toBeUndefined();
    await editor.getByRole("button", { name: "Publish booking page" }).click();
    const url = await editor.getByLabel("Public link for anyone to book").inputValue();
    const [schedule] = await schedules();
    const { publicId, version } = schedule;
    expect(url).toBe(`${server.origin}/#/bookings/${publicId}`);
    await editor.getByRole("button", { name: "Close" }).click();
    const preview = await page.context().newPage();
    const privateReads: string[] = [];
    preview.on("request", request => {
      const path = new URL(request.url()).pathname;
      if (path.startsWith("/workspace-api/") && !path.startsWith("/workspace-api/bookings/")) privateReads.push(path);
    });
    const published = preview.waitForRequest(request => request.method() === "GET" && request.url().includes(`/bookings/${publicId}?`));
    await preview.goto(url);
    expect((await (await published).allHeaders()).cookie).toBeUndefined();
    await expect(preview.getByRole("heading", { name: "Office hours" })).toBeVisible();
    await preview.locator(".cb-public header .pc-trigger").hover();
    await expect(preview.locator(".pc-popup")).toBeVisible();
    await preview.keyboard.press("Escape");
    expect(privateReads).toEqual([]);
    const session = preview.waitForRequest(request => new URL(request.url()).pathname === "/workspace-api/session");
    await preview.evaluate(() => { location.hash = "#/calendar"; });
    await session;
    await expect(preview.getByRole("heading", { name: "Office hours" })).toHaveCount(0);
    await preview.close();
    const switching = await page.context().newPage();
    await switching.addInitScript(() => { sessionStorage.setItem("booking-page-loads", String(Number(sessionStorage.getItem("booking-page-loads")) + 1)); });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    await switching.route("**/workspace-api/capabilities/localization.preferences.get", async route => { await held; await route.continue(); });
    const preferences = switching.waitForRequest(request => request.url().endsWith("/capabilities/localization.preferences.get"));
    try {
      await switching.goto(`${server.origin}/#/calendar`, { waitUntil: "domcontentloaded" });
      await preferences;
      await switching.evaluate(hash => { location.hash = hash; }, `#/bookings/${publicId}`);
    } finally { release(); }
    await expect(switching.getByRole("heading", { name: "Office hours" })).toBeVisible();
    expect(await switching.evaluate(() => sessionStorage.getItem("booking-page-loads"))).toBe("2");
    await switching.close();
    // Private HTTP hosts expose random bytes but need not expose the secure-context UUID convenience method.
    await guest.addInitScript(() => Object.defineProperty(crypto, "randomUUID", { value: undefined }));
    async function pickDate(visitor: typeof page) {
      const day = visitor.locator(`button[data-date="${target}"]`);
      await day.click();
      await expect(day).toHaveAttribute("aria-pressed", "true");
    }
    for (const visitor of [guest, phone]) {
      await visitor.goto(url);
      await expect(visitor.getByRole("heading", { name: "Office hours" })).toBeVisible();
      await expect(visitor.getByRole("heading", { name: "Ada Lovelace" })).toBeVisible();
      await expect(visitor.locator(".cb-month td button")).toHaveCount(42);
      await pickDate(visitor);
    }
    await expect(guest.locator(".cb-day")).toHaveCount(7);
    await expect(phone.locator(".cb-day")).toHaveCount(2);
    await phone.getByRole("button", { name: "Next day" }).click();
    await expect(phone.getByRole("status")).toHaveText("No availability during these days");
    await phone.getByRole("button", { name: "Jump to the next bookable date" }).click();
    await expect(phone.locator(".cb-slots button")).toBeVisible();
    await phone.reload();
    await pickDate(phone);
    await guest.getByLabel("Time zone").selectOption("America/New_York");
    await expect(guest.locator(".cb-slots button")).toHaveText(/(?:4|5):00/);
    await expect(phone.locator(".cb-slots button")).toHaveText(/9:00/);
    await info.attach("public-booking-hours", { body: await guest.screenshot(), contentType: "image/png" });
    await info.attach("public-booking-phone", { body: await phone.screenshot({ fullPage: true }), contentType: "image/png" });
    const measures = await Promise.all([guest, phone].map(async visitor => ({
      panel: (await visitor.locator(".cb-calendar").boundingBox())!.width,
      slot: (await visitor.locator(".cb-slots button").boundingBox())!.height,
    })));
    expect(measures).toEqual([{ panel: 1392, slot: 40 }, { panel: 374, slot: 40 }]);
    await info.attach("public-booking-measures", { body: JSON.stringify(measures), contentType: "application/json" });
    expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    async function solveVerification(visitor: typeof page) {
      const label = visitor.locator("label", { hasText: /What is \d+ \+ \d+\?/ });
      await expect(label).toBeVisible();
      const text = await label.textContent() ?? "";
      const match = /What is (\d+) \+ (\d+)\?/.exec(text);
      expect(match, text).not.toBeNull();
      const answer = String(Number(match![1]) + Number(match![2]));
      await label.locator("input").fill(answer);
    }
    async function selectTime(visitor: typeof page, email: string) {
      await visitor.locator(".cb-slots button").focus();
      await visitor.keyboard.press("Enter");
      await expect(visitor.getByLabel("First name")).toBeFocused();
      await visitor.getByLabel("First name").fill("A");
      await visitor.getByLabel("Last name").fill("guest");
      await visitor.getByLabel("Email address").fill(email);
      await solveVerification(visitor);
    }
    await selectTime(guest, "guest@example.test");
    await info.attach("booking-contact", { body: await guest.screenshot(), contentType: "image/png" });
    const longer = { ...settings, durationMinutes: 60, windows: [{ weekday, startMinute: 540, endMinute: 600 }] };
    const changed = await call<{ version: number }>("calendar.appointment.update", { calendar, id: schedule.id, expectedVersion: version, settings: longer });
    await guest.getByRole("button", { name: "Book", exact: true }).click();
    await expect(guest.getByRole("alert")).toHaveText(/Choose an available time/);
    await expect(guest.getByText("60 min appointments")).toBeVisible();
    expect(relay.received.filter(mail => mail.to === "guest@example.test")).toHaveLength(0);
    await guest.locator(".cb-slots button").click();
    await solveVerification(guest);
    await phone.reload();
    await pickDate(phone);
    await expect(phone.getByText("60 min appointments")).toBeVisible();
    await selectTime(phone, "second@example.test");
    const attempts: string[] = [];
    await guest.route(`${server.origin}/workspace-api/bookings/${publicId}`, async route => {
      if (route.request().method() === "POST") {
        attempts.push(route.request().postDataJSON().requestId);
        if (attempts.length === 1) {
          // Calendar accepted the appointment but the guest did not receive its HTTP response.
          const committed = await route.fetch();
          expect(committed.ok()).toBe(true);
          await route.abort("failed");
          return;
        }
      }
      await route.continue();
    });
    await guest.getByRole("button", { name: "Book", exact: true }).click();
    await expect(guest.getByRole("alert")).toHaveText(/Try again/);
    await phone.getByRole("button", { name: "Book", exact: true }).click();
    await expect(phone.getByRole("alert")).toHaveText(/Choose an available time/);
    await expect(phone.getByRole("status")).toHaveText(/No availability/);
    // A subsequent organizer edit must not destroy the existing receipt for this already committed request.
    const updated = await call<{ version: number }>("calendar.appointment.update", { calendar, id: schedule.id, expectedVersion: changed.version, settings: { ...longer, description: "Updated hours" } });
    await guest.getByRole("button", { name: "Book", exact: true }).click();
    await expect(guest.getByRole("heading", { name: "Booking confirmed" })).toBeVisible();
    expect((await guest.getByRole("dialog", { name: "Booking confirmed" }).boundingBox())?.width).toBe(400);
    await expect(guest.getByRole("dialog").locator('a[href*="/meet/"]')).toHaveCount(0);
    await info.attach("booking-confirmed", { body: await guest.screenshot(), contentType: "image/png" });
    await guest.getByRole("button", { name: "Close" }).click();
    await expect(guest.getByRole("status")).toHaveText(/No availability/);
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toBe(attempts[0]);
    await expect.poll(() => relay.received.filter(mail => mail.to === "guest@example.test").length).toBe(1);
    const plain = mailText(relay.received.find(mail => mail.to === "guest@example.test")!.data);
    const meeting = plain.split(/\r?\n/).find(line => line.startsWith(`${server.origin}/#/meet/`))!;
    expect(meeting).toMatch(/#\/meet\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/);
    await call("localization.preferences.update", { changes: { timeZone: { value: "UTC", expectedVersion: 0 } } });
    await page.goto(`${server.origin}/#/calendar/day/${target}`);
    await page.getByRole("button", { name: /^Office hours,/ }).click();
    const attached = page.getByRole("dialog").getByRole("link", { name: "Open meeting" });
    await expect(attached).toHaveAttribute("href", new URL(meeting).hash);
    await info.attach("booking-calendar-event", { body: await page.screenshot(), contentType: "image/png" });
    await attached.click();
    await expect(page).toHaveURL(meeting);
    await expect(page.getByRole("heading", { name: "Office hours" })).toBeVisible();
    const join = page.getByRole("button", { name: "Join now" });
    await expect(join).toBeVisible();
    await info.attach("booking-meet-lobby", { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
    await join.click();
    await expect(page.getByTestId("tile")).toHaveCount(1);
    await info.attach("booking-meet-room", { body: await page.screenshot(), contentType: "image/png" });
    await page.getByRole("button", { name: "Leave call" }).click();
    // The 9–10 appointment already exists. Widening the window distinguishes a buffer from a full day or a date outside the horizon.
    const morning = { ...longer, windows: [{ weekday, startMinute: 540, endMinute: 720 }] };
    let revision = updated.version;
    async function availableWith(limits: { bufferMinutes?: number; dailyLimit?: number; minimumLeadMinutes?: number; advanceDays?: number }) {
      const answer = await call<{ version: number }>("calendar.appointment.update", { calendar, id: schedule.id, expectedVersion: revision, settings: { ...morning, ...limits } });
      revision = answer.version;
      await phone.reload();
      const requested = phone.waitForResponse(response => {
        const u = new URL(response.url());
        return u.pathname === `/workspace-api/bookings/${publicId}` && u.searchParams.get("date") === target;
      });
      await pickDate(phone);
      expect((await requested).ok()).toBe(true);
    }
    const available = phone.locator(".cb-slots button");
    await availableWith({});
    await expect(available).toHaveText([/^10:00/, /^11:00/]);
    await availableWith({ bufferMinutes: 15 });
    await expect(available).toHaveText([/^11:00/]);
    for (const limits of [{ minimumLeadMinutes: 7 * 24 * 60 }, { advanceDays: 1 }, { dailyLimit: 1 }]) {
      await availableWith(limits);
      await expect(phone.getByRole("status")).toHaveText("No availability during these days");
      await expect(available).toHaveCount(0);
    }
    const manage = plain.split(/\r?\n/).find(line => line.startsWith(`${server.origin}/#/bookings/manage/`))!;
    expect(manage).toBeTruthy();
    await guest.goto(manage);
    await expect(guest.getByRole("heading", { name: "Upcoming appointment" })).toBeVisible();
    await expect(guest.getByRole("link", { name: "Join with Open Meet" })).toHaveAttribute("href", "/" + new URL(meeting).hash);
    await expect(guest.getByRole("dialog")).toContainText("guest@example.test");
    await expect(guest.locator(".cb-month")).toBeVisible();
    await info.attach("booking-manage", { body: await guest.screenshot(), contentType: "image/png" });
    await guest.getByRole("button", { name: "Cancel appointment", exact: true }).click();
    await expect(guest.getByRole("button", { name: "Dismiss" })).toBeFocused();
    expect((await guest.getByRole("dialog", { name: "Cancel appointment?" }).boundingBox())?.width).toBe(280);
    expect((await guest.getByRole("button", { name: "Dismiss" }).boundingBox())!.height).toBeGreaterThanOrEqual(40);
    await info.attach("booking-cancel-question", { body: await guest.screenshot(), contentType: "image/png" });
    await guest.getByRole("button", { name: "Dismiss" }).click();
    await guest.getByRole("button", { name: "Cancel appointment", exact: true }).click();
    await guest.getByRole("button", { name: "Confirm" }).click();
    await expect(guest.getByRole("heading", { name: "Appointment cancelled" })).toBeVisible();
    await expect(guest.locator(".cb-appointment s")).toHaveText("Office hours");
    await info.attach("booking-cancelled", { body: await guest.screenshot(), contentType: "image/png" });
    await guest.reload();
    await expect(guest.getByRole("heading", { name: "Appointment cancelled" })).toBeVisible();
    await guest.getByRole("button", { name: "Book another appointment" }).click();
    await expect(guest).toHaveURL(url);
    await expect(guest.getByRole("dialog")).toHaveCount(0);
    const messages = () => relay.received.filter(mail => mail.to === "guest@example.test");
    await expect.poll(() => messages().length).toBe(2);
    const [invite, cancellation] = messages().map(mail => {
      const part = mail.data.split("Content-Type: text/calendar;")[1];
      return Buffer.from(part.split("\r\n\r\n")[1].split("\r\n--")[0], "base64").toString("utf8").replace(/\r\n /g, "");
    });
    expect(invite).toContain("METHOD:REQUEST");
    expect(invite).toContain("LOCATION:" + meeting);
    expect(invite).toContain("mailto:guest@example.test");
    expect(invite).not.toContain("/manage/");
    expect(cancellation).toContain("METHOD:CANCEL");
    expect(cancellation).toContain("STATUS:CANCELLED");
    expect(cancellation).toContain(invite.match(/UID:[^\r\n]+/)![0]);
    await phone.reload();
    await pickDate(phone);
    await expect(available).toHaveText([/^9:00/, /^10:00/, /^11:00/]);
    await page.goto(`${server.origin}/#/calendar/week/${target}`);
    await page.getByRole("button", { name: "Booking pages", exact: true }).click();
    await editor.getByRole("button", { name: "Edit schedule" }).click();
    await expect(editor.getByLabel("Until", { exact: true })).toHaveValue("12:00");
    await editor.getByLabel("Until", { exact: true }).fill("10:00");
    await next.click();
    await expect(editor.getByLabel("Video conferencing")).toHaveValue("meet");
    await editor.getByLabel("Video conferencing").selectOption("none");
    await editor.getByText("Booking confirmations").click();
    await expect(editor.getByLabel("Confirmation email")).toHaveValue("invite");
    await editor.getByLabel("Confirmation email").selectOption("text");
    await editor.getByRole("button", { name: "Update public page" }).click();
    await expect(editor.getByLabel("Public link for anyone to book")).toHaveValue(url);
    expect((await schedules())[0]).toMatchObject({ publicId, conferencing: "none", includeInvitation: false, windows: longer.windows });
    await editor.getByRole("button", { name: "Close" }).click();
    await phone.reload();
    await pickDate(phone);
    await expect(available).toHaveCount(1);
    await expect(phone.getByText(/Open Meet/)).toHaveCount(0);
    await selectTime(phone, "offline@example.test");
    await phone.getByRole("button", { name: "Book", exact: true }).click();
    await expect(phone.getByRole("heading", { name: "Booking confirmed" })).toBeVisible();
    await info.attach("booking-phone-confirmed", { body: await phone.screenshot(), contentType: "image/png" });
    const offline = () => relay.received.find(mail => mail.to === "offline@example.test");
    await expect.poll(() => Boolean(offline())).toBe(true);
    expect(mailText(offline()!.data)).not.toContain("/#/meet/");
    expect(offline()!.data).not.toContain("Content-Type: text/calendar");
    await page.goto(`${server.origin}/#/calendar/day/${target}`);
    const entry = page.getByRole("button", { name: /^Office hours,/ });
    const details = page.getByRole("dialog");
    async function expectDayCard() {
      await expect(details).toContainText("offline@example.test");
      await expect.poll(async () => {
        const panel = (await page.locator(".cal-panel").boundingBox())!;
        const event = (await entry.boundingBox())!;
        const card = (await details.boundingBox())!;
        const top = Math.max(16, Math.min(event.y, page.viewportSize()!.height - 16 - card.height));
        return Math.max(Math.abs(card.x + card.width / 2 - panel.x - panel.width / 2), Math.abs(card.y - top));
      }).toBeLessThanOrEqual(1);
    }
    await entry.click({ position: { x: 36, y: 10 } });
    await expectDayCard();
    await page.keyboard.press("Escape");
    await expect(details).toBeHidden();
    await entry.click({ position: { x: (await entry.boundingBox())!.width - 36, y: 10 } });
    await expectDayCard();
    await expect(page.getByRole("dialog").getByRole("link", { name: "Open meeting" })).toHaveCount(0);
    await info.attach("booking-calendar-no-video", { body: await page.screenshot(), contentType: "image/png" });
    await page.setViewportSize({ width: 1440, height: 1024 });
    await expectDayCard();
    await page.keyboard.press("Escape");
    await expect(details).toBeHidden();
    await entry.press("Enter");
    await expectDayCard();
    await page.keyboard.press("Escape");
    // The evening card stays against the bottom inset. A midday event has room to track the scroll.
    await call("calendar.event.create", { title: "Midday review", time: {
      kind: "zoned", start: `${target}T12:00`, end: `${target}T13:00`, timeZone: "UTC",
    } });
    await page.reload();
    const midday = page.getByRole("button", { name: /^Midday review,/ });
    await midday.click();
    await expect(details).toContainText("Midday review");
    const initialTop = (await midday.boundingBox())!.y;
    await page.locator(".cal-scroll").evaluate(grid => { grid.scrollTop -= 96; });
    await expect.poll(async () => (await midday.boundingBox())!.y).toBe(initialTop + 96);
    await expect.poll(async () => (await details.boundingBox())!.y).toBe(initialTop + 96);
    await info.attach("booking-calendar-scrolled", { body: await page.screenshot(), contentType: "image/png" });
    await page.keyboard.press("Escape");
    await page.goto(`${server.origin}/#/calendar/week/${target}`);
    await entry.click();
    await expect(details).toContainText("offline@example.test");
    const weekCard = (await details.boundingBox())!, weekEvent = (await entry.boundingBox())!;
    const gap = Math.max(weekCard.x - weekEvent.x - weekEvent.width, weekEvent.x - weekCard.x - weekCard.width);
    expect(Math.abs(gap - 12)).toBeLessThanOrEqual(1);
    await info.attach("booking-calendar-week", { body: await page.screenshot(), contentType: "image/png" });
  } finally {
    try { await Promise.all([visitors.close(), other.close(), page.close()]); }
    finally { try { await server.stop(); } finally { await relay.close(); } }
  }
});
