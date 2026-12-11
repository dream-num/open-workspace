import { randomBytes } from "node:crypto";
import type { TestContext } from "node:test";
import { expect, test, type Page } from "@playwright/test";
import { mediaStandIn } from "../apps/api/src/rtc-media.testing.ts";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";

/*
 * Attend for me, end to end in Chrome (MA10; docs/requirements-agent-host.md: AGH-190 to AGH-193; HAT-65 to HAT-67):
 * - Calendar "Send my agent" RSVP with prepared update, host attending badge (without private update), guest disabled.
 * - Meet lobby planned attending list, auto-join with "Attending for <Name>" badge, host "Give floor" button,
 *   host "Allow attending agents" toggle dismissing active attending agents, and strictly private notes on Meet home.
 */

const MODULES = `${WITH_AI},calendar,rtc,meet`;

async function standIn() {
  const closing: (() => unknown)[] = [];
  const secret = randomBytes(32).toString("hex");
  const media = await mediaStandIn({ after: (close: () => unknown) => { closing.push(close); } } as unknown as TestContext, secret);
  return { url: media.url, secret, async close() { for (const close of closing) await close(); } };
}

async function signInAdmin(page: Page, link: string) {
  await page.goto(link);
  await makeAdministrator(page);
  await expect(page.getByRole("button", { name: "Open the workspace" }).or(page.getByLabel("Provider")).first()).toBeVisible({ timeout: 60_000 });
}

async function signInInvited(page: Page, inviteLink: string, name: string) {
  await page.goto(inviteLink);
  await page.getByLabel("Your name").fill(name);
  await page.getByRole("button", { name: "Use a password instead" }).click();
  await page.getByLabel("Create a password").fill("harbor lantern afternoon orchard");
  await page.getByLabel("Confirm", { exact: true }).fill("harbor lantern afternoon orchard");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("heading", { name: `Welcome, ${name}` })).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Enter workspace" }).click();
  await expect(page.getByRole("button", { name: new RegExp(`^Account: ${name}`) })).toBeVisible({ timeout: 30_000 });
}

async function call<T = any>(page: Page, origin: string, id: string, input: object): Promise<T> {
  const response = await page.request.post(`${origin}/workspace-api/capabilities/${id}`, { data: input });
  expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
  return await response.json() as T;
}

async function openAgent(page: Page, origin: string, name: string): Promise<{ label: string }> {
  const current = await call<{ version: number }>(page, origin, "copilot.agent.get", {});
  return call<{ label: string }>(page, origin, "copilot.agent.update", { name, expectedVersion: current.version });
}

test("Calendar RSVP 'Send my agent', Meet attending badge & floor control, host toggle, and private notes (HAT-65 to HAT-67)", async ({ browser, page }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const media = await standIn();
  const server = await freshServer(MODULES, "embedded", {
    WORKSPACE_TESTING: "1",
    WORKSPACE_RTC_MEDIA_URL: media.url,
    WORKSPACE_RTC_MEDIA_SECRET: media.secret,
  });
  const graceContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const gracePage = await graceContext.newPage();
  const gusContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const gusPage = await gusContext.newPage();

  try {
    await signInAdmin(page, server.link);
    await openAgent(page, server.origin, "Mochi");

    // Invite Grace (member) and Gus (guest).
    const graceInvite = await call<{ link: string }>(page, server.origin, "organization.invitation.create", {
      email: "grace@example.com", role: "member", link: true,
    });
    const gusInvite = await call<{ link: string }>(page, server.origin, "organization.invitation.create", {
      email: "gus@example.com", role: "guest", link: true,
    });
    await signInInvited(gracePage, graceInvite.link, "Grace Hopper");
    const pico = await openAgent(gracePage, server.origin, "Pico");
    expect(pico.label).toBe("Pico · Grace Hopper's agent");
    await signInInvited(gusPage, gusInvite.link, "Gus Visitor");

    // Resolve member ids for Grace and Gus.
    const members = await call<{ userId: string; name: string }[]>(page, server.origin, "organization.member.list", {});
    const graceId = members.find((m) => m.name === "Grace Hopper")!.userId;
    const gusId = members.find((m) => m.name === "Gus Visitor")!.userId;

    // A future meeting offers a private brief after the event details have loaded.
    const { meeting } = await call(page, server.origin, "meet.meeting.create", {
      title: "Launch Readiness",
      invitees: [graceId, gusId],
    });
    const calendars = await call<{ id: string; primary: boolean }[]>(page, server.origin, "calendar.calendar.list", {});
    const primaryCal = calendars.find((c) => c.primary)!;
    // Place the event low in the day view in every browser time zone.
    const timeZone = await gracePage.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
    const day = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const agenda = `${server.origin}/#/calendar/day/${day}`;
    await call(page, server.origin, "calendar.event.create", {
      calendar: primaryCal.id,
      title: "Launch Readiness",
      time: { kind: "zoned", start: `${day}T18:00:00`, end: `${day}T19:00:00`, timeZone },
      attendees: [graceId, gusId],
      attachments: [{ type: "meet.meeting", id: meeting.id }],
    });

    // 1. Grace opens Calendar, responds "Send my agent" with a prepared update.
    await gracePage.goto(agenda);
    await gracePage.getByText("Launch Readiness").first().click({ timeout: 30_000 });
    const sendAgentBtn = gracePage.getByTestId("rsvp-send-agent");
    await expect(sendAgentBtn).toBeEnabled({ timeout: 15_000 });
    await expect(gracePage.getByRole("button", { name: "Enable private briefs before my meetings" })).toBeVisible();
    await expect(sendAgentBtn).toBeInViewport({ ratio: 1 });
    await sendAgentBtn.click();
    const updateField = gracePage.getByTestId("rsvp-agent-update");
    await expect(updateField).toBeVisible();
    await updateField.fill("Q4 launch checklist is signed off.");
    await gracePage.getByRole("button", { name: "Save update" }).click();
    await expect(gracePage.getByText(/Your agent will attend/)).toBeVisible({ timeout: 15_000 });

    // 2. Host Ada opens the same Calendar event: sees attending badge for Grace, NEVER Grace's private update text.
    await page.goto(agenda);
    await page.getByText("Launch Readiness").first().click({ timeout: 30_000 });
    await expect(page.getByTestId("guest-attending-agent")).toContainText("Pico · attending for Grace Hopper", { timeout: 15_000 });
    await expect(page.getByText("Q4 launch checklist is signed off.")).toHaveCount(0);

    // 3. Guest Gus opens the same Calendar event: "Send my agent" is disabled with a clear reason.
    await gusPage.goto(agenda);
    await gusPage.getByText("Launch Readiness").first().click({ timeout: 30_000 });
    await expect(gusPage.getByTestId("rsvp-send-agent")).toBeDisabled({ timeout: 15_000 });
    await expect(gusPage.getByTestId("rsvp-agent-reason")).toContainText("Guests cannot send a personal agent");

    // 4. Ada opens the Meet lobby: sees planned attending agent list, joins the call, and Pico auto-joins!
    await page.goto(new URL(meeting.link, server.origin).href);
    await expect(page.getByTestId("lobby-planned-attending")).toContainText("Pico · attending for Grace Hopper", { timeout: 15_000 });
    await page.getByRole("button", { name: "Join now" }).click();

    const attendingTile = page.locator('[data-kind="agent"][data-agent-role="attending"][data-testid="tile"]');
    await expect(attendingTile).toHaveCount(1, { timeout: 30_000 });
    await expect(attendingTile.getByTestId("attending-badge")).toHaveText("Attending for Grace Hopper");
    await expect(attendingTile.locator(".mh-mark")).toHaveText("AI");
    await expect(attendingTile.locator("video")).toHaveCount(0);

    // 5. People panel shows "Attending for Grace Hopper" and host "Give floor" button.
    await page.getByRole("button", { name: "People", exact: true }).click();
    const attendingRow = page.locator('.mp-person[data-kind="agent"][data-agent-role="attending"]');
    await expect(attendingRow.getByTestId("attending-for")).toHaveText("Attending for Grace Hopper");
    const floorBtn = attendingRow.getByTestId("give-floor-button");
    await expect(floorBtn).toHaveText("Give floor");
    await floorBtn.click();
    await expect(floorBtn).toHaveText("Return floor", { timeout: 15_000 });
    await expect(floorBtn).toHaveAttribute("aria-pressed", "true");

    // Post a human message directed at Grace so Pico records it into Grace's private notes.
    const liveCallId = (await call(page, server.origin, "meet.meeting.get", { code: meeting.code })).meeting.call.id as string;
    await call(page, server.origin, "meet.message.post", {
      call: liveCallId,
      text: "Grace, can you share the final checklist tomorrow?",
    });

    // 6. Host controls show "Allow attending agents" toggle; turning it off dismisses Pico cleanly!
    await page.getByRole("button", { name: "Host controls", exact: true }).click();
    const allowToggle = page.getByTestId("host-allow-attending");
    await expect(allowToggle).toBeChecked();
    await allowToggle.uncheck();
    await expect(attendingTile).toHaveCount(0, { timeout: 20_000 });

    // 7. Grace opens Meet home: sees her private attending notes with the captured question!
    await gracePage.goto(`${server.origin}/#/meet`);
    const notesSection = gracePage.getByTestId("attendee-notes-section");
    await expect(notesSection).toBeVisible({ timeout: 20_000 });
    await expect(notesSection).toContainText("Only visible to you");
    await expect(notesSection).toContainText("Launch Readiness");
    await expect(notesSection).toContainText("final checklist tomorrow");

    // Responsive check on phone viewport (390x844): no horizontal overflow.
    await gracePage.setViewportSize({ width: 390, height: 844 });
    await expect(gracePage.locator("html")).toHaveAttribute("data-form-factor", "mobile");
    await expect(gracePage.locator(".meet-phone")).toBeVisible();
    const overflow = await gracePage.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(overflow).toBe(false);

    // Host Ada opens Meet home: MUST NOT see Grace's private attending notes!
    await page.goto(`${server.origin}/#/meet`);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("attendee-notes-section")).toHaveCount(0);
  } finally {
    // Playwright may have closed these contexts already when the test timed out.
    await graceContext.close().catch(() => undefined);
    await gusContext.close().catch(() => undefined);
    await server.stop();
    await media.close();
  }
});
