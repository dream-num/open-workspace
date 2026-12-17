import { randomBytes } from "node:crypto";
import type { TestContext } from "node:test";
import { expect, test, type Page } from "@playwright/test";
import { callVoiceStandIn } from "../apps/api/src/call-voice.testing.ts";
import { mediaStandIn } from "../apps/api/src/rtc-media.testing.ts";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { turnOnWithDefaults } from "./support/features";
import { SPEECH_KEY, startSpeechStub } from "./support/speech-stub.mjs";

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
    await info.attach("lobby-appointed", { body: await page.screenshot(), contentType: "image/png" });
    // Taken back and appointed again from the same place.
    await page.locator(".mg-agent").getByRole("button", { name: "Cancel" }).click();
    await expect(card).toBeVisible();
    await info.attach("lobby-cancelled", { body: await page.screenshot(), contentType: "image/png" });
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
    await expect(controls.getByRole("button", { name: "Take over" })).toBeInViewport();
    const avatar = await box(page, ".mh-host-agent .mp-person > :first-child");
    expect(avatar.width).toBe(avatar.height);
    const skill = controls.locator("summary");
    await expect(skill).toBeVisible();
    await expect(controls.locator("textarea")).toBeHidden();
    await skill.click();
    await expect(controls.locator("textarea")).toBeVisible();
    await skill.click();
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
    for (const [width, height] of [[1440, 900], [1024, 768], [390, 844], [320, 640]]) {
      await page.goto("about:blank");
      await page.setViewportSize({ width, height });
      await page.goto(new URL(meeting.link, server.origin).href);
      const card = page.locator(".mg-agent-card");
      await expect(card.getByRole("button", { name: "Appoint" })).toBeDisabled();
      await expect(card).toContainText("This workspace has no media service, so an agent can't join a call.");
      const preview = await box(page, ".mg-preview"), side = await box(page, ".mg-side");
      const options = await box(page, ".mg-options");
      expect(options.y).toBeGreaterThanOrEqual(Math.max(preview.y + preview.height, side.y + side.height));
      if (width >= 1024) {
        expect(side.x).toBeGreaterThan(preview.x + preview.width);
        expect(Math.abs(options.x - preview.x)).toBeLessThan(1);
        expect(Math.abs(options.x + options.width - side.x - side.width)).toBeLessThan(1);
      }
      const join = page.getByRole("button", { name: "Join now" });
      await expect(join).toBeInViewport({ ratio: 1 });
      if (width === 1440) {
        await expect(page.locator(".mg-preview .mg-devices :is(select, .mg-access)")).toHaveCount(3);
        const devices = await box(page, ".mg-devices");
        const effects = await box(page, ".mefx-open");
        expect(effects.y).toBe(devices.y);
        expect(devices.height).toBeLessThanOrEqual(36);
      }
      const cardBox = await box(page, ".mg-agent-card");
      expect(cardBox.x).toBeGreaterThanOrEqual(0);
      expect(cardBox.x + cardBox.width).toBeLessThanOrEqual(width);
      console.log(`Hosting agent's lobby card without media at ${width}×${height}, CSS px:`, Math.round(cardBox.width), Math.round(cardBox.height));
      await info.attach(`hosting-agent-no-media-${width}`, { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
      await expect(page.getByRole("checkbox", { name: "Noise cancellation" })).toHaveCount(0);
      await expect(page.getByTestId("video-enhancements")).toHaveCount(0);
      const other = page.getByRole("button", { name: "Other ways to join" });
      await other.press("Enter");
      const present = page.getByRole("menuitem", { name: /Present/ });
      await expect(present).toBeDisabled();
      await expect(present).toContainText("Join first");
      await page.keyboard.press("Escape");
      await expect(present).toBeHidden();
      await page.getByRole("button", { name: "More options" }).press("Enter");
      const settings = page.getByRole("dialog", { name: "Settings" });
      await expect(settings.getByRole("checkbox", { name: "Noise cancellation" })).toBeVisible();
      await expect(settings.getByRole("button", { name: "After the meeting" })).toBeInViewport({ ratio: 1 });
      await settings.getByRole("button", { name: "After the meeting" }).press("Enter");
      await expect(page.getByTestId("after-meeting-controls")).toBeVisible();
      expect(await page.locator(".mg-page").evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
      await info.attach(`lobby-settings-${width}`, { body: await page.screenshot(), contentType: "image/png" });
      await page.keyboard.press("Escape");
      await expect(settings).toBeHidden();
      await expect(join).toBeEnabled();
    }
  } finally {
    await server.stop();
  }
});

test("every participant sees when the agent listens and takes notes, before joining and in the call, on desktop and phone; off and captions-only hide it (HAT-29)", async ({ browser }, info) => {
  test.setTimeout(240_000);
  const closing: (() => unknown)[] = [];
  const fakeContext = { after: (close: () => unknown) => { closing.push(close); } } as unknown as TestContext;
  const mediaSecret = randomBytes(32).toString("hex");
  const voiceSecret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(fakeContext, mediaSecret);
  const voice = await callVoiceStandIn(fakeContext, voiceSecret, { sendsTo: (target) => media.sendsTo(target) });
  const speech = await startSpeechStub();
  const server = await freshServer(`${MODULES},recording,transcription`, "embedded", {
    WORKSPACE_TESTING: "1",
    WORKSPACE_RTC_MEDIA_URL: media.url,
    WORKSPACE_RTC_MEDIA_SECRET: mediaSecret,
    WORKSPACE_RTC_CALL_VOICE_URL: voice.url,
    WORKSPACE_RTC_CALL_VOICE_SECRET: voiceSecret,
  });
  const hostContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const memberContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const host = await hostContext.newPage();
  const member = await memberContext.newPage();
  try {
    await signIn(host, server.link);
    // Configure live transcription model and turn on live captions/hearing feature.
    const conn = await call<{ id: string }>(host, server.origin, "models.connection.create", {
      preset: "openai", name: "Speech stand-in", address: speech.url, key: SPEECH_KEY,
    });
    expect((await call<{ ok: boolean }>(host, server.origin, "models.connection.test", { id: conn.id })).ok).toBe(true);
    await call(host, server.origin, "models.default.set", { kind: "transcription", model: { connection: conn.id, model: "gpt-realtime-whisper" } });
    expect(await turnOnWithDefaults((id, input) => call(host, server.origin, id, input), ["transcription.live"])).toEqual(["transcription.live"]);

    // Invite a second member (late joiner).
    const invitation = await call<{ link: string }>(host, server.origin, "organization.invitation.create", { email: "grace@example.com", role: "member", link: true });
    await member.goto(invitation.link);
    await member.getByLabel("Your name").fill("Grace Hopper");
    const pwdBtn = member.getByRole("button", { name: "Use a password instead" });
    if (await pwdBtn.isVisible()) await pwdBtn.click();
    await member.getByLabel("Create a password").fill("harbor lantern afternoon orchard");
    await member.getByLabel("Confirm", { exact: true }).fill("harbor lantern afternoon orchard");
    await member.getByRole("button", { name: "Create account" }).click();
    await expect(member.getByRole("heading", { name: "Welcome, Grace Hopper" })).toBeVisible({ timeout: 30_000 });
    await member.getByRole("button", { name: "Enter workspace" }).click();
    await expect(member.getByRole("button", { name: /^Account: Grace Hopper/ })).toBeVisible({ timeout: 30_000 });

    const agent = await openAgent(host, server.origin, "Mochi");
    const { meeting } = await call<{ meeting: { id: string; code: string; link: string } }>(host, server.origin, "meet.meeting.create", { title: "Hearing notice drill", access: "open" });
    const link = new URL(meeting.link, server.origin).href;

    // Host joins, appoints Mochi, enables Take notes and Let the agent hear the room in Host controls.
    await host.goto(link);
    await host.getByRole("button", { name: "Join now" }).click();
    await host.getByRole("button", { name: "Host controls" }).click();
    const controls = host.locator(".mh-controls");
    await controls.getByRole("button", { name: "Let my agent host" }).click();
    await expect(host.locator('[data-kind="agent"][data-testid="tile"]')).toHaveCount(1, { timeout: 30_000 });

    const notesSwitch = controls.getByRole("switch", { name: "Take notes" });
    const hearSwitch = controls.getByRole("switch", { name: "Let the agent hear the room" });
    await expect(hearSwitch).toBeEnabled({ timeout: 15_000 });
    await notesSwitch.click();
    await expect(notesSwitch).toBeChecked();
    await hearSwitch.click();
    await expect(hearSwitch).toBeChecked();

    // Host sees the listening + notes notice and the agent tile says "Listening".
    const hostNotice = host.getByTestId("listening-notice");
    await expect(hostNotice).toBeVisible({ timeout: 15_000 });
    await expect(hostNotice).toContainText(`${agent.label} is listening · Notes are taken`);
    await expect(hostNotice).toHaveAttribute("data-notes", "true");
    await expect(host.locator('[data-kind="agent"][data-testid="tile"]').getByRole("status")).toHaveText("Listening", { timeout: 15_000 });
    const hostNoticeBox = await box(host, '[data-testid="listening-notice"]');
    console.log("Listening + notes pill at 1440×900, CSS px:", Math.round(hostNoticeBox.width), Math.round(hostNoticeBox.height));
    await info.attach("listening-notes-desktop-host", { body: await host.screenshot(), contentType: "image/png" });

    // Late joiner Grace sees the listening + notes notice BEFORE joining, on desktop and phone widths (HAT-29).
    for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      await member.goto("about:blank");
      await member.setViewportSize({ width, height });
      await member.goto(link);
      const lobbyNotice = member.getByTestId("lobby-listening-notice");
      await expect(lobbyNotice).toBeVisible({ timeout: 15_000 });
      await expect(lobbyNotice).toContainText(`${agent.label} is listening · Notes are taken`);
      await expect(lobbyNotice).toHaveAttribute("data-notes", "true");
      const lobbyBox = await lobbyNotice.boundingBox();
      expect(lobbyBox).not.toBeNull();
      expect(lobbyBox!.y + lobbyBox!.height).toBeLessThanOrEqual((await box(member, ".mg-join")).y);
      expect(lobbyBox!.x).toBeGreaterThanOrEqual(0);
      expect(lobbyBox!.x + lobbyBox!.width).toBeLessThanOrEqual(width);
      console.log(`Lobby listening notice at ${width}×${height}, CSS px:`, Math.round(lobbyBox!.width), Math.round(lobbyBox!.height));
      await info.attach(`listening-notes-lobby-${width}`, { body: await member.screenshot(), contentType: "image/png" });
    }

    // Late joiner joins and sees the notice in the call on phone width (390×844) while host verifies desktop (1440×900).
    await member.getByRole("button", { name: "Join now" }).click();
    const memberNotice = member.getByTestId("listening-notice");
    await expect(memberNotice).toBeVisible({ timeout: 15_000 });
    await expect(memberNotice).toContainText(`${agent.label} is listening · Notes are taken`);
    const phoneCallBox = await box(member, '[data-testid="listening-notice"]');
    expect(phoneCallBox.x).toBeGreaterThanOrEqual(0);
    expect(phoneCallBox.x + phoneCallBox.width).toBeLessThanOrEqual(390);
    console.log("In-call listening notice at 390×844, CSS px:", Math.round(phoneCallBox.width), Math.round(phoneCallBox.height));
    await info.attach("listening-notes-call-phone", { body: await member.screenshot(), contentType: "image/png" });

    // Host turns Take notes OFF while still listening: notice drops "Notes are taken".
    await notesSwitch.click();
    await expect(notesSwitch).not.toBeChecked();
    await expect(hostNotice).toHaveAttribute("data-notes", "false", { timeout: 15_000 });
    await expect(hostNotice).toContainText(`${agent.label} is listening`);
    await expect(hostNotice).not.toContainText("Notes are taken");
    await expect(memberNotice).toHaveAttribute("data-notes", "false", { timeout: 15_000 });
    await expect(memberNotice).not.toContainText("Notes are taken");

    // Host turns hearing OFF: notice disappears for everyone (HAT-29).
    await hearSwitch.click();
    await expect(hearSwitch).not.toBeChecked();
    await expect(hostNotice).toHaveCount(0, { timeout: 15_000 });
    await expect(memberNotice).toHaveCount(0, { timeout: 15_000 });

    // Captions-only (personal captions without agent hearing) NEVER shows "Notes are taken" or listening notice.
    const callId = (await call<{ meeting: { call: { id: string } } }>(member, server.origin, "meet.meeting.get", { code: meeting.code })).meeting.call.id;
    await call(member, server.origin, "meet.captions.set", { call: callId, on: true });
    await expect(member.getByTestId("listening-notice")).toHaveCount(0);
    await expect(host.getByTestId("listening-notice")).toHaveCount(0);
    await call(member, server.origin, "meet.captions.set", { call: callId, on: false });
  } finally {
    await hostContext.close();
    await memberContext.close();
    await server.stop();
    await speech.close();
    for (const close of closing) await close();
  }
});
