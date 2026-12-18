import { randomBytes } from "node:crypto";
import type { TestContext } from "node:test";
import { expect, test, type Page } from "@playwright/test";
import { callVoiceStandIn } from "../apps/api/src/call-voice.testing.ts";
import { mediaStandIn } from "../apps/api/src/rtc-media.testing.ts";
import { api, call, closeAccounts, prepareAccounts, visit } from "./support/accounts";
import { fullscreenIcon } from "./support/fullscreen";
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

async function openFilePicker(page: Page) {
  await page.getByRole("button", { name: "Share screen or present a file" }).click();
  await page.getByRole("menuitem", { name: "Present a file" }).click();
  await expect(page.getByRole("dialog", { name: "Present a workspace file" })).toBeVisible();
}

async function expectFileTheme(page: Page, dark: boolean) {
  await expect(page.getByTestId("presentation-theme")).toHaveAttribute("aria-pressed", String(dark));
  await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains("univer-dark"))).toBe(dark);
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
    await openFilePicker(hedy);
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
    await expect(adaStage).toHaveAttribute("data-access", "temporary");
    await expect(adaStage).toHaveAttribute("data-can-edit", "false");
    await expect(adaStage).toHaveAttribute("data-view-only-reason", "temporary");
    await expect(adaStage).toHaveAttribute("data-following", "true");
    await expect(ada.getByTestId("presentation-following")).toHaveText("Following presenter");
    await expect(ada.getByTestId("presentation-rights-banner")).toContainText("You can see this file only during the presentation");
    await expect(ada.getByTestId("presentation-open-editor")).toBeDisabled();
    await expect(ada.getByTestId("presentation-open-editor")).toHaveAttribute("title", "You can see this file only during the presentation");
    await expect(adaStage).toHaveAttribute("data-active-slide-index", "0", { timeout: 30_000 });
    await expect(ada.getByTestId("presentation-deck-controls")).toHaveCount(0);
    await expect(ada.getByTestId("presentation-notes")).toHaveCount(0);
    await expect(adaStage.locator('[data-u-comp="slide-speaker-notes-display"]')).toBeHidden();
    const audience = await ada.request.post(api("files/" + deckId + "/unit"), { data: {} });
    expect(audience.ok()).toBe(true);
    const { presentedSlides } = await audience.json();
    expect(presentedSlides.slideOrder).toHaveLength(3);
    expect(JSON.stringify(presentedSlides)).not.toMatch(/speakerNotes|Intro notes only Hedy sees|Budget notes only Hedy sees/);
    // AGH-131: Ada STILL has no persistent Drive access to the file.
    expect((await ada.request.get(api(`files/${deckId}`))).status()).toBe(404);

    // Hedy advances to slide 2 -> Ada automatically follows the new presentation view.
    await hedy.getByTestId("presentation-next").click();
    await expect(hedy.getByTestId("presentation-slide-counter")).toHaveText("2 / 3");
    await expect(hedy.getByTestId("presentation-notes")).toContainText("Budget notes only Hedy sees");
    await expect(adaStage).toHaveAttribute("data-active-slide-index", "1", { timeout: 15_000 });

    // Ada navigates manually to slide 1 inside her own Univer slide filmstrip -> detaches and shows presenter's live slide position.
    const adaThumbs = ada.locator('[data-testid="presentation-editor"] [data-u-comp="slide-thumbnail-item"]');
    await expect(adaThumbs).toHaveCount(3, { timeout: 15_000 });
    await adaThumbs.first().click();
    await expect(adaStage).toHaveAttribute("data-active-slide-index", "0", { timeout: 10_000 });
    await expect(adaStage).toHaveAttribute("data-following", "false", { timeout: 10_000 });
    await expect(ada.getByTestId("presentation-follow")).toBeVisible();
    await expect(ada.getByTestId("presentation-presenter-position")).toContainText("is on slide 2");

    // Hedy moves to slide 3; detached Ada stays on her own view and sees the bar update live to "is on slide 3".
    await hedy.getByTestId("presentation-next").click();
    await expect(hedy.getByTestId("presentation-slide-counter")).toHaveText("3 / 3");
    await expect(adaStage).toHaveAttribute("data-following", "false");
    await expect(ada.getByTestId("presentation-presenter-position")).toContainText("is on slide 3", { timeout: 15_000 });

    await ada.getByTestId("presentation-follow").click();
    await expect(adaStage).toHaveAttribute("data-following", "true", { timeout: 10_000 });
    await expect(adaStage).toHaveAttribute("data-active-slide-index", "2", { timeout: 15_000 });

    // Playback is shared, while the console and the next-slide render belong to the presenter.
    await hedy.getByTestId("presentation-prev").click();
    await hedy.getByTestId("presentation-play").click();
    const surface = '[data-u-comp="slide-presentation-view"]';
    await expect(hedyStage.locator(surface)).toBeVisible();
    await expect(adaStage.locator(surface)).toBeVisible({ timeout: 15_000 });
    if (await hedy.evaluate(() => document.fullscreenEnabled)) {
      const fullscreen = hedy.getByTestId("presentation-fullscreen");
      const enterIcon = await fullscreenIcon(fullscreen);
      await fullscreen.click();
      await expect(fullscreen).toHaveAccessibleName("Exit full screen");
      expect(await fullscreenIcon(fullscreen)).not.toBe(enterIcon);
      await fullscreen.click();
      await expect(fullscreen).toHaveAccessibleName("Full screen");
    }
    await hedy.getByTestId("presentation-console").click();
    await expect(hedy.getByTestId("presentation-preview").locator("canvas").first()).toBeVisible();
    await expect(hedy.getByTestId("presentation-notes")).toContainText("Budget notes only Hedy sees");
    await expect(adaStage).toHaveAttribute("data-active-slide-index", "1");
    await expect(ada.getByTestId("presentation-presenter-side")).toHaveCount(0);
    await expect(ada.getByTestId("presentation-bar")).toBeHidden();
    const slideBefore = await adaStage.locator(surface).screenshot();
    await ada.getByTestId("presentation-theme").click();
    await expect.poll(async () => (await adaStage.locator(surface).screenshot()).equals(slideBefore)).toBe(false);
    await expectFileTheme(ada, true);
    await expectFileTheme(hedy, false);
    await expect(adaStage).toHaveAttribute("data-following", "true");
    await ada.keyboard.press("ArrowRight");
    await expect(adaStage).toHaveAttribute("data-active-slide-index", "1");
    await hedy.getByTestId("presentation-next").click();
    await expect(adaStage).toHaveAttribute("data-active-slide-index", "2", { timeout: 15_000 });
    await expect(hedy.getByTestId("presentation-preview")).toHaveCount(0);

    // A late joiner's roster can come from a peer without a local presentation.
    // Keep the real presentation read and the Office collaboration session.
    await grace.route("**/workspace-api/capabilities/rtc.call.get", async route => {
      const response = await route.fetch();
      const body = await response.json();
      if (body.call) delete body.call.presenting;
      await route.fulfill({ response, json: body });
    });
    await visit(grace, `#/meet/${meeting.code}`);
    await grace.getByRole("button", { name: "Join now" }).click();
    const graceStage = grace.getByTestId("presentation-stage");
    await expect(graceStage).toBeVisible({ timeout: 30_000 });
    await expect(graceStage).toHaveAttribute("data-role", "follower");
    await expect(graceStage).toHaveAttribute("data-active-slide-index", "2", { timeout: 30_000 });
    expect((await grace.request.get(api(`files/${deckId}`))).status()).toBe(404);

    await expect(graceStage.locator(surface)).toBeVisible();
    await hedy.getByTestId("presentation-play").click();
    await expect(adaStage.locator(surface)).toHaveCount(0, { timeout: 15_000 });
    await expect(ada.getByTestId("presentation-following")).toBeVisible();
    await expect(hedy.getByTestId("presentation-notes")).toHaveCount(0);

    // Hedy stops presenting -> stage closes immediately for everyone and temporary access is revoked (AGH-131).
    await hedy.getByRole("button", { name: "Presentation options" }).click();
    await hedy.getByRole("menuitem", { name: "Stop presenting file" }).click();
    await expect(hedyStage).toHaveCount(0, { timeout: 15_000 });
    await expect(adaStage).toHaveCount(0, { timeout: 15_000 });
    await expect(ada.locator("html")).not.toHaveClass(/univer-dark/);
    await expect(graceStage).toHaveCount(0, { timeout: 15_000 });

    expect((await ada.request.get(api(`files/${deckId}`))).status()).toBe(404);
    expect((await ada.request.post(api(`files/${deckId}/unit`), { data: {} })).status()).toBe(404);
    expect((await grace.request.post(api(`files/${deckId}/unit`), { data: {} })).status()).toBe(404);
  } finally {
    await closeAccounts(pages);
  }
});

test("Office layout keeps viewers following until they navigate the shared file (AGH-136)", async ({ browser }) => {
  test.setTimeout(120_000);
  const pages = await prepareAccounts(browser, "Ada Lovelace");
  const [host, viewer] = pages;
  try {
    const { meeting } = await call<{ meeting: { code: string } }>(host, "meet.meeting.create", { access: "trusted" });
    for (const page of pages) {
      await visit(page, `#/meet/${meeting.code}`);
      await page.getByRole("button", { name: "Join now" }).click();
      await expect(page.getByTestId("tile").first()).toBeVisible();
    }
    const editor = viewer.getByTestId("presentation-editor");
    for (const kind of ["sheet", "doc", "smartdoc"]) {
      const lines = Array.from({ length: 100 }, (_, index) => "Discussion point " + index);
      const { id } = await call<{ id: string }>(host, "office.document.create", {
        kind, name: "Agenda " + kind, ...(kind === "sheet" ? { rows: lines.map(line => [line]) } : { text: lines.join("\n\n") }),
      });
      await openFilePicker(host);
      await host.locator(`[data-file-id="${id}"]`).click();
      await expect(editor.locator("canvas").first()).toBeVisible({ timeout: 20_000 });
      // The viewer keeps a private preference across files. A presenter can also switch independently.
      if (kind === "sheet") await viewer.getByTestId("presentation-theme").click();
      await expectFileTheme(viewer, true);
      await expectFileTheme(host, false);
      await expect(viewer.locator("html")).toHaveAttribute("data-theme", "light");
      if (kind === "doc") {
        await host.getByTestId("presentation-theme").click();
        await expectFileTheme(host, true);
        await host.getByTestId("presentation-theme").click();
        await expectFileTheme(host, false);
      }
      const initial = await editor.screenshot();
      await host.getByTestId("presentation-editor").hover();
      await host.mouse.wheel(0, 500);
      await expect.poll(async () => (await editor.screenshot()).equals(initial)).toBe(false);
      await expect(viewer.getByTestId("presentation-following")).toBeVisible();
      await editor.hover();
      await viewer.mouse.wheel(0, 320);
      await expect(viewer.getByTestId("presentation-follow")).toBeVisible();
      await viewer.getByTestId("presentation-follow").click();
      await expect(viewer.getByTestId("presentation-following")).toBeVisible();
      await host.getByTestId("presentation-stop").click();
      await expect(editor).toHaveCount(0);
    }

    // The read-only PDF viewer has no editor rail. Check the displayed page, not just the shared page id.
    const pdf = await host.request.post(api("files"), { data: { kind: "pdf", name: "Handout", parentId: null } });
    expect(pdf.ok()).toBe(true);
    await openFilePicker(host);
    await host.locator(`[data-file-id="${(await pdf.json()).id}"]`).click();
    const rail = host.getByTestId("presentation-editor");
    await rail.getByRole("button", { name: "New", exact: true }).click({ timeout: 20_000 });
    const pagesInView = editor.locator('[data-pdf-readonly="true"] [data-pdf-page-id]');
    await expect(pagesInView).toHaveCount(2, { timeout: 15_000 });
    await expectFileTheme(viewer, true);
    await viewer.getByTestId("presentation-theme").click();
    await expectFileTheme(viewer, false);
    for (const number of [1, 2, 1]) {
      await rail.getByRole("button", { name: String(number), exact: true }).click();
      await expect(pagesInView.nth(number - 1)).toBeInViewport();
      await expect(viewer.getByTestId("presentation-following")).toBeVisible();
    }
    await host.getByTestId("presentation-stop").click();
  } finally {
    await closeAccounts(pages);
  }
});

test("MP1 (AGH-136, AGH-137, AGH-138): follower with own Drive editor rights opens in Slides and respects View only for this presentation", async ({ browser }) => {
  test.setTimeout(120_000);
  const pages = await prepareAccounts(browser, "Ada Lovelace");
  const [hedy, ada] = pages;
  try {
    const adaMeRes = await ada.request.get(api("session"));
    expect(adaMeRes.ok(), await adaMeRes.text()).toBe(true);
    const adaMe = (await adaMeRes.json()) as { principal?: { user: { id: string } } };
    const adaId = adaMe.principal!.user.id;

    // Hedy creates a 2-slide deck and grants Ada editor access in Drive.
    const created = await hedy.request.post(api("files"), {
      data: { kind: "slide", name: "Shared Strategy Deck", parentId: null },
    });
    expect(created.ok(), await created.text()).toBe(true);
    const { id: deckId } = (await created.json()) as { id: string };
    await call(hedy, "office.slide.add", {
      id: deckId,
      slides: [
        { title: "Strategy One", body: "Overview" },
        { title: "Strategy Two", body: "Execution" },
      ],
    });
    await call(hedy, "drive.access.grant", { id: deckId, subject: { kind: "user", id: adaId }, role: "editor" });

    // Both join a trusted meeting.
    const { meeting } = await call<{ meeting: { code: string } }>(hedy, "meet.meeting.create", { title: "Strategy Sync", access: "trusted" });
    await visit(hedy, `#/meet/${meeting.code}`);
    await hedy.getByRole("button", { name: "Join now" }).click();
    await expect(hedy.getByTestId("tile")).toHaveCount(1);

    await visit(ada, `#/meet/${meeting.code}`);
    await ada.getByRole("button", { name: "Join now" }).click();
    await expect(ada.getByTestId("tile")).toHaveCount(2);

    // Hedy presents normally (own rights enabled).
    await openFilePicker(hedy);
    await expect(hedy.getByTestId("present-view-only-checkbox")).not.toBeChecked();
    await hedy.locator(`[data-file-id="${deckId}"]`).click();

    const adaStage = ada.getByTestId("presentation-stage");
    await expect(adaStage).toBeVisible({ timeout: 30_000 });
    await expect(adaStage).toHaveAttribute("data-access", "own", { timeout: 15_000 });
    await expect(adaStage).toHaveAttribute("data-can-edit", "true");
    await expect(adaStage).toHaveAttribute("data-view-only-reason", "");
    await expect(ada.getByTestId("presentation-rights-banner")).toHaveCount(0);

    // "Open in Slides" is enabled and links directly to #/file/<deckId>?slide=...
    const openBtn = ada.getByTestId("presentation-open-editor");
    await expect(openBtn).toBeEnabled();
    await expect(openBtn).toContainText("Open in Slides");
    await expect(openBtn).toHaveAttribute("data-href", new RegExp(`^#/file/${deckId}`));
    await assertNoHorizontalOverflow(ada);

    // Clicking "Open in Slides" opens the file in a new tab under Ada's own Drive access.
    const [popup] = await Promise.all([
      ada.context().waitForEvent("page"),
      openBtn.click(),
    ]);
    await expect(popup).toHaveURL(new RegExp(`#/file/${deckId}`), { timeout: 15_000 });
    await popup.close();

    // Hedy stops presenting -> Ada retains normal Drive access.
    await hedy.getByTestId("presentation-stop").click();
    await expect(adaStage).toHaveCount(0, { timeout: 15_000 });
    expect((await ada.request.get(api(`files/${deckId}`))).status()).toBe(200);

    // Hedy presents again with "View only for this presentation" checked -> Ada mounts view-only with reason shown.
    await openFilePicker(hedy);
    await hedy.getByTestId("present-view-only-checkbox").check();
    await hedy.locator(`[data-file-id="${deckId}"]`).click();

    await expect(adaStage).toBeVisible({ timeout: 30_000 });
    await expect(adaStage).toHaveAttribute("data-access", "own", { timeout: 15_000 });
    await expect(adaStage).toHaveAttribute("data-can-edit", "false");
    await expect(adaStage).toHaveAttribute("data-view-only-reason", "presenter");
    await expect(ada.getByTestId("presentation-rights-banner")).toContainText("View only");
    await expect(ada.getByTestId("presentation-open-editor")).toBeEnabled();
    await assertNoHorizontalOverflow(ada);

    await hedy.getByTestId("presentation-stop").click();
    await expect(adaStage).toHaveCount(0, { timeout: 15_000 });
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

    // Join without appointing or enabling hearing, then opt in from the file picker.
    const { meeting } = await callAt<{ meeting: { id: string; code: string; link: string } }>(page, server.origin, "meet.meeting.create", { title: "Launch review" });
    await page.goto(new URL(meeting.link, server.origin).href);
    await page.getByRole("button", { name: "Join now" }).click();

    // Start presenting "Q4 Launch Brief".
    await openFilePicker(page);
    await page.getByLabel("Start an AI lecture when I choose a file").check();
    await expect(page.getByLabel("Let the agent listen to the meeting for voice controls")).not.toBeChecked();
    const search = page.getByRole("searchbox", { name: "Search files by name" });
    await search.fill("missing deck");
    await expect(page.getByText("No matching files. Try a shorter name.")).toBeVisible();
    await search.fill("q4 launch");
    const listen = page.getByLabel("Let the agent listen to the meeting for voice controls");
    await listen.check();
    await expect(page.getByLabel("Resume the lecture after answering a question")).toBeChecked();
    await page.setViewportSize({ width: 390, height: 844 });
    await assertNoHorizontalOverflow(page);
    await expect(search).toBeVisible();
    await page.setViewportSize({ width: 1440, height: 900 });
    await listen.uncheck();
    await expect(page.getByLabel("Resume the lecture after answering a question")).toBeHidden();
    await page.locator(`[data-file-id="${deckId}"]`).click();

    const stage = page.getByTestId("presentation-stage");
    await expect(stage).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("presentation-slide-counter")).toHaveText("1 / 2", { timeout: 30_000 });
    await expect(page.getByTestId("presentation-lecture")).toHaveText("Pause lecture", { timeout: 15_000 });
    await expect(stage).toHaveAttribute("data-playback", "true");
    await expect(page.getByTestId("presentation-preview")).toBeVisible();
    await expect.poll(() => voice.spoken().length).toBeGreaterThan(0);
    await page.getByTestId("presentation-narration-stop").click();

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
    const beforeNarration = voice.spoken().length;
    const narrateResponsePromise = page.waitForResponse((res) =>
      res.url().includes("/workspace-api/capabilities/meet.present.narrate") && res.request().method() === "POST",
    );
    await narrateBtn.click();
    await expect(page.getByTestId("presentation-narrating")).toContainText("Narrating 1 / 2", { timeout: 15_000 });
    await expect(page.getByTestId("presentation-narration-stop")).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => voice.spoken().length, { timeout: 15_000 }).toBeGreaterThan(beforeNarration);
    await page.getByTestId("presentation-narration-stop").click();
    const narrateRes = await narrateResponsePromise;
    expect(narrateRes.status(), await narrateRes.text()).toBe(200);
    await expect(page.getByTestId("presentation-narrating")).toHaveCount(0, { timeout: 15_000 });
    await expect(page.getByTestId("presentation-narrate")).toBeVisible({ timeout: 15_000 });
    expect(voice.spoken()[beforeNarration].cleared).toBe(true);

    const lecture = page.getByTestId("presentation-lecture");
    await expect(lecture).toHaveText("Start AI lecture");
    await lecture.click();
    await expect(lecture).toHaveText("Pause lecture");
    await lecture.click();
    await expect(lecture).toHaveText("Resume lecture");
    await lecture.click();
    await expect(lecture).toHaveText("Pause lecture");
    await page.getByTestId("presentation-narration-stop").click();
    await expect(lecture).toHaveText("Start AI lecture");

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
