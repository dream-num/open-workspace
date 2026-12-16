import type { ConversationView } from "@open-workspace/chat-contracts";
import { expect, test, type Page } from "@playwright/test";
import { api, call, closeAccounts, prepareAccounts, visit } from "./support/accounts";

/*
 * Video messages (VM1; CHAT-166), as Google Chat records them: the button beside the microphone opens the camera, a
 * countdown starts the recording, the time runs against the limit with Pause and Stop, the recording is played back
 * with Re-record and Send, and the message carries its clip and plays inline for the reader. The organization's
 * settings take the button away and shorten the limit, at which the recording stops by itself. Chrome's stand-in camera
 * and microphone are recorded; the person's real devices, Safari and a phone are named in the handover.
 */

test.use({ launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"] } });

const idOf = async (page: Page): Promise<string> => (await (await page.request.get(api("session"))).json()).principal.user.id as string;
const message = (page: Page, text: RegExp | string) => page.getByRole("article", { name: /^Message from / }).filter({ hasText: text });

async function setting(admin: Page, key: string, value: unknown) {
  const own = (await call<{ key: string; own?: { version: number } }[]>(admin, "admin.setting.list", { scope: "organization" })).find((entry) => entry.key === key);
  await call(admin, "admin.setting.change", { key, value, expectedVersion: own?.own?.version ?? 0 });
}
async function openConversation(page: Page, conversation: string) {
  await visit(page, `#/chat/c/${conversation}`);
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
}
/** What the review's player says of the recording: its length, once it knows it. */
async function lengthOf(page: Page) {
  const video = page.getByTestId("chat-video-message").locator("video[controls]");
  const known = () => video.evaluate((element: HTMLVideoElement) => ({ duration: Number.isFinite(element.duration) ? element.duration : -1, ready: element.readyState, type: element.currentSrc.slice(0, 5) }));
  await expect.poll(async () => (await known()).duration, { timeout: 15_000 }).toBeGreaterThan(0);
  return (await known()).duration;
}

test.describe("Video messages from Chat's composer (VM1: CHAT-166)", () => {
  let accounts: Page[];

  test.beforeAll(async ({ browser }) => { accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper"); });
  test.afterAll(async () => {
    const [hedy] = accounts ?? [];
    if (hedy) {
      await setting(hedy, "chat.videoMessages.enabled", true).catch(() => {});
      await setting(hedy, "chat.videoMessage.maxSeconds", 180).catch(() => {});
    }
    await closeAccounts(accounts ?? []);
  });

  test("a busy camera offers a retry and leaves the typed draft alone", async () => {
    const [, ada, grace] = accounts;
    const room = await call<ConversationView>(ada, "chat.conversation.create", { kind: "space", name: `Camera ${Date.now()}`, people: [await idOf(grace)] });
    try {
      await openConversation(ada, room.id);
      const field = ada.getByRole("textbox", { name: "Message", exact: true });
      await field.fill("Keep this draft");
      await ada.evaluate(() => {
        const devices = navigator.mediaDevices;
        const open = devices.getUserMedia.bind(devices);
        devices.getUserMedia = () => {
          devices.getUserMedia = open;
          throw Object.assign(Error("Camera busy"), { name: "NotReadableError" });
        };
      });
      await ada.getByRole("button", { name: "Record a video message" }).click();
      const dialog = ada.getByTestId("chat-video-message");
      await expect(dialog.getByRole("alert")).toContainText("camera or microphone");
      await dialog.getByRole("button", { name: "Try again" }).click();
      await expect(dialog.getByRole("button", { name: "Start recording" })).toBeVisible();
      await dialog.locator("header").getByRole("button", { name: "Cancel" }).click();
      await expect(field).toHaveValue("Keep this draft");
    } finally {
      await call(ada, "chat.conversation.delete", { conversation: room.id }).catch(() => {});
    }
  });

  test("a 20-second video message is recorded, recorded again, sent, and plays with its length for the reader", async ({}, info) => {
    test.setTimeout(240_000);
    const [, ada, grace] = accounts;
    const stamp = Date.now();
    const room = await call<ConversationView>(ada, "chat.conversation.create", { kind: "space", name: `Video ${stamp}`, people: [await idOf(grace)] });
    try {
      await openConversation(ada, room.id);
      await ada.getByRole("button", { name: "Record a video message" }).click();
      const dialog = ada.getByRole("dialog", { name: "Video message" });
      await expect(dialog.getByRole("button", { name: "Start recording" })).toBeVisible({ timeout: 15_000 });
      await expect.poll(() => dialog.locator("video.mirror").evaluate((video: HTMLVideoElement) => video.videoWidth)).toBeGreaterThan(0);

      // A first take, stopped early, then recorded again.
      await dialog.getByRole("button", { name: "Start recording" }).click();
      await expect(dialog.getByText("Recording starts in 3")).toBeVisible();
      const timer = dialog.getByRole("timer");
      await expect(timer).toHaveAccessibleName(/^0:0\d of 3:00$/, { timeout: 10_000 });
      await expect(timer).toHaveAccessibleName(/^0:0[2-9] of 3:00$/, { timeout: 10_000 });
      await dialog.getByRole("button", { name: "Pause recording" }).click();
      await expect(dialog.getByRole("button", { name: "Resume recording" })).toBeVisible();
      await dialog.getByRole("button", { name: "Resume recording" }).click();
      await dialog.getByRole("button", { name: "Stop" }).click();
      await expect(dialog.getByRole("button", { name: "Re-record" })).toBeVisible({ timeout: 15_000 });
      expect(await lengthOf(ada)).toBeGreaterThan(1.5);
      await dialog.getByRole("button", { name: "Re-record" }).click();

      // The second take runs 20 seconds.
      await dialog.getByRole("button", { name: "Start recording" }).click({ timeout: 15_000 });
      await expect(timer).toHaveAccessibleName("0:20 of 3:00", { timeout: 40_000 });
      await dialog.getByRole("button", { name: "Stop" }).click();
      await expect(dialog.getByRole("button", { name: "Send" })).toBeVisible({ timeout: 15_000 });
      const shot = info.outputPath("chat-video-message-review.png");
      await ada.screenshot({ path: shot });
      await info.attach("chat-video-message-review", { path: shot, contentType: "image/png" });
      const length = await lengthOf(ada);
      expect(length).toBeGreaterThan(19.5);
      expect(length).toBeLessThan(22);
      // Nothing is sent until Send.
      await expect(message(ada, /Video message · /)).toHaveCount(0);
      await dialog.getByRole("button", { name: "Send" }).click();
      const access = ada.getByRole("dialog", { name: "Some people can't open these files" });
      await expect(access).toBeVisible({ timeout: 30_000 });
      await access.getByRole("radio", { name: /Share with this conversation/ }).check();
      await access.getByRole("button", { name: "Share and send" }).click();
      await expect(dialog).toHaveCount(0);

      // The reader sees a video message with its length, and its player plays.
      await openConversation(grace, room.id);
      const sent = message(grace, /Video message · 0:2[01]/);
      await expect(sent).toBeVisible({ timeout: 30_000 });
      const listed = await call<{ messages: { clip?: { kind: string; seconds: number; width: number; height: number } }[] }>(grace, "chat.message.list", { conversation: room.id });
      const clip = listed.messages.find((entry) => entry.clip)?.clip;
      expect(clip?.kind).toBe("video");
      expect(clip!.seconds).toBeGreaterThanOrEqual(20);
      expect(clip!.width).toBeGreaterThan(0);
      await sent.getByRole("button", { name: /^Play video Video message / }).click();
      const card = sent.locator(".ch-video-card");
      await expect.poll(() => card.evaluate((element) => {
        const video = element.querySelector("video");
        return video && (video.currentTime > 0.2 || video.ended) ? "plays" : element.getAttribute("data-video-state") ?? "waiting";
      }), { timeout: 30_000 }).toBe("plays");
    } finally {
      await call(ada, "chat.conversation.delete", { conversation: room.id }).catch(() => {});
    }
  });

  test("the limit stops a video message by itself, and the setting takes the button away", async () => {
    test.setTimeout(180_000);
    const [hedy, ada, grace] = accounts;
    const room = await call<ConversationView>(ada, "chat.conversation.create", { kind: "space", name: `Video limit ${Date.now()}`, people: [await idOf(grace)] });
    try {
      await setting(hedy, "chat.videoMessage.maxSeconds", 10);
      await openConversation(ada, room.id);
      await ada.getByRole("button", { name: "Record a video message" }).click();
      const dialog = ada.getByRole("dialog", { name: "Video message" });
      await dialog.getByRole("button", { name: "Start recording" }).click({ timeout: 15_000 });
      await expect(dialog.getByRole("timer")).toHaveAccessibleName(/^0:0\d of 0:10$/, { timeout: 10_000 });
      await expect(dialog.getByRole("button", { name: "Send" })).toBeVisible({ timeout: 30_000 });
      await expect(dialog).toContainText("Recording stopped at the limit of 0:10.");
      await dialog.getByRole("button", { name: "Discard" }).click();
      await expect(dialog).toHaveCount(0);

      await setting(hedy, "chat.videoMessages.enabled", false);
      await openConversation(ada, room.id);
      await expect(ada.getByRole("button", { name: "Record a video message" })).toHaveCount(0);
    } finally {
      await setting(hedy, "chat.videoMessages.enabled", true).catch(() => {});
      await setting(hedy, "chat.videoMessage.maxSeconds", 180).catch(() => {});
      await call(ada, "chat.conversation.delete", { conversation: room.id }).catch(() => {});
    }
  });
});
