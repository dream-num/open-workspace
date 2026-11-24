import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { turnOnWithDefaults } from "./support/features";

test.use({ launchOptions: { args: ["--use-fake-device-for-media-stream"] } });
let origin: string, speech: string;
let close: () => Promise<void>;
let disconnect: () => void;
test.beforeAll(async () => {
  const child = fork(resolve("tests/support/voice-server.mjs"), { execArgv: ["--experimental-strip-types"], stdio: ["ignore", "inherit", "inherit", "ipc"] });
  const exited = once(child, "exit");
  disconnect = () => { child.send("disconnect"); };
  close = async () => { if (child.connected) child.send("stop"); await exited; };
  const ready = await Promise.race([once(child, "message"), exited.then(([code]) => { throw new Error(`Voice fixture exited ${code}`); })]);
  ({ origin, speech } = ready[0]);
});
test.afterAll(async () => { await close?.(); });
const pageUrl = () => origin + "/tests/support/voice-composer.html";
async function call(id: string, input: object = {}) {
  const response = await fetch(origin + "/workspace-api/capabilities/" + id, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
}
const stub = (path: string, data: object) => fetch(new URL("/stub/" + path, speech), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
async function ready(page: Page) {
  await page.context().grantPermissions(["microphone"], { origin });
  await page.goto(pageUrl());
  await expect(page.getByRole("button", { name: "Start voice input" })).toHaveAttribute("aria-disabled", "false");
}
// A headless build without a media-device backend can still exercise actual browser PCM capture using a Web Audio source.
// CI normally uses Chromium's fake capture device (launchOptions); the deterministic source also supplies timed silence.
async function synthesized(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", { configurable: true, value: async () => {
      const permission = await navigator.permissions.query({ name: "microphone" as PermissionName });
      if (permission.state === "denied") throw new DOMException("Denied", "NotAllowedError");
      const audio = new AudioContext({ sampleRate: 16000 });
      await audio.resume();
      const gain = audio.createGain();
      gain.gain.value = .16;
      const tone = audio.createOscillator();
      const output = audio.createMediaStreamDestination();
      tone.connect(gain).connect(output);
      tone.start();
      Object.defineProperty(window, "fixtureSilence", { configurable: true, value: () => { gain.gain.value = 0; } });
      const stream = output.stream;
      const [track] = stream.getAudioTracks();
      const stop = track.stop.bind(track);
      // The synthetic microphone owns a rendering graph until the consumer releases this track.
      track.stop = () => {
        stop();
        tone.stop();
        tone.disconnect();
        gain.disconnect();
        void audio.close();
      };
      return stream;
    } });
  });
}
test.beforeEach(async ({ page }) => {
  if (process.env.WORKSPACE_TEST_SYNTHETIC_MIC === "1") await synthesized(page);
});
test.describe.configure({ mode: "serial" });
test("a disabled microphone explains that voice input is off, then keyboard dictation uses genuine browser capture and preserves Chinese text at the cursor", async ({ page }) => {
  await page.goto(pageUrl());
  const mic = page.getByRole("button", { name: "Start voice input" });
  await expect(mic).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByRole("status")).toContainText("Test voice input is turned off for your organization");
  const { id } = await call("models.connection.create", { name: "Local voice stand-in", preset: "openai", address: speech, key: "stub-speech-key-for-tests" });
  assert.equal((await call("models.connection.test", { id })).ok, true);
  await call("models.default.set", { kind: "transcription", model: { connection: id, model: "gpt-realtime-whisper" } });
  // A default is only proposed (decision 0054): the fixture's voice input is turned on with it.
  await turnOnWithDefaults(call, ["modelsfixture.dictation"]);
  await call("models.voice.set", { use: "modelsfixture.voice", language: "zh-CN", ending: "review" });
  await stub("say", { language: "zh", text: "用 React 写页面。" });
  await page.context().grantPermissions(["microphone"], { origin });
  await mic.focus();
  await expect(mic).toHaveAttribute("aria-disabled", "false");
  const field = page.getByRole("textbox", { name: "Message" });
  await field.fill("明天开会");
  await field.evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(2, 2));
  await field.press("Control+Shift+s");
  await expect(page.getByRole("status")).toHaveText("Listening");
  await expect(page.locator(".ow-voice-words")).not.toBeEmpty({ timeout: 12000 });
  await field.press("Control+Shift+s");
  await expect(field).toHaveValue("明天用 React 写页面。开会");
  await expect(page.getByRole("status")).toHaveText("Transcript ready to review");
  await expect(page.getByRole("listitem")).toHaveCount(0);
});
test("denied microphone permission and later browser revocation keep the composer editable and send nothing", async ({ page }) => {
  const cdp = await page.context().newCDPSession(page);
  const { targetInfo } = await cdp.send("Target.getTargetInfo");
  const permission = (setting: "denied" | "granted") => cdp.send("Browser.setPermission", { permission: { name: "microphone" }, setting, origin, browserContextId: targetInfo.browserContextId });
  await permission("denied");
  await page.goto(pageUrl());
  const field = page.getByRole("textbox");
  await field.fill("Draft");
  await page.getByRole("button", { name: "Start voice input" }).click();
  await expect(page.getByRole("status")).toContainText("Microphone access was denied");
  await expect(field).toHaveValue("Draft");
  await permission("granted");
  await page.getByRole("button", { name: "Start voice input" }).click();
  await expect(page.getByRole("status")).toHaveText("Listening");
  await permission("denied");
  await expect(page.getByRole("status")).toContainText("microphone stopped");
  await expect(page.getByRole("listitem")).toHaveCount(0);
  await field.fill("Still editable");
});
test("Cancel, Escape and a touch slide discard live words, while a lost connection returns partial words unsent", async ({ page }) => {
  test.slow();
  await ready(page);
  const field = page.getByRole("textbox");
  await field.fill("Existing draft");
  const mic = page.getByRole("button", { name: "Start voice input" });
  for (const key of ["button", "escape", "touch"]) {
    if (key === "touch") {
      const session = await page.context().newCDPSession(page);
      await session.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
      const box = (await mic.boundingBox())!;
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      await expect(page.getByRole("status")).toHaveText("Listening");
      await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x - 65, y }] });
      await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    } else {
      await mic.click();
      await expect(page.locator(".ow-voice-words")).not.toBeEmpty({ timeout: 12000 });
      if (key === "button") await page.getByRole("button", { name: "Cancel voice input" }).click();
      else { await field.focus(); await field.press("Escape"); }
    }
    await expect(page.getByRole("status")).toHaveText("Voice input cancelled");
    await expect(field).toHaveValue("Existing draft");
    await expect(page.getByRole("listitem")).toHaveCount(0);
  }
  await mic.click();
  await expect(page.locator(".ow-voice-words")).not.toBeEmpty({ timeout: 12000 });
  await expect.poll(async () => {
    const [minute, second] = (await page.locator(".ow-voice-time").innerText()).split(":").map(Number);
    return minute * 60 + second;
  }, { timeout: 35000 }).toBeGreaterThanOrEqual(10);
  disconnect();
  await expect(page.getByRole("status")).toContainText("connection was lost");
  await expect(field).not.toHaveValue("Existing draft");
  await expect(page.getByRole("listitem")).toHaveCount(0);
});

test("Enter activates the focused Cancel or Review button, and only sends directly from the editor", async ({ page }) => {
  await ready(page);
  const draft = page.getByRole("textbox");
  const sent = page.getByRole("listitem");
  await draft.fill("Draft");
  for (const action of ["Cancel voice input", "Stop and review transcript", "editor"]) {
    await draft.press("Control+Shift+s");
    await expect(page.locator(".ow-voice-words")).not.toBeEmpty({ timeout: 12000 });
    const target = action === "editor" ? draft : page.getByRole("button", { name: action, exact: true });
    await target.press("Enter");
    if (action === "Cancel voice input") {
      await expect(page.getByRole("status")).toHaveText("Voice input cancelled");
      await expect(draft).toHaveValue("Draft");
    } else if (action === "Stop and review transcript") {
      await expect(page.getByRole("status")).toHaveText("Transcript ready to review");
      await expect(draft).not.toHaveValue("Draft");
    } else {
      await expect(page.getByRole("status")).toHaveText("Sent");
    }
    await expect(sent).toHaveCount(action === "editor" ? 1 : 0);
  }
});

test("the recording keeps its keyboard shortcuts when the browser returns focus to the page", async ({ page }) => {
  await ready(page);
  const field = page.getByRole("textbox");
  await field.fill("Draft");
  await field.press("Control+Shift+s");
  await expect(page.locator(".ow-voice-words")).not.toBeEmpty({ timeout: 12000 });
  await field.evaluate(input => input.blur());
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
  await page.keyboard.press("Control+Shift+s");
  await expect(page.getByRole("status")).toHaveText("Transcript ready to review");
  await expect(page.getByRole("listitem")).toHaveCount(0);

  await field.press("Control+Shift+s");
  await expect(page.getByRole("status")).toHaveText("Listening");
  await page.evaluate(() => {
    const other = document.createElement("button");
    other.textContent = "Outside the composer";
    document.body.append(other);
    other.focus();
  });
  await page.keyboard.press("Escape");
  await expect(page.getByRole("status")).toHaveText("Listening");
  await field.focus();
  await field.evaluate(input => input.blur());
  await page.keyboard.press("Escape");
  await expect(page.getByRole("status")).toHaveText("Voice input cancelled");
  await expect(page.getByRole("listitem")).toHaveCount(0);
});

test("silence sends only when enabled, explicit Send sends once", async ({ page }) => {
  test.slow();
  await synthesized(page);
  await call("models.voice.set", { use: "modelsfixture.voice", ending: "send", silenceSeconds: 2 });
  await ready(page);
  const mic = page.getByRole("button", { name: "Start voice input" });
  const sent = page.getByRole("listitem");
  const quiet = () => page.evaluate(() => (window as unknown as { fixtureSilence(): void }).fixtureSilence());
  await mic.click();
  await expect(page.locator(".ow-voice-words")).not.toBeEmpty({ timeout: 12000 });
  await quiet();
  await expect(sent).toHaveCount(1, { timeout: 6500 });
  await call("models.voice.set", { use: "modelsfixture.voice", ending: "send", silenceSeconds: 0 });
  await mic.click();
  await expect(page.locator(".ow-voice-words")).not.toBeEmpty({ timeout: 12000 });
  await quiet();
  // A real ten-second pause must leave the microphone listening with silence detection off (VAT-03).
  await expect.poll(async () => {
    const [minute, second] = (await page.locator(".ow-voice-time").innerText()).split(":").map(Number);
    return minute * 60 + second;
  }, { timeout: 35000 }).toBeGreaterThanOrEqual(10);
  await expect(sent).toHaveCount(1);
  await page.getByRole("button", { name: "Send transcript" }).click();
  await expect(sent).toHaveCount(2);
  await expect(page.getByRole("status")).toHaveText("Sent");
});

test("cancelling while microphone permission is pending releases a late track and keeps the original draft", async ({ page }) => {
  await page.addInitScript(() => {
    let answer!: (stream: MediaStream) => void;
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", { configurable: true, value: () => new Promise<MediaStream>(resolve => { answer = resolve; }) });
    Object.defineProperty(window, "grantLate", { value: () => {
      const context = new AudioContext({ sampleRate: 16000 });
      const output = context.createMediaStreamDestination();
      const [track] = output.stream.getAudioTracks();
      answer(output.stream);
      return new Promise(resolve => setTimeout(() => { void context.close(); resolve(track.readyState); }, 50));
    } });
  });
  await ready(page);
  const field = page.getByRole("textbox");
  await field.fill("Original");
  await page.getByRole("button", { name: "Start voice input" }).click();
  await expect(page.getByRole("status")).toHaveText("Opening microphone");
  await page.getByRole("button", { name: "Cancel voice input" }).click();
  const late = await page.evaluate(() => (window as unknown as { grantLate(): Promise<string> }).grantLate());
  expect(late).toBe("ended");
  await expect(field).toHaveValue("Original");
  await expect(page.getByRole("listitem")).toHaveCount(0);
});

test("the duration limit releases the microphone, announces the limit and keeps words for review even with automatic sending", async ({ page }) => {
  await call("admin.setting.change", { key: "models.voice.maxSeconds", expectedVersion: 0, value: 5 });
  await call("models.voice.set", { use: "modelsfixture.voice", ending: "send", silenceSeconds: 0 });
  await ready(page);
  await page.evaluate(() => {
    const get = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", { configurable: true, value: async (constraints: MediaStreamConstraints) => {
      const stream = await get(constraints);
      const [track] = stream.getAudioTracks();
      Object.defineProperty(window, "fixtureTrack", { value: () => track.readyState });
      return stream;
    } });
  });
  const draft = page.getByRole("textbox");
  await draft.fill("Draft");
  await page.getByRole("button", { name: "Start voice input" }).click();
  await expect(page.getByRole("status")).toContainText("reached its time limit", { timeout: 15000 });
  await expect(draft).not.toHaveValue("Draft");
  await expect(page.getByRole("listitem")).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { fixtureTrack(): string }).fixtureTrack())).toBe("ended");
});
