import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { openAdminPage } from "./support/admin";
import { resetPreferences, setLanguage } from "./support/localization";
import { synthesizedMicrophone } from "./support/microphone";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";
import { SPEECH_KEY, startSpeechStub } from "./support/speech-stub.mjs";
import { turnOff, turnOnWithDefaults } from "./support/features";
import { SERVER, startEmpty, tool } from "./support/workspace";

/*
 * Global quick voice summon for the workspace secretary:
 * - Unsupported when no server speech model is configured (neither shortcut nor star long-press activates).
 * - With a speech model configured and an active secretary:
 *   1. Holding the default Right Option / Alt (`AltRight`) shortcut opens the bottom-center floating AI capsule
 *      with live transcription and top-right star glow; releasing sends directly to the secretary and opens chat.
 *   2. Short taps (< 220ms) are ignored.
 *   3. Long-pressing the top-right 4-point star button activates the same capsule and sends on release,
 *      while short clicks continue to toggle the secretary panel.
 *   4. Users can customize the hold-to-talk shortcut in Personal settings › Voice & speech, and the capsule
 *      respects theme and shape token contexts across interface packs.
 */

const VOICE = "copilot.voice";
let modelStub: Awaited<ReturnType<typeof startModelStub>>;
let modelConnection: string;
let speechStub: Awaited<ReturnType<typeof startSpeechStub>> | undefined;
let speechConnection = "";

async function capability(request: APIRequestContext, id: string, input: object = {}) {
  const response = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data: input });
  return { status: response.status(), body: await response.json() };
}

const ok = (request: APIRequestContext) => async (id: string, input: object) => {
  const answer = await capability(request, id, input);
  expect(answer.status, `${id}: ${JSON.stringify(answer.body)}`).toBe(200);
  return answer.body;
};

const script = (responses: object[]) =>
  fetch(`http://127.0.0.1:${modelStub.port}/stub/script`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gpt-4.1", responses }),
  });

const hears = (text: string) =>
  fetch(`http://127.0.0.1:${speechStub!.port}/stub/say`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
  });

async function cleanConversations(request: APIRequestContext) {
  for (const session of (await capability(request, "copilot.session.list", { limit: 100 })).body as { id: string }[]) {
    await capability(request, "copilot.session.remove", { id: session.id });
  }
}

async function connectSpeechModel(request: APIRequestContext) {
  speechStub = await startSpeechStub();
  const made = await capability(request, "models.connection.create", {
    preset: "openai",
    name: "Quick voice speech stand-in",
    address: speechStub.url,
    key: SPEECH_KEY,
  });
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  speechConnection = made.body.id;
  expect((await capability(request, "models.connection.test", { id: speechConnection })).body.ok).toBe(true);
}

async function enableSpeechModel(request: APIRequestContext) {
  await connectSpeechModel(request);
  expect((await capability(request, "models.default.set", { kind: "transcription", model: { connection: speechConnection, model: "gpt-realtime-whisper" } })).status).toBe(200);
  await turnOnWithDefaults(ok(request), ["copilot.dictation"]);
}

async function openBudgetSheet(request: APIRequestContext, page: Page) {
  const book = await tool(request, "office_document_create", {
    kind: "sheet",
    name: "Q4 Budget",
    rows: [["Department", "Q4"], ["Platform", 168], ["AI", 138]],
  });
  await page.goto(`/#/file/${book.id}`);
  await expect(page.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]')).toBeVisible();
  return book.id as string;
}

const panel = (page: Page) => page.getByRole("complementary", { name: /^Ask / });
const starButton = (page: Page) => page.locator('button[data-panel="copilot"]');
const capsule = (page: Page) => page.getByTestId("voice-summon-capsule");

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ request }) => {
  modelStub = await startModelStub();
  const made = await capability(request, "models.connection.create", {
    preset: "openai-compatible",
    name: "Copilot summon stand-in",
    address: modelStub.url,
    key: STUB_KEY,
  });
  expect(made.status).toBe(200);
  modelConnection = made.body.id;
  await capability(request, "models.connection.test", { id: modelConnection });
  expect((await capability(request, "models.default.set", { kind: "chat", model: { connection: modelConnection, model: "gpt-4.1" } })).status).toBe(200);
  await turnOnWithDefaults(ok(request), ["copilot.assistant"]);
});

test.afterAll(async ({ request }) => {
  await capability(request, "models.voice.set", { use: VOICE, shortcut: null });
  await turnOff(ok(request), ["copilot.assistant", "copilot.dictation"]);
  await capability(request, "models.connection.remove", { id: modelConnection });
  await modelStub.close();
});

test.beforeEach(async ({ page, request, baseURL }) => {
  await startEmpty({ request });
  await cleanConversations(request);
  await fetch(`http://127.0.0.1:${modelStub.port}/stub/reset`, { method: "POST" });
  await capability(request, "models.voice.set", { use: VOICE, ending: null, silenceSeconds: null, language: null, shortcut: null });
  await synthesizedMicrophone(page, baseURL!);
});

test.afterEach(async ({ request }) => {
  await turnOff(ok(request), ["copilot.dictation"]).catch(() => undefined);
  if (speechConnection) {
    await capability(request, "models.connection.remove", { id: speechConnection });
    speechConnection = "";
  }
  await speechStub?.close();
  speechStub = undefined;
});

test("quick voice summon is unsupported when no speech model is configured", async ({ page, request }) => {
  await turnOff(ok(request), ["copilot.dictation"]);
  await openBudgetSheet(request, page);
  await expect(starButton(page)).toBeVisible();
  await page.waitForTimeout(250);

  // Without a speech model, the star button tooltip does not advertise quick voice summon.
  await expect(starButton(page)).not.toHaveAttribute("title", /long-press to speak/i);

  // Holding default Right Option / Alt does nothing without a speech model.
  await page.keyboard.down("AltRight");
  await page.waitForTimeout(350);
  await expect(capsule(page)).toHaveCount(0);
  await page.keyboard.up("AltRight");
  await expect(panel(page)).toHaveCount(0);

  // Long-pressing the star button does not activate voice summon either.
  const box = (await starButton(page).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(320);
  await expect(capsule(page)).toHaveCount(0);
  await page.mouse.up();

  // Personal settings › Voice & speech explains that a configured speech model is required.
  if (await panel(page).count() === 0) await starButton(page).click();
  await expect(panel(page)).toBeVisible();
  await panel(page).getByRole("button", { name: "Personal settings" }).click();
  await page.getByRole("tab", { name: "Voice & speech" }).click();
  await expect(page.getByText(/requires a configured speech model/i)).toBeVisible();
});

test("holding Right Alt opens the bottom-center AI capsule and releasing sends straight to the secretary with open sheet context", async ({ page, request }) => {
  await enableSpeechModel(request);
  const sheetId = await openBudgetSheet(request, page);
  await expect(panel(page)).toHaveCount(0);

  // Wait for VoiceSummon readiness poll to settle and verify discoverability tooltip on the star button.
  await expect(starButton(page)).toHaveAttribute("title", /Hold Right (⌥|Alt) or long-press to speak/);

  // Short tap (< 220ms) is ignored so accidental presses never interrupt work.
  await page.keyboard.down("AltRight");
  await page.waitForTimeout(80);
  await page.keyboard.up("AltRight");
  await expect(capsule(page)).toHaveCount(0);

  // Hold Right Alt to summon voice input and stream words.
  await script([{ text: "Total Q4 budget across both departments is **306**." }]);
  await hears("Summarize the Q4 budget totals");
  await page.keyboard.down("AltRight");
  await expect(capsule(page)).toBeVisible({ timeout: 5_000 });
  await expect(starButton(page)).toHaveAttribute("data-voice-state", "listening");
  await expect(capsule(page).locator(".cp-vs-context")).toHaveText(/^Q4 Budget · [A-Z]+\d+(?::[A-Z]+\d+)?$/);
  await expect(capsule(page).locator(".cp-vs-words")).not.toBeEmpty({ timeout: 15_000 });
  await test.info().attach("Voice input in Sheets", { body: await page.screenshot(), contentType: "image/png" });

  // Verify bottom-center placement.
  const box = (await capsule(page).boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(Math.abs((box.x + box.width / 2) - viewport.width / 2)).toBeLessThan(24);
  expect(box.y + box.height).toBeGreaterThan(viewport.height - 96);

  // Release Right Alt: automatically opens secretary panel and starts working immediately.
  await page.keyboard.up("AltRight");
  await expect(panel(page)).toBeVisible({ timeout: 10_000 });
  const prompt = panel(page).locator(".cp-prompt");
  await expect(prompt).toHaveText("Summarize the Q4 budget totals");
  await expect(prompt).toHaveAttribute("data-input", "voice");
  await expect(panel(page).locator(".cp-text strong")).toHaveText("306", { timeout: 15_000 });
  await expect(panel(page).locator(".cp-turn")).toHaveAttribute("data-state", "done");
  await expect(capsule(page)).toHaveCount(0);
  await expect(starButton(page)).not.toHaveAttribute("data-voice-state");

  // Confirm the run captured the active sheet context and recorded spoken input.
  const runId = await panel(page).locator(".cp-turn").getAttribute("data-run");
  const { run } = (await capability(request, "copilot.run.read", { id: runId })).body;
  expect([run.input, run.prompt, run.target.resource.id]).toEqual(["voice", "Summarize the Q4 budget totals", sheetId]);
});

test("long-pressing the top-right 4-point star starts voice summon and sends on release, while short click toggles the panel", async ({ page, request }) => {
  await enableSpeechModel(request);
  await openBudgetSheet(request, page);
  await page.waitForTimeout(250);

  // Short click opens and closes the panel as usual.
  await starButton(page).click();
  await expect(panel(page)).toBeVisible();
  await starButton(page).click();
  await expect(panel(page)).toHaveCount(0);

  // Long-press the 4-point star button to speak directly to the secretary.
  await script([{ text: "Drafted the finance review summary." }]);
  await hears("Draft a finance review summary");
  const box = (await starButton(page).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await expect(capsule(page)).toBeVisible({ timeout: 5_000 });
  await expect(capsule(page).locator(".cp-vs-words")).not.toBeEmpty({ timeout: 15_000 });
  await page.mouse.up();

  await expect(panel(page)).toBeVisible({ timeout: 10_000 });
  await expect(panel(page).locator(".cp-prompt")).toHaveText("Draft a finance review summary");
  await expect(panel(page).locator(".cp-prompt")).toHaveAttribute("data-input", "voice");
  await expect(panel(page).locator(".cp-turn")).toHaveAttribute("data-state", "done", { timeout: 15_000 });
});

test("users can customize their push-to-talk shortcut and the floating capsule adapts across dark theme and skin shape tokens", async ({ page, request }) => {
  await enableSpeechModel(request);
  await openBudgetSheet(request, page);
  await page.waitForTimeout(250);

  // Open Personal settings › Voice & speech and change shortcut to Right Shift.
  await starButton(page).click();
  await expect(panel(page)).toBeVisible();
  await panel(page).getByRole("button", { name: "Personal settings" }).click();
  await page.getByRole("tab", { name: "Voice & speech" }).click();
  const shortcutSelect = page.getByLabel("Hold-to-talk shortcut");
  await expect(shortcutSelect).toHaveValue("AltRight");
  await shortcutSelect.selectOption("ShiftRight");
  await expect(page.getByText("Voice settings saved.")).toBeVisible();

  // Verify the start/finish sound cues toggle defaults on and can be toggled cleanly.
  const soundToggle = page.getByLabel(/Play start and finish sounds/);
  await expect(soundToggle).toBeChecked();
  await soundToggle.uncheck();
  await expect(soundToggle).not.toBeChecked();
  await soundToggle.check();
  await expect(soundToggle).toBeChecked();

  await page.getByRole("dialog", { name: "Personal settings" }).getByRole("button", { name: "Close" }).click();
  await panel(page).getByRole("button", { name: "Close" }).click();

  // The top-right star tooltip updates immediately to reflect the new shortcut.
  await expect(starButton(page)).toHaveAttribute("title", /Hold Right (⇧|Shift) or long-press to speak/);

  // Old Right Alt no longer triggers capture.
  await page.keyboard.down("AltRight");
  await page.waitForTimeout(320);
  await expect(capsule(page)).toHaveCount(0);
  await page.keyboard.up("AltRight");

  // Switch to dark theme and square shape context to verify multi-skin token adaptation.
  await page.evaluate(() => {
    document.documentElement.dataset.theme = "dark";
    document.documentElement.dataset.shape = "square";
  });

  await script([{ text: "Switched to custom shortcut." }]);
  await hears("Confirm custom shortcut works");
  await page.keyboard.down("ShiftRight");
  await expect(capsule(page)).toBeVisible({ timeout: 5_000 });
  await expect(capsule(page).locator(".cp-vs-frame")).toHaveCSS("border-radius", "0px");
  await expect(capsule(page).locator(".cp-vs-words")).not.toBeEmpty({ timeout: 15_000 });
  await page.keyboard.up("ShiftRight");

  await expect(panel(page)).toBeVisible({ timeout: 10_000 });
  await expect(panel(page).locator(".cp-prompt")).toHaveText("Confirm custom shortcut works");
  await expect(panel(page).locator(".cp-turn")).toHaveAttribute("data-state", "done", { timeout: 15_000 });
});

test("Space locks a star hold and Escape cancels it without sending in Chinese", async ({ page, request }) => {
  await enableSpeechModel(request);
  await setLanguage(request, "zh-CN");
  try {
    await openBudgetSheet(request, page);
    await expect(starButton(page)).toHaveAttribute("title", /长按语音直达/);
    await hears("请汇总预算");
    await starButton(page).hover();
    await page.mouse.down();
    await expect(capsule(page).locator(".cp-vs-words")).not.toBeEmpty();
    await page.keyboard.press("Space");
    await page.mouse.up();
    await expect(capsule(page)).toContainText("免按住聆听中");
    await page.keyboard.press("Escape");
    await expect(capsule(page)).toHaveCount(0);
    await expect(starButton(page)).not.toHaveAttribute("data-voice-state");
    expect((await capability(request, "copilot.session.list", { limit: 1 })).body).toEqual([]);
  } finally {
    await resetPreferences({ request });
  }
});

test("Admin can enable and revoke the star shortcut while the workspace stays open", async ({ page, request }) => {
  await connectSpeechModel(request);
  await page.goto("/#/admin");
  await openAdminPage(page, "Apps", "AI & knowledge", "AI models and policies");
  await page.getByRole("button", { name: "Change Voice input", exact: true }).click();
  const role = page.getByRole("dialog", { name: "Change Voice input" });
  await role.getByLabel("Primary model").selectOption({ label: "gpt-realtime-whisper · Quick voice speech stand-in" });
  await role.getByRole("button", { name: "Save immediately" }).click();
  await expect(role).toBeHidden();
  await page.getByRole("tab", { name: "Features", exact: true }).click();
  const toggle = page.getByRole("switch", { name: /Voice input in Copilot/ });
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  const dialog = page.getByRole("dialog", { name: "Turn on Voice input in Copilot" });
  await dialog.getByRole("button", { name: "Turn on", exact: true }).click();
  await expect(toggle).toBeChecked();
  await expect(starButton(page)).toHaveAttribute("title", /long-press to speak/i);
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect(starButton(page)).not.toHaveAttribute("title", /long-press to speak/i);
});
