import { expect, test, type Locator, type Page } from "@playwright/test";
import { call, closeAccounts, prepareAccounts, visit } from "./support/accounts";
import { turnOff, turnOnWithDefaults } from "./support/features";
import { SPEECH_KEY, startSpeechStub } from "./support/speech-stub.mjs";

/*
 * Captions in a call with real media (MA2; docs/requirements-agent-host.md: HAT-31, AGH-113, AGH-303): one person
 * turns captions on for themselves and reads who said what, the other sees none and is not told, and nothing reaches a
 * speech engine while nobody reads captions. Chrome's stand-in microphone beeps about once a second; the media service
 * (services/media) gives each microphone to the call voice service (services/call-voice), and the words are those the
 * speech stand-in (support/speech-stub.mjs) is told. The same over HTTP and the signaling channel, on both databases
 * and with stand-ins for both services, is apps/api/src/rtc-captions.test.ts.
 *
 * Needs, besides what tests/meet-media.spec.ts needs, the call voice service beside the workspace:
 * `node --experimental-strip-types services/call-voice/main.ts` with WORKSPACE_RTC_CALL_VOICE_SECRET, the workspace
 * started with WORKSPACE_RTC_CALL_VOICE_URL and the same secret, and WORKSPACE_TEST_EXPECT_CALL_VOICE=ready.
 */
test.skip(process.env.WORKSPACE_TEST_EXPECT_MEDIA !== "ready" || process.env.WORKSPACE_TEST_EXPECT_CALL_VOICE !== "ready",
  "Needs the media service and the call voice service beside the workspace, and WORKSPACE_TEST_EXPECT_MEDIA=ready with WORKSPACE_TEST_EXPECT_CALL_VOICE=ready.");
test.use({ launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"] } });
test.setTimeout(180_000);

const SAID = "Remind the team about the review on Friday.";
const FEATURES = ["transcription.live"];
let accounts: Page[] = [];
let speech: Awaited<ReturnType<typeof startSpeechStub>> | undefined;
let ears = "";
/** What the speech stand-in was sent: a stream or a file each, without the connection's test. */
const sentToSpeech = async () => (await (await fetch(`http://127.0.0.1:${speech!.port}/stub/requests`)).json() as { path: string }[])
  .filter((entry) => entry.path !== "/v1/models");

test.beforeAll(async ({ browser }) => {
  accounts = await prepareAccounts(browser, "Ada Lovelace");
  const [hedy] = accounts;
  // The organization's speech model is the stand-in, and live captions are turned on, as Admin › Apps › AI models does.
  speech = await startSpeechStub();
  ears = (await call<{ id: string }>(hedy, "models.connection.create", { preset: "openai", name: "Captions speech stand-in", address: speech.url, key: SPEECH_KEY })).id;
  expect((await call<{ ok: boolean }>(hedy, "models.connection.test", { id: ears })).ok).toBe(true);
  await call(hedy, "models.default.set", { kind: "transcription", model: { connection: ears, model: "gpt-realtime-whisper" } });
  expect(await turnOnWithDefaults((id, input) => call(hedy, id, input), FEATURES)).toEqual(FEATURES);
  await fetch(`http://127.0.0.1:${speech.port}/stub/say`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: SAID }) });
});
test.afterAll(async () => {
  const hedy = accounts[0];
  if (hedy) {
    // The organization is left as it was found, for the cases of other files.
    await turnOff((id, input) => call(hedy, id, input), FEATURES).catch(() => {});
    if (ears) await call(hedy, "models.connection.remove", { id: ears }).catch(() => {});
  }
  await speech?.close();
  await closeAccounts(accounts);
});

const control = (page: Page, name: string) => page.locator(".mc-controls").getByRole("button", { name, exact: true });
const band = (page: Page) => page.getByRole("region", { name: "Captions" });
const live = (page: Page) => expect(page.locator(".mc-media-notice")).toHaveCount(0, { timeout: 45_000 });
const box = async (target: Locator) => { const size = (await target.boundingBox())!; return { x: Math.round(size.x), y: Math.round(size.y), width: Math.round(size.width), height: Math.round(size.height) }; };
const style = (target: Locator, property: string) => target.evaluate((element, name) => getComputedStyle(element).getPropertyValue(name), property);

test("one person reads captions with the speakers' names, the other sees none, and nothing is heard before (HAT-31)", { tag: ["@HAT-31", "@AGH-113"] }, async () => {
  const [hedy, ada] = accounts;
  const { meeting } = await call<{ meeting: { code: string } }>(hedy, "meet.meeting.create", {});
  // Hedy speaks: her microphone is on from the lobby. Ada listens with hers off.
  await visit(hedy, `#/meet/${meeting.code}`);
  await hedy.getByRole("button", { name: "Turn on microphone" }).click();
  await hedy.getByRole("button", { name: "Join now" }).click();
  await live(hedy);
  await expect(control(hedy, "Turn off microphone")).toBeEnabled();
  await visit(ada, `#/meet/${meeting.code}`);
  await ada.getByRole("button", { name: "Join now" }).click();
  await expect(ada.getByTestId("tile")).toHaveCount(2);
  await live(ada);

  // Nobody reads captions: the call is not heard, and no speech engine was sent anything while Hedy spoke (AGH-113).
  const languages = control(ada, "Captions and translation");
  await languages.click();
  const on = control(ada, "Turn on captions");
  await expect(on).toBeEnabled();
  await expect(on).toHaveAttribute("aria-pressed", "false");
  await ada.waitForTimeout(3000);
  expect(await sentToSpeech()).toEqual([]);

  // Ada turns captions on for herself and reads Hedy's words under Hedy's name.
  await on.click();
  await expect(languages).toHaveClass(/\bon\b/);
  const line = band(ada).locator(".mc-caption").filter({ hasText: SAID }).first();
  await expect(line, "the words arrive while Hedy speaks").toBeVisible({ timeout: 30_000 });
  await expect(line.locator(".mc-caption-name")).toHaveText("Hedy Lamarr");
  expect((await sentToSpeech()).length).toBeGreaterThan(0);
  // Hedy was not told and reads none: captions are each person's own.
  await control(hedy, "Captions and translation").click();
  await expect(control(hedy, "Turn on captions")).toHaveAttribute("aria-pressed", "false");
  await expect(band(hedy)).toHaveCount(0);

  // The button and the band, by the values recorded from Google Meet (docs/ui/meet.md, Captions).
  expect(await box(languages)).toMatchObject({ width: 56, height: 48 });
  expect(await style(languages, "background-color")).toBe("rgb(168, 199, 250)");
  const region = band(ada);
  const bar = await box(ada.locator(".mc-bar"));
  const desktop = await box(region);
  expect(desktop.width).toBe(616);
  expect(desktop.y + desktop.height, "the band stands above the bar").toBeLessThanOrEqual(bar.y);
  expect(await box(line.locator(".m-avatar").first())).toMatchObject({ width: 40, height: 40 });
  expect(await style(line.locator(".mc-caption-name"), "font-weight")).toBe("500");
  expect(await style(line.locator(".mc-caption-name"), "font-size")).toBe("16px");
  expect(await style(line.locator(".mc-caption-text"), "font-size")).toBe("24px");
  expect(await style(line.locator(".mc-caption-text"), "color")).toBe("rgb(255, 255, 255)");
  expect(await region.locator(".mc-caption").count()).toBeLessThanOrEqual(3);

  // At a phone's width the band keeps 16px on each side and stays above the bar.
  await ada.setViewportSize({ width: 390, height: 844 });
  await expect(ada.locator(".meet-phone")).toBeVisible();
  await expect(line).toBeVisible();
  const phone = await box(region);
  expect(phone).toMatchObject({ x: 16, width: 358 });
  expect(phone.y + phone.height).toBeLessThanOrEqual((await box(ada.locator(".mc-bar"))).y);
  expect(await style(line.locator(".mc-caption-text"), "font-size")).toBe("18px");
  await ada.setViewportSize({ width: 1440, height: 900 });

  // Off, the band goes and keeps nothing.
  await languages.click();
  await control(ada, "Turn off captions").click();
  await expect(languages).not.toHaveClass(/\bon\b/);
  await languages.click();
  await expect(control(ada, "Turn on captions")).toHaveAttribute("aria-pressed", "false");
  await expect(band(ada)).toHaveCount(0);
});
