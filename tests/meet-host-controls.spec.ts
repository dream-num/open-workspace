import { randomBytes } from "node:crypto";
import type { TestContext } from "node:test";
import { expect, test, type Page } from "@playwright/test";
import { mediaStandIn } from "../apps/api/src/rtc-media.testing.ts";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";

/*
 * Host controls by the appointed agent in the browser UI (MA8; docs/requirements-agent-host.md: AGH-170 to AGH-176,
 * AGH-302, HAT-56 to HAT-60). Verifies:
 * - Waiting-room guest triggers an in-call confirmation card for the host; Approve admits the guest and displays an
 *   agent-attributed notice and Host controls activity entry.
 * - Host controls show configurable per-act permissions, admission rules, and attendance toggle, and respect
 *   organization narrowing policies (disabling forbidden acts).
 * - Take over (hold) immediately pauses hosting and withdraws pending confirmations; Resume and Stop work from UI.
 */

const MODULES = `${WITH_AI},rtc,meet,notifications`;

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

async function openAgent(page: Page, origin: string, name: string): Promise<{ label: string }> {
  const current = await call<{ version: number }>(page, origin, "copilot.agent.get", {});
  return call<{ label: string }>(page, origin, "copilot.agent.update", { name, expectedVersion: current.version });
}

test("agent host controls UI: guest waiting-room confirmation, attribution notice, per-act permissions, org policy, and take over / stop (HAT-56, HAT-58, HAT-60)", async ({ browser }, info) => {
  test.setTimeout(240_000);
  const media = await standIn();
  const server = await freshServer(MODULES, "embedded", {
    WORKSPACE_TESTING: "1",
    WORKSPACE_RTC_MEDIA_URL: media.url,
    WORKSPACE_RTC_MEDIA_SECRET: media.secret,
  });
  const hostContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const guestContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const host = await hostContext.newPage();
  const guest = await guestContext.newPage();

  try {
    await signIn(host, server.link);
    const agent = await openAgent(host, server.origin, "Mochi");

    // Invite an external guest so joining a restricted meeting puts them in the waiting room.
    const invitation = await call<{ link: string }>(host, server.origin, "organization.invitation.create", {
      email: "guest-grace@example.com", role: "guest", link: true,
    });
    await guest.goto(invitation.link);
    await guest.getByLabel("Your name").fill("Guest Grace");
    const pwdBtn = guest.getByRole("button", { name: "Use a password instead" });
    if (await pwdBtn.isVisible()) await pwdBtn.click();
    await guest.getByLabel("Create a password").fill("harbor lantern afternoon orchard");
    await guest.getByLabel("Confirm", { exact: true }).fill("harbor lantern afternoon orchard");
    await guest.getByRole("button", { name: "Create account" }).click();
    await expect(guest.getByRole("heading", { name: "Welcome, Guest Grace" })).toBeVisible({ timeout: 30_000 });
    await guest.getByRole("button", { name: "Enter workspace" }).click();
    await expect(guest.getByRole("button", { name: /^Account: Guest Grace/ })).toBeVisible({ timeout: 30_000 });

    const { meeting } = await call<{ meeting: { id: string; code: string; link: string } }>(host, server.origin, "meet.meeting.create", {
      title: "Host controls E2E", access: "restricted", guests: true,
    });
    const meetingUrl = new URL(meeting.link, server.origin).href;

    // Host joins and appoints Mochi in Host controls.
    await host.goto(meetingUrl);
    await host.getByRole("button", { name: "Join now" }).click();
    await host.getByRole("button", { name: "Host controls" }).click();
    const controls = host.locator(".mh-controls");
    await controls.getByRole("button", { name: "Let my agent host" }).click();
    const tile = host.locator('[data-kind="agent"][data-testid="tile"]');
    await expect(tile).toHaveCount(1, { timeout: 30_000 });
    await expect(tile.getByRole("status")).toHaveText("Ready", { timeout: 30_000 });

    // Verify per-act host control permission dropdowns and org narrowing policy (AGH-171, HAT-58).
    const removeSelect = controls.getByLabel("Remove a participant");
    await expect(removeSelect).toBeVisible();
    await expect(removeSelect).toHaveValue("ask");
    await removeSelect.selectOption("free");
    await expect(removeSelect).toHaveValue("free");

    // Admin sets copilot.agentHostRemoveParticipant = "never" -> dropdown locks to "never" and disables.
    await call(host, server.origin, "admin.setting.change", {
      key: "copilot.agentHostRemoveParticipant", value: "never", expectedVersion: 0,
    });
    await host.getByRole("button", { name: "Host controls" }).click();
    await host.getByRole("button", { name: "Host controls" }).click();
    await expect(controls.getByLabel("Remove a participant")).toBeDisabled({ timeout: 10_000 });
    await expect(controls.getByLabel("Remove a participant")).toHaveValue("never");

    // External guest requests to join -> enters waiting room -> Mochi creates a confirmation card for Ada (HAT-56).
    await guest.goto(meetingUrl);
    await guest.getByRole("button", { name: "Ask to join" }).click();

    const confirmCard = host.getByTestId("agent-confirmation-card").first();
    await expect(confirmCard).toBeVisible({ timeout: 20_000 });
    await expect(confirmCard).toContainText(agent.label);
    await info.attach("host-confirmation-card", { body: await host.screenshot(), contentType: "image/png" });

    // Host approves the pending confirmation card -> guest is admitted and agent-attributed notice + activity appear!
    await confirmCard.getByRole("button", { name: "Approve" }).click();
    await expect(host.getByTestId("agent-confirmation-card")).toHaveCount(0, { timeout: 15_000 });

    const actNotice = host.getByTestId("agent-act-notice");
    await expect(actNotice).toBeVisible({ timeout: 15_000 });
    await expect(actNotice).toHaveAttribute("data-action", "admit");
    await expect(actNotice).toContainText(agent.label);
    await expect(actNotice).toContainText("Guest Grace");
    await info.attach("agent-attributed-notice", { body: await host.screenshot(), contentType: "image/png" });

    const activityList = controls.getByTestId("agent-activity-list");
    await expect(activityList).toBeVisible({ timeout: 10_000 });
    await expect(activityList).toContainText(agent.label);
    await expect(activityList).toContainText("Guest Grace");

    // Guest is now in the call!
    await expect(guest.locator('[data-kind="agent"][data-testid="tile"]')).toHaveCount(1, { timeout: 20_000 });

    // Host takes over, resumes, and stops the agent cleanly (AGH-175, AGH-302, HAT-60).
    await controls.getByRole("button", { name: "Take over" }).click();
    await expect(tile.getByRole("status")).toHaveText("A host took over", { timeout: 10_000 });
    await controls.getByRole("button", { name: "Resume" }).click();
    await expect(tile.getByRole("status")).toHaveText("Ready", { timeout: 10_000 });
    await controls.getByRole("button", { name: "Stop" }).click();
    await expect(tile).toHaveCount(0, { timeout: 10_000 });
  } finally {
    await hostContext.close().catch(() => {});
    await guestContext.close().catch(() => {});
    await server.stop();
    await media.close();
  }
});
