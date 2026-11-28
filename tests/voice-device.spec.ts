import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { turnOnWithDefaults } from "./support/features";
import { SERVER } from "./support/workspace";

/*
 * Voice input with an engine on the device (V4; VAT-11, VOI-007, VOI-032, VOI-054). The page is the one
 * tests/voice-composer.spec.ts loads, served by a composed workspace server; `?encrypted` makes its composer that of
 * an end-to-end encrypted conversation. The browser's recognizer is a stand-in with the Web Speech API's shape, told
 * what was "said": no speech service of any maker is reached, and the microphone is a tone from Web Audio.
 *
 * What the tests hold the page to: with a session on the device, the page opens no socket for audio and sends no
 * request that carries audio or a word of what was said, and the server's audit still says that the session ran,
 * with which engine, for how long and how it ended.
 */

let origin: string, speech: string;
let close: () => Promise<void>;
let heard: () => Promise<{ sockets: number }>;
test.beforeAll(async () => {
  // A deployment that lists the vendor's service, so that the organization's switch for it can be tried. It keeps its
  // data where the run does (WORKSPACE_DATABASE); VOICE_FIXTURE_DATABASE=postgres puts this server alone on PostgreSQL.
  const database = process.env.VOICE_FIXTURE_DATABASE ?? process.env.WORKSPACE_DATABASE;
  const child = fork(resolve("tests/support/voice-server.mjs"), {
    execArgv: ["--experimental-strip-types"], stdio: ["ignore", "inherit", "inherit", "ipc"],
    env: { ...process.env, VOICE_FIXTURE_ENGINES: "server,device,vendor", ...(database ? { WORKSPACE_DATABASE: database } : {}) },
  });
  const exited = once(child, "exit");
  close = async () => { if (child.connected) child.send("stop"); await exited; };
  heard = async () => { child.send("heard"); const [answer] = await once(child, "message"); return (answer as { heard: { sockets: number } }).heard; };
  const ready = await Promise.race([once(child, "message"), exited.then(([code]) => { throw new Error(`Voice fixture exited ${code}`); })]);
  ({ origin, speech } = ready[0]);
  const { id } = await call("models.connection.create", { name: "Local voice stand-in", preset: "openai", address: speech, key: "stub-speech-key-for-tests" });
  assert.equal((await call("models.connection.test", { id })).ok, true);
  await call("models.default.set", { kind: "transcription", model: { connection: id, model: "gpt-realtime-whisper" } });
  // A default is only proposed (decision 0054): the fixture's voice input is turned on with it.
  await turnOnWithDefaults(call, ["modelsfixture.dictation"]);
});
test.afterAll(async () => { await close?.(); });
test.describe.configure({ mode: "serial" });

const USE = "modelsfixture.voice";
async function call(id: string, input: object = {}) {
  const response = await fetch(origin + "/workspace-api/capabilities/" + id, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
}
/** An organization's setting, changed as Admin changes it: against the version it was read at. */
async function setting(key: string, value: unknown) {
  const own = (await call("admin.setting.list", { scope: "organization" }) as { key: string; own?: { version: number } }[]).find((entry) => entry.key === key);
  await call("admin.setting.change", { key, value, expectedVersion: own?.own?.version ?? 0 });
}
type AuditRecord = { outcome: string; operation: { engine: string; ending: string; seconds: number; use: string; connection?: string } };
const audit = async () => await call("admin.audit.list", { capability: "models.voice.session" }) as AuditRecord[];
const asked = async () => await (await fetch(new URL("/stub/requests", speech))).json() as { path: string }[];

type Fixture = { pack: string; asked: { langs: string[]; processLocally: boolean }[]; installs: number; starts: { lang: string; continuous: boolean; interim: boolean; local?: boolean }[]; current?: { say(text: string, final: boolean): void; finish(error?: string): void } };
/**
 * The browser the page runs in: `local` has the Web Speech API with recognition on the device (Chrome 139, Edge),
 * `vendor` the API without it (Safari, an older Chrome), `none` no recognizer at all (Firefox).
 */
async function browser(page: Page, kind: "local" | "vendor" | "none", pack: "available" | "downloadable" | "unavailable" = "available") {
  await page.addInitScript(({ kind, pack }) => {
    const fixture: Fixture = { pack, asked: [], installs: 0, starts: [] };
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
        fixture.starts.push({ lang: this.lang, continuous: this.continuous, interim: this.interimResults, local: (this as { processLocally?: boolean }).processLocally });
        setTimeout(() => this.onstart?.(), 0);
      }
      /** Words recognized so far in the current segment, or the segment's final text. */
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
    if (kind === "local") {
      Object.assign(Recognition.prototype, { processLocally: false });
      Object.assign(Recognition, {
        available: (options: { langs: string[]; processLocally: boolean }) => { fixture.asked.push(options); return Promise.resolve(options.processLocally ? fixture.pack : "available"); },
        install: () => { fixture.installs++; fixture.pack = "available"; return Promise.resolve(true); },
      });
    }
    for (const name of ["SpeechRecognition", "webkitSpeechRecognition"]) Object.defineProperty(window, name, { configurable: true, value: kind === "none" ? undefined : Recognition });
    Object.defineProperty(window, "fixtureSpeech", { value: fixture });

    // The microphone: a tone, which the capture measures as speech until the test makes it silent.
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", { configurable: true, value: async () => {
      const audio = new AudioContext({ sampleRate: 16000 });
      await audio.resume();
      const gain = audio.createGain();
      gain.gain.value = .16;
      const tone = audio.createOscillator();
      const output = audio.createMediaStreamDestination();
      tone.connect(gain).connect(output);
      tone.start();
      Object.defineProperty(window, "fixtureSilence", { configurable: true, value: () => { gain.gain.value = 0; } });
      const [track] = output.stream.getAudioTracks();
      const stop = track.stop.bind(track);
      track.stop = () => { stop(); tone.stop(); tone.disconnect(); gain.disconnect(); void audio.close(); };
      return output.stream;
    } });
  }, { kind, pack });
  await page.context().grantPermissions(["microphone"], { origin });
}
const fixture = (page: Page) => page.evaluate(() => { const { pack, asked, installs, starts } = (window as unknown as { fixtureSpeech: Fixture }).fixtureSpeech; return { pack, asked, installs, starts }; });
const say = (page: Page, text: string, final = false) => page.evaluate(({ text, final }) => (window as unknown as { fixtureSpeech: Fixture }).fixtureSpeech.current!.say(text, final), { text, final });
const recognizerEnds = (page: Page, error?: string) => page.evaluate((error) => (window as unknown as { fixtureSpeech: Fixture }).fixtureSpeech.current!.finish(error), error);

/** Everything the page sends from now on: its requests with their bodies, and the sockets it opens. */
function traffic(page: Page) {
  const requests: { method: string; path: string; type: string; body: string }[] = [];
  const sockets: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin !== origin || !url.pathname.startsWith("/workspace-api/")) return;
    requests.push({ method: request.method(), path: url.pathname, type: request.headers()["content-type"] ?? "", body: request.postData() ?? "" });
  });
  page.on("websocket", (socket) => { sockets.push(socket.url()); });
  return { requests, sockets };
}
const microphone = (page: Page) => page.getByRole("button", { name: "Start voice input" });
const status = (page: Page) => page.getByRole("status");
const encryptedPage = () => origin + "/tests/support/voice-composer.html?encrypted";
const plainPage = () => origin + "/tests/support/voice-composer.html";

test.beforeEach(async () => {
  await fetch(new URL("/stub/reset", speech), { method: "POST" });
  await heard();
  await setting("models.voice.onDevice", true);
  await setting("models.voice.vendorService", false);
  await setting("models.voice.maxSeconds", 120);
  await call("models.voice.set", { use: USE, engine: null, ending: "send", silenceSeconds: 0, language: "en-US" });
});

test("an encrypted conversation: disabled with the reason while only the server's engines are allowed; with the device allowed, speech is recognized on the device and no audio or text reaches the server (VAT-11)", async ({ page }) => {
  await browser(page, "local");
  await setting("models.voice.onDevice", false);
  const sent = traffic(page);
  await page.goto(encryptedPage());
  const mic = microphone(page);
  await expect(mic).toHaveAttribute("aria-disabled", "true");
  await expect(status(page)).toContainText("end-to-end encrypted");
  await expect(status(page)).toContainText("your organization does not allow recognition on the device");
  await expect(mic).toHaveAttribute("title", /does not allow recognition on the device/);
  // Pressing it starts nothing: no session is asked for, and the reason stays. (Forced: it is disabled for a person.)
  await mic.click({ force: true });
  await expect(status(page)).toContainText("does not allow recognition on the device");
  expect(sent.requests.filter((request) => request.path.includes("/models/voice"))).toEqual([]);
  expect((await fixture(page)).starts).toEqual([]);

  // An administrator allows engines on the device; the microphone finds out without the page being loaded again.
  await setting("models.voice.onDevice", true);
  const field = page.getByRole("textbox", { name: "Message" });
  await field.fill("Agenda: ");
  // Pressed while it still shows the old reason, it asks again and listens at once.
  await mic.click({ force: true });
  await expect(status(page)).toHaveText("Listening on this device");
  await say(page, "remind the team");
  await expect(page.locator(".ow-voice-words")).toHaveText("remind the team");
  await say(page, "Remind the team about the review on Friday.", true);
  await say(page, "bring the");
  await expect(page.locator(".ow-voice-words")).toHaveText("Remind the team about the review on Friday. bring the");
  await say(page, "Bring the numbers.", true);
  await expect(page.locator(".ow-voice-time")).toHaveText(/[1-9]/);
  await page.getByRole("button", { name: "Send transcript" }).click();
  await expect(page.getByRole("listitem")).toHaveText("Agenda: Remind the team about the review on Friday. Bring the numbers.");
  await expect(status(page)).toHaveText("Sent");
  await expect(field).toHaveValue("");

  // The recognizer was told to stay on the device, in the person's language, and to go on through pauses.
  expect((await fixture(page)).starts).toEqual([{ lang: "en-US", continuous: true, interim: true, local: true }]);
  // The server was asked to start the session and told how it ended; it has that in its audit, and nothing else.
  await expect.poll(async () => (await audit())[0]?.operation.ending).toBe("sent");
  const [record] = await audit();
  expect([record.outcome, record.operation.engine, record.operation.use, record.operation.connection]).toEqual(["done", "device", USE, undefined]);
  expect(record.operation.seconds).toBeGreaterThan(0);
  const voice = sent.requests.filter((request) => request.path.includes("/models/voice"));
  expect(voice.map((request) => `${request.method} ${request.path.replace(/sessions\/[^/]+\/end$/, "sessions/:session/end")}`)).toEqual([
    "POST /workspace-api/models/voice/sessions", "POST /workspace-api/models/voice/sessions/:session/end",
  ]);
  expect(JSON.parse(voice[0].body)).toEqual({ use: USE, encrypted: true, recognizers: ["device", "vendor"] });
  expect(Object.keys(JSON.parse(voice[1].body)).sort()).toEqual(["outcome", "seconds"]);
  // No socket for audio was opened, by the page's account and by the server's; no request held audio or a word.
  expect(sent.sockets).toEqual([]);
  expect((await heard()).sockets).toBe(0);
  expect(sent.requests.filter((request) => /audio|octet-stream/.test(request.type))).toEqual([]);
  for (const request of sent.requests) expect(request.body).not.toMatch(/remind|review on friday|numbers/i);
  expect(JSON.stringify(await audit())).not.toMatch(/remind|friday|numbers/i);
  expect((await asked()).filter((entry) => entry.path !== "/v1/models")).toEqual([]);
});

test("on the device, Stop leaves the text to review, Cancel drops it, a pause does not end listening, and a recognizer that fails keeps the words unsent", async ({ page }) => {
  await browser(page, "local");
  await page.goto(encryptedPage());
  const mic = microphone(page);
  await expect(mic).toHaveAttribute("aria-disabled", "false");
  const field = page.getByRole("textbox", { name: "Message" });
  const sentMessages = page.getByRole("listitem");

  await field.fill("Draft");
  await mic.click();
  await expect(status(page)).toHaveText("Listening on this device");
  await say(page, "One thing more.", true);
  await page.getByRole("button", { name: "Stop and review transcript" }).click();
  await expect(status(page)).toHaveText("Transcript ready to review");
  await expect(field).toHaveValue("Draft One thing more.");
  await expect.poll(async () => (await audit())[0]?.operation.ending).toBe("reviewed");

  await field.fill("Draft");
  await mic.click();
  await expect(status(page)).toHaveText("Listening on this device");
  await say(page, "never mind");
  await field.press("Escape");
  await expect(status(page)).toHaveText("Voice input cancelled");
  await expect(field).toHaveValue("Draft");
  await expect.poll(async () => (await audit())[0]?.operation.ending).toBe("cancelled");

  // The recognizer gives up on a pause; listening goes on with another, and its words follow the earlier ones.
  await mic.click();
  await expect(status(page)).toHaveText("Listening on this device");
  await say(page, "Before the pause.", true);
  await recognizerEnds(page, "no-speech");
  await expect.poll(async () => (await fixture(page)).starts.length).toBe(4);
  await expect(status(page)).toHaveText("Listening on this device");
  await say(page, "After it.", true);
  await expect(page.locator(".ow-voice-words")).toHaveText("Before the pause. After it.");
  // The recognizer loses what it needs to stay on the device: nothing is sent, and what was heard stays to review.
  await say(page, "and then");
  await recognizerEnds(page, "service-not-allowed");
  await expect(status(page)).toContainText("could not recognize speech on this device");
  await expect(field).toHaveValue("Draft Before the pause. After it. and then");
  await expect(sentMessages).toHaveCount(0);
  await expect.poll(async () => (await audit())[0]?.operation.ending).toBe("failed");
  expect((await audit())[0].outcome).toBe("unsupported");
  // Every recognizer of these sessions was held to the device: none was started without it.
  expect((await fixture(page)).starts.every((start) => start.local === true)).toBe(true);
  expect((await heard()).sockets).toBe(0);
});

test("the longest duration and the silence rule hold on the device as they do with the server's engine", async ({ page }) => {
  test.slow();
  await browser(page, "local");
  await setting("models.voice.maxSeconds", 5);
  await page.goto(encryptedPage());
  const mic = microphone(page);
  await expect(mic).toHaveAttribute("aria-disabled", "false");
  const field = page.getByRole("textbox", { name: "Message" });
  await mic.click();
  await expect(status(page)).toHaveText("Listening on this device");
  await say(page, "This went on for too long.", true);
  await expect(status(page)).toContainText("reached its time limit", { timeout: 15_000 });
  await expect(field).toHaveValue("This went on for too long.");
  await expect(page.getByRole("listitem")).toHaveCount(0);
  await expect.poll(async () => (await audit())[0]?.operation.ending).toBe("limit");
  expect((await audit())[0].operation.seconds).toBeLessThanOrEqual(5);

  await setting("models.voice.maxSeconds", 120);
  await call("models.voice.set", { use: USE, silenceSeconds: 2 });
  await field.fill("");
  await mic.focus();
  await mic.click();
  await expect(status(page)).toHaveText("Listening on this device");
  await say(page, "Send this when I stop.", true);
  await expect(page.locator(".ow-voice-time")).toHaveText(/[1-9]/);
  await page.evaluate(() => (window as unknown as { fixtureSilence(): void }).fixtureSilence());
  await expect(page.getByRole("listitem")).toHaveText("Send this when I stop.", { timeout: 8_000 });
  await expect.poll(async () => (await audit())[0]?.operation.ending).toBe("sent");
  expect((await heard()).sockets).toBe(0);
});

test("a language whose pack is not on the device yet is the reason, and the person fetches it from the voice input's settings", async ({ page }) => {
  await browser(page, "local", "downloadable");
  await page.goto(encryptedPage());
  const mic = microphone(page);
  await expect(mic).toHaveAttribute("aria-disabled", "true");
  await expect(status(page)).toHaveText("Speech recognition for en-US is not on this device yet. Download it in the voice input settings.");
  // Nothing is fetched until the person says so.
  expect((await fixture(page)).installs).toBe(0);
  expect((await fixture(page)).asked.every((options) => options.processLocally && options.langs[0] === "en-US")).toBe(true);
  await page.getByLabel("Voice input settings").click();
  await page.getByRole("button", { name: "Download speech recognition for en-US" }).click();
  await expect(mic).toHaveAttribute("aria-disabled", "false");
  expect((await fixture(page)).installs).toBe(1);
  await expect(page.getByRole("button", { name: "Download speech recognition for en-US" })).toHaveCount(0);
  await page.getByLabel("Voice input settings").click();
  await mic.click();
  await expect(status(page)).toHaveText("Listening on this device");
  await page.getByRole("button", { name: "Cancel voice input" }).click();
});

test("the vendor's service is behind the organization's switch, is said to the person, and never hears an encrypted conversation (VOI-007)", async ({ page }) => {
  // A browser whose recognizer cannot be held to the device: what it hears may go to its maker.
  await browser(page, "vendor");
  await call("models.voice.set", { use: USE, engine: "vendor" });
  const sent = traffic(page);
  await page.goto(plainPage());
  const mic = microphone(page);
  await expect(mic).toHaveAttribute("aria-disabled", "false");
  // The switch is off: the person's preference for the vendor's service changes nothing, and the server's engine listens.
  await mic.click();
  await expect(status(page)).toHaveText("Listening");
  await page.getByRole("button", { name: "Cancel voice input" }).click();
  expect((await fixture(page)).starts).toEqual([]);

  await setting("models.voice.vendorService", true);
  await mic.focus();
  await mic.click();
  await expect(status(page)).toHaveText("Listening with this browser's speech service");
  await say(page, "Heard by the browser's maker.", true);
  await page.getByRole("button", { name: "Send transcript" }).click();
  await expect(page.getByRole("listitem")).toHaveText("Heard by the browser's maker.");
  expect((await fixture(page)).starts).toEqual([{ lang: "en-US", continuous: true, interim: true, local: undefined }]);
  await expect.poll(async () => (await audit())[0]?.operation.engine).toBe("vendor");
  expect((await audit())[0].operation.ending).toBe("sent");
  for (const request of sent.requests) expect(request.body).not.toMatch(/browser's maker/i);

  // An encrypted conversation: the vendor would hear it, so this browser has nothing that may listen.
  await page.goto(encryptedPage());
  await expect(microphone(page)).toHaveAttribute("aria-disabled", "true");
  await expect(status(page)).toContainText("this browser has no recognizer that works on the device");
  await microphone(page).click({ force: true });
  await expect(status(page)).toContainText("this browser has no recognizer that works on the device");
  expect((await fixture(page)).starts).toEqual([]);
});

test("a browser without a recognizer says why in an encrypted conversation and uses the server's engine elsewhere (VOI-054)", async ({ page }) => {
  await browser(page, "none");
  const sent = traffic(page);
  await page.goto(encryptedPage());
  await expect(microphone(page)).toHaveAttribute("aria-disabled", "true");
  await expect(status(page)).toContainText("this browser has no recognizer that works on the device");
  await page.goto(plainPage());
  await expect(microphone(page)).toHaveAttribute("aria-disabled", "false");
  await microphone(page).click();
  await expect(status(page)).toHaveText("Listening");
  await page.getByRole("button", { name: "Cancel voice input" }).click();
  // It asks as a browser always did: nothing about recognizers of its own.
  const start = sent.requests.find((request) => request.path === "/workspace-api/models/voice/sessions")!;
  expect(JSON.parse(start.body)).toEqual({ use: USE });
});

test("an administrator finds the two switches beside the other voice settings in Admin and turns one, and the next microphone follows", async ({ page }) => {
  // The page and the server every other test of the suite uses: Admin draws a module's settings from their definitions.
  const state = async (input: object) => {
    const response = await fetch(`${SERVER}/workspace-api/capabilities/models.voice.get`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ use: USE, ...input }) });
    return await response.json() as { state: string; refusal?: string; engine?: string; engines: string[] };
  };
  const row = (name: string) => page.locator(".ad-setting").filter({ has: page.getByRole("heading", { name, exact: true }) });
  const device = () => row("Voice input: recognition on the device");
  const vendor = () => row("Voice input: the browser's or phone's vendor service");
  await page.goto("/#/admin/models");
  await expect(page.getByRole("heading", { name: "Models", exact: true })).toBeVisible();
  await expect(row("Voice input: engines allowed")).toBeVisible();
  await expect(device().locator(".ad-value")).toHaveText("On");
  await expect(device().locator(".ad-source")).toContainText("A limit: here it can only be made stricter");
  await expect(device()).toContainText("No audio and no text leaves the device");
  await expect(vendor().locator(".ad-value")).toHaveText("Off");
  await expect(vendor()).toContainText("sends the audio to that company");
  expect((await state({ encrypted: true, recognizers: ["device"] })).engine).toBe("device");

  await device().getByRole("button", { name: "Change" }).click();
  await device().getByRole("checkbox").uncheck();
  await device().getByRole("button", { name: "Save" }).click();
  await expect(device().locator(".ad-value")).toHaveText("Off");
  await expect(device().locator(".ad-source")).toContainText("Set for this organization");
  const off = await state({ encrypted: true, recognizers: ["device"] });
  expect([off.state, off.refusal, off.engines.includes("device")]).toEqual(["unavailable", "device_only", false]);

  // Back to what the deployment gives, for whoever uses this server next.
  await device().getByRole("button", { name: "Use the inherited value" }).click();
  await expect(device().locator(".ad-value")).toHaveText("On");
  expect((await state({ encrypted: true, recognizers: ["device"] })).engine).toBe("device");
});
