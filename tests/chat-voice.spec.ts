import { expect, test, type Locator, type Page } from "@playwright/test";
import { api, call, closeAccounts, PAGE, prepareAccounts, visit } from "./support/accounts";
import { synthesizedMicrophone } from "./support/microphone";
import { turnOff, turnOnWithDefaults } from "./support/features";
import { SPEECH_KEY, startSpeechStub } from "./support/speech-stub.mjs";

/*
 * Chat's voice input and voice messages as a person sees them (V3; docs/requirements-voice-input.md): VAT-04, VAT-09,
 * VAT-11, VAT-15 and VAT-17. On the server with accounts, whose organization has a homeserver (tests/chat.spec.ts).
 * The speech model is the stand-in of support/speech-stub.mjs, told what was said: no real provider is called. The
 * microphone is a tone from Web Audio (support/microphone.ts), and in the encrypted case the browser's recognizer is
 * a stand-in with the Web Speech API's shape. The same scenarios through HTTP and MCP, on both databases, are in
 * apps/api/src/chat-voice.test.ts.
 *
 * Chat has no encrypted conversations yet (modules/chat/README.md, "Later"), so VAT-11 answers the page that its
 * conversation is one: what is held is what the composer does with that, and what the server answers to it.
 */

interface Conversation { id: string }
interface Sent { id: string; text: string; sender: { id: string }; voice?: { transcript: string; mediaType: string; seconds: number } }

const idOf = async (page: Page): Promise<string> => (await (await page.request.get(api("session"))).json()).principal.user.id;
const timeline = (page: Page) => page.getByRole("log", { name: "Messages" });
const thread = (page: Page) => page.getByRole("complementary", { name: "Thread" });
/** The conversation's own column: its timeline and the composer under it, not the thread beside them. */
const main = (page: Page) => page.locator(".ch-main");
const message = (scope: Page | Locator, text: string) => scope.getByRole("article", { name: /^Message from / }).filter({ hasText: text });
const field = (page: Page) => page.getByRole("textbox", { name: "Message", exact: true });
const microphone = (scope: Locator) => scope.getByRole("button", { name: "Record a voice message" });
const dictate = (scope: Locator) => scope.getByRole("button", { name: "Dictate", exact: true });
const chooseVoice = (scope: Locator) => scope.getByRole("button", { name: "Choose voice input", exact: true });
async function selectMode(scope: Locator, mode: "record" | "dictate") {
  await chooseVoice(scope).click();
  const menu = scope.getByRole("dialog", { name: "Choose voice input" });
  const record = menu.getByRole("button", { name: /^Voice message/ });
  const text = menu.getByRole("button", { name: /^Dictate/ });
  await expect(record).toContainText("Record audio to send");
  await expect(text).toContainText("Turn speech into editable text");
  await expect(menu.locator('button[aria-pressed="true"]')).toHaveCount(1);
  await (mode === "record" ? record : text).click();
  await expect(menu).toBeHidden();
  await expect(mode === "record" ? microphone(scope) : dictate(scope)).toBeVisible();
  await expect(mode === "record" ? dictate(scope) : microphone(scope)).toHaveCount(0);
}
const listening = (scope: Locator) => scope.locator(".ow-voice-status");
const words = (scope: Locator) => scope.locator(".ow-voice-words");
const sendButton = (scope: Locator) => scope.getByRole("button", { name: "Send message", exact: true });
async function expectInlineStatus(time: Locator, status: Locator) {
  const timer = (await time.boundingBox())!;
  const text = (await status.boundingBox())!;
  expect(text.x).toBeGreaterThanOrEqual(timer.x + timer.width);
  expect(text.y + text.height / 2).toBeCloseTo(timer.y + timer.height / 2, 0);
}

async function openConversation(page: Page, conversation: string) {
  await visit(page, `#/chat/c/${conversation}`);
  await expect(field(page)).toBeVisible();
}

let accounts: Page[];
let ids: { ada: string; grace: string };
let speech: Awaited<ReturnType<typeof startSpeechStub>>;
let ears = "";
const hears = (text: string) => fetch(`http://127.0.0.1:${speech.port}/stub/say`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
const speechAsked = async () => (await (await fetch(`http://127.0.0.1:${speech.port}/stub/requests`)).json() as { path: string }[]).filter((entry) => entry.path !== "/v1/models");

/** An organization's setting, changed as Admin changes it: against the version it was read at. */
async function setting(admin: Page, key: string, value: unknown) {
  const own = (await call<{ key: string; own?: { version: number } }[]>(admin, "admin.setting.list", { scope: "organization" })).find((entry) => entry.key === key);
  await call(admin, "admin.setting.change", { key, value, expectedVersion: own?.own?.version ?? 0 });
}
/** A use of a model, changed as Admin › Apps › AI models changes it. */
async function use(admin: Page, id: string, change: object) {
  const found = (await call<{ uses: { id: string; version: number }[] }>(admin, "models.use.list")).uses.find((entry) => entry.id === id)!;
  await call(admin, "models.use.update", { use: id, expectedVersion: found.version, ...change });
}

// Copilot's voice input too: VAT-09 sees it go on listening while Chat's is off.
const CHAT_FEATURES = ["chat.dictation", "chat.voiceTranscripts", "copilot.dictation"];
test.describe.configure({ mode: "serial" });
test.beforeAll(async ({ browser }) => {
  accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [hedy, ada, grace] = accounts;
  ids = { ada: await idOf(ada), grace: await idOf(grace) };
  for (const page of [ada, grace]) await synthesizedMicrophone(page, PAGE);
  // A speech model for the organization, as an administrator chooses one in Admin › Apps › AI models: one that gives
  // words while audio arrives for the composer, and one that reads a whole recording for the transcripts.
  speech = await startSpeechStub();
  const made = await call<{ id: string }>(hedy, "models.connection.create", { preset: "openai", name: "Chat speech stand-in", address: speech.url, key: SPEECH_KEY });
  ears = made.id;
  expect((await call<{ ok: boolean }>(hedy, "models.connection.test", { id: ears })).ok).toBe(true);
  await call(hedy, "models.default.set", { kind: "transcription", model: { connection: ears, model: "gpt-realtime-whisper" } });
  // A default is only proposed (decision 0054): Chat's voice features are turned on with it, then the transcripts get
  // the model that reads a whole recording.
  await turnOnWithDefaults((id, input) => call(hedy, id, input), CHAT_FEATURES);
  await use(hedy, "chat.voiceMessage", { model: { connection: ears, model: "whisper-1" } });
});
test.beforeEach(async () => {
  await fetch(`http://127.0.0.1:${speech.port}/stub/reset`, { method: "POST" });
  for (const page of accounts.slice(1)) await call(page, "models.voice.set", { use: "chat.voice", ending: null, silenceSeconds: null, language: null });
});
test.afterAll(async () => {
  const hedy = accounts?.[0];
  if (hedy) {
    // The organization is left as it was found, for the cases of other files.
    await use(hedy, "chat.voice", { enabled: true }).catch(() => {});
    await use(hedy, "chat.voiceMessage", { model: null }).catch(() => {});
    await turnOff((id, input) => call(hedy, id, input), CHAT_FEATURES).catch(() => {});
    await setting(hedy, "chat.voiceMessages", true).catch(() => {});
    await setting(hedy, "models.voice.onDevice", true).catch(() => {});
    if (ears) await call(hedy, "models.connection.remove", { id: ears }).catch(() => {});
  }
  await speech?.close();
  await closeAccounts(accounts ?? []);
});

/** Starts dictation in a composer and speaks until the first words are shown. */
async function speak(scope: Locator, text: string) {
  await hears(text);
  await dictate(scope).click();
  await expect(listening(scope)).toHaveText("Listening");
  await expect(words(scope)).not.toBeEmpty({ timeout: 15_000 });
}

test("VAT-04 and VAT-09: dictation drafts a thread reply and turning it off leaves the recorder available", async () => {
  test.setTimeout(180_000);
  const [hedy, ada, grace] = accounts;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Voice ${Date.now()}`, people: [ids.grace] });
  const root = await call<Sent>(ada, "chat.message.send", { conversation: room.id, text: "When do we ship?" });
  await openConversation(ada, room.id);
  await openConversation(grace, room.id);

  // Recording is the default. Picking a mode changes the primary action without starting capture.
  const mic = microphone(main(grace));
  await expect(main(grace).getByLabel(/Voice input settings|Microphone settings/)).toHaveCount(0);
  await expect(chooseVoice(main(grace))).toBeVisible();
  await expect(dictate(main(grace))).toHaveCount(0);
  await expect(mic).toHaveCSS("width", "32px");
  await expect(mic).toHaveCSS("height", "40px");
  const [micBox, sendBox] = await Promise.all([mic.boundingBox(), sendButton(main(grace)).boundingBox()]);
  expect(Math.round(micBox!.y)).toBe(Math.round(sendBox!.y));
  expect(micBox!.x).toBeLessThan(sendBox!.x);

  await selectMode(main(grace), "dictate");
  await expect(dictate(main(grace))).toHaveAttribute("title", /^Dictate \((Ctrl|⌘)\+Shift\+S\)$/);
  await openConversation(grace, room.id);
  await expect(dictate(main(grace))).toBeVisible();
  // Even an existing auto-send preference cannot post a dictated reply.
  await call(grace, "models.voice.set", { use: "chat.voice", ending: "send" });
  await message(timeline(grace), "When do we ship?").locator("[data-message-content]").hover();
  await message(timeline(grace), "When do we ship?").getByRole("button", { name: "Reply in thread" }).click();
  await expect(thread(grace)).toBeVisible();
  await speak(thread(grace), "We ship on Friday.");
  await expect(thread(grace).getByRole("button", { name: "Send transcript" })).toHaveCount(0);
  await expect(sendButton(thread(grace))).toBeHidden();
  await expect(thread(grace).getByRole("button", { name: "Stop voice input" })).toHaveAttribute("aria-pressed", "true");
  await expect(thread(grace).locator(".ow-voice-meter i")).toHaveCount(32);
  const stop = thread(grace).getByRole("button", { name: "Stop and review transcript" });
  await expect(stop.locator("svg")).toHaveCSS("width", "24px");
  await stop.click();
  const reply = thread(grace).getByRole("textbox", { name: "Reply in thread", exact: true });
  await expect(reply).toHaveValue("We ship on Friday.");
  await expect(message(thread(grace), "We ship on Friday.")).toHaveCount(0);
  await sendButton(thread(grace)).click();
  await expect(message(thread(grace), "We ship on Friday.")).toBeVisible();
  await expect(thread(grace).getByRole("textbox", { name: "Reply in thread", exact: true })).toHaveValue("");
  // Ada reads it in that thread, a message like any other: text, by Grace, with nothing that says it was spoken.
  await expect(message(timeline(ada), "When do we ship?").getByRole("link", { name: /1 reply/ })).toBeVisible();
  await message(timeline(ada), "When do we ship?").getByRole("link", { name: /1 reply/ }).click();
  await expect(message(thread(ada), "We ship on Friday.")).toBeVisible();
  await expect(thread(ada).getByRole("group", { name: "Voice message" })).toHaveCount(0);
  const replies = await call<{ messages: Sent[] }>(ada, "chat.message.list", { conversation: room.id, thread: root.id });
  expect(replies.messages.map((entry) => [entry.text, entry.sender.id, entry.voice])).toEqual([["We ship on Friday.", ids.grace, undefined]]);
  // Nothing else was sent: the main timeline holds the question alone.
  expect((await call<{ messages: Sent[] }>(ada, "chat.message.list", { conversation: room.id })).messages.filter((entry) => entry.text).map((entry) => entry.text)).toEqual(["When do we ship?"]);

  // Speech is added to a draft that has text, and Send sends all of it (VOI-031).
  await field(grace).fill("Agenda: ");
  await speak(main(grace), "review the launch plan");
  await expectInlineStatus(main(grace).locator(".ow-voice-time"), listening(main(grace)));
  await main(grace).getByRole("button", { name: "Stop and review transcript" }).click();
  await expect(field(grace)).toHaveValue("Agenda: review the launch plan");
  await expect(message(timeline(ada), "Agenda: review the launch plan")).toHaveCount(0);
  await field(grace).press("Enter");
  await expect(message(timeline(ada), "Agenda: review the launch plan")).toBeVisible();

  // VAT-09: the organization turns voice input off for Chat.
  await use(hedy, "chat.voice", { enabled: false });
  try {
    await openConversation(grace, room.id);
    await expect(microphone(main(grace))).toBeEnabled();
    await expect(chooseVoice(main(grace))).toHaveCount(0);
    await expect(dictate(main(grace))).toHaveCount(0);
    await field(grace).press("Control+Shift+s");
    await expect(main(grace).getByRole("button", { name: "Stop voice input" })).toHaveCount(0);
    await microphone(main(grace)).click();
    await expect(main(grace).locator(".ch-rec-status")).toHaveText("Recording");
    await main(grace).getByRole("button", { name: "Delete recording" }).click();
    const refused = await grace.request.post(api("models/voice/sessions"), { data: { use: "chat.voice" } });
    expect([refused.status(), (await refused.json()).detail]).toEqual([403, { voice: "off", resolution: "not_enabled" }]);
    // Copilot's microphone is another use: it still listens.
    expect((await call<{ state: string }>(grace, "models.voice.get", { use: "copilot.voice" })).state).toBe("ready");
    expect((await grace.request.post(api("models/voice/sessions"), { data: { use: "copilot.voice" } })).status()).toBe(200);
    // Typing is as it was.
    await field(grace).fill("Typed while dictation is off");
    await field(grace).press("Enter");
    await expect(message(timeline(ada), "Typed while dictation is off")).toBeVisible();
  } finally {
    await use(hedy, "chat.voice", { enabled: true });
  }
  await grace.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(dictate(main(grace))).toBeVisible();
  await selectMode(main(grace), "record");
});

test("VAT-15: on a phone the recorder replaces Send while empty and dictation gestures only draft or cancel", async () => {
  test.setTimeout(180_000);
  const [, ada, grace] = accounts;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Phone ${Date.now()}`, people: [ids.grace] });
  await openConversation(ada, room.id);
  await grace.setViewportSize({ width: 390, height: 844 });
  const touch = await grace.context().newCDPSession(grace);
  try {
    await openConversation(grace, room.id);
    const scope = main(grace);
    const mic = microphone(scope);
    // The send button is a microphone while the composer is empty and the send button once it has text (VOI-031).
    await expect(chooseVoice(scope)).toBeVisible();
    await expect(mic).toBeVisible();
    await expect(dictate(scope)).toHaveCount(0);
    await expect(sendButton(scope)).toBeHidden();
    // A target for a finger, at the end of the row (decision 0062).
    await expect(mic).toHaveCSS("width", "48px");
    await expect(mic).toHaveCSS("height", "48px");
    const [row, box] = await Promise.all([scope.locator(".ch-tools").boundingBox(), chooseVoice(scope).boundingBox()]);
    expect(row!.x + row!.width - (box!.x + box!.width)).toBeLessThanOrEqual(12);
    await selectMode(scope, "dictate");
    await field(grace).fill("Typed");
    await expect(sendButton(scope)).toBeVisible();
    await expect(dictate(scope)).toBeVisible();
    for (const width of [390, 360, 320]) {
      await grace.setViewportSize({ width, height: 844 });
      const [voice, send] = await Promise.all([dictate(scope).boundingBox(), sendButton(scope).boundingBox()]);
      expect(voice!.y + voice!.height / 2).toBeCloseTo(send!.y + send!.height / 2, 0);
    }
    await grace.setViewportSize({ width: 390, height: 844 });
    await field(grace).fill("");
    await expect(sendButton(scope)).toBeHidden();
    expect(await grace.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    await touch.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    const press = async () => {
      const at = (await dictate(scope).boundingBox())!;
      const point = { x: Math.round(at.x + at.width / 2), y: Math.round(at.y + at.height / 2) };
      await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
      await expect(listening(scope)).toHaveText("Listening");
      await expect(words(scope)).not.toBeEmpty({ timeout: 15_000 });
      return point;
    };
    const release = () => touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });

    // Releasing dictation keeps a draft even with an old auto-send preference.
    await call(grace, "models.voice.set", { use: "chat.voice", ending: "send" });
    await hears("Running five minutes late.");
    await press();
    await release();
    await expect(field(grace)).toHaveValue("Running five minutes late.");
    await expect(message(timeline(ada), "Running five minutes late.")).toHaveCount(0);
    await sendButton(scope).click();
    await expect(message(timeline(ada), "Running five minutes late.")).toBeVisible();
    await expect(field(grace)).toHaveValue("");

    // Slide up to keep dictating until Stop.
    await hears("Start without me.");
    const held = await press();
    await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: held.x, y: held.y - 70 }] });
    await release();
    await expect(scope.getByRole("button", { name: "Stop voice input" })).toHaveAttribute("aria-pressed", "true");
    await grace.waitForTimeout(600);
    await expect(listening(scope)).toHaveText("Listening");
    await expect(message(timeline(ada), "Start without me.")).toHaveCount(0);
    await touch.send("Emulation.setTouchEmulationEnabled", { enabled: false });
    await scope.getByRole("button", { name: "Stop and review transcript" }).click();
    await expect(field(grace)).toHaveValue("Start without me.");
    await expect(message(timeline(ada), "Start without me.")).toHaveCount(0);
    await sendButton(scope).click();
    await expect(message(timeline(grace), "Start without me.")).toBeVisible();
    await expect(message(timeline(ada), "Start without me.")).toBeVisible();

    // A slide away cancels: nothing is sent and nothing is left in the composer (VOI-005).
    await touch.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    await hears("Never mind this one.");
    const start = await press();
    await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: start.x - 70, y: start.y }] });
    await release();
    await expect(listening(scope)).toHaveText("Voice input cancelled");
    await expect(field(grace)).toHaveValue("");
    await grace.waitForTimeout(600);
    await expect(message(timeline(ada), "Never mind this one.")).toHaveCount(0);
    await touch.send("Emulation.setTouchEmulationEnabled", { enabled: false });
    await selectMode(scope, "record");
  } finally {
    await touch.send("Emulation.setTouchEmulationEnabled", { enabled: false }).catch(() => {});
    await touch.detach().catch(() => {});
    await grace.setViewportSize({ width: 1440, height: 900 });
  }
});

test("VAT-17: a voice message is recorded, heard, recorded again and sent; members play it on the web and on a phone, open its transcript, find it by a word of it, and reply in its thread", async () => {
  test.setTimeout(240_000);
  const [hedy, ada, grace] = accounts;
  const word = `zephyr${Date.now()}`;
  const said = `The launch review moved to ${word}.`;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Recording ${word}`, people: [ids.grace] });
  await openConversation(ada, room.id);
  await openConversation(grace, room.id);
  const scope = main(grace);
  const clip = (page: Page) => timeline(page).getByRole("group", { name: "Voice message" });
  try {
    const record = microphone(scope);
    await expect(chooseVoice(scope)).toBeVisible();
    await expect(record).toBeVisible();
    await expect(dictate(scope)).toHaveCount(0);
    await expect(record).toHaveCSS("width", "32px");

    // Record, with a meter and a timer; stop, and listen to it before anything is sent (VOI-033).
    const status = scope.locator(".ch-rec-status");
    const time = scope.locator(".ch-rec-time");
    await hears(said);
    await record.click();
    await expect(status).toHaveText("Recording");
    const meter = scope.locator(".ch-rec-meter");
    await expect(meter.locator("i")).toHaveCount(32);
    expect((await meter.boundingBox())!.width).toBeGreaterThan(120);
    const stop = scope.getByRole("button", { name: "Stop and listen" });
    const discard = scope.getByRole("button", { name: "Delete recording" });
    await expect(stop.locator("svg")).toHaveCSS("width", "24px");
    await expect(stop).toHaveCSS("width", await discard.evaluate(button => getComputedStyle(button).width));
    await expectInlineStatus(time, status);
    const background = (button: Locator) => button.evaluate(element => getComputedStyle(element).backgroundColor);
    const idle = await background(discard);
    await expect(stop).toHaveCSS("background-color", idle);
    await discard.hover();
    await expect(discard).not.toHaveCSS("background-color", idle);
    const hover = await background(discard);
    await stop.hover();
    await expect(stop).toHaveCSS("background-color", hover);
    const send = scope.getByRole("button", { name: "Send voice message" });
    await send.hover();
    // The ordinary hover layer is translucent. Send must keep an opaque background under its white icon.
    await expect(send).not.toHaveCSS("background-color", /rgba|\//);
    await expect(time).toHaveText(/^0:0[2-9]$/, { timeout: 20_000 });
    await expect(sendButton(scope)).toBeHidden();
    await scope.getByRole("button", { name: "Stop and listen" }).click();
    await expect(status).toHaveText("Recorded. Listen, then send or record again.");
    await expectInlineStatus(time, status);
    // At the narrowest inline size the entire recording must still fit beside the timer.
    const composer = scope.locator(".ch-field");
    await composer.evaluate(element => { element.style.maxWidth = "500px"; });
    await expectInlineStatus(time, status);
    const waveform = scope.locator(".ch-rec .ch-voice-bars");
    expect(await waveform.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await composer.evaluate(element => element.style.removeProperty("max-width"));
    const again = scope.getByRole("button", { name: "Record again" });
    for (const [button, label] of [[again, "Record again"], [discard, "Delete recording"]] as const) {
      await expect(button).toHaveText("");
      await expect(button.locator("svg")).toBeVisible();
      await button.hover();
      await expect(grace.getByRole("tooltip", { name: label })).toBeVisible();
    }
    await scope.getByRole("button", { name: "Listen to the recording" }).click();
    await expect(scope.getByRole("button", { name: "Pause" })).toBeVisible();
    await expect(clip(ada)).toHaveCount(0);
    // Record again: the first recording is gone, and a new one runs.
    await again.click();
    await expect(status).toHaveText("Recording");
    await expect(time).toHaveText(/^0:0[2-9]$/, { timeout: 20_000 });
    await scope.getByRole("button", { name: "Stop and listen" }).click();
    await expect(status).toHaveText("Recorded. Listen, then send or record again.");
    await expectInlineStatus(time, status);
    await scope.getByRole("button", { name: "Send voice message" }).click();
    await expect(status).toHaveText("Voice message sent");
    await expectInlineStatus(chooseVoice(scope), status);
    // One message, for both, and the composer is as before.
    await expect(clip(grace)).toHaveCount(1);
    await expect(clip(ada)).toHaveCount(1);
    await expect(record).toBeVisible();
    await expect(sendButton(scope)).toBeVisible();

    // As Google Chat draws one: a pill 48px high with play, the waveform and the length.
    await expect(clip(ada).locator(".ch-voice-row")).toHaveCSS("height", "48px");
    await expect(clip(ada).getByRole("button", { name: "Play voice message" })).toHaveCSS("width", "40px");
    await expect(clip(ada).locator(".ch-voice-time")).toHaveText(/^0:0[2-9]$/);
    // Its transcript is made in the background and opened under the message.
    const transcript = clip(ada).getByRole("button", { name: "View transcript" });
    await expect(transcript).toBeVisible({ timeout: 30_000 });
    await expect(clip(ada)).not.toContainText(word);
    await transcript.click();
    await expect(clip(ada)).toContainText(said);
    await expect(clip(ada).getByRole("button", { name: "Hide transcript" })).toHaveAttribute("aria-expanded", "true");
    // Ada plays it on the web: what she hears is what the server keeps, a recording every browser plays.
    await clip(ada).getByRole("button", { name: "Play voice message" }).click();
    await expect(clip(ada).getByRole("button", { name: "Pause" })).toBeVisible();
    const [listed] = (await call<{ messages: Sent[] }>(ada, "chat.message.list", { conversation: room.id })).messages.filter((entry) => entry.voice);
    expect([listed.text, listed.sender.id, listed.voice?.transcript, listed.voice?.mediaType]).toEqual([said, ids.grace, "ready", "audio/wav"]);
    expect(listed.voice!.seconds).toBeGreaterThanOrEqual(2);
    const kept = await call<{ audio: string; mediaType: string; size: number }>(ada, "chat.voice.get", { conversation: room.id, message: listed.id });
    expect([kept.mediaType, Buffer.from(kept.audio, "base64").subarray(0, 4).toString("latin1"), kept.size > 64_000]).toEqual(["audio/wav", "RIFF", true]);

    // And on a phone: the same message, play a target for a finger, nothing wider than the screen.
    await ada.setViewportSize({ width: 390, height: 844 });
    await openConversation(ada, room.id);
    const play = clip(ada).getByRole("button", { name: "Play voice message" });
    await expect(play).toHaveCSS("width", "48px");
    await play.click();
    await expect(clip(ada).getByRole("button", { name: "Pause" })).toBeVisible();
    expect(await ada.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await ada.setViewportSize({ width: 1440, height: 900 });

    // Search finds it by a word of what was said, and opens it.
    await visit(ada, "#/chat");
    await ada.getByRole("searchbox", { name: "Search in chat" }).fill(word);
    await ada.getByRole("searchbox", { name: "Search in chat" }).press("Enter");
    const results = ada.getByRole("list", { name: "Search results" });
    await expect(results.getByRole("link")).toHaveCount(1);
    await expect(results.getByRole("link")).toContainText(said);
    await results.getByRole("link").click();
    await expect(clip(ada)).toBeVisible();

    // It is a message like any other: replied to in a thread, which its sender sees under it.
    const spoken = timeline(ada).getByRole("article", { name: /^Message from / }).filter({ has: ada.getByRole("group", { name: "Voice message" }) });
    await spoken.locator("[data-message-content]").hover();
    await spoken.getByRole("button", { name: "Reply in thread" }).click();
    await expect(thread(ada).getByRole("group", { name: "Voice message" })).toBeVisible();
    const reply = ada.getByRole("textbox", { name: "Reply in thread", exact: true });
    await reply.fill("Noted, I moved my calendar");
    await reply.press("Enter");
    await expect(message(thread(ada), "Noted, I moved my calendar")).toBeVisible();
    await expect(timeline(grace).getByRole("article", { name: /^Message from / }).filter({ has: grace.getByRole("group", { name: "Voice message" }) }).getByRole("link", { name: /1 reply/ })).toBeVisible();
    // A voice message's words are not edited: its author is offered no Edit, and Delete is in More options.
    const own = timeline(grace).getByRole("article", { name: /^Message from / }).filter({ has: grace.getByRole("group", { name: "Voice message" }) });
    await own.locator("[data-message-content]").hover();
    await expect(own.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
    await own.getByRole("button", { name: "More options" }).click();
    await expect(own.getByRole("menuitem", { name: "Delete", exact: true })).toBeVisible();

    // Recording and dictation follow separate organization settings.
    await setting(hedy, "chat.voiceMessages", false);
    await openConversation(grace, room.id);
    await expect(dictate(scope)).toBeVisible();
    await expect(record).toHaveCount(0);
    await expect(chooseVoice(scope)).toHaveCount(0);
    // What was sent before is still there to be played.
    await expect(clip(grace)).toHaveCount(1);
  } finally {
    await setting(hedy, "chat.voiceMessages", true);
    await ada.setViewportSize({ width: 1440, height: 900 });
  }
});

type Fixture = { starts: { lang: string; local?: boolean }[]; current?: { say(text: string, final: boolean): void } };
/** A browser with the Web Speech API and recognition on the device (Chrome 139, Edge), told what was "said". */
async function recognizerOnDevice(page: Page) {
  await page.addInitScript(() => {
    const fixture: Fixture = { starts: [] };
    type Result = { isFinal: boolean; length: 1; 0: { transcript: string } };
    class Recognition {
      lang = ""; continuous = false; interimResults = false; maxAlternatives = 1;
      onstart: (() => void) | null = null; onend: (() => void) | null = null;
      onresult: ((event: { resultIndex: number; results: Result[] }) => void) | null = null;
      onerror: ((event: { error: string }) => void) | null = null;
      results: Result[] = [];
      ended = false;
      start() {
        fixture.current = this;
        fixture.starts.push({ lang: this.lang, local: (this as { processLocally?: boolean }).processLocally });
        setTimeout(() => this.onstart?.(), 0);
      }
      say(text: string, final: boolean) {
        const entry: Result = { isFinal: final, length: 1, 0: { transcript: text } };
        const last = this.results[this.results.length - 1];
        if (last && !last.isFinal) this.results[this.results.length - 1] = entry; else this.results.push(entry);
        this.onresult?.({ resultIndex: this.results.length - 1, results: this.results });
      }
      finish(error?: string) {
        if (this.ended) return;
        this.ended = true;
        if (error) this.onerror?.({ error });
        this.onend?.();
      }
      stop() { setTimeout(() => { const last = this.results[this.results.length - 1]; if (last && !last.isFinal) this.say(last[0].transcript, true); this.finish(); }, 0); }
      abort() { setTimeout(() => this.finish("aborted"), 0); }
    }
    Object.assign(Recognition.prototype, { processLocally: false });
    Object.assign(Recognition, { available: () => Promise.resolve("available"), install: () => Promise.resolve(true) });
    for (const name of ["SpeechRecognition", "webkitSpeechRecognition"]) Object.defineProperty(window, name, { configurable: true, value: Recognition });
    Object.defineProperty(window, "fixtureSpeech", { value: fixture });
  });
}
const say = (page: Page, text: string, final = false) => page.evaluate(({ text, final }) => (window as unknown as { fixtureSpeech: Fixture }).fixtureSpeech.current!.say(text, final), { text, final });

test("VAT-11: in an encrypted conversation dictation is hidden where only the server may listen; with the device allowed, speech is recognized there and no audio reaches the server", async ({ browser }) => {
  test.setTimeout(180_000);
  const [hedy, ada] = accounts;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Sealed ${Date.now()}`, people: [ids.grace] });
  await openConversation(ada, room.id);
  // A browser of Grace's own for this case, with a recognizer on the device and the page told its conversation is encrypted.
  const others = await prepareAccounts(browser, "Grace Hopper");
  const grace = others[1];
  try {
    await synthesizedMicrophone(grace, PAGE);
    await recognizerOnDevice(grace);
    await grace.route("**/workspace-api/capabilities/chat.conversation.get", async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), encrypted: true } });
    });
    const scope = main(grace);
    const mic = dictate(scope);

    await setting(hedy, "models.voice.onDevice", false);
    await openConversation(grace, room.id);
    await expect(mic).toHaveCount(0);
    await expect(microphone(scope)).toHaveCount(0);
    const refused = await grace.request.post(api("models/voice/sessions"), { data: { use: "chat.voice", encrypted: true, recognizers: ["device"] } });
    expect([refused.status(), (await refused.json()).detail]).toEqual([403, { voice: "device_only" }]);

    // The organization allows engines on the device: the page listens there, and says so.
    await setting(hedy, "models.voice.onDevice", true);
    await fetch(`http://127.0.0.1:${speech.port}/stub/reset`, { method: "POST" });
    await openConversation(grace, room.id);
    await expect(dictate(scope)).toBeVisible();
    const requests: { path: string; type: string; body: string }[] = [];
    const sockets: string[] = [];
    grace.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname.startsWith("/workspace-api/")) requests.push({ path: url.pathname, type: request.headers()["content-type"] ?? "", body: request.postData() ?? "" });
    });
    grace.on("websocket", (socket) => { sockets.push(socket.url()); });
    await mic.click();
    await expect(listening(scope)).toHaveText("Listening on this device");
    await say(grace, "The keys are");
    await expect(words(scope)).toHaveText("The keys are");
    await say(grace, "The keys are in the vault.", true);
    await scope.getByRole("button", { name: "Stop and review transcript" }).click();
    await expect(field(grace)).toHaveValue("The keys are in the vault.");
    await expect(message(timeline(ada), "The keys are in the vault.")).toHaveCount(0);
    await sendButton(scope).click();
    // The words arrive as the text message they became, for every member.
    await expect(message(timeline(grace), "The keys are in the vault.")).toBeVisible();
    await expect(message(timeline(ada), "The keys are in the vault.")).toBeVisible();

    // The session was asked for as an encrypted conversation's, and recognized with the device's recognizer held to the device.
    const started = requests.find((entry) => entry.path === "/workspace-api/models/voice/sessions");
    expect(JSON.parse(started!.body)).toMatchObject({ use: "chat.voice", encrypted: true, recognizers: expect.arrayContaining(["device"]) });
    expect((await grace.evaluate(() => (window as unknown as { fixtureSpeech: Fixture }).fixtureSpeech.starts)).map((entry) => entry.local)).toEqual([true]);
    // No audio reached the server: no socket for it, no request that carries audio, and what was said is in one request
    // alone, the message Grace sent. No speech engine of the server was asked.
    expect(sockets.filter((url) => url.includes("/models/voice"))).toEqual([]);
    expect(requests.filter((entry) => entry.type.startsWith("audio/"))).toEqual([]);
    expect(requests.filter((entry) => entry.body.includes("vault")).map((entry) => entry.path)).toEqual(["/workspace-api/capabilities/chat.message.send"]);
    expect(await speechAsked()).toEqual([]);
    // The audit says that the session ran, on the device, and how it ended; it has neither audio nor words to say.
    const sessions = await call<{ operation: { use: string; engine: string; ending: string } }[]>(hedy, "admin.audit.list", { capability: "models.voice.session" });
    const session = sessions.find((entry) => entry.operation.engine === "device");
    expect([session?.operation.use, session?.operation.ending]).toEqual(["chat.voice", "reviewed"]);
    expect(JSON.stringify(sessions)).not.toContain("vault");
  } finally {
    await setting(hedy, "models.voice.onDevice", true);
    await closeAccounts(others);
  }
});
