import type { ConversationView } from "@open-workspace/chat-contracts";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { api, call, closeAccounts, PAGE, prepareAccounts, visit } from "./support/accounts";

/*
 * Captures from Chat's composer (CP1: CHAT-163, CHAT-164, CHAT-168, CHAT-169, CHAT-172, CHAT-173; CAP-001):
 *   - the split capture button: a screenshot from its main part, the menu from its arrow;
 *   - a screenshot is cropped and marked, joins the composer's queue and the clipboard as a picture, and a
 *     mosaic leaves nothing readable in the file;
 *   - a screen recording is counted in, shown while it runs, reviewed, joins the queue with its file's link on the
 *     clipboard, and plays with its true length for the reader;
 *   - the organization's settings take each offer away, a narrow composer moves both into "+", and a cancelled
 *     capture leaves nothing behind.
 *
 * The browser's picker cannot be driven by a test, so the page's getDisplayMedia is replaced by a canvas that paints
 * a known picture. Everything after the pick is the product's own code: the capture source, the frame, the
 * annotator, the recorder, the upload and the clipboard. What only a person can check is named in the handover.
 */

const idOf = async (page: Page): Promise<string> =>
  (await (await page.request.get(api("session"))).json()).principal.user.id as string;

const message = (scope: Page | Locator, text: string) =>
  scope.getByRole("article", { name: /^Message from / }).filter({ hasText: text });

/** An organization's setting, changed as Admin changes it: against the version it was read at. */
async function setting(admin: Page, key: string, value: unknown) {
  const own = (await call<{ key: string; own?: { version: number } }[]>(admin, "admin.setting.list", { scope: "organization" })).find((entry) => entry.key === key);
  await call(admin, "admin.setting.change", { key, value, expectedVersion: own?.own?.version ?? 0 });
}

/** A 1280×720 "screen": blue and red quarters on white, with a line of text that a mosaic must make unreadable. */
async function fakeScreen(page: Page) {
  await page.addInitScript(() => {
    const streams: MediaStream[] = [];
    (window as unknown as { __captured: MediaStream[] }).__captured = streams;
    navigator.mediaDevices.getDisplayMedia = async () => {
      const canvas = document.createElement("canvas");
      canvas.width = 1280;
      canvas.height = 720;
      const context = canvas.getContext("2d")!;
      let frame = 0;
      const paint = () => {
        context.fillStyle = "#ffffff"; context.fillRect(0, 0, 1280, 720);
        context.fillStyle = "#1a73e8"; context.fillRect(0, 0, 640, 360);
        context.fillStyle = "#d93025"; context.fillRect(640, 360, 640, 360);
        context.fillStyle = "#202124"; context.font = "600 40px sans-serif";
        context.fillText("PRIVATE NAME 4111-1111", 40, 600);
        context.fillStyle = frame++ % 2 ? "#188038" : "#f9ab00"; context.fillRect(1200, 0, 80, 40);
      };
      paint();
      const timer = setInterval(paint, 50);
      const stream = canvas.captureStream(20);
      stream.getVideoTracks()[0]!.addEventListener("ended", () => clearInterval(timer));
      // A stopped track of a canvas does not say so by itself: stopping is what the product does, and is what ends it.
      const track = stream.getVideoTracks()[0]!, stop = track.stop.bind(track);
      track.stop = () => { stop(); clearInterval(timer); };
      streams.push(stream);
      return stream;
    };
  });
}

const capturedStates = (page: Page) => page.evaluate(() =>
  (window as unknown as { __captured: MediaStream[] }).__captured.map((stream) => stream.getVideoTracks()[0]!.readyState));

async function openConversation(page: Page, conversation: string) {
  await visit(page, `#/chat/c/${conversation}`);
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
}

/** Sends what the composer holds; the sender is told who cannot open the files and shares them with the conversation (CHAT-041). */
async function sendShared(page: Page) {
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  const access = page.getByRole("dialog", { name: "Some people can't open these files" });
  await expect(access).toBeVisible();
  await access.getByRole("radio", { name: /Share with this conversation/ }).check();
  await access.getByRole("button", { name: "Share and send" }).click();
}

/** Drags on the annotator's picture between two points given as fractions of its width and height. */
async function drag(page: Page, from: [number, number], to: [number, number]) {
  const box = (await page.getByRole("img", { name: "Picture to edit" }).boundingBox())!;
  await page.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1]);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * (from[0] + to[0]) / 2, box.y + box.height * (from[1] + to[1]) / 2, { steps: 4 });
  await page.mouse.move(box.x + box.width * to[0], box.y + box.height * to[1], { steps: 4 });
  await page.mouse.up();
}

/** The picture on the clipboard: its size, and how many colours each of a few 8×8 squares holds. */
async function clipboardPicture(page: Page, squares: [number, number][]) {
  return page.evaluate(async (at) => {
    const [item] = await navigator.clipboard.read();
    const blob = await item!.getType("image/png");
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d")!;
    context.drawImage(bitmap, 0, 0);
    const colours = at.map(([x, y]) => {
      const { data } = context.getImageData(x, y, 8, 8);
      const seen = new Set<string>();
      for (let index = 0; index < data.length; index += 4) seen.add(`${data[index]},${data[index + 1]},${data[index + 2]}`);
      return [...seen];
    });
    return { width: bitmap.width, height: bitmap.height, colours };
  }, squares);
}

test.describe("Captures from Chat's composer (CP1: CHAT-163 to CHAT-173)", () => {
  let accounts: Page[];
  let ids: Record<"hedy" | "ada" | "grace", string>;

  test.beforeAll(async ({ browser }) => {
    accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
    const [hedy, ada, grace] = accounts;
    ids = { hedy: await idOf(hedy), ada: await idOf(ada), grace: await idOf(grace) };
    await ada.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: PAGE });
    await fakeScreen(ada);
  });

  test.afterAll(async () => {
    const [hedy] = accounts ?? [];
    if (hedy) {
      await setting(hedy, "chat.screenshots.enabled", true).catch(() => {});
      await setting(hedy, "chat.screenRecording.enabled", true).catch(() => {});
      await setting(hedy, "chat.screenRecording.maxSeconds", 180).catch(() => {});
    }
    await closeAccounts(accounts ?? []);
  });

  test("a screenshot is cropped and marked, joins the message and the clipboard, and a cancelled one leaves nothing", async () => {
    test.setTimeout(180_000);
    const [, ada, grace] = accounts;
    const stamp = Date.now();
    const room = await call<ConversationView>(ada, "chat.conversation.create", { kind: "space", name: `Capture ${stamp}`, people: [ids.grace] });
    try {
      expect(room.capture).toEqual({ screenshots: true, screenRecording: true, screenRecordingSeconds: 180, videoMessage: true, videoMessageSeconds: 180 });
      await openConversation(ada, room.id);
      const capture = ada.getByTestId("chat-capture");
      await expect(capture.getByRole("button", { name: "Screenshot", exact: true })).toBeVisible();
      await expect(capture.getByRole("button", { name: "More ways to capture" })).toBeVisible();
      const add = ada.locator(".ch-plus");
      await add.getByRole("button", { name: "Add", exact: true }).click();
      await expect(add.getByRole("button", { name: "Upload from device" })).toBeVisible();
      await expect(add.getByRole("button", { name: /Screenshot|Screen recording|Video meeting/ })).toHaveCount(0);
      await ada.keyboard.press("Escape");
      const [scissors, arrow, video] = await ada.locator(".ch-capture button > svg, .ch-video-message > svg").evaluateAll(icons => icons.map(icon => {
        const box = icon.getBoundingClientRect();
        return { x: box.x + box.width / 2, y: box.y + box.height / 2, width: getComputedStyle(icon).width };
      }));
      expect(scissors.width).toBe("20px");
      expect(scissors.y).toBe(arrow.y);
      expect(Math.abs(arrow.x - scissors.x)).toBe(20);
      expect(video.y).toBe(arrow.y);
      expect(Math.abs(video.x - arrow.x)).toBe(32);
      const tools = ada.locator(".ch-tools");
      const upload = tools.getByRole("button", { name: "Upload from device" });
      const drive = tools.getByRole("button", { name: "Add from Drive" });
      await expect(upload).toHaveCount(0);
      await expect(drive).toHaveCount(0);
      await tools.getByRole("button", { name: "Add", exact: true }).click();
      await expect(upload).toBeVisible();
      await expect(drive).toBeVisible();
      await expect(tools.getByRole("button", { name: "Add a video meeting card" })).toHaveCount(0);
      await ada.keyboard.press("Escape");
      await ada.getByRole("button", { name: "Call options" }).click();
      await ada.getByRole("button", { name: "Send a Meet link" }).click();
      await expect(ada.getByTestId("chat-video-message")).toHaveCount(0);
      await ada.getByRole("button", { name: "Remove meeting" }).click();

      // Cancelled: the annotator opens, Escape closes it, and nothing was queued or uploaded.
      let uploads = 0;
      ada.on("request", (request) => { if (request.method() === "POST" && request.url().endsWith("/workspace-api/files")) uploads++; });
      await capture.getByRole("button", { name: "Screenshot", exact: true }).click();
      const annotator = ada.getByTestId("image-annotator");
      await expect(annotator).toBeVisible();
      await expect(ada.getByTestId("image-annotator-size")).toHaveText("1280 × 720");
      // One frame was all that was asked for: the stream is over before anything is drawn.
      expect(await capturedStates(ada)).toEqual(["ended"]);
      await ada.keyboard.press("Escape");
      await expect(annotator).toBeHidden();
      await expect(ada.locator(".ch-queue-item")).toHaveCount(0);
      expect(uploads).toBe(0);

      // Taken: crop to the left part, cover the private line with a mosaic, point at it, undo and redo the arrow.
      await capture.getByRole("button", { name: "Screenshot", exact: true }).click();
      await expect(annotator).toBeVisible();
      await expect(annotator.getByRole("button", { name: "Crop" })).toHaveAttribute("aria-pressed", "true");
      await drag(ada, [0, 0.25], [0.75, 1]);
      await expect(ada.getByTestId("image-annotator-size")).toHaveText("960 × 540");
      await annotator.getByRole("button", { name: "Mosaic" }).click();
      await drag(ada, [0.02, 0.76], [0.5, 0.88]);
      await annotator.getByRole("button", { name: "Arrow" }).click();
      await annotator.getByRole("button", { name: "Thick" }).click();
      await annotator.getByRole("button", { name: "Green" }).click();
      await drag(ada, [0.65, 0.6], [0.55, 0.78]);
      await expect(annotator.getByRole("button", { name: "Redo" })).toBeDisabled();
      await annotator.getByRole("button", { name: "Undo" }).click();
      await expect(annotator.getByRole("button", { name: "Redo" })).toBeEnabled();
      await ada.keyboard.press("Control+Shift+Z");
      await expect(annotator.getByRole("button", { name: "Redo" })).toBeDisabled();
      await annotator.getByRole("button", { name: "Text" }).click();
      await drag(ada, [0.1, 0.4], [0.1, 0.4]);
      await ada.getByRole("textbox", { name: "Text" }).fill("Look here");
      await ada.keyboard.press("Enter");
      await annotator.getByRole("button", { name: "Add to message" }).click();
      await expect(annotator).toBeHidden();
      await expect(ada.getByText("Added to your message and copied")).toBeVisible();

      const queued = ada.locator(".ch-queue-item").filter({ hasText: /^Screenshot \d{4}-\d{2}-\d{2} \d{2}\.\d{2}\.\d{2}\.png/ });
      await expect(queued).toHaveCount(1);
      await expect(queued).toHaveAttribute("data-upload-state", "ready", { timeout: 30_000 });
      expect(uploads).toBe(1);

      // The clipboard holds the cropped picture. Inside the mosaic every square is one colour; the corner above it is
      // the blue quarter untouched, and the private line's dark text is nowhere in the covered strip.
      const copied = await clipboardPicture(ada, [[40, 400], [200, 420], [400, 440], [20, 20]]);
      expect([copied.width, copied.height]).toEqual([960, 540]);
      for (const square of copied.colours.slice(0, 3)) expect(square.length).toBeLessThanOrEqual(4);
      expect(copied.colours[3]).toEqual(["26,115,232"]);
      const strip = await ada.evaluate(async () => {
        const [item] = await navigator.clipboard.read();
        const bitmap = await createImageBitmap(await item!.getType("image/png"));
        const canvas = document.createElement("canvas");
        canvas.width = bitmap.width; canvas.height = bitmap.height;
        const context = canvas.getContext("2d")!;
        context.drawImage(bitmap, 0, 0);
        const { data } = context.getImageData(30, 395, 430, 50);
        let dark = 0;
        for (let index = 0; index < data.length; index += 4) if (data[index]! < 70 && data[index + 1]! < 70 && data[index + 2]! < 70) dark++;
        return dark;
      });
      expect(strip, "no pixel of the covered text survives").toBe(0);

      // Preview first. Only Edit opens the annotator, with the original pixels rather than the thumbnail.
      await queued.getByRole("button", { name: /^View image Screenshot / }).click();
      const preview = ada.getByRole("dialog", { name: /^Image viewer: Screenshot / });
      await expect(annotator).toBeHidden();
      await preview.getByRole("button", { name: "Edit", exact: true }).click();
      await expect(preview).toBeHidden();
      await expect(annotator).toBeVisible();
      await expect(ada.getByTestId("image-annotator-size")).toHaveText("960 × 540");
      await drag(ada, [0, 0], [0.5, 0.5]);
      await expect(ada.getByTestId("image-annotator-size")).toHaveText("480 × 270");
      await annotator.getByRole("button", { name: "Done" }).click();
      await expect(ada.locator(".ch-queue-item")).toHaveCount(1);
      await expect(ada.locator(".ch-queue-item")).toHaveAttribute("data-upload-state", "ready", { timeout: 30_000 });

      // It is sent only when the person sends, with their words.
      const text = `See the screenshot ${stamp}`;
      await ada.getByRole("textbox", { name: "Message", exact: true }).fill(text);
      await sendShared(ada);
      await expect(message(ada, text)).toBeVisible({ timeout: 15_000 });
      await openConversation(grace, room.id);
      await expect(message(grace, text).locator("img").first()).toBeVisible({ timeout: 30_000 });
    } finally {
      await call(ada, "chat.conversation.delete", { conversation: room.id }).catch(() => {});
    }
  });

  test("a closed window or a failed encoder releases the capture and keeps the draft", async () => {
    const [, ada] = accounts;
    const room = await call<ConversationView>(ada, "chat.conversation.create", { kind: "space", name: `Retry ${Date.now()}`, people: [ids.grace] });
    try {
      await openConversation(ada, room.id);
      const field = ada.getByRole("textbox", { name: "Message", exact: true });
      await field.fill("Keep this draft");
      await ada.evaluate(() => {
        const pick = navigator.mediaDevices.getDisplayMedia;
        navigator.mediaDevices.getDisplayMedia = async () => {
          navigator.mediaDevices.getDisplayMedia = pick;
          const stream = await pick();
          stream.getVideoTracks()[0]!.stop();
          return stream;
        };
        MediaRecorder.prototype.start = () => { throw Error("Encoder unavailable"); };
      });
      await ada.getByTestId("chat-capture-main").click();
      await expect(ada.locator(".ch-composer").getByRole("alert")).toHaveText("The capture didn't work. Try again.");
      await ada.getByRole("button", { name: "More ways to capture" }).click();
      await ada.getByRole("button", { name: "Screen recording", exact: true }).click();
      const options = ada.getByTestId("chat-recording-options");
      await options.getByRole("checkbox", { name: "Narrate with your microphone" }).uncheck();
      await options.getByRole("button", { name: "Start recording" }).click();
      const alert = ada.locator(".ch-capture-panel[role=alert]");
      await expect(alert).toBeVisible({ timeout: 10_000 });
      expect(await capturedStates(ada)).toEqual(["ended", "ended"]);
      await alert.getByRole("button", { name: "Re-record" }).click();
      await expect(options).toBeVisible();
      await expect(field).toHaveValue("Keep this draft");
      await expect(ada.locator(".ch-queue-item")).toHaveCount(0);
    } finally {
      await call(ada, "chat.conversation.delete", { conversation: room.id }).catch(() => {});
    }
  });

  test("cancelling while narration permission is pending releases both streams", async () => {
    const [, ada] = accounts;
    const room = await call<ConversationView>(ada, "chat.conversation.create", { kind: "space", name: `Narration ${Date.now()}`, people: [ids.grace] });
    try {
      await openConversation(ada, room.id);
      // Reuse the injected stream factory so the test observes every released track without a real microphone.
      await ada.evaluate(() => {
        navigator.mediaDevices.getUserMedia = async () => {
          const stream = await navigator.mediaDevices.getDisplayMedia();
          const permission = Promise.withResolvers<void>();
          document.body.addEventListener("allow-narration", () => permission.resolve(), { once: true });
          await permission.promise;
          return stream;
        };
      });
      await ada.getByRole("button", { name: "More ways to capture" }).click();
      await ada.getByRole("button", { name: "Screen recording", exact: true }).click();
      await ada.getByTestId("chat-recording-options").getByRole("button", { name: "Start recording" }).click();
      await expect.poll(() => capturedStates(ada)).toEqual(["live", "live"]);
      await ada.getByTestId("chat-recording-starting").getByRole("button", { name: "Cancel" }).click();
      expect(await capturedStates(ada)).toEqual(["ended", "live"]);
      await ada.locator("body").dispatchEvent("allow-narration");
      await expect.poll(() => capturedStates(ada)).toEqual(["ended", "ended"]);
      await expect(ada.getByTestId("chat-recording-countdown")).toHaveCount(0);
    } finally {
      await call(ada, "chat.conversation.delete", { conversation: room.id }).catch(() => {});
    }
  });

  test("a fallback encoder keeps the recording for review when the shared stream ends", async () => {
    const [, ada] = accounts;
    const room = await call<ConversationView>(ada, "chat.conversation.create", { kind: "space", name: `Desktop ${Date.now()}`, people: [ids.grace] });
    try {
      await openConversation(ada, room.id);
      await ada.evaluate(() => {
        const start = MediaRecorder.prototype.start;
        MediaRecorder.prototype.start = () => {
          MediaRecorder.prototype.start = start;
          throw Error("First codec rejected this source");
        };
      });
      await ada.getByRole("button", { name: "More ways to capture" }).click();
      await ada.getByRole("button", { name: "Screen recording", exact: true }).click();
      const options = ada.getByTestId("chat-recording-options");
      await options.getByRole("checkbox", { name: "Narrate with your microphone" }).uncheck();
      await options.getByRole("button", { name: "Start recording" }).click();
      await expect(ada.getByTestId("chat-capture-stop")).toHaveAccessibleName(/^Stop recording \(0:0[2-9]\)$/, { timeout: 15_000 });
      await ada.evaluate(() => {
        const stream = (window as unknown as { __captured: MediaStream[] }).__captured.at(-1)!;
        stream.getVideoTracks()[0]!.stop();
      });
      const review = ada.getByTestId("chat-recording-review");
      await expect(review).toContainText("1280 × 720");
      await expect.poll(() => review.locator("video").evaluate(video => video.videoWidth)).toBe(1280);
      await expect(ada.locator(".ch-queue-item")).toHaveCount(0);
      await review.getByRole("button", { name: "Discard" }).click();
    } finally {
      await call(ada, "chat.conversation.delete", { conversation: room.id }).catch(() => {});
    }
  });

  test("a screen recording is counted in, stopped from the button, reviewed, and plays with its true length", async () => {
    test.setTimeout(240_000);
    const [, ada, grace] = accounts;
    const stamp = Date.now();
    const room = await call<ConversationView>(ada, "chat.conversation.create", { kind: "space", name: `Recording ${stamp}`, people: [ids.grace] });
    try {
      await openConversation(ada, room.id);
      const before = (await capturedStates(ada)).length;
      const capture = ada.getByTestId("chat-capture");
      await capture.getByRole("button", { name: "More ways to capture" }).click();
      await ada.getByRole("button", { name: "Screen recording", exact: true }).click();
      const options = ada.getByTestId("chat-recording-options");
      await expect(options).toBeVisible();
      // No microphone is promised to a test: the recording is made without narration, with what is shared alone.
      await options.getByRole("checkbox", { name: "Narrate with your microphone" }).uncheck();
      await options.getByRole("button", { name: "Start recording" }).click();
      await expect(ada.getByTestId("chat-recording-countdown")).toBeVisible();
      const bar = ada.getByTestId("chat-recording-bar");
      await expect(bar).toBeVisible({ timeout: 10_000 });
      await expect(bar.getByRole("timer")).toHaveAccessibleName(/^0:0\d of 3:00$/);
      // While it runs the button is how it is stopped, and shows the time.
      const stop = ada.getByTestId("chat-capture-stop");
      await expect(stop).toHaveAccessibleName(/^Stop recording \(0:0[2-9]\)$/, { timeout: 15_000 });
      await bar.getByRole("button", { name: "Pause recording" }).click();
      await expect(bar.getByRole("button", { name: "Resume recording" })).toBeVisible();
      await bar.getByRole("button", { name: "Resume recording" }).click();
      await stop.click();

      const review = ada.getByTestId("chat-recording-review");
      await expect(review).toBeVisible({ timeout: 15_000 });
      expect((await capturedStates(ada))[before]).toBe("ended");
      const reviewed = await review.locator("video").evaluate(async (video: HTMLVideoElement) => {
        if (video.readyState < 1) await new Promise((done) => video.addEventListener("loadedmetadata", done, { once: true }));
        return { duration: video.duration, width: video.videoWidth, height: video.videoHeight };
      });
      expect(Number.isFinite(reviewed.duration), "the recording says how long it is").toBe(true);
      expect(reviewed.duration).toBeGreaterThan(1.5);
      expect(reviewed.duration).toBeLessThan(15);
      expect([reviewed.width, reviewed.height]).toEqual([1280, 720]);

      await review.getByRole("button", { name: "Add to message" }).click();
      await expect(review).toBeHidden();
      const queued = ada.locator('.ch-queue-item[data-file-name^="Screen recording "]');
      await expect(queued).toHaveAttribute("data-file-name", /^Screen recording \d{4}-\d{2}-\d{2} \d{2}\.\d{2}\.\d{2}\.(mp4|webm)$/);
      await expect(queued).toHaveAttribute("data-upload-state", "ready", { timeout: 60_000 });
      await expect(queued.getByRole("button", { name: /^Play video Screen recording / })).toBeVisible();
      const queuedName = await queued.getAttribute("data-file-name");
      await expect(ada.getByText("Added to your message. Link copied")).toBeVisible({ timeout: 15_000 });
      const link = await ada.evaluate(() => navigator.clipboard.readText());
      expect(link).toMatch(new RegExp(`^${PAGE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/#/file/[^/]+$`));
      // The queued recording keeps its own way to copy the link, for when the browser refused the first time.
      await ada.evaluate(() => navigator.clipboard.writeText(""));
      await queued.getByRole("button", { name: /^Copy the link of Screen recording / }).click();
      await expect(ada.getByText("Link copied", { exact: true })).toBeVisible();
      expect(await ada.evaluate(() => navigator.clipboard.readText())).toBe(link);

      const text = `Watch the recording ${stamp}`;
      await ada.getByRole("textbox", { name: "Message", exact: true }).fill(text);
      await sendShared(ada);
      await expect(message(ada, text)).toBeVisible({ timeout: 15_000 });

      // The reader is offered it as a video to play inline (CHAT-152), and the file they are served plays with its
      // true length and seeks. The file is read here as the inline player reads it, through Drive's route as the
      // reader, in a player of the test's own: the bubble's player starts playing at once and puts its poster back
      // when a clip of a few seconds ends, which a slow machine cannot seek in reliably.
      await openConversation(grace, room.id);
      const bubble = message(grace, text);
      await expect(bubble).toBeVisible({ timeout: 30_000 });
      await expect(bubble.getByRole("button", { name: /^Play video Screen recording / })).toBeVisible({ timeout: 30_000 });
      const fileId = decodeURIComponent(link.split("/#/file/")[1]!);
      const played = await grace.evaluate(async (source) => {
        const video = document.createElement("video");
        video.muted = true;
        video.preload = "metadata";
        document.body.append(video);
        const within = <T>(what: string, run: (resolve: (value: T) => void, reject: (reason: Error) => void) => void) => new Promise<T>((resolve, reject) => {
          const timer = window.setTimeout(() => reject(new Error(`Timed out waiting for ${what}`)), 30_000);
          const fail = () => { window.clearTimeout(timer); reject(new Error(`Video error ${video.error?.code}: ${video.error?.message}`)); };
          video.addEventListener("error", fail, { once: true });
          run((value) => { window.clearTimeout(timer); video.removeEventListener("error", fail); resolve(value); }, reject);
        });
        try {
          const duration = await within<number>("the video's length", (resolve) => {
            video.addEventListener("loadedmetadata", () => resolve(video.duration), { once: true });
            video.src = source;
          });
          const at = await within<number>("the seek", (resolve) => {
            video.addEventListener("seeked", () => resolve(video.currentTime), { once: true });
            video.currentTime = Math.min(1.5, duration / 2);
          });
          return { duration, at, width: video.videoWidth, height: video.videoHeight };
        } finally {
          video.removeAttribute("src");
          video.load();
          video.remove();
        }
      }, api(`files/${encodeURIComponent(fileId)}/content`));
      expect(Number.isFinite(played.duration), "the reader's player is told the length").toBe(true);
      expect(Math.abs(played.duration - reviewed.duration)).toBeLessThan(0.5);
      expect(played.at).toBeGreaterThan(0.5);
      expect([played.width, played.height]).toEqual([1280, 720]);
      console.log("[chat-capture] recording as the reader's player reads it:", JSON.stringify({ name: queuedName, ...played }));

      // And the bubble's own player plays it: after Play its time moves, and it shows no error. The conversation goes
      // on meanwhile: another message arrives and the bubble is drawn again, and the player keeps its file. What the
      // player says about itself is in the failure, since a player that stands still gives no other sign of why.
      await bubble.getByRole("button", { name: /^Play video Screen recording / }).click();
      const card = bubble.locator(".ch-video-card");
      await expect.poll(() => card.getAttribute("data-video-state"), { timeout: 15_000 }).not.toBe("poster");
      const meanwhile = `While it plays ${stamp}`;
      await ada.getByRole("textbox", { name: "Message", exact: true }).fill(meanwhile);
      await ada.getByRole("button", { name: "Send message", exact: true }).click();
      await expect(message(grace, meanwhile)).toBeVisible({ timeout: 15_000 });
      const player = () => card.evaluate((element) => {
        const video = element.querySelector("video");
        return {
          state: element.getAttribute("data-video-state"),
          plays: Boolean(video && (video.currentTime > 0.2 || video.ended)),
          source: video?.hasAttribute("src") ?? false,
          paused: video?.paused, ready: video?.readyState, network: video?.networkState, at: video?.currentTime, error: video?.error?.code ?? null,
        };
      });
      await expect.poll(async () => { const now = await player(); return now.plays && now.source && now.state === "playing" ? "plays" : JSON.stringify(now); }, { timeout: 30_000 }).toBe("plays");

      // Discard keeps nothing: a second recording is thrown away from its bar and the composer stays empty.
      await capture.getByRole("button", { name: "More ways to capture" }).click();
      await ada.getByRole("button", { name: "Screen recording", exact: true }).click();
      await ada.getByTestId("chat-recording-options").getByRole("checkbox", { name: "Narrate with your microphone" }).uncheck();
      await ada.getByTestId("chat-recording-options").getByRole("button", { name: "Start recording" }).click();
      await expect(bar).toBeVisible({ timeout: 10_000 });
      await bar.getByRole("button", { name: "Discard" }).click();
      await expect(bar).toBeHidden();
      await expect(ada.getByTestId("chat-recording-review")).toHaveCount(0);
      await expect(ada.locator(".ch-queue-item")).toHaveCount(0);
      // Discarding lets go of the screen in the same click, not when the recorder has finished with it.
      expect((await capturedStates(ada)).at(-1)).toBe("ended");
    } finally {
      await call(ada, "chat.conversation.delete", { conversation: room.id }).catch(() => {});
    }
  });

  test("a screen recording follows the person through the workspace and is found again in its conversation (CAP-003)", async () => {
    test.setTimeout(180_000);
    const [, ada] = accounts;
    const stamp = Date.now();
    const room = await call<ConversationView>(ada, "chat.conversation.create", { kind: "space", name: `Recording that follows ${stamp}`, people: [ids.grace] });
    const go = (route: string) => ada.evaluate((hash) => { location.hash = hash; }, route);
    try {
      await visit(ada, "#/chat");
      const home = ada.getByRole("region", { name: "Home", exact: true });
      await home.locator(`a[href="#/chat/c/${room.id}?pane=home"]`).click();
      const capture = ada.getByTestId("chat-capture");
      await capture.getByRole("button", { name: "More ways to capture" }).click();
      await ada.getByRole("button", { name: "Screen recording", exact: true }).click();
      const options = ada.getByTestId("chat-recording-options");
      await options.getByRole("checkbox", { name: "Narrate with your microphone" }).uncheck();
      await options.getByRole("button", { name: "Start recording" }).click();
      const bar = ada.getByTestId("chat-recording-bar");
      await expect(bar).toBeVisible({ timeout: 10_000 });
      const dock = ada.getByRole("region", { name: "Screen recording" });
      // In its conversation the composer's own bar says it all: no dock.
      await expect(dock).toHaveCount(0);

      // Elsewhere in the workspace the recording goes on, docked at the foot of the page, and is paused and resumed there.
      await go("#/files");
      await expect(bar).toHaveCount(0);
      await expect(dock).toBeVisible();
      await expect(dock.getByRole("timer")).toHaveAccessibleName(/^0:\d\d of 3:00$/);
      const box = (await dock.boundingBox())!;
      expect([Math.round(box.height), Math.round(box.x), Math.round(ada.viewportSize()!.height - box.y - box.height)]).toEqual([64, 16, 16]);
      await dock.getByRole("button", { name: "Pause recording" }).click();
      await expect(dock.getByRole("button", { name: "Resume recording" })).toBeVisible();
      await dock.getByRole("button", { name: "Resume recording" }).click();

      // Back to conversation: the composer's bar again, and the same recording, still running.
      await dock.getByRole("link", { name: "Back to conversation" }).click();
      await expect(bar).toBeVisible();
      await expect(home).toBeVisible();
      await expect(dock).toHaveCount(0);

      // Stopped from the dock elsewhere, it waits for its review in its conversation; nothing is added by itself.
      await go("#/files");
      await dock.getByRole("button", { name: "Stop" }).click();
      await expect(dock).toContainText("Your recording is ready to add");
      await dock.getByRole("link", { name: "Back to conversation" }).click();
      const review = ada.getByTestId("chat-recording-review");
      await expect(review).toBeVisible();
      await expect(home).toBeVisible();
      await expect(ada.locator(".ch-queue-item")).toHaveCount(0);
      await review.getByRole("button", { name: "Discard" }).click();
      await expect(review).toHaveCount(0);
      await go("#/files");
      await expect(dock).toHaveCount(0);
    } finally {
      await call(ada, "chat.conversation.delete", { conversation: room.id }).catch(() => {});
    }
  });

  test("the limit stops a recording, settings take each offer away, and a narrow composer keeps both in the plus menu", async () => {
    test.setTimeout(240_000);
    const [hedy, ada] = accounts;
    const stamp = Date.now();
    const room = await call<ConversationView>(ada, "chat.conversation.create", { kind: "space", name: `Capture policy ${stamp}`, people: [ids.grace] });
    try {
      // The shortest limit an administrator may set: the recording stops by itself and says why.
      await setting(hedy, "chat.screenRecording.maxSeconds", 10);
      await openConversation(ada, room.id);
      const capture = ada.getByTestId("chat-capture");
      await capture.getByRole("button", { name: "More ways to capture" }).click();
      await ada.getByRole("button", { name: "Screen recording", exact: true }).click();
      await ada.getByTestId("chat-recording-options").getByRole("checkbox", { name: "Narrate with your microphone" }).uncheck();
      await ada.getByTestId("chat-recording-options").getByRole("button", { name: "Start recording" }).click();
      await expect(ada.getByTestId("chat-recording-bar").getByRole("timer")).toHaveAccessibleName(/ of 0:10$/, { timeout: 10_000 });
      const review = ada.getByTestId("chat-recording-review");
      await expect(review).toBeVisible({ timeout: 30_000 });
      await expect(review.getByText("Recording stopped at the limit of 0:10.")).toBeVisible();
      await review.getByRole("button", { name: "Discard" }).click();
      await expect(review).toBeHidden();

      // A composer narrower than 420px has no capture button; both entries are in "+".
      const narrow = await ada.locator(".ch-field").evaluate((field) => {
        (field as HTMLElement).style.maxWidth = "400px";
        return field.getBoundingClientRect().width;
      });
      expect(narrow).toBeLessThan(420);
      await expect(capture).toBeHidden();
      await ada.getByRole("button", { name: "Add", exact: true }).click();
      await expect(ada.locator(".ch-plus").getByRole("button", { name: "Screenshot" })).toBeVisible();
      await expect(ada.locator(".ch-plus").getByRole("button", { name: "Screen recording" })).toBeVisible();
      await expect(ada.locator(".ch-plus").getByRole("button", { name: "Video meeting" })).toHaveCount(0);
      await ada.keyboard.press("Escape");

      // Screen recording off: the arrow is gone and the button is the screenshot alone.
      await setting(hedy, "chat.screenRecording.enabled", false);
      await openConversation(ada, room.id);
      await expect(capture.getByRole("button", { name: "Screenshot", exact: true })).toBeVisible();
      await expect(capture.getByRole("button", { name: "More ways to capture" })).toHaveCount(0);
      const view = await call<ConversationView>(ada, "chat.conversation.get", { conversation: room.id });
      expect(view.capture).toEqual({ screenshots: true, screenRecording: false, screenRecordingSeconds: 10, videoMessage: true, videoMessageSeconds: 180 });

      // Screenshots off, recording on: the main part records.
      await setting(hedy, "chat.screenRecording.enabled", true);
      await setting(hedy, "chat.screenshots.enabled", false);
      await openConversation(ada, room.id);
      await expect(capture.getByRole("button", { name: "Screen recording", exact: true })).toBeVisible();
      await expect(capture.getByRole("button", { name: "Screenshot", exact: true })).toHaveCount(0);
      await capture.getByRole("button", { name: "Screen recording", exact: true }).click();
      await expect(ada.getByTestId("chat-recording-options")).toBeVisible();
      await ada.getByTestId("chat-recording-options").getByRole("button", { name: "Cancel" }).click();

      // Both off: no button at all.
      await setting(hedy, "chat.screenRecording.enabled", false);
      await openConversation(ada, room.id);
      await expect(ada.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
      await expect(capture).toHaveCount(0);

      // A phone has no capture button, whatever the settings.
      await setting(hedy, "chat.screenshots.enabled", true);
      await setting(hedy, "chat.screenRecording.enabled", true);
      await ada.setViewportSize({ width: 390, height: 844 });
      await openConversation(ada, room.id);
      await expect(capture).toHaveCount(0);
      await ada.setViewportSize({ width: 1440, height: 900 });
    } finally {
      await ada.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
      await call(ada, "chat.conversation.delete", { conversation: room.id }).catch(() => {});
    }
  });
});
