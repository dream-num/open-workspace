import { randomBytes } from "node:crypto";
import type { TestContext } from "node:test";
import { expect, test, type Page } from "@playwright/test";
import type { JoinAnswer } from "@open-workspace/core/call";
import type { Transcript } from "@open-workspace/core/transcription";
import { callVoiceStandIn } from "../apps/api/src/call-voice.testing.ts";
import { device, mediaStandIn, opus, signalingClient, track } from "../apps/api/src/rtc-media.testing.ts";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { turnOnWithDefaults } from "./support/features";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";
import { SPEECH_KEY, startSpeechStub } from "./support/speech-stub.mjs";

/*
 * Live caption translation and optional spoken interpretation in Meet (MA11; docs/requirements-agent-host.md:
 * AGH-195, AGH-196, AGH-197, AGH-303; HAT-68, HAT-69, HAT-70). The media service, call voice service, speech
 * stand-in and translator stand-in run locally so Chrome exercises the full per-listener translation UI, original-
 * language toggle, machine interpretation badge, kept original-language transcript, and desktop/phone bar layout.
 */

const MODULES = `${WITH_AI},rtc,meet,recording,transcription,translation`;
const SAID = "Remind the team about the review on Friday.";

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

async function signUpMember(page: Page, invitationLink: string, name: string) {
  await page.goto(invitationLink);
  await page.getByLabel("Your name").fill(name);
  const pwdBtn = page.getByRole("button", { name: "Use a password instead" });
  if (await pwdBtn.isVisible()) await pwdBtn.click();
  await page.getByLabel("Create a password").fill("harbor lantern afternoon orchard");
  await page.getByLabel("Confirm", { exact: true }).fill("harbor lantern afternoon orchard");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("heading", { name: `Welcome, ${name}` })).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Enter workspace" }).click();
  await expect(page.getByRole("button", { name: new RegExp(`^Account: ${name}`) })).toBeVisible({ timeout: 30_000 });
}

async function checkBarNoOverflow(page: Page, width: number, label: string) {
  if (width <= 720) await expect(page.locator(".meet-phone")).toBeVisible({ timeout: 5000 });
  await expect.poll(async () => {
    const metrics = await page.locator(".mc-bar").evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    return metrics.scrollWidth - metrics.clientWidth;
  }, { message: `${label} .mc-bar horizontal overflow at ${width}px`, timeout: 5000 }).toBeLessThanOrEqual(1);
}

async function translationServer() {
  const closing: (() => unknown)[] = [];
  const fakeContext = { after: (close: () => unknown) => { closing.push(close); } } as unknown as TestContext;
  const mediaSecret = randomBytes(32).toString("hex");
  const voiceSecret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(fakeContext, mediaSecret, {
    addresses: ["203.0.113.10"],
    protocols: ["udp"],
    ports: { first: 44000, last: 44001 },
    webRtcServer: true,
  });
  const voice = await callVoiceStandIn(fakeContext, voiceSecret, { sendsTo: (target) => media.sendsTo(target) });
  const speech = await startSpeechStub();
  const model = await startModelStub();
  const server = await freshServer(MODULES, "embedded", {
    WORKSPACE_TESTING: "1",
    WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-ma11-e2e",
    WORKSPACE_RTC_MEDIA_URL: media.url,
    WORKSPACE_RTC_MEDIA_SECRET: mediaSecret,
    WORKSPACE_RTC_CALL_VOICE_URL: voice.url,
    WORKSPACE_RTC_CALL_VOICE_SECRET: voiceSecret,
  });

  async function stop() {
    await server.stop();
    await speech.close();
    await model.close();
    for (const close of closing) await close();
  }
  return { server, speech, model, voice, fakeContext, stop };
}

test("first run recommends the three live language features together and enables only confirmed choices", async ({ page }) => {
  test.setTimeout(120_000);
  const { server, model, stop } = await translationServer();
  try {
    await signIn(page, server.link);
    await page.getByLabel("Provider").selectOption({ label: "OpenAI-compatible server" });
    await page.getByLabel("Address of its API").fill(model.url);
    await page.getByLabel("API key, if it needs one").fill(STUB_KEY);
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(page.getByRole("combobox", { name: /^Embeddings/ })).toHaveValue(/\/text-embedding-3-small$/);
    await expect(page.getByRole("combobox", { name: /^Images out/ })).toHaveValue(/\/gpt-image-1$/);
    await page.getByRole("button", { name: "Confirm the main model" }).click();
    await expect(page.getByRole("combobox", { name: "Reading-aloud model", exact: true })).toHaveValue(/\/tts-1$/);
    await page.getByRole("button", { name: "Confirm", exact: true }).click();
    const captions = page.getByRole("checkbox", { name: "Live captions in calls" });
    const translation = page.getByRole("checkbox", { name: "Meeting caption translation" });
    const speech = page.getByRole("checkbox", { name: "Meeting spoken interpretation" });
    for (const checkbox of [captions, translation, speech]) await expect(checkbox).toBeChecked();
    await expect(page.getByRole("checkbox", { name: "Transcribe meeting recordings" })).not.toBeChecked();
    const confirm = page.getByRole("button", { name: /^Turn on \d+ features$/ });
    await captions.uncheck();
    await expect(confirm).toBeDisabled();
    await expect(page.getByText(/Also select Live captions/)).toBeVisible();
    const refused = await page.request.post(server.origin + "/workspace-api/capabilities/models.setup.confirm", {
      data: { features: ["meet.interpretation"] },
    });
    expect(refused.status()).toBe(400);
    await page.getByRole("button", { name: "Recommended", exact: true }).click();
    await expect(captions).toBeChecked();
    await confirm.click();
    await expect(page.getByRole("heading", { name: "Workspace starter pack" })).toBeVisible();
    const { features } = await call<{ features: { id: string; enabled: boolean; availability: { state: string } }[] }>(page, server.origin, "models.feature.list", {});
    for (const id of ["transcription.live", "meet.captionTranslation", "meet.interpretation"]) {
      expect(features.find(feature => feature.id === id)).toMatchObject({ enabled: true, availability: { state: "ready" } });
    }
    expect(features.find(feature => feature.id === "transcription.meetings")?.enabled).toBe(false);
  } finally {
    await stop();
  }
});

test("each listener chooses a caption language and optional spoken interpretation while the kept transcript keeps the original language (HAT-68, HAT-69)", async ({ browser }, info) => {
  test.setTimeout(240_000);
  const { server, speech, model, voice, fakeContext, stop } = await translationServer();
  const hostContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const memberContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const speakerContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const host = await hostContext.newPage();
  const member = await memberContext.newPage();
  const speaker = await speakerContext.newPage();

  try {
    await signIn(host, server.link);

    // Configure speech (STT + TTS) and translator models, then enable live transcription, translation, and spoken interpretation.
    const speechConn = await call<{ id: string }>(host, server.origin, "models.connection.create", {
      preset: "openai", name: "Speech stand-in", address: speech.url, key: SPEECH_KEY,
    });
    expect((await call<{ ok: boolean }>(host, server.origin, "models.connection.test", { id: speechConn.id })).ok).toBe(true);
    await call(host, server.origin, "models.default.set", { kind: "transcription", model: { connection: speechConn.id, model: "gpt-realtime-whisper" } });
    await call(host, server.origin, "models.default.set", { kind: "speech", model: { connection: speechConn.id, model: "tts-1" } });

    const llmConn = await call<{ id: string }>(host, server.origin, "models.connection.create", {
      preset: "openai", name: "Translator stand-in", address: model.url, key: STUB_KEY,
    });
    expect((await call<{ ok: boolean }>(host, server.origin, "models.connection.test", { id: llmConn.id })).ok).toBe(true);
    await call(host, server.origin, "models.default.set", { kind: "translation", model: { connection: llmConn.id, model: "gpt-4.1-mini" } });

    const enabled = await turnOnWithDefaults(
      (id, input) => call(host, server.origin, id, input),
      ["transcription.live", "meet.interpretation"],
    );
    expect(enabled.sort()).toEqual(["meet.interpretation", "transcription.live"]);

    // Pin a meeting translator in Admin while leaving Chat off and the shared translation role unchanged.
    await host.goto(server.origin + "/#/admin/p/models.ai/features");
    const translation = host.locator('[data-feature="meet.captionTranslation"]');
    await expect(host.locator('[data-feature="transcription.live"]').getByRole("switch")).toBeChecked();
    await expect(host.locator('[data-feature="meet.interpretation"]').getByRole("switch")).toBeChecked();
    await expect(translation.getByRole("switch")).not.toBeChecked();
    await translation.getByRole("switch").click();
    const confirm = host.getByRole("dialog", { name: "Turn on Meeting caption translation" });
    await confirm.getByLabel("Model for Meeting caption translation").selectOption(llmConn.id + "/gpt-4.1");
    await confirm.getByRole("button", { name: "Turn on", exact: true }).click();
    await expect(translation).toContainText("Ready");
    await expect(host.locator('[data-feature="translation.chat"]').getByRole("switch")).not.toBeChecked();

    // Invite Grace (reads Chinese captions + spoken interpretation) and Bob (speaks English via synthetic microphone).
    const graceInvite = await call<{ link: string }>(host, server.origin, "organization.invitation.create", {
      email: "grace@example.com", role: "member", link: true,
    });
    await signUpMember(member, graceInvite.link, "Grace Hopper");

    const bobInvite = await call<{ link: string }>(host, server.origin, "organization.invitation.create", {
      email: "bob@example.com", role: "member", link: true,
    });
    await signUpMember(speaker, bobInvite.link, "Bob Ross");

    await openAgent(host, server.origin, "Mochi");
    const { meeting } = await call<{ meeting: { id: string; code: string; link: string } }>(host, server.origin, "meet.meeting.create", {
      title: "Live translation sync", access: "open", languages: { caption: "en-US", transcription: "en-US" },
    });
    const link = new URL(meeting.link, server.origin).href;

    // Host Ada joins and enables Mochi with Take notes + Let the agent hear the room so a live transcript is kept.
    await host.goto(link);
    await host.getByRole("button", { name: "Join now" }).click();
    await expect(host.locator(".mc-bar")).toBeVisible({ timeout: 30_000 });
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
    // Close host controls drawer so the stage is unobstructed.
    await host.getByRole("button", { name: "Host controls" }).click();

    // Host Ada turns on captions in Original language.
    await host.getByTestId("caption-translation-button").click();
    await host.getByRole("button", { name: "Turn on captions" }).click();

    // Grace joins and opens the caption translation popover, selects Chinese, and enables private spoken interpretation.
    await member.goto(link);
    await member.getByRole("button", { name: "Join now" }).click();
    await expect(member.locator(".mc-bar")).toBeVisible({ timeout: 30_000 });
    await checkBarNoOverflow(member, 1440, "member desktop");

    await member.getByTestId("caption-translation-button").click();
    const popover = member.getByTestId("caption-translation-popover");
    await expect(popover).toBeVisible();
    const desktopPopBox = (await popover.boundingBox())!;
    expect(desktopPopBox.x).toBeGreaterThanOrEqual(0);
    expect(desktopPopBox.x + desktopPopBox.width).toBeLessThanOrEqual(1440);
    console.log("Translation popover at 1440×900, CSS px:", Math.round(desktopPopBox.width), Math.round(desktopPopBox.height));

    const languageSelect = member.getByTestId("caption-translation-language");
    await expect(languageSelect).toBeEnabled({ timeout: 15_000 });
    await languageSelect.selectOption("zh-CN");
    const interpToggle = member.getByTestId("spoken-interpretation-toggle");
    await expect(interpToggle).toBeEnabled({ timeout: 15_000 });
    await interpToggle.click();
    await expect(interpToggle).toBeChecked({ timeout: 15_000 });
    await info.attach("translation-popover-desktop", { body: await member.screenshot(), contentType: "image/png" });
    // Start captions for Grace from the same surface.
    await member.getByRole("button", { name: "Turn on captions" }).click();

    await expect(popover).toBeHidden();

    // Publish Bob's synthetic microphone track over signaling so the call voice stand-in sends his English speech to STT.
    const bobCookies = await speakerContext.cookies(server.origin);
    const cookieHeader = bobCookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const syntheticJoin = (await call<{ join: JoinAnswer }>(speaker, server.origin, "meet.session.join", { code: meeting.code, clientKind: "page" })).join;
    expect(syntheticJoin.media.state).toBe("ready");
    const apiPort = Number(new URL(server.origin).port);
    const bobMicClient = await signalingClient(
      fakeContext,
      apiPort,
      { cookie: cookieHeader, origin: server.origin },
      { callId: syntheticJoin.call.id, endpointId: syntheticJoin.endpoint!, mediaEpoch: syntheticJoin.call.mediaEpoch },
    );
    await bobMicClient.ok("session.open", { grant: syntheticJoin.grant! });
    const transports = await bobMicClient.transports(device(opus));
    await bobMicClient.ok("producer.create", { transport: transports.send, source: "microphone", rtpParameters: track(opus) });

    await expect.poll(() => voice.hears(syntheticJoin.participant), { timeout: 15_000 }).toBe(true);
    expect(voice.speak(syntheticJoin.participant, 1000)).toBe(1);

    // Grace sees Chinese translated caption + language chip + Machine interpretation badge (HAT-68, HAT-69).
    const memberBand = member.locator(".mc-captions");
    await expect(memberBand).toBeVisible({ timeout: 20_000 });
    await expect(memberBand.getByTestId("caption-language-chip")).toContainText("中文（简体）");
    await expect(memberBand.getByTestId("machine-interpretation-badge")).toBeVisible();
    await expect(memberBand).toContainText(`zh-CN: ${SAID}`, { timeout: 20_000 });

    // One click shows the original spoken English right under the translation (AGH-195).
    await memberBand.getByTestId("caption-original-toggle").click();
    await expect(memberBand.getByTestId("caption-original-text")).toContainText(SAID);
    const bandBox = (await memberBand.boundingBox())!;
    console.log("Translated caption band at 1440×900, CSS px:", Math.round(bandBox.width), Math.round(bandBox.height));
    await info.attach("translated-captions-desktop", { body: await member.screenshot(), contentType: "image/png" });

    // Ada's screen keeps original English with NO translation chip and NO machine interpretation badge (HAT-68, HAT-69).
    const hostBand = host.locator(".mc-captions");
    await expect(hostBand).toBeVisible({ timeout: 20_000 });
    await expect(hostBand).toContainText(SAID, { timeout: 20_000 });
    await expect(hostBand).not.toContainText("zh-CN:");
    await expect(hostBand.getByTestId("caption-language-chip")).toHaveCount(0);
    await expect(hostBand.getByTestId("machine-interpretation-badge")).toHaveCount(0);

    // The language chip opens the same panel. Tab reaches its controls before leaving the group.
    const chip = memberBand.getByTestId("caption-language-chip");
    await chip.press("Enter");
    await expect(member.getByTestId("caption-translation-button")).toBeFocused();
    await member.keyboard.press("Tab");
    await expect(popover.getByRole("button", { name: "Close" })).toBeFocused();
    await member.keyboard.press("Escape");
    await expect(popover).toBeHidden();
    await expect(member.getByTestId("caption-translation-button")).toBeFocused();

    // Hard invariant (AGH-197): the kept live transcript stores ONLY the original English words.
    const found = await call<{ transcript?: string }>(host, server.origin, "transcription.transcript.find", { call: syntheticJoin.call.id });
    expect(found.transcript).toBeTruthy();
    const transcript = await call<Transcript>(host, server.origin, "transcription.transcript.get", { transcript: found.transcript! });
    expect(transcript.segments.length).toBeGreaterThanOrEqual(1);
    expect(transcript.segments[0].text).toBe(SAID);
    expect(transcript.segments[0].text).not.toMatch(/zh-CN:/);

    // Phone layout (390×844): zero horizontal overflow in `.mc-bar` and popover fits cleanly inside viewport.
    await member.setViewportSize({ width: 390, height: 844 });
    await checkBarNoOverflow(member, 390, "member phone");
    await member.getByTestId("caption-translation-button").click();
    await expect(popover).toBeVisible();
    const phonePopBox = (await popover.boundingBox())!;
    expect(phonePopBox.x).toBeGreaterThanOrEqual(0);
    expect(phonePopBox.x + phonePopBox.width).toBeLessThanOrEqual(390);
    console.log("Translation popover at 390×844, CSS px:", Math.round(phonePopBox.width), Math.round(phonePopBox.height));
    await info.attach("translation-popover-phone", { body: await member.screenshot(), contentType: "image/png" });
  } finally {
    await hostContext.close();
    await memberContext.close();
    await speakerContext.close();
    await stop();
  }
});

test("without a translator or speech model, caption translation and spoken interpretation are disabled with clear reasons (HAT-70)", async ({ page }, info) => {
  test.setTimeout(180_000);
  const server = await freshServer(MODULES, "embedded", { WORKSPACE_TESTING: "1" });
  try {
    await signIn(page, server.link);
    const { meeting } = await call<{ meeting: { id: string; code: string; link: string } }>(page, server.origin, "meet.meeting.create", {
      title: "Unconfigured translation", access: "open",
    });
    const link = new URL(meeting.link, server.origin).href;
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(link);
    await page.getByRole("button", { name: "Join now" }).click();
    await expect(page.locator(".mc-bar")).toBeVisible({ timeout: 30_000 });

    for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      await page.setViewportSize({ width, height });
      await checkBarNoOverflow(page, width, `unconfigured ${width}`);
      const button = page.getByTestId("caption-translation-button");
      await button.click();
      const popover = page.getByTestId("caption-translation-popover");
      await expect(popover).toBeVisible();
      await expect(page.getByTestId("caption-translation-language")).toBeDisabled();
      await expect(page.getByTestId("caption-translation-why")).toBeVisible();
      await expect(page.getByTestId("spoken-interpretation-toggle")).toBeDisabled();
      await expect(page.getByTestId("spoken-interpretation-why")).toBeVisible();
      const popBox = (await popover.boundingBox())!;
      expect(popBox.x).toBeGreaterThanOrEqual(0);
      expect(popBox.x + popBox.width).toBeLessThanOrEqual(width);
      await info.attach(`translation-disabled-${width}`, { body: await page.screenshot(), contentType: "image/png" });
      await button.click();
    }
  } finally {
    await server.stop();
  }
});
