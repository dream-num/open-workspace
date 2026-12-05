import { randomBytes } from "node:crypto";
import type { TestContext } from "node:test";
import { expect, test, type Page } from "@playwright/test";
import { callVoiceStandIn } from "../apps/api/src/call-voice.testing.ts";
import { mediaStandIn } from "../apps/api/src/rtc-media.testing.ts";
import { api, call, closeAccounts, prepareAccounts, visit } from "./support/accounts";
import { turnOnWithDefaults } from "./support/features";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { SPEECH_KEY, startSpeechStub } from "./support/speech-stub.mjs";

/*
 * Presenting a workspace file in a call and following via Univer operations (MA4; AGH-130 to AGH-135; HAT-38 to
 * HAT-41; issue #1017): two-context presenter + follower sync, presenter-only deck controls & speaker notes, follower
 * detach + "Follow the presenter" re-sync, late joiner landing on the current slide, immediate AGH-131 revocation,
 * and spoken slide narration controls + live narrating indicator with zero overflow on desktop and phone widths.
 */

async function callAt<T = any>(page: Page, origin: string, id: string, input: object): Promise<T> {
  const response = await page.request.post(`${origin}/workspace-api/capabilities/${id}`, { data: input });
  expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
  return await response.json() as T;
}

async function assertNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
}

test("presenting a slide deck in a call syncs followers via Univer operations, detaches on manual navigation, syncs late joiners, and revokes temporary access on stop", async ({ browser }) => {
  test.setTimeout(120_000);
  const pages = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [hedy, ada, grace] = pages;
  try {
    // Hedy creates a private 3-slide deck with presenter speaker notes (not shared with Ada or Grace).
    const created = await hedy.request.post(api("files"), {
      data: { kind: "slide", name: "Q3 Roadmap", parentId: null },
    });
    expect(created.ok(), await created.text()).toBe(true);
    const { id: deckId } = (await created.json()) as { id: string };

    await call(hedy, "office.slide.add", {
      id: deckId,
      slides: [
        { title: "Welcome to Q3", body: "Overview\nMilestones", notes: "Intro notes only Hedy sees" },
        { title: "Budget Breakdown", body: "Engineering\nDesign", notes: "Budget notes only Hedy sees" },
        { title: "Next Quarter", body: "Launch dates\nOwners", notes: "Closing notes only Hedy sees" },
      ],
    });

    // Confirm Ada and Grace have no Drive access to Hedy's deck before the call.
    expect((await ada.request.get(api(`files/${deckId}`))).status()).toBe(404);
    expect((await grace.request.get(api(`files/${deckId}`))).status()).toBe(404);

    // Hedy creates a trusted meeting; Hedy and Ada join in separate browser contexts.
    const { meeting } = await call<{ meeting: { code: string } }>(hedy, "meet.meeting.create", { access: "trusted" });
    await visit(hedy, `#/meet/${meeting.code}`);
    await hedy.getByRole("button", { name: "Join now" }).click();
    await expect(hedy.getByTestId("tile")).toHaveCount(1);

    await visit(ada, `#/meet/${meeting.code}`);
    await ada.getByRole("button", { name: "Join now" }).click();
    await expect(ada.getByTestId("tile")).toHaveCount(2);

    // Hedy opens the workspace file picker and presents "Q3 Roadmap".
    await hedy.getByTestId("present-file-button").click();
    await expect(hedy.getByTestId("present-file-dialog")).toBeVisible();
    await hedy.locator(`[data-file-id="${deckId}"]`).click();

    // Presenter sees the embedded Univer slide editor with in-call controls and private speaker notes (AGH-134).
    const hedyStage = hedy.getByTestId("presentation-stage");
    await expect(hedyStage).toBeVisible({ timeout: 30_000 });
    await expect(hedyStage).toHaveAttribute("data-role", "presenter");
    await expect(hedy.getByTestId("presentation-slide-counter")).toHaveText("1 / 3", { timeout: 30_000 });
    await hedy.getByTestId("presentation-toggle-notes").click();
    await expect(hedy.getByTestId("presentation-notes")).toContainText("Intro notes only Hedy sees");
    await expect(hedy.getByTestId("presentation-toggle-slides")).toBeVisible();
    await hedy.getByTestId("presentation-toggle-slides").click();
    await expect(hedy.getByTestId("presentation-slide-list")).toBeVisible();
    await assertNoHorizontalOverflow(hedy);

    // Follower automatically opens the presented deck via temporary view access (AGH-131), without presenter notes.
    const adaStage = ada.getByTestId("presentation-stage");
    await expect(adaStage).toBeVisible({ timeout: 30_000 });
    await expect(adaStage).toHaveAttribute("data-role", "follower");
    await expect(adaStage).toHaveAttribute("data-following", "true");
    await expect(ada.getByTestId("presentation-following")).toHaveText("Following presenter");
    await expect(adaStage).toHaveAttribute("data-active-slide-index", "0", { timeout: 30_000 });
    await expect(ada.getByTestId("presentation-deck-controls")).toHaveCount(0);
    await expect(ada.getByTestId("presentation-notes")).toHaveCount(0);
    // AGH-131: Ada STILL has no persistent Drive access to the file.
    expect((await ada.request.get(api(`files/${deckId}`))).status()).toBe(404);

    // Hedy advances to slide 2 -> Ada automatically follows via Univer liveshare.operation!
    await hedy.getByTestId("presentation-next").click();
    await expect(hedy.getByTestId("presentation-slide-counter")).toHaveText("2 / 3");
    await expect(hedy.getByTestId("presentation-notes")).toContainText("Budget notes only Hedy sees");
    await expect(adaStage).toHaveAttribute("data-active-slide-index", "1", { timeout: 15_000 });

    // Ada navigates manually to slide 1 inside her own Univer slide filmstrip -> detaches from following.
    const adaThumbs = ada.locator('[data-testid="presentation-editor"] [data-u-comp="slide-thumbnail-item"]');
    await expect(adaThumbs).toHaveCount(3, { timeout: 15_000 });
    await adaThumbs.first().click();
    await expect(adaStage).toHaveAttribute("data-active-slide-index", "0", { timeout: 10_000 });
    await expect(adaStage).toHaveAttribute("data-following", "false", { timeout: 10_000 });
    await expect(ada.getByTestId("presentation-follow")).toBeVisible();

    // Hedy moves to slide 3; detached Ada stays on her own view until clicking "Follow the presenter".
    await hedy.getByTestId("presentation-next").click();
    await expect(hedy.getByTestId("presentation-slide-counter")).toHaveText("3 / 3");
    await expect(adaStage).toHaveAttribute("data-following", "false");

    await ada.getByTestId("presentation-follow").click();
    await expect(adaStage).toHaveAttribute("data-following", "true", { timeout: 10_000 });
    await expect(adaStage).toHaveAttribute("data-active-slide-index", "2", { timeout: 15_000 });

    // Late joiner (Grace) joins while Hedy is on slide 3 -> lands directly on slide 3!
    await visit(grace, `#/meet/${meeting.code}`);
    await grace.getByRole("button", { name: "Join now" }).click();
    const graceStage = grace.getByTestId("presentation-stage");
    await expect(graceStage).toBeVisible({ timeout: 30_000 });
    await expect(graceStage).toHaveAttribute("data-role", "follower");
    await expect(graceStage).toHaveAttribute("data-active-slide-index", "2", { timeout: 30_000 });
    expect((await grace.request.get(api(`files/${deckId}`))).status()).toBe(404);

    // Hedy stops presenting -> stage closes immediately for everyone and temporary access is revoked (AGH-131).
    await hedy.getByTestId("presentation-stop").click();
    await expect(hedyStage).toHaveCount(0, { timeout: 15_000 });
    await expect(adaStage).toHaveCount(0, { timeout: 15_000 });
    await expect(graceStage).toHaveCount(0, { timeout: 15_000 });

    expect((await ada.request.get(api(`files/${deckId}`))).status()).toBe(404);
    expect((await ada.request.post(api(`files/${deckId}/unit`), { data: {} })).status()).toBe(404);
    expect((await grace.request.post(api(`files/${deckId}/unit`), { data: {} })).status()).toBe(404);
  } finally {
    await closeAccounts(pages);
  }
});

test("presenting with an appointed hosting agent shows spoken narration controls, live narrating state, stop & hold disabling, with zero overflow on desktop and phone (HAT-39, AGH-133)", async ({ page }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const closing: (() => unknown)[] = [];
  const tc = { after: (close: () => unknown) => { closing.push(close); } } as unknown as TestContext;
  const mediaSecret = randomBytes(32).toString("hex");
  const voiceSecret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(tc, mediaSecret);
  const voice = await callVoiceStandIn(tc, voiceSecret, { sendsTo: (target) => media.sendsTo(target) });
  const speech = await startSpeechStub();
  const delayRes = await fetch(`http://127.0.0.1:${speech.port}/stub/delay`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ fixedSpeechMs: 12_000 }),
  });
  expect(delayRes.ok).toBe(true);
  const server = await freshServer(`${WITH_AI},exchange,office,rtc,meet`, "embedded", {
    WORKSPACE_TESTING: "1",
    WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process",
    WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-meet-present-e2e-tests",
    WORKSPACE_RTC_MEDIA_URL: media.url,
    WORKSPACE_RTC_MEDIA_SECRET: mediaSecret,
    WORKSPACE_RTC_CALL_VOICE_URL: voice.url,
    WORKSPACE_RTC_CALL_VOICE_SECRET: voiceSecret,
  });

  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("button", { name: "Open the workspace" }).or(page.getByLabel("Provider")).first()).toBeVisible({ timeout: 60_000 });

    // Configure speech synthesis model and enable agent speech + call hosting.
    const conn = await callAt<{ id: string }>(page, server.origin, "models.connection.create", {
      preset: "openai", name: "Speech stand-in", address: speech.url, key: SPEECH_KEY,
    });
    expect((await callAt<{ ok: boolean }>(page, server.origin, "models.connection.test", { id: conn.id })).ok).toBe(true);
    await callAt(page, server.origin, "models.default.set", { kind: "transcription", model: { connection: conn.id, model: "gpt-realtime-whisper" } });
    await callAt(page, server.origin, "models.default.set", { kind: "speech", model: { connection: conn.id, model: "tts-1" } });
    await turnOnWithDefaults((id, input) => callAt(page, server.origin, id, input), ["transcription.live", "meet.agentSpeech", "copilot.callHosting"]);

    // Name the Workspace Agent and create a 2-slide deck with speaker notes.
    const currentAgent = await callAt<{ version: number }>(page, server.origin, "copilot.agent.get", {});
    await callAt(page, server.origin, "copilot.agent.update", { name: "Mochi", expectedVersion: currentAgent.version });

    const created = await page.request.post(`${server.origin}/workspace-api/files`, {
      data: { kind: "slide", name: "Q4 Launch Brief", parentId: null },
    });
    expect(created.ok(), await created.text()).toBe(true);
    const { id: deckId } = (await created.json()) as { id: string };
    await callAt(page, server.origin, "office.slide.add", {
      id: deckId,
      slides: [
        { title: "Q4 Launch", body: "Overview", notes: "Welcome everyone to the Q4 launch briefing." },
        { title: "Timeline", body: "October to December", notes: "Our rollout runs through December." },
      ],
    });

    // Create a meeting, appoint Mochi in the lobby, and join.
    const { meeting } = await callAt<{ meeting: { id: string; code: string; link: string } }>(page, server.origin, "meet.meeting.create", { title: "Launch review" });
    await page.goto(new URL(meeting.link, server.origin).href);
    await page.locator(".mg-agent-card").getByRole("button", { name: "Appoint" }).click();
    await expect(page.locator(".mg-agent")).toContainText("will host this meeting");
    await page.getByRole("button", { name: "Join now" }).click();
    await expect(page.locator('[data-kind="agent"][data-testid="tile"]')).toHaveCount(1, { timeout: 30_000 });
    await expect(page.locator('[data-kind="agent"][data-testid="tile"]').getByRole("status")).toHaveText("Ready", { timeout: 30_000 });

    // Start presenting "Q4 Launch Brief".
    await page.getByTestId("present-file-button").click();
    await expect(page.getByTestId("present-file-dialog")).toBeVisible();
    await page.locator(`[data-file-id="${deckId}"]`).click();

    const stage = page.getByTestId("presentation-stage");
    await expect(stage).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("presentation-slide-counter")).toHaveText("1 / 2", { timeout: 30_000 });

    // Host sees the enabled "Narrate this slide" button and zero overflow on desktop (1440×900) & phone (390×844).
    const narrateBtn = page.getByTestId("presentation-narrate");
    await expect(narrateBtn).toBeVisible({ timeout: 15_000 });
    await expect(narrateBtn).toBeEnabled({ timeout: 15_000 });
    await assertNoHorizontalOverflow(page);

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(narrateBtn).toBeVisible();
    await assertNoHorizontalOverflow(page);
    await page.setViewportSize({ width: 1440, height: 900 });

    // Trigger spoken narration -> server enters active narration (200), live "Narrating 1 / 2" badge & "Stop narration" appear, and stopping cuts audio immediately.
    const narrateResponsePromise = page.waitForResponse((res) =>
      res.url().includes("/workspace-api/capabilities/meet.present.narrate") && res.request().method() === "POST",
    );
    await narrateBtn.click();
    await expect(page.getByTestId("presentation-narrating")).toContainText("Narrating 1 / 2", { timeout: 15_000 });
    await expect(page.getByTestId("presentation-narration-stop")).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => voice.spoken().length, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
    await page.getByTestId("presentation-narration-stop").click();
    const narrateRes = await narrateResponsePromise;
    expect(narrateRes.status(), await narrateRes.text()).toBe(200);
    await expect(page.getByTestId("presentation-narrating")).toHaveCount(0, { timeout: 15_000 });
    await expect(page.getByTestId("presentation-narrate")).toBeVisible({ timeout: 15_000 });
    expect(voice.spoken().length).toBeGreaterThanOrEqual(1);
    expect(voice.spoken()[0].cleared).toBe(true);

    // Holding the agent disables the narration button with an explicit reason (never faked).
    const info = await callAt<{ meeting: { call: { id: string } } }>(page, server.origin, "meet.meeting.get", { code: meeting.code });
    await callAt(page, server.origin, "meet.agent.hold", { call: info.meeting.call.id });
    await expect(page.getByTestId("presentation-narrate")).toBeDisabled({ timeout: 15_000 });
    await expect(page.getByTestId("presentation-narrate")).toHaveAttribute("title", /held/i);
  } finally {
    await server.stop();
    await speech.close();
    for (const close of closing) await close();
  }
});
