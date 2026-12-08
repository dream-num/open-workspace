import { expect, test } from "@playwright/test";
import { captureSmtp, mailText } from "../apps/api/src/testing-smtp";
import { CORE, freshServer, makeAdministrator, skipStarterPack } from "./support/first-run";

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
      title: "Office hours", description: "Discuss your calendar question", timeZone: "UTC", durationMinutes: 30, minimumLeadMinutes: 0,
      advanceDays: 14, bufferMinutes: 0, windows: [{ weekday, startMinute: 540, endMinute: 570 }] };
    const schedule = await call<{ id: string; version: number }>("calendar.appointment.create", { calendar, settings });
    const { publicId, version } = await call<{ publicId: string; version: number }>("calendar.appointment.publish", { calendar, id: schedule.id, expectedVersion: schedule.version });
    const url = `${server.origin}/#/bookings/${publicId}`;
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
    for (const visitor of [guest, phone]) {
      await visitor.goto(url);
      await expect(visitor.getByRole("heading", { name: "Office hours" })).toBeVisible();
      await visitor.getByLabel("Date", { exact: true }).fill(target);
    }
    await guest.getByLabel("Time zone").selectOption("America/New_York");
    await expect(guest.locator(".cb-slots button")).toHaveText(/(?:4|5):00/);
    await expect(phone.locator(".cb-slots button")).toHaveText(/9:00/);
    await info.attach("public-booking-hours", { body: await guest.screenshot(), contentType: "image/png" });
    await info.attach("public-booking-phone", { body: await phone.screenshot(), contentType: "image/png" });
    const measures = await Promise.all([guest, phone].map(async visitor => ({
      panel: (await visitor.locator(".cb-panel").boundingBox())!.width,
      slot: (await visitor.locator(".cb-slots button").boundingBox())!.height,
    })));
    expect(measures).toEqual([{ panel: 864, slot: 44 }, { panel: 366, slot: 44 }]);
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
      await expect(visitor.getByLabel("Your name")).toBeFocused();
      await visitor.getByLabel("Your name").fill("A guest");
      await visitor.getByLabel("Email address").fill(email);
      await solveVerification(visitor);
    }
    await selectTime(guest, "guest@example.test");
    const longer = { ...settings, durationMinutes: 60, windows: [{ weekday, startMinute: 540, endMinute: 600 }] };
    const changed = await call<{ version: number }>("calendar.appointment.update", { calendar, id: schedule.id, expectedVersion: version, settings: longer });
    await guest.getByRole("button", { name: "Book appointment", exact: true }).click();
    await expect(guest.getByRole("alert")).toHaveText(/Choose an available time/);
    await expect(guest.getByText("60 minutes")).toBeVisible();
    expect(relay.received.filter(mail => mail.to === "guest@example.test")).toHaveLength(0);
    await guest.locator(".cb-slots button").click();
    await solveVerification(guest);
    await phone.reload();
    await phone.getByLabel("Date", { exact: true }).fill(target);
    await expect(phone.getByText("60 minutes")).toBeVisible();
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
    await guest.getByRole("button", { name: "Book appointment", exact: true }).click();
    await expect(guest.getByRole("alert")).toHaveText(/Try again/);
    await phone.getByRole("button", { name: "Book appointment", exact: true }).click();
    await expect(phone.getByRole("alert")).toHaveText(/Choose an available time/);
    await expect(phone.getByRole("status")).toHaveText(/No times are available/);
    // A subsequent organizer edit must not destroy the existing receipt for this already committed request.
    const updated = await call<{ version: number }>("calendar.appointment.update", { calendar, id: schedule.id, expectedVersion: changed.version, settings: { ...longer, description: "Updated hours" } });
    await guest.getByRole("button", { name: "Book appointment", exact: true }).click();
    await expect(guest.getByRole("heading", { name: "Appointment booked" })).toBeVisible();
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
    await attached.click();
    await expect(page).toHaveURL(meeting);
    await expect(page.getByRole("heading", { name: "Ready to join?" })).toBeVisible();
    await expect(page.getByText("Office hours", { exact: true })).toBeVisible();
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
      await phone.getByLabel("Date", { exact: true }).fill(target);
      expect((await requested).ok()).toBe(true);
    }
    const available = phone.locator(".cb-slots button");
    await availableWith({});
    await expect(available).toHaveText([/^10:00/, /^11:00/]);
    await availableWith({ bufferMinutes: 15 });
    await expect(available).toHaveText([/^11:00/]);
    for (const limits of [{ minimumLeadMinutes: 7 * 24 * 60 }, { advanceDays: 1 }, { dailyLimit: 1 }]) {
      await availableWith(limits);
      await expect(phone.getByRole("status")).toHaveText("No times are available on this date.");
      await expect(available).toHaveCount(0);
    }
    const manage = plain.split(/\r?\n/).find(line => line.startsWith(`${server.origin}/#/bookings/manage/`))!;
    expect(manage).toBeTruthy();
    await guest.goto(manage);
    await expect(guest.getByRole("heading", { name: "Your appointment" })).toBeVisible();
    await guest.getByRole("button", { name: "Cancel appointment", exact: true }).click();
    await guest.getByRole("button", { name: "Keep appointment" }).click();
    await guest.getByRole("button", { name: "Cancel appointment", exact: true }).click();
    await guest.getByRole("button", { name: "Yes, cancel appointment" }).click();
    await expect(guest.getByRole("heading", { name: "Appointment cancelled" })).toBeVisible();
    await guest.reload();
    await expect(guest.getByRole("heading", { name: "Appointment cancelled" })).toBeVisible();
    await phone.reload();
    await phone.getByLabel("Date", { exact: true }).fill(target);
    await expect(available).toHaveText([/^9:00/, /^10:00/, /^11:00/]);
  } finally {
    try { await Promise.all([visitors.close(), other.close(), page.close()]); }
    finally { try { await server.stop(); } finally { await relay.close(); } }
  }
});
