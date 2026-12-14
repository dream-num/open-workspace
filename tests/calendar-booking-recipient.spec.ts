import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { captureSmtp, mailText } from "../apps/api/src/testing-smtp";
import { CORE, freshServer, makeAdministrator, skipStarterPack } from "./support/first-run";

test("BP2: a verified recipient opens their confirmation in Calendar and cancels, while an unverified address keeps its guest link", async ({ browser, page }, info) => {
  test.setTimeout(120_000);
  const server = await freshServer(`${CORE},calendar,todos,rtc,meet,notifications,outbound`, "embedded");
  const relay = await captureSmtp();
  const member = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 900 } });
  const bob = await member.newPage();
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await skipStarterPack(page);
    await expect(page.getByRole("heading", { name: "Your workspace is ready" })).toBeVisible();
    const call = async <T>(id: string, input: object): Promise<T> => {
      const response = await page.request.post(`${server.origin}/workspace-api/capabilities/${id}`, { data: input });
      expect(response.ok(), `${id} ${await response.text()}`).toBe(true);
      return response.json();
    };
    for (const [key, value] of Object.entries({ "outbound.route": "smtp", "outbound.smtp.host": "127.0.0.1", "outbound.smtp.port": relay.port,
      "outbound.smtp.security": "none", "outbound.from.address": "calendar@example.test" })) {
      await call("admin.setting.change", { key, value, expectedVersion: 0 });
    }
    const calendar = (await call<{ id: string; primary: boolean }[]>("calendar.calendar.list", {})).find(value => value.primary)!.id;
    const date = new Date(Date.now() + 4 * 86_400_000).toISOString().slice(0, 10);
    const weekday = new Date(date).getUTCDay() || 7;
    const title = "Quarterly planning";
    const schedule = await call<{ id: string; version: number }>("calendar.appointment.create", { calendar, settings: { title, timeZone: "UTC",
      durationMinutes: 30, minimumLeadMinutes: 0, advanceDays: 14, bufferMinutes: 0, windows: [{ weekday, startMinute: 540, endMinute: 660 }] } });
    const published = await call<{ publicId: string; version: number }>("calendar.appointment.publish", { calendar, id: schedule.id, expectedVersion: schedule.version });
    const confirmation = async (hour: string, email: string) => {
      const challengeResponse = await member.request.post(`${server.origin}/workspace-api/bookings/${published.publicId}/challenge`, { data: {} });
      expect(challengeResponse.ok(), await challengeResponse.text()).toBe(true);
      const challenge = await challengeResponse.json() as { nonce: string; prompt: string; token: string };
      const match = /What is (\d+) \+ (\d+)\?/.exec(challenge.prompt);
      expect(match, challenge.prompt).not.toBeNull();
      const response = await member.request.post(`${server.origin}/workspace-api/bookings/${published.publicId}`, { data: {
        requestId: randomUUID(), expectedVersion: published.version, start: `${date}T${hour}:00Z`, email, name: "Visitor",
        challenge: { nonce: challenge.nonce, token: challenge.token, answer: String(Number(match![1]) + Number(match![2])) },
      } });
      expect(response.ok(), await response.text()).toBe(true);
      const mailbox = () => relay.received.find(m => m.to === email && mailText(m.data).includes("Manage with your verified workspace account:"));
      await expect.poll(() => Boolean(mailbox())).toBe(true);
      const lines = mailText(mailbox()!.data).split(/\r?\n/);
      const signed = lines.find(line => line.startsWith(`${server.origin}/#/calendar/booking/`))!;
      const guest = lines.find(line => line.startsWith(`${server.origin}/#/bookings/manage/`))!;
      expect(signed).toMatch(/\/booking\/[a-f0-9-]{36}$/);
      expect(guest).toMatch(/\/manage\/[\w-]{43}$/);
      return { signed, guest };
    };
    const adaBooking = await confirmation("09:00", "ada@example.com");
    const bobBooking = await confirmation("10:00", "bob@example.test");
    const invitation = await call<{ link: string }>("organization.invitation.create", { email: "bob@example.test", link: true });
    await bob.goto(invitation.link);
    await bob.getByLabel("Your name").fill("Bob Partner");
    const password = bob.getByRole("button", { name: "Use a password instead" });
    if (await password.isVisible()) await password.click();
    await bob.getByLabel("Create a password").fill("orchard river pebble silver");
    await bob.getByLabel("Confirm", { exact: true }).fill("orchard river pebble silver");
    await bob.getByRole("button", { name: "Create account" }).click();
    await expect.poll(async () => (await (await bob.request.get(server.origin + "/workspace-api/session")).json()).principal?.user?.name).toBe("Bob Partner");
    // A bearer invitation signs the member in without asserting they own its email address.
    for (const [visitor, link] of [[page, bobBooking.signed], [bob, bobBooking.signed]] as const) {
      await visitor.goto(link);
      await expect(visitor.getByRole("alert")).toContainText("Only the verified recipient");
      await expect(visitor.getByText(title, { exact: true })).toHaveCount(0);
      await expect(visitor.getByRole("button", { name: "Cancel appointment" })).toHaveCount(0);
    }
    await page.goto(adaBooking.signed);
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
    await expect(page.getByText(adaBooking.signed.split("/").pop()!, { exact: false })).toBeVisible();
    await info.attach("verified-recipient-appointment", { body: await page.screenshot(), contentType: "image/png" });
    await page.getByRole("button", { name: "Cancel appointment", exact: true }).click();
    await expect(page.getByRole("button", { name: "Dismiss" })).toBeFocused();
    await page.getByRole("button", { name: "Confirm" }).click();
    await expect(page.getByRole("heading", { name: "Appointment cancelled" })).toBeVisible();
    await bob.goto(adaBooking.guest);
    await expect(bob.getByRole("heading", { name: "Appointment cancelled" })).toBeVisible();
    await bob.goto(bobBooking.guest);
    await expect(bob.getByRole("heading", { name: title })).toBeVisible();
    await expect(bob.getByRole("button", { name: "Cancel appointment" })).toBeVisible();
    await bob.getByRole("link", { name: "Join with Open Meet" }).click();
    await expect(bob.getByRole("heading", { name: title })).toBeVisible();
    await page.goto(bob.url());
    await page.getByRole("button", { name: "Join now" }).click();
    await expect(page.getByTestId("tile")).toHaveCount(1);
    await bob.getByRole("button", { name: "Join now" }).click();
    await expect(page.getByTestId("tile")).toHaveCount(2);
    await expect(bob.getByTestId("tile")).toHaveCount(2);
    await info.attach("booking-meet-together", { body: await bob.screenshot(), contentType: "image/png" });
  } finally {
    try { await member.close(); } finally {
      try { await server.stop(); } finally { await relay.close(); }
    }
  }
});
