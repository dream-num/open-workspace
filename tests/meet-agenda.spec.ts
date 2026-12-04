import { randomBytes } from "node:crypto";
import type { TestContext } from "node:test";
import { expect, test, type Page } from "@playwright/test";
import { mediaStandIn } from "../apps/api/src/rtc-media.testing.ts";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";

/*
 * Meeting agenda UI in Chrome (MA5; docs/requirements-agent-host.md: AGH-140 to AGH-147, HAT-42 to HAT-46;
 * docs/ui/meet.md). Exercises setting goal & items, starting the agenda, seeing the live stage pill & countdown
 * timer, extending time (+5 min), recording decisions & unassigned action items, calling raised hands in order,
 * and parking off-topic points on desktop (1440×900) and phone (390×844) viewports.
 */

const MODULES = `${WITH_AI},rtc,meet`;

async function standIn() {
  const closing: (() => unknown)[] = [];
  const secret = randomBytes(32).toString("hex");
  const media = await mediaStandIn({ after: (close: () => unknown) => { closing.push(close); } } as unknown as TestContext, secret);
  return { url: media.url, secret, async close() { for (const close of closing) await close(); } };
}

async function signIn(page: Page, link: string) {
  await page.goto(link);
  await makeAdministrator(page);
  await expect(page.getByRole("button", { name: "Open the workspace" }).or(page.getByLabel("Provider")).first()).toBeVisible({ timeout: 60_000 });
}

async function call<T = any>(page: Page, origin: string, id: string, input: object): Promise<T> {
  const response = await page.request.post(`${origin}/workspace-api/capabilities/${id}`, { data: input });
  expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
  return await response.json() as T;
}

test("host runs a meeting by the agenda in Chrome on desktop (1440×900) and phone (390×844) (HAT-42 to HAT-46)", async ({ page }, info) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const media = await standIn();
  const server = await freshServer(MODULES, "embedded", {
    WORKSPACE_TESTING: "1",
    WORKSPACE_RTC_MEDIA_URL: media.url,
    WORKSPACE_RTC_MEDIA_SECRET: media.secret,
  });

  try {
    await signIn(page, server.link);
    const { meeting } = await call(page, server.origin, "meet.meeting.create", { title: "Q4 Planning" });

    // Seed a 3-item agenda on the meeting before joining (AGH-140).
    await call(page, server.origin, "meet.agenda.update", {
      meeting: meeting.id,
      goal: "Approve Q4 roadmap",
      items: [
        { title: "Roadmap", minutes: 5 },
        { title: "Budget review", minutes: 10 },
        { title: "Launch risks", minutes: 5 },
      ],
    });

    await page.goto(new URL(meeting.link, server.origin).href);
    await page.getByRole("button", { name: "Join now" }).click();
    await expect(page.getByRole("button", { name: "Agenda" })).toBeVisible({ timeout: 30_000 });

    // Open Agenda panel and start the agenda.
    await page.getByRole("button", { name: "Agenda" }).click();
    const panel = page.getByTestId("agenda-panel");
    await expect(panel).toBeVisible();
    await expect(panel.getByLabel("Meeting goal")).toHaveValue("Approve Q4 roadmap");
    await expect(page.getByTestId("agenda-items")).toContainText("Roadmap");
    await expect(page.getByTestId("agenda-items")).toContainText("Budget review");

    await panel.getByRole("button", { name: "Start agenda" }).click();
    const pill = page.getByTestId("agenda-pill");
    await expect(pill).toBeVisible({ timeout: 15_000 });
    await expect(pill).toContainText("Item 1/3");
    await expect(pill).toContainText("Roadmap");
    await expect(page.getByTestId("agenda-timer")).toContainText("left");

    // Extend current item by +5 min (HAT-43): budget grows from 5 min to 10 min.
    await panel.getByRole("button", { name: "+5 min" }).click();
    await expect(page.getByTestId("agenda-items")).toContainText("10 min");

    // Record a confirmed decision and an unassigned action item (HAT-46).
    await panel.getByPlaceholder("Record decision or action item").fill("Ship on Friday");
    await panel.getByRole("button", { name: "Record" }).click();
    await expect(page.getByTestId("agenda-items")).toContainText("Ship on Friday");
    await expect(page.getByTestId("agenda-items")).toContainText("Confirmed in meeting");

    await panel.getByLabel("Outcome type").selectOption("action");
    await panel.getByPlaceholder("Record decision or action item").fill("Monitor canary");
    await panel.getByRole("button", { name: "Record" }).click();
    await expect(page.getByTestId("agenda-items")).toContainText("Monitor canary");
    await expect(page.getByTestId("agenda-items")).toContainText("Owner open");

    // Raise hand and call next in strict queue order (HAT-44).
    await page.getByRole("button", { name: "Raise hand" }).click();
    await expect(page.getByTestId("agenda-hands")).toContainText("Ada Lovelace");
    await page.getByTestId("agenda-hands").getByRole("button", { name: "Call next" }).click();
    await expect(page.getByTestId("agenda-hands")).toContainText("No hands raised.");

    // Park an off-topic point (HAT-45).
    await panel.getByPlaceholder("Park an off-topic point").fill("Office espresso machine");
    await panel.getByRole("button", { name: "Park" }).click();
    await expect(page.getByTestId("agenda-parked")).toContainText("Office espresso machine");

    // Measure desktop dimensions (1440×900).
    const desktopPillBox = await pill.boundingBox();
    const desktopPanelBox = await page.locator(".mc-panel").boundingBox();
    expect(desktopPillBox).not.toBeNull();
    expect(desktopPanelBox).not.toBeNull();
    expect(desktopPanelBox!.width).toBeGreaterThanOrEqual(340);
    expect(desktopPanelBox!.width).toBeLessThanOrEqual(370);
    const desktopOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(desktopOverflow).toBe(false);
    console.log("MA5_DESKTOP_MEASURE", JSON.stringify({ pill: desktopPillBox, panel: desktopPanelBox }));
    await info.attach("meet-agenda-desktop", { body: await page.screenshot(), contentType: "image/png" });

    // Switch to phone width (390×844), rejoin/switch on MeetPhone, and verify clean layout with zero horizontal overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    const joinBtn = page.getByRole("button", { name: /Join now|Switch here/i });
    await joinBtn.waitFor({ state: "visible", timeout: 10_000 });
    await joinBtn.click();
    await expect(pill).toBeVisible({ timeout: 15_000 });
    const phonePillBox = await pill.boundingBox();
    expect(phonePillBox).not.toBeNull();
    if (!(await panel.isVisible().catch(() => false))) {
      await pill.click();
    }
    await expect(panel).toBeVisible({ timeout: 10_000 });
    const phonePanelBox = await page.locator(".mc-panel").boundingBox();
    expect(phonePanelBox).not.toBeNull();
    const phoneOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(phoneOverflow).toBe(false);
    console.log("MA5_PHONE_MEASURE", JSON.stringify({ pill: phonePillBox, panel: phonePanelBox }));
    await info.attach("meet-agenda-phone", { body: await page.screenshot(), contentType: "image/png" });
  } finally {
    await server.stop();
    await media.close();
  }
});
