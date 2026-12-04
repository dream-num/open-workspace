import { randomBytes } from "node:crypto";
import type { TestContext } from "node:test";
import { expect, test, type Page } from "@playwright/test";
import { mediaStandIn } from "../apps/api/src/rtc-media.testing.ts";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";

/*
 * The agent that hosts a meeting, as people see it (MA1; docs/requirements-agent-host.md: HAT-25, HAT-28; AGH-100 to
 * AGH-102, AGH-105, AGH-175, AGH-302, AGH-309). The media service is the stand-in of apps/api/src/rtc-media.testing.ts,
 * started here: an agent joins only where a media service is configured, and it carries no audio before MA3. The
 * appointments are kept by Identity's real AX1 delegation keeper. Without a grant key no browser sets up media here,
 * which is not what these scenarios are about. Measures are logged and the screens attached, for docs/ui/meet.md.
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
  // Signed in either way: with the models module installed, the first run goes on to setting up a model.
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

const box = async (page: Page, selector: string) => (await page.locator(selector).first().boundingBox())!;

test("the host appoints their agent before the meeting; it hosts as a co-host marked AI, and the host takes over, resumes and stops it (HAT-25)", async ({ page }, info) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const media = await standIn();
  const server = await freshServer(MODULES, "embedded", { WORKSPACE_TESTING: "1", WORKSPACE_RTC_MEDIA_URL: media.url, WORKSPACE_RTC_MEDIA_SECRET: media.secret });
  try {
    await signIn(page, server.link);
    const agent = await openAgent(page, server.origin, "Mochi");
    expect(agent.label).toBe("Mochi · Ada Lovelace's agent");
    const { meeting } = await call(page, server.origin, "meet.meeting.create", { title: "Monday review" });
    await page.goto(new URL(meeting.link, server.origin).href);

    // Before joining, the host is offered their agent, as Google Meet's lobby offers Gemini's notes (AGH-102).
    const card = page.locator(".mg-agent-card");
    await expect(card).toContainText("Let your agent host");
    await expect(card.locator(".mh-mark")).toHaveText("AI");
    const cardBox = await box(page, ".mg-agent-card"), startBox = await box(page, ".mg-agent-start");
    await info.attach("hosting-agent-lobby", { body: await page.screenshot(), contentType: "image/png" });
    await card.getByRole("button", { name: "Appoint" }).click();
    await expect(page.locator(".mg-agent")).toContainText("Ada Lovelace's agent will host this meeting");
    // Taken back and appointed again from the same place.
    await page.locator(".mg-agent").getByRole("button", { name: "Cancel" }).click();
    await card.getByRole("button", { name: "Appoint" }).click();
    await expect(page.locator(".mg-agent")).toContainText("will host this meeting");

    // The call starts: the agent is there with its face, the mark and whose agent it is, and no video (HAT-25).
    await page.getByRole("button", { name: "Join now" }).click();
    const tile = page.locator('[data-kind="agent"][data-testid="tile"]');
    await expect(tile).toHaveCount(1, { timeout: 30_000 });
    await expect(tile.locator(".mc-name")).toHaveText(agent.label);
    await expect(tile.locator(".mh-mark")).toHaveText("AI");
    await expect(tile.locator("video")).toHaveCount(0);
    // A worker holds it: until then it is reconnecting, then ready (AGH-104).
    await expect(tile.getByRole("status")).toHaveText("Ready", { timeout: 30_000 });
    await expect(page.locator(".mc-agent-pill")).toHaveText(`AI${agent.label} is hosting`);
    const tileBox = await box(page, '[data-kind="agent"][data-testid="tile"]'), markBox = await box(page, '[data-kind="agent"] .mh-mark'), pillBox = await box(page, ".mc-agent-pill");
    await info.attach("hosting-agent-tile", { body: await page.screenshot(), contentType: "image/png" });

    // Programs read the same: the kind agent, a co-host, an endpoint the server holds.
    const callId = (await call(page, server.origin, "meet.meeting.get", { code: meeting.code })).meeting.call.id;
    const snapshot = await call(page, server.origin, "rtc.call.get", { call: callId });
    const participant = snapshot.participants.find((each: { kind?: string }) => each.kind === "agent");
    expect({ role: participant.role, of: participant.agent.of, clients: participant.endpoints.map((each: { clientKind: string }) => each.clientKind) })
      .toEqual({ role: "cohost", of: snapshot.participants.find((each: { kind?: string }) => !each.kind).user.id, clients: ["agent"] });

    // The roster line: "Mochi · Ada Lovelace's agent", the mark, co-host and hosting.
    await page.getByRole("button", { name: "People", exact: true }).click();
    const row = page.locator('.mp-person[data-kind="agent"]');
    await expect(row).toContainText(agent.label);
    await expect(row.locator(".mh-mark")).toHaveText("AI");
    await expect(row.locator("small")).toHaveText("Co-host · Hosting · Ready");
    const rowBox = await box(page, '.mp-person[data-kind="agent"]');
    await info.attach("hosting-agent-people", { body: await page.screenshot(), contentType: "image/png" });

    // Host controls: take over, resume and stop, each landing at once on the tile (AGH-175, AGH-302).
    await page.getByRole("button", { name: "Host controls" }).click();
    const controls = page.locator(".mh-controls");
    await expect(controls.getByRole("heading", { name: "Hosting agent" })).toBeVisible();
    await controls.getByRole("button", { name: "Take over" }).click();
    await expect(tile.getByRole("status")).toHaveText("A host took over", { timeout: 5000 });
    await info.attach("hosting-agent-held", { body: await page.screenshot(), contentType: "image/png" });
    await controls.getByRole("button", { name: "Resume" }).click();
    await expect(tile.getByRole("status")).toHaveText("Ready", { timeout: 5000 });
    await controls.getByRole("button", { name: "Stop" }).click();
    await expect(tile).toHaveCount(0, { timeout: 5000 });
    await expect(page.locator(".mc-agent-pill")).toHaveCount(0);
    await expect(controls.getByRole("button", { name: "Let my agent host" })).toBeEnabled();

    // The organization turns hosting agents off: appointing is disabled, and says why (HAT-28, AGH-105).
    await call(page, server.origin, "admin.setting.change", { key: "meet.agentHosting", value: false, expectedVersion: 0 });
    await page.getByRole("button", { name: "Host controls" }).click();
    await page.getByRole("button", { name: "Host controls" }).click();
    await expect(page.locator(".mh-controls").getByRole("button", { name: "Let my agent host" })).toBeDisabled();
    await expect(page.locator(".mh-why")).toHaveText("Your organization doesn't let agents host meetings. An administrator can change that in Admin.");
    await info.attach("hosting-agent-forbidden", { body: await page.screenshot(), contentType: "image/png" });

    const size = (b: { width: number; height: number }) => `${Math.round(b.width)}×${Math.round(b.height)}`;
    console.log("Hosting agent at 1440×900, CSS px: lobby card", size(cardBox), "Appoint", size(startBox), "tile", size(tileBox), "AI mark", size(markBox),
      "pill", size(pillBox), "people row", size(rowBox));
    expect(Math.round(markBox.height)).toBe(20);
    expect(Math.round(pillBox.height)).toBe(36);
    expect(Math.round(startBox.width)).toBe(80);
    expect(Math.round(startBox.height)).toBe(40);
    expect(Math.round(rowBox.height)).toBeGreaterThanOrEqual(48);
  } finally {
    await server.stop();
    await media.close();
  }
});

test("without a media service, the host sees appointing disabled with the reason, on a computer and on a phone (HAT-28)", async ({ page }, info) => {
  test.setTimeout(180_000);
  const server = await freshServer(MODULES, "embedded", { WORKSPACE_TESTING: "1" });
  try {
    await signIn(page, server.link);
    await openAgent(page, server.origin, "Mochi");
    const { meeting } = await call(page, server.origin, "meet.meeting.create", { title: "No media" });
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await page.setViewportSize({ width, height });
      await page.goto(new URL(meeting.link, server.origin).href);
      const card = page.locator(".mg-agent-card");
      await expect(card.getByRole("button", { name: "Appoint" })).toBeDisabled();
      await expect(card).toContainText("This workspace has no media service, so an agent can't join a call.");
      const cardBox = await box(page, ".mg-agent-card");
      expect(cardBox.x).toBeGreaterThanOrEqual(0);
      expect(cardBox.x + cardBox.width).toBeLessThanOrEqual(width);
      console.log(`Hosting agent's lobby card without media at ${width}×${height}, CSS px:`, Math.round(cardBox.width), Math.round(cardBox.height));
      await info.attach(`hosting-agent-no-media-${width}`, { body: await page.screenshot(), contentType: "image/png" });
    }
  } finally {
    await server.stop();
  }
});
