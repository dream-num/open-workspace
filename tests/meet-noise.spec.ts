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
    const lobby = page.getByRole("checkbox", { name: "Noise cancellation" });
    await expect(lobby).toBeChecked();
    await lobby.uncheck();
    expect(await microphoneState(page)).toEqual([]);
    await page.getByRole("button", { name: "Turn on microphone" }).click();
    await expect.poll(() => microphoneState(page).then(tracks => tracks.at(-1)?.noise)).toBe(false);
    const liveSettings = () => microphoneState(page).then(tracks => tracks.filter(track => track.state === "live").map(track => track.noise));
    await lobby.click();
    await expect(lobby).toBeChecked();
    await expect.poll(liveSettings).toEqual([true]);
    const lobbyRow = await lobby.locator("..").boundingBox();
    expect(lobbyRow!.height).toBeGreaterThanOrEqual(44);
    await info.attach("noise-cancellation-lobby", { body: await page.screenshot(), contentType: "image/png" });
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
