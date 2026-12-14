import { expect, test, type Page } from "@playwright/test";
import { made, watchCapture, type Recorded } from "./support/meet-capture";
import { CORE, freshServer, makeAdministrator, skipStarterPack } from "./support/first-run";

test.use({ launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] } });

interface CaptureWindow extends Window { recorded: Recorded }
async function microphoneState(page: Page) {
  return page.evaluate(() => (window as CaptureWindow).recorded.flatMap(entry => entry.tracks).filter(track => track.kind === "audio").map(track => ({
    id: track.id, state: track.readyState, noise: track.getSettings().noiseSuppression,
  })));
}

test("a person chooses local microphone noise cancellation before and during a meeting", async ({ page }, info) => {
  const server = await freshServer(CORE + ",rtc,meet");
  try {
    await watchCapture(page, server.origin);
    await page.goto(server.link);
    await makeAdministrator(page);
    await skipStarterPack(page);
    await page.getByRole("button", { name: "Open the workspace" }).click();
    const response = await page.request.post(server.origin + "/workspace-api/capabilities/meet.meeting.create", { data: { title: "Microphone settings" } });
    expect(response.ok()).toBe(true);
    const { meeting } = await response.json();
    await page.goto(new URL(meeting.link, server.origin).href);
    const more = page.getByRole("button", { name: "More options" });
    await more.click();
    const lobby = page.getByRole("checkbox", { name: "Noise cancellation" });
    await expect(lobby).toBeChecked();
    await lobby.uncheck();
    await page.keyboard.press("Escape");
    expect(await microphoneState(page)).toEqual([]);
    await page.getByRole("button", { name: "Turn on microphone" }).click();
    await expect.poll(() => microphoneState(page).then(tracks => tracks.at(-1)?.noise)).toBe(false);
    const level = page.locator(".mg-mic-level span");
    await expect.poll(() => level.evaluate(bar => bar.getBoundingClientRect().width)).toBeGreaterThan(0);
    const liveSettings = () => microphoneState(page).then(tracks => tracks.filter(track => track.state === "live").map(track => track.noise));
    await more.click();
    await lobby.click();
    await expect(lobby).toBeChecked();
    await expect.poll(liveSettings).toEqual([true]);
    const lobbyRow = await lobby.locator("..").boundingBox();
    expect(lobbyRow!.height).toBeGreaterThanOrEqual(44);
    await info.attach("noise-cancellation-lobby", { body: await page.screenshot(), contentType: "image/png" });
    await page.keyboard.press("Escape");
    if (process.env.WORKSPACE_TEST_EXPECT_MEDIA === "ready") {
      await page.getByRole("button", { name: "Join now" }).click();
      await expect(page.getByRole("button", { name: "Turn off microphone" })).toBeEnabled();
      await expect.poll(() => microphoneState(page).then(tracks => tracks.filter(track => track.state === "live").length)).toBe(1);
      await expect.poll(() => made(page)).toEqual([{ source: "microphone", id: expect.any(String) }]);
      const producers = await made(page);
      await page.getByRole("button", { name: "Turn off microphone" }).click();
      await page.getByRole("button", { name: "Audio settings" }).click();
      const active = page.getByRole("menuitemcheckbox", { name: "Noise cancellation" });
      await expect(active).toBeChecked();
      await active.click();
      await expect(active).not.toBeChecked();
      await expect.poll(liveSettings).toEqual([false]);
      expect(await made(page)).toEqual(producers);
      await expect(page.getByRole("button", { name: "Turn on microphone" })).toBeVisible();
      const bounds = await active.boundingBox();
      expect(bounds!.x).toBeGreaterThanOrEqual(0);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
      const menuRow = await active.locator("..").boundingBox();
      expect(menuRow!.height).toBeGreaterThanOrEqual(44);
      console.log("Desktop noise cancellation (lobby row, menu row, checkbox), CSS px:", lobbyRow!.height, menuRow!.height, bounds!.width, bounds!.height);
      await info.attach("noise-cancellation-call", { body: await page.screenshot(), contentType: "image/png" });
    }
  } finally { await server.stop(); }
});

test("the lobby reveals devices after permission, releases the probes and tests the chosen output locally", async ({ page }, info) => {
  const server = await freshServer(CORE + ",rtc,meet");
  try {
    await watchCapture(page, server.origin);
    // Chrome's stand-ins are pre-authorized. Model a first visit where device IDs are hidden until consent.
    await page.addInitScript(() => {
      const media = navigator.mediaDevices;
      if (!media) return;
      const enumerate = media.enumerateDevices.bind(media);
      media.enumerateDevices = async () => {
        const recordings = (window as CaptureWindow).recorded ?? [];
        const audio = recordings.some(item => item.constraints.audio);
        const video = recordings.some(item => item.constraints.video);
        const available = await enumerate();
        const visible = available.filter(device => device.kind === "videoinput" ? video : audio);
        const hidden = (kind: MediaDeviceKind) => ({ kind, label: "", deviceId: "", groupId: "", toJSON: () => ({}) });
        if (!audio) visible.push(hidden("audioinput"));
        if (!video) visible.push(hidden("videoinput"));
        return visible;
      };
    });
    await page.goto(server.link);
    await makeAdministrator(page);
    await skipStarterPack(page);
    await page.getByRole("button", { name: "Open the workspace" }).click();
    const created = await page.request.post(server.origin + "/workspace-api/capabilities/meet.meeting.create", { data: { title: "Device setup" } });
    expect(created.ok()).toBe(true);
    const { meeting } = await created.json();
    await page.goto(new URL(meeting.link, server.origin).href);
    const captureStates = () => page.evaluate(() => (window as CaptureWindow).recorded.flatMap(item => item.tracks.map(track => track.readyState)));
    const allow = page.getByRole("button", { name: "Allow microphone" });
    await expect(allow).toBeVisible();
    await expect(page.getByRole("combobox", { name: "Speakers" })).toBeDisabled();
    expect(await captureStates()).toEqual([]);
    await info.attach("lobby-permission", { body: await page.screenshot(), contentType: "image/png" });
    await allow.click();
    await expect(page.getByRole("combobox", { name: "Microphone" })).toBeEnabled();
    await expect(page.getByRole("combobox", { name: "Speakers" })).toBeEnabled();
    expect(await captureStates()).toEqual(["ended"]);
    await info.attach("lobby-permission-audio", { body: await page.screenshot(), contentType: "image/png" });
    await page.getByRole("button", { name: "Allow camera" }).click();
    await expect(page.getByRole("combobox", { name: "Camera" })).toBeEnabled();
    expect(await captureStates()).toEqual(["ended", "ended"]);
    await expect(page.getByRole("button", { name: "Turn on microphone" })).toBeEnabled();
    await expect(page.getByRole("button", { name: "Turn on camera" })).toBeEnabled();
    await info.attach("lobby-permission-ready", { body: await page.screenshot(), contentType: "image/png" });

    const speakers = page.getByRole("combobox", { name: "Speakers" });
    const output = await speakers.locator("option").last().getAttribute("value");
    await speakers.selectOption(output!);
    await page.getByRole("button", { name: "Test speakers" }).click();
    const previewTest = page.locator(".mg-test-icon audio");
    await expect.poll(() => previewTest.evaluate((player: HTMLAudioElement) => player.sinkId)).toBe(output);
    await expect(page.getByRole("button", { name: "Test speakers" })).toBeEnabled();
    expect(await captureStates()).toEqual(["ended", "ended"]);
    await page.getByRole("button", { name: "More options" }).click();
    const testSound = page.getByRole("button", { name: "Test speakers" });
    await testSound.click();
    const audio = page.locator(".mg-speaker-test audio");
    await expect.poll(() => audio.evaluate((player: HTMLAudioElement) => player.sinkId)).toBe(output);
    await expect(testSound).toBeEnabled();
    await expect(page.getByRole("alert")).toHaveCount(0);
    expect(await captureStates()).toEqual(["ended", "ended"]);
    await audio.evaluate(async (player: HTMLAudioElement) => {
      await player.setSinkId("");
      HTMLMediaElement.prototype.setSinkId = () => Promise.reject(new DOMException("Device removed", "NotFoundError"));
    });
    await testSound.click();
    await expect(page.getByRole("alert")).toContainText("Could not play the test sound");
    await info.attach("lobby-test-failed", { body: await page.screenshot(), contentType: "image/png" });
    await page.keyboard.press("Escape");
    await page.evaluate(id => {
      const media = navigator.mediaDevices;
      const enumerate = media.enumerateDevices.bind(media);
      media.enumerateDevices = async () => (await enumerate()).filter(device => device.deviceId !== id);
      media.dispatchEvent(new Event("devicechange"));
    }, output);
    const fallback = page.getByRole("button", { name: "System default" });
    await expect(fallback).toBeVisible();
    await info.attach("lobby-output-removed", { body: await page.screenshot(), contentType: "image/png" });
    await fallback.click();
    await expect(fallback).toBeHidden();
  } finally { await server.stop(); }
});
