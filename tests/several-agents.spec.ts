import { randomBytes } from "node:crypto";
import type { TestContext } from "node:test";
import { expect, test, type Page } from "@playwright/test";
import { mediaStandIn } from "../apps/api/src/rtc-media.testing.ts";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";

/*
 * Several agents in one meeting, as people see them (AX5; docs/requirements-agent-host.md: AGH-025, HAT-13).
 * One hosting agent and an attending agent join the same call with distinct role metadata, AI marks, and zero video,
 * while a second hosting appointment is cleanly refused.
 */

const MODULES = `${WITH_AI},rtc,meet`;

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

async function signInMember(page: Page, inviteLink: string, name: string) {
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

test("one hosting agent and one attending agent show distinct badges in Meet while a second hosting agent is refused (HAT-13)", async ({ browser, page }, info) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const media = await standIn();
  const server = await freshServer(MODULES, "embedded", {
    WORKSPACE_TESTING: "1",
    WORKSPACE_RTC_MEDIA_URL: media.url,
    WORKSPACE_RTC_MEDIA_SECRET: media.secret,
  });
  const graceContext = await browser.newContext();
  const gracePage = await graceContext.newPage();
  try {
    await signInAdmin(page, server.link);
    const mochi = await openAgent(page, server.origin, "Mochi");
    expect(mochi.label).toBe("Mochi · Ada Lovelace's agent");

    // Invite Grace as a member and give her a named Workspace Agent.
    const invitation = await call<{ link: string }>(page, server.origin, "organization.invitation.create", {
      email: "grace@example.com", role: "member", link: true,
    });
    await signInMember(gracePage, invitation.link, "Grace Hopper");
    const pico = await openAgent(gracePage, server.origin, "Pico");
    expect(pico.label).toBe("Pico · Grace Hopper's agent");

    // Ada creates a meeting inviting Grace, appoints Mochi as host from the lobby, and joins the call.
    const members = await call<{ userId: string; name: string }[]>(page, server.origin, "organization.member.list", {});
    const graceId = members.find((m) => m.name === "Grace Hopper")!.userId;
    const { meeting } = await call(page, server.origin, "meet.meeting.create", { title: "Multi-agent review", invitees: [graceId] });
    await page.goto(new URL(meeting.link, server.origin).href);
    await page.locator(".mg-agent-card").getByRole("button", { name: "Appoint" }).click();
    await expect(page.locator(".mg-agent")).toContainText("will host this meeting");
    await page.getByRole("button", { name: "Join now" }).click();

    const hostTile = page.locator('[data-kind="agent"][data-agent-role="host"][data-testid="tile"]');
    await expect(hostTile).toHaveCount(1, { timeout: 30_000 });
    await expect(hostTile.getByRole("status")).toHaveText("Ready", { timeout: 30_000 });

    const callId = (await call(page, server.origin, "meet.meeting.get", { code: meeting.code })).meeting.call.id as string;

    // Grace (absent invitee) tries to appoint a second hosting agent (refused), then sends Pico as an attending agent.
    const duplicateHost = await gracePage.request.post(`${server.origin}/workspace-api/capabilities/meet.agent.appoint`, {
      data: { call: callId },
    });
    expect(duplicateHost.status()).toBe(403);

    const appointedAttending = await call<{ delegation: { id: string } }>(gracePage, server.origin, "meet.agent.appoint", {
      call: callId, role: "attending",
    });
    expect(appointedAttending.delegation.id).toBeTruthy();

    // Meet stage displays both agents with distinct roles, AI badges, and zero <video>.
    const attendingTile = page.locator('[data-kind="agent"][data-agent-role="attending"][data-testid="tile"]');
    await expect(attendingTile).toHaveCount(1, { timeout: 30_000 });
    await expect(attendingTile.locator(".mc-name")).toHaveText(pico.label);
    await expect(attendingTile.locator(".mh-mark")).toHaveText("AI");
    await expect(attendingTile.locator("video")).toHaveCount(0);
    await expect(attendingTile.getByRole("status")).toHaveText("Ready", { timeout: 30_000 });
    await expect(page.locator('[data-kind="agent"][data-testid="tile"]')).toHaveCount(2);
    // Only the hosting agent appears in the top hosting pill.
    await expect(page.locator(".mc-agent-pill")).toHaveText(`AI${mochi.label} is hosting`);

    // People panel clearly distinguishes Hosting vs Attending badges.
    await page.getByRole("button", { name: "People", exact: true }).click();
    const hostRow = page.locator('.mp-person[data-kind="agent"][data-agent-role="host"]');
    const attendingRow = page.locator('.mp-person[data-kind="agent"][data-agent-role="attending"]');
    await expect(hostRow).toContainText(mochi.label);
    await expect(hostRow.locator(".mh-mark")).toHaveText("AI");
    await expect(hostRow.locator("small")).toHaveText("Co-host · Hosting · Ready");
    await expect(attendingRow).toContainText(pico.label);
    await expect(attendingRow.locator(".mh-mark")).toHaveText("AI");
    await expect(attendingRow.locator("small")).toHaveText("Attending · Ready");
    await info.attach("several-agents-desktop", { body: await page.screenshot(), contentType: "image/png" });

    // API snapshot confirms role + floor coordination.
    const state = await call(page, server.origin, "meet.agent.get", { call: callId });
    expect(state.agents.map((a: { role: string }) => a.role)).toEqual(["host", "attending"]);
    expect(state.floor.role).toBe("host");

    const granted = await call(page, server.origin, "meet.agent.floor", { call: callId, delegation: appointedAttending.delegation.id });
    expect(granted.floor.role).toBe("attending");
    const released = await call(page, server.origin, "meet.agent.floor", { call: callId });
    expect(released.floor.role).toBe("host");

    // Check phone viewport has no overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    const attendingBox = (await attendingRow.boundingBox())!;
    expect(attendingBox.x).toBeGreaterThanOrEqual(0);
    expect(attendingBox.x + attendingBox.width).toBeLessThanOrEqual(390);
    await info.attach("several-agents-phone", { body: await page.screenshot(), contentType: "image/png" });

    // Stopping Pico leaves Mochi hosting uninterrupted.
    await call(gracePage, server.origin, "meet.agent.stop", { call: callId, role: "attending" });
    await expect(attendingTile).toHaveCount(0, { timeout: 10_000 });
    await expect(hostTile).toHaveCount(1);
    await expect(page.locator(".mc-agent-pill")).toHaveText(`AI${mochi.label} is hosting`);
  } finally {
    await graceContext.close();
    await server.stop();
    await media.close();
  }
});
