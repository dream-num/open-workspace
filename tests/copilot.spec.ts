import { readFile } from "node:fs/promises";
import { deviceVoices, voiceFixture } from "./support/device-voices";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { fullscreenIcon } from "./support/fullscreen";
import { synthesizedMicrophone } from "./support/microphone";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";
import { SPEECH_KEY, startSpeechStub } from "./support/speech-stub.mjs";
import { turnOff, turnOnWithDefaults } from "./support/features";
import { SERVER, saved, startEmpty, tool, openDriveDocument } from "./support/workspace";

/*
 * Copilot in the page (C1): the button in every header opens the panel on the right, as Gemini's side panel does; the
 * conversation shows what Copilot sees of the open app, its calls as they happen, its questions and its answer; the
 * person's agent.md is changed there. The model is the stand-in of support/model-stub.mjs, told what to answer: no real
 * provider is called. The acceptance scenarios SAT-02, SAT-03 and SAT-04 are seen here as a person sees them.
 *
 * Voice input in the composer (V2) is at the end: VAT-01 and VAT-02 of docs/requirements-voice-input.md, with the
 * speech stand-in of support/speech-stub.mjs told what was said and a tone for a microphone.
 *
 * After it, V5: a transcript tidied before it is sent (VOI-013) and answers read aloud (VOI-022), the scenarios V5-04,
 * V5-09 and V5-10 of modules/copilot/PLAN.md. The fast model that tidies and the speech model that reads are the same
 * stand-in; the device's own voice is an object with the shape of the browser's speechSynthesis, which records what
 * it was given to say and says nothing.
 */

let stub: Awaited<ReturnType<typeof startModelStub>>;
let connection: string;
const script = (responses: object[]) =>
  fetch(`http://127.0.0.1:${stub.port}/stub/script`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: "gpt-4.1", responses }) });
async function capability(request: APIRequestContext, id: string, input: object = {}) {
  const response = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data: input });
  return { status: response.status(), body: await response.json() };
}
/** A capability's answer, which must not be a refusal: for the features' helpers (support/features.ts). */
const ok = (request: APIRequestContext) => async (id: string, input: object) => {
  const answer = await capability(request, id, input);
  expect(answer.status, `${id}: ${JSON.stringify(answer.body)}`).toBe(200);
  return answer.body;
};
/** The features these tests turn on, beyond Copilot itself: off again when they end. */
const VOICE_FEATURES = ["copilot.dictation", "models.tidying", "copilot.answersAloud"];
/** Leaves the profile and the policy as a deployment starts. */
async function cleanProfile(request: APIRequestContext) {
  await capability(request, "copilot.profile.update", { scope: "person", items: { name: null, language: null, style: null, instructions: null } });
  for (const key of ["copilot.profile.style", "copilot.policy", "copilot.profile.name"]) {
    const settings = (await capability(request, "admin.setting.list", { scope: "organization" })).body as { key: string; own?: { version: number; value?: unknown; lock?: string } }[];
    const own = settings.find((setting) => setting.key === key)?.own;
    if (own && (own.value !== undefined || own.lock)) await capability(request, "admin.setting.change", { key, lock: null, expectedVersion: own.version });
  }
}

/** Sets an organization's value of a setting, as Admin does, with the version it reads first. */
async function setForOrganization(request: APIRequestContext, key: string, value: unknown, lock?: string) {
  const settings = (await capability(request, "admin.setting.list", { scope: "organization" })).body as { key: string; own?: { version: number } }[];
  const changed = await capability(request, "admin.setting.change", { key, value, ...(lock ? { lock } : {}), expectedVersion: settings.find((setting) => setting.key === key)?.own?.version ?? 0 });
  expect(changed.status, JSON.stringify(changed.body)).toBe(200);
}
async function cleanConversations(request: APIRequestContext) {
  for (const session of (await capability(request, "copilot.session.list", { limit: 100 })).body as { id: string }[]) await capability(request, "copilot.session.remove", { id: session.id });
}

test.beforeAll(async ({ request }) => {
  stub = await startModelStub();
  const made = await capability(request, "models.connection.create", { preset: "openai-compatible", name: "Copilot stand-in", address: stub.url, key: STUB_KEY });
  expect(made.status).toBe(200);
  connection = made.body.id;
  await capability(request, "models.connection.test", { id: connection });
  expect((await capability(request, "models.default.set", { kind: "chat", model: { connection, model: "gpt-4.1" } })).status).toBe(200);
  // A default is only proposed (decision 0054): Copilot and the fixture's tool it calls are turned on with it.
  await turnOnWithDefaults(ok(request), ["copilot.assistant", "modelsfixture.summaries"]);
});
test.afterAll(async ({ request }) => {
  await turnOff(ok(request), ["copilot.assistant", "modelsfixture.summaries", ...VOICE_FEATURES]);
  await cleanProfile(request);
  await capability(request, "models.connection.remove", { id: connection });
  await stub.close();
});
test.beforeEach(async ({ request }) => {
  await startEmpty({ request });
  await cleanProfile(request);
  await cleanConversations(request);
  await fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" });
});

const panel = (page: Page) => page.getByRole("complementary", { name: /^Ask / });
const composer = (page: Page) => panel(page).getByRole("textbox", { name: /^Ask / });
async function openPanel(page: Page) {
  await page.locator('button[data-panel="copilot"]').click();
  await expect(panel(page)).toBeVisible();
  return panel(page);
}
test("Full Copilot keeps the draft and returns to the original side panel after changing tools", async ({ page }) => {
  await page.goto("/#/files");
  const side = await openPanel(page);
  const original = page.url();
  const draft = "Review the next milestone";
  await composer(page).fill(draft);
  const open = side.getByRole("button", { name: "Open full page" });
  const enterIcon = await fullscreenIcon(open);
  await open.click();
  const main = page.locator(".cp-main");
  await expect(main.getByRole("textbox", { name: /^Ask / })).toHaveValue(draft);
  await test.info().attach("copilot-desktop", { body: await page.screenshot(), contentType: "image/png" });
  await expect(side).toHaveCount(0);
  await expect(main.getByRole("button", { name: "Personal settings" })).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "Notebooks" })).toHaveCount(0);
  await page.getByRole("button", { name: "Personal settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Personal settings" });
  await settings.getByRole("tab", { name: "Instructions & style" }).click();
  await settings.getByRole("button", { name: "Close", exact: true }).click();
  await main.getByRole("tab", { name: "Chat", exact: true }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(main.getByRole("tab", { name: "Gems" })).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Enter");
  await expect(main.getByRole("tab", { name: "Research" })).toHaveAttribute("aria-selected", "true");
  const dock = main.getByRole("button", { name: "Return to side panel" });
  await expect(dock).toBeInViewport();
  expect(await fullscreenIcon(dock)).not.toBe(enterIcon);
  await dock.click();
  await expect(page).toHaveURL(original);
  await expect(composer(page)).toHaveValue(draft);
  await expect(side.locator(".cp-panel")).not.toHaveAttribute("data-expanded", "true");

  await side.getByRole("button", { name: "Open full page" }).click();
  await expect(dock).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(original);
  await expect(composer(page)).toHaveValue(draft);
});

test("On a phone the navigation opens settings and the return control stays visible", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#/copilot");
  const main = page.locator(".cp-main");
  await expect(main.getByRole("textbox", { name: /^Ask / })).toBeInViewport();
  expect(await main.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await test.info().attach("copilot-phone", { body: await page.screenshot(), contentType: "image/png" });
  const picker = main.getByRole("combobox", { name: "Copilot workspace tools" });
  await picker.selectOption("research");
  await expect(picker).toHaveValue("research");
  await picker.selectOption("chat");
  await main.getByRole("button", { name: "Copilot navigation" }).click();
  const menu = page.getByRole("dialog", { name: "Copilot navigation" });
  await menu.getByRole("button", { name: "Personal settings" }).click();
  const settings = page.getByRole("dialog", { name: "Personal settings" });
  await expect(settings).toBeVisible();
  await settings.getByRole("button", { name: "Close", exact: true }).click();
  const dock = main.getByRole("button", { name: "Return to side panel" });
  await expect(dock).toBeInViewport();
  await fullscreenIcon(dock);
  const target = await dock.boundingBox();
  expect(target?.width).toBe(target?.height);
  await dock.click();
  await expect(panel(page)).toBeVisible();
  await expect(main).toHaveCount(0);
});

async function budget(request: APIRequestContext, page: Page) {
  const book = await tool(request, "office_document_create", { kind: "sheet", name: "Budget", rows: [["Item", "Cost"], ["Rent", 1000], ["Food", 300]] });
  await page.goto(`/#/file/${book.id}`);
  await expect(page.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]')).toBeVisible();
  return book.id as string;
}
const step = (page: Page, capabilityId: string) => panel(page).locator(`.cp-step[data-capability="${capabilityId}"]`);

test("Sites home offers an editable AI starter and keeps an unfinished request", async ({ page }) => {
  await page.goto("/#/sites");
  const build = page.getByRole("button", { name: "Build with AI", exact: true });
  await expect(build).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(build).toBeInViewport();
  await build.click();
  await expect(composer(page)).toHaveValue(/Help me build a website/);
  await expect(composer(page)).toBeFocused();
  await composer(page).fill("A site for our design workshop");
  await panel(page).getByRole("button", { name: "Close", exact: true }).click();
  await build.click();
  await expect(composer(page)).toHaveValue("A site for our design workshop");
});

test("sending a selected Site heading revises only that element in the draft", async ({ page, request }) => {
  const html = "<main><h1>Schedule</h1><p>Schedule</p></main>";
  const { id: site, version } = await tool(request, "sites_project_create", { name: "Workshop", files: [{ path: "index.html", content: html }] });
  const path = "index.html", start = html.indexOf("<h1>");
  await script([
    { toolCalls: [{ name: "sites_part_read", arguments: { site, path, version, start } }] },
    { toolCalls: [{ name: "sites_part_replace", arguments: { site, path, baseVersion: version, start, html: "<h1>Agenda</h1>" } }] },
    { text: "Updated the heading." },
  ]);
  await page.goto(`/#/file/${site}`);
  await expect(panel(page)).toBeVisible();
  await composer(page).fill("Change the selected heading to Agenda.");
  await page.getByRole("button", { name: "Select an element" }).click();
  const frame = page.frameLocator("iframe.ss-frame");
  await frame.locator("h1[data-ow-site-part]").press("Enter");
  await expect(panel(page).getByText("Selected element · Schedule")).toBeVisible();
  await expect(panel(page).getByRole("button", { name: "Pin context", exact: true })).toHaveCount(0);
  await expect(composer(page)).toBeFocused();
  await expect(composer(page)).toHaveValue("Change the selected heading to Agenda.");
  await panel(page).getByRole("button", { name: "Send", exact: true }).click();
  await expect(frame.locator("h1")).toHaveText("Agenda");
  expect((await tool(request, "sites_file_read", { site, path })).content).toBe("<main><h1>Agenda</h1><p>Schedule</p></main>");
});

test("the phone Sites editor docks Copilot, selects a cell by its address and remembers closing the panel", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const book = await tool(request, "office_document_create", { kind: "sheet", name: "Quote input", rows: [["Quantity"], [7]] });
  const inventory = await tool(request, "office_range_list", { id: book.id });
  const reference = [book.id, inventory.sheets[0].id, "A2"].map(encodeURIComponent).join(":");
  const { id } = await tool(request, "sites_project_create", { name: "Quote", files: [
    { path: "index.html", content: `<main><h1>Quote</h1><input type="number" data-univer-cell-model="${reference}"></main>` },
    { path: "terms.html", content: "<h1>Terms</h1>" },
  ] });
  await page.goto(`/#/file/${id}`);
  const side = panel(page);
  const canvas = page.frameLocator("iframe.ss-frame");
  await expect(side).toBeVisible();
  const name = await page.getByRole("textbox", { name: "Site name" }).boundingBox();
  expect(name!.width).toBeGreaterThan(80);
  await page.getByRole("button", { name: "More", exact: true }).click();
  await expect(page.getByRole("button", { name: "Share with others", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(canvas.getByRole("heading", { name: "Quote" })).toBeInViewport();
  const frameBox = await page.locator("iframe.ss-frame").boundingBox();
  const panelBox = await side.boundingBox();
  expect(frameBox!.y + frameBox!.height).toBeLessThanOrEqual(panelBox!.y + 1);
  const pick = page.getByRole("button", { name: "Select an element" });
  await pick.click();
  await canvas.locator("input[data-ow-site-part]").click();
  await expect(side.getByText("Selected element · Cell A2")).toBeVisible();
  await expect(page.locator(".ss-selection")).toHaveText("Cell A2");
  await expect(page.locator(".ss-editor")).not.toContainText(book.id);
  await page.getByRole("combobox", { name: "Page", exact: true }).selectOption("terms.html");
  await expect(side).toBeVisible();
  await expect(side.getByText("Selected element · Cell A2")).toHaveCount(0);
  await side.getByRole("button", { name: "Close", exact: true }).click();
  await expect(pick).toHaveCount(0);
  await page.reload();
  const toggle = page.getByRole("button", { name: "Copilot", exact: true });
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.click();
  await expect(pick).toBeVisible();
});

test("desktop Docs uses the measured Gemini panel and a narrow window keeps the full-width panel", async ({ page, request }) => {
  const doc = await tool(request, "office_document_create", { kind: "doc", name: "Meeting notes", text: "Plan the agenda." });
  await page.setViewportSize({ width: 1868, height: 1041 });
  await page.goto(`/#/file/${doc.id}`);
  const side = await openPanel(page);
  await expect(side).toHaveCSS("width", "360px");
  await expect(side).toHaveCSS("border-radius", "16px");
  await expect(side).toHaveCSS("border-top-color", "rgb(224, 227, 231)");
  await expect(side).toHaveCSS("top", "60px");
  await expect(side).toHaveCSS("right", "8px");
  await expect(side).toHaveCSS("bottom", "8px");
  // The editor header spans the full viewport above the panel; only the toolbar and canvas narrow beside it.
  await expect(page.locator("#root")).toHaveCSS("margin-right", "0px");
  const headerBox = (await page.locator(".editor-header").boundingBox())!;
  expect(Math.round(headerBox.width)).toBe(1868);
  await expect(page.locator(".ow-toolbar-bar")).toHaveCSS("margin-right", "384px");
  await expect(page.locator(".univer-host")).toHaveCSS("margin-right", "368px");
  await expect(side.getByRole("button", { name: "New conversation" })).toHaveCSS("width", "32px");
  await expect(side.getByRole("button", { name: "Send", exact: true })).toHaveCSS("height", "32px");
  const form = side.locator(".cp-composer");
  await expect(form).toHaveCSS("width", "326px");
  await expect(form).toHaveCSS("height", "88px");
  await expect(side.locator(".cp-chip").first()).toHaveCSS("width", "326px");
  await expect(composer(page)).toBeEnabled();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(side).toHaveCSS("width", "390px");
  await expect(page.locator("#root")).toHaveCSS("margin-right", "0px");
  await expect(side.getByRole("button", { name: "Close", exact: true })).toHaveCSS("width", "34px");
  await side.getByRole("button", { name: "Close", exact: true }).click();
  await expect(side).toHaveCount(0);
});

test("desktop Sheets and Slides use the same measured panel as Docs", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await budget(request, page);
  const inSheet = await openPanel(page);
  await expect(inSheet).toHaveCSS("width", "360px");
  await expect(inSheet).toHaveCSS("border-radius", "16px");
  await expect(inSheet).toHaveCSS("right", "8px");
  await expect(page.locator("#root")).toHaveCSS("margin-right", "0px");
  const sheetHeader = (await page.locator(".editor-header").boundingBox())!;
  expect(Math.round(sheetHeader.width)).toBe(1440);
  await expect(page.locator(".univer-host")).toHaveCSS("margin-right", "368px");
  await expect(inSheet.locator(".cp-composer")).toHaveCSS("width", "326px");
  await expect(inSheet.locator(".cp-composer")).toHaveCSS("height", "88px");
  await inSheet.getByRole("button", { name: "Close", exact: true }).click();
  await expect(inSheet).toHaveCount(0);

  const deck = await tool(request, "office_document_create", { kind: "slide", name: "Quarterly review" });
  await page.goto(`/#/file/${deck.id}`);
  const inSlides = await openPanel(page);
  await expect(inSlides).toHaveCSS("width", "360px");
  await expect(inSlides).toHaveCSS("border-radius", "16px");
  await expect(page.locator("#root")).toHaveCSS("margin-right", "0px");
  expect(Math.round((await page.locator(".editor-header").boundingBox())!.width)).toBe(1440);
  await expect(inSlides.getByRole("button", { name: "Send", exact: true })).toHaveCSS("height", "32px");
  await expect(inSlides.locator(".cp-composer")).toHaveCSS("width", "326px");

  const smart = await tool(request, "office_document_create", { kind: "smartdoc", name: "Project brief", text: "# Brief" });
  await page.goto(`/#/file/${smart.id}`);
  await expect(inSlides).toHaveCSS("width", "360px");
  await expect(page.locator("#root")).toHaveCSS("margin-right", "0px");
  expect(Math.round((await page.locator(".editor-header").boundingBox())!.width)).toBe(1440);
  await expect(page.locator(".univer-host")).toHaveCSS("margin-right", "368px");
});

test("from an app without a context provider the panel says Copilot does not see the app, and still answers (SAT-04)", async ({ page }) => {
  await page.goto("/#/contacts");
  const entry = page.locator('button[data-panel="copilot"]');
  await expect(entry.locator("img")).toHaveCSS("width", "20px");
  await expect(entry).toHaveCSS("width", "40px");
  await entry.hover();
  await expect.poll(() => entry.evaluate(button => getComputedStyle(button, "::before").opacity)).toBe("1");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect.poll(() => entry.evaluate(button => getComputedStyle(button, "::before").transitionProperty)).toBe("none");
  const side = await openPanel(page);
  // The page narrows beside the panel, which stands on the right as Gemini's does.
  const box = (await side.boundingBox())!;
  expect(Math.round(box.x + box.width)).toBe(1440);
  expect(Math.round(box.width)).toBe(360);
  await expect(page.locator('button[data-panel="copilot"]')).toHaveAttribute("aria-pressed", "true");
  await expect(side.getByRole("status").filter({ hasText: "This app doesn't share what's on screen with Copilot" })).toBeVisible();
  await expect(side.getByRole("heading", { name: /^Hello/ })).toBeVisible();
  await script([{ text: "I can read and change your files, sheets and documents, as you could." }]);
  await side.getByRole("listitem").filter({ hasText: "What can you do for me?" }).click();
  await expect(side.locator(".cp-prompt")).toHaveText("What can you do for me?");
  await expect(side.locator(".cp-text")).toHaveText("I can read and change your files, sheets and documents, as you could.");
  await expect(side.locator(".cp-turn")).toHaveAttribute("data-state", "done");
  await side.getByRole("button", { name: "Close" }).click();
  await expect(panel(page)).toHaveCount(0);
});

for (const [action, label] of [["explainSelection", "Explain the selected cells"], ["summarizeSheet", "Summarize this sheet"]] as const) {
  test(`the Sheets shortcut ${action} reads only the chosen cells or tab and cannot edit`, async ({ page, request }) => {
    const selected = "Selected sales";
    const neighbor = "Unselected city";
    const otherTab = "Private forecasts";
    const file = await tool(request, "office_document_create", { kind: "sheet", name: "Quarterly sales", rows: [[selected, neighbor]] });
    await tool(request, "office_sheet_write", { id: file.id, sheet: otherTab, cell: "A1", rows: [["Other worksheet value"]] });
    const sheets = (await tool(request, "office_sheet_read", { id: file.id })).sheets;
    const sheet = sheets[0].name;
    expect(sheets.map((item: { name: string }) => item.name)).toContain(otherTab);
    await page.goto(`/#/file/${file.id}`);
    const grid = page.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]');
    await expect(grid).toBeVisible();
    await grid.click({ position: { x: 76, y: 35 } });
    const resolved = page.waitForResponse(response => response.url().endsWith("/capabilities/copilot.context.resolve") && response.ok());
    const side = await openPanel(page);
    const { selection } = await (await resolved).json();
    expect(selection.sheet).toBe(sheet);
    expect(selection.range).toMatch(/^A1(:A1)?$/);
    const read = { id: file.id, sheet, ...(action === "explainSelection" && { range: selection.range }) };
    const answer = "The selected sales figure is explained.";
    await script([
      { toolCalls: [{ name: "office_sheet_read", arguments: { ...read, sheet: "Another" } }] },
      { toolCalls: [{ name: "office_sheet_read", arguments: { ...read, includeSheets: true } }] },
      { toolCalls: [{ name: "office_sheet_read", arguments: { ...read, range: "A1:Z20" } }] },
      { toolCalls: [{ name: "office_sheet_write", arguments: { id: file.id, cell: "A1", rows: [["Changed"]] } }] },
      { toolCalls: [{ name: "office_sheet_read", arguments: read }] },
      { text: answer },
    ]);
    await side.getByRole("listitem").filter({ hasText: label }).click();
    await expect(side.locator(".cp-text")).toHaveText(answer);
    const exchanges: { tools: string[]; messages: { role: string; content: string }[] }[] =
      (await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json()).filter((entry: { messages?: unknown[] }) => entry.messages);
    expect(exchanges[0].tools).toEqual(["office_sheet_read"]);
    const replies = exchanges.at(-1)!.messages.filter(message => message.role === "tool");
    expect(replies.filter(reply => reply.content.includes("only its selected worksheet"))).toHaveLength(3);
    const model = JSON.stringify(exchanges);
    expect(model).toContain(selected);
    expect(model).not.toContain(otherTab);
    expect(model).not.toContain("Other worksheet value");
    if (action === "explainSelection") expect(model).not.toContain(neighbor);
    else expect(model).toContain(neighbor);
    expect((await ok(request)("office.sheet.read", { id: file.id, sheet, range: "A1", includeSheets: false }))).toMatchObject({ sheets: [], values: [[selected]] });
    const missing = await capability(request, "office.sheet.read", { id: file.id, sheet: "Removed worksheet", includeSheets: false });
    expect(missing.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(missing.body)).not.toContain(otherTab);
  });
}

test("a Sheets shortcut cannot follow a worksheet name to another tab", async ({ page, request }) => {
  const id = await budget(request, page);
  const grid = page.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]');
  await grid.click({ position: { x: 76, y: 35 } });
  const captured = page.waitForResponse(response => response.url().endsWith("/capabilities/copilot.context.resolve") && response.ok());
  const side = await openPanel(page);
  const { selection } = await (await captured).json();
  expect(selection.sheetId).toBeTruthy();
  const replacement = "Never send the replacement tab";
  await script([
    { toolCalls: [{ name: "office_sheet_read", arguments: { id, sheet: selection.sheet, range: selection.range } }] },
    { text: "An answer without the original worksheet." },
  ]);
  // The native surface has already been captured. Rename its worksheet and create a different one with that name.
  await page.route("**/capabilities/copilot.run.start", async route => {
    await ok(request)("office.sheet.reshape", { id, change: "rename_sheet", sheet: selection.sheet, name: "Original worksheet" });
    await ok(request)("office.sheet.write", { id, sheet: selection.sheet, cell: "A1", rows: [[replacement]] });
    await route.continue();
  }, { times: 1 });
  await side.getByRole("listitem").filter({ hasText: "Explain the selected cells" }).click();
  await expect(side.locator(".cp-turn")).toHaveAttribute("data-state", "failed");
  await expect(side.getByRole("alert")).toContainText("The selected content could not be read");
  await expect(side.locator(".cp-text")).toHaveCount(0);
  const exchanges = await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json();
  expect(JSON.stringify(exchanges)).toContain("selected worksheet changed");
  expect(JSON.stringify(exchanges)).not.toContain(replacement);
  expect((await tool(request, "office_sheet_read", { id, sheet: selection.sheet, range: "A1" })).values).toEqual([[replacement]]);
});

test("a workbook requested from Drive opens in Sheets and an export adds a separate copy (COP-09)", async ({ page, request }) => {
  await page.goto("/#/files");
  const side = await openPanel(page);
  const name = "Pilot stock";
  await script([
    { toolCalls: [{ name: "office_document_create", arguments: { kind: "sheet", name, rows: [["0012", 6, 350, "=B1*C1"]] } }] },
    { text: "The workbook is in Drive." },
  ]);
  await composer(page).fill("Make an Excel workbook named Pilot stock.");
  await composer(page).press("Enter");
  await expect(step(page, "office.document.create")).toContainText("Done");
  const native = page.getByRole("gridcell", { name, exact: true });
  await expect(native).toHaveAttribute("data-kind", "sheet");
  const [book] = (await ok(request)("drive.file.search", { query: name })).files;
  await expect(side.locator(".cp-text a")).toHaveAttribute("href", "#/file/" + book.id);
  await script([
    { toolCalls: [{ name: "office_document_export", arguments: { id: book.id, format: "xlsx" } }] },
    { text: "The export is ready." },
  ]);
  await composer(page).fill("Export an XLSX copy.");
  await composer(page).press("Enter");
  await expect(step(page, "office.document.export")).toContainText("Done", { timeout: 20000 });
  await expect(side.locator(".cp-turn").last()).toHaveAttribute("data-state", "done");
  await expect(page.getByRole("gridcell", { name: name + ".xlsx", exact: true })).toHaveAttribute("data-kind", "upload");
  const copy = (await ok(request)("drive.file.search", { query: name + ".xlsx" })).files[0];
  await expect(side.locator(".cp-turn").last().locator(".cp-text a")).toHaveAttribute("href", "#/file/" + copy.id);
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    side.locator(".cp-turn").last().getByRole("button", { name: "Download", exact: true }).click(),
  ]);
  expect(download.suggestedFilename()).toBe(name + ".xlsx");
  const original = await request.get("/workspace-api/files/" + copy.id + "/content");
  expect(original.ok()).toBe(true);
  expect(await readFile(await download.path())).toEqual(await original.body());
  const editor = await openDriveDocument(native);
  await expect(editor.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]')).toBeVisible();
  expect((await tool(request, "office_sheet_read", { id: book.id })).values).toEqual([["0012", 6, 350, 2100]]);
});

test("in a sheet Copilot sees the file and the selection, and its reads and writes are shown as they happen (COP-03, COP-09)", async ({ page, request }) => {
  const id = await budget(request, page);
  const side = await openPanel(page);
  await expect(side.getByRole("status").filter({ hasText: /^Sees Budget/ })).toBeVisible();
  await script([
    { toolCalls: [{ name: "office_sheet_read", arguments: { id, range: "A1:B3" } }] },
    { toolCalls: [{ name: "office_sheet_write", arguments: { id, cell: "A4", rows: [["Total", "=SUM(B2:B3)"]] } }] },
    { text: "I added a **total** row: 1300." },
  ]);
  await composer(page).fill("Add a total row below the costs.");
  await composer(page).press("Enter");
  await expect(step(page, "office.sheet.read")).toContainText("Done");
  await expect(step(page, "office.sheet.write")).toContainText("Done");
  await expect(side.locator(".cp-text strong")).toHaveText("total");
  await expect(side.locator(".cp-turn")).toHaveAttribute("data-state", "done");
  expect((await tool(request, "office_sheet_read", { id, range: "A4:B4" })).values).toEqual([["Total", 1300]]);
});

async function officeModelContext() {
  const requests: { tools: string[]; messages: { role: string; content: string }[] }[] =
    await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json();
  const first = requests.find(entry => entry.messages?.some(message => message.role === "user"))!;
  const contextMessage = first.messages.find(message => /<context-[0-9a-f]+>/.test(message.content ?? ""))!.content;
  const context = /<context-([0-9a-f]+)>([\s\S]*?)<\/context-\1>/.exec(contextMessage)![2];
  return { requests, first, context: JSON.parse(context) };
}

for (const kind of ["doc", "smartdoc", "slide"] as const) {
  test(`the assistant reads the open ${kind} on demand before answering (COP-03, COP-09)`, async ({ page, request }) => {
    const name = "Launch plan";
    const original = "The pilot opens on October 17 in Turin.";
    const result = "Turin pilot starts October 17.";
    const file = await tool(request, "office_document_create", { kind, name, ...(kind === "slide" ? {} : { text: original }) });
    if (kind === "slide") await tool(request, "office_slide_add", { id: file.id, slides: [{ title: name, body: original }] });
    await page.goto(`/#/file/${file.id}`);
    const side = await openPanel(page);
    await expect(side.getByRole("status").filter({ hasText: name })).toHaveAttribute("data-sight", "content");
    const read = kind === "slide" ? "office_slide_read" : "office_doc_read";
    await script([
      { toolCalls: [{ name: read, arguments: { id: file.id } }] },
      ...(kind === "doc" ? [{ toolCalls: [{ name: "office_doc_write", arguments: { id: file.id, text: result } }] }] : []),
      { text: result },
    ]);
    await composer(page).fill(kind === "doc" ? "Read the plan and append a one-sentence summary." : "Summarize the open file.");
    await composer(page).press("Enter");
    await expect(side.locator(".cp-turn")).toHaveAttribute("data-state", "done");
    await expect(side.locator(".cp-text")).toHaveText(result);
    const { requests, first, context } = await officeModelContext();
    const reads = [{ tool: read, input: { id: file.id } }, ...(kind === "slide" && context.selection?.slide
      ? [{ tool: read, input: { id: file.id, slideId: context.selection.slide } },
          { tool: read, input: { id: file.id, slideId: context.selection.slide, titleRevision: expect.any(Number) } }] : [])];
    expect(context).toMatchObject({ provider: `office.${kind}`, readOnDemand: reads });
    if (kind !== "slide") {
      expect(context.view?.inlineSummary).toBeUndefined();
      expect(JSON.stringify(first.messages)).not.toContain("summaryRevision");
    }
    expect(JSON.stringify(first.messages)).not.toContain(original);
    expect(requests.some(entry => entry.messages?.some(message => message.role === "tool" && message.content.includes(original)))).toBe(true);
    if (kind === "doc") expect(await ok(request)("office.doc.read", { id: file.id })).toContain(original + "\n" + result);
  });
}

test("Docs answers from an additional Smart Docs source chosen in Drive (COP-03, COP-09)", async ({ page, request }) => {
  const agenda = await tool(request, "office_document_create", { kind: "doc", name: "Workshop agenda", text: "Session time: 10 AM" });
  await tool(request, "office_document_create", { kind: "smartdoc", name: "Warehouse note", text: "Dispatch code: 8619" });
  await tool(request, "office_document_create", { kind: "doc", name: "Personal note", text: "Private code: 7052" });
  await page.goto(`/#/file/${agenda.id}`);
  const side = await openPanel(page);
  await side.getByText("Sources", { exact: true }).click();
  await side.getByRole("searchbox", { name: "Find documents in Drive" }).fill("Warehouse");
  await side.getByRole("checkbox", { name: "Warehouse note" }).check();
  await expect(side.getByText("Sources (1)", { exact: true })).toBeVisible();
  const answer = "The 10 AM session uses dispatch code 8619.";
  await script([{ text: answer }]);
  await composer(page).fill("Which dispatch code goes with the workshop?");
  await composer(page).press("Enter");
  await expect(side.locator(".cp-turn")).toHaveAttribute("data-state", "done");
  await expect(side.locator(".cp-text")).toHaveText(answer);
  await expect(side.locator('.cp-step[data-capability="office.doc.read"]')).toHaveCount(2);
  const exchanges = await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json();
  const messages = JSON.stringify(exchanges.filter((entry: { messages?: unknown[] }) => entry.messages));
  expect(messages).toContain("Session time: 10 AM");
  expect(messages).toContain("Dispatch code: 8619");
  expect(messages).not.toContain("Private code: 7052");
});

async function selectOpeningPassage(page: Page, request: APIRequestContext, selected: string, privateLine: string) {
  const original = selected + "\n" + privateLine;
  const { id } = await tool(request, "office_document_create", { kind: "doc", name: "Pilot plan", text: original });
  await page.goto(`/#/file/${id}`);
  await saved(page);
  await page.locator(".univer-host canvas:visible").last().click({ position: { x: 550, y: 100 } });
  for (let i = 0; i < original.length; i++) await page.keyboard.press("ArrowLeft");
  for (let i = 0; i < selected.length; i++) await page.keyboard.press("Shift+ArrowRight");
  const unit = await request.post(`${SERVER}/workspace-api/files/${id}/unit`, { data: {} });
  expect(unit.status()).toBe(200);
  const range = { start: 0, end: selected.length, revision: (await unit.json()).revision };
  return { id, range, original };
}

test("the assistant summarizes the selected Docs passage without reading its neighbours (COP-03, COP-09)", async ({ page, request }) => {
  const selected = "The pilot opens Friday.";
  const privateLine = "Internal budget is 9317.";
  const { id, range, original } = await selectOpeningPassage(page, request, selected, privateLine);
  const side = await openPanel(page);
  await script([{ toolCalls: [{ name: "office_doc_read", arguments: { id, range } }] }, { text: "Friday launch." }]);
  await composer(page).fill("Summarize my selected passage.");
  await composer(page).press("Enter");
  await expect(side.locator(".cp-turn")).toHaveAttribute("data-state", "done");
  await expect(side.locator(".cp-text")).toHaveText("Friday launch.");
  const requests: { messages: { role: string; content: string }[] }[] =
    await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json();
  const messages = requests.find(entry => entry.messages?.some(message => message.role === "user"))!.messages;
  const contextMessage = messages.find(message => /<context-[0-9a-f]+>/.test(message.content ?? ""))!.content;
  const context = /<context-([0-9a-f]+)>([\s\S]*?)<\/context-\1>/.exec(contextMessage)![2];
  expect(JSON.parse(context)).toMatchObject({ provider: "office.doc", readOnDemand: [{ tool: "office_doc_read", input: { id, range } }] });
  expect(JSON.stringify(messages)).not.toContain(selected);
  expect(requests.some(entry => entry.messages?.some(message => message.role === "tool" && message.content.includes(selected)))).toBe(true);
  expect(JSON.stringify(requests)).not.toContain(privateLine);
  expect(await ok(request)("office.doc.read", { id })).toBe(original);
});

test("a Docs author drafts new prose in the panel and chooses to insert it into a blank document (COP-03, COP-09)", async ({ page, request }) => {
  const { id } = await tool(request, "office_document_create", { kind: "doc", name: "Invitation" });
  await page.goto(`/#/file/${id}`);
  await saved(page);
  const side = await openPanel(page);
  const draft = "Join us Friday for the studio opening.";
  await script([{ text: draft }]);
  await composer(page).fill("Draft a one-sentence invitation for our Friday studio opening.");
  await composer(page).press("Enter");
  await expect(side.locator(".cp-text")).toHaveText(draft);
  expect(await ok(request)("office.doc.read", { id })).toContain("is empty");
  await script([{ toolCalls: [{ name: "office_doc_write", arguments: { id, text: draft } }] }, { text: "Inserted." }]);
  await composer(page).fill("Insert the invitation I just reviewed.");
  await composer(page).press("Enter");
  await expect(step(page, "office.doc.write")).toContainText("Done");
  await expect(side.locator(".cp-text").last()).toHaveText("Inserted.");
  await page.reload();
  await saved(page);
  expect(await ok(request)("office.doc.read", { id })).toBe(draft);
});

test("a Docs author reviews a suggested rewrite and asks to apply only that passage (COP-03, COP-09)", async ({ page, request }) => {
  const selected = "We would like to invite all staff.";
  const revised = "All staff are invited.";
  const privateLine = "Private venue budget is 9393.";
  const { id, range, original } = await selectOpeningPassage(page, request, selected, privateLine);
  const side = await openPanel(page);
  await script([{ toolCalls: [{ name: "office_doc_read", arguments: { id, range } }] }, { text: revised }]);
  await composer(page).fill("Suggest a shorter version of the selected passage.");
  await composer(page).press("Enter");
  await expect(side.locator(".cp-text")).toHaveText(revised);
  expect(await ok(request)("office.doc.read", { id })).toBe(original);
  await script([{ toolCalls: [{ name: "office_doc_write", arguments: { id, range, text: revised, mode: "selection" } }] }, { text: "Applied." }]);
  await composer(page).fill("Apply this wording to the selected passage.");
  await composer(page).press("Enter");
  await expect(step(page, "office.doc.write")).toContainText("Done");
  await expect(side.locator(".cp-text").last()).toHaveText("Applied.");
  expect(await ok(request)("office.doc.read", { id })).toBe(revised + "\n" + privateLine);
  const requests = await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).text();
  expect(requests).not.toContain(privateLine);
});

test("a document shortcut that initially receives a guess reads the selected passage before showing any answer", async ({ page, request }) => {
  const selected = "Lena delivers the cedar samples on Friday.";
  const { original, id } = await selectOpeningPassage(page, request, selected, "Unselected confidential figure 4718.");
  const side = await openPanel(page);
  await script([{ text: "Guess from the file name." }, { text: "The cedar samples arrive Friday." }]);
  await side.getByRole("listitem").filter({ hasText: "Summarize the selected passage" }).click();
  await expect(side.locator(".cp-text")).toHaveText("The cedar samples arrive Friday.");
  await expect(step(page, "office.doc.read")).toContainText("Done");
  const requests = await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json() as { messages?: { role: string; content: string }[] }[];
  expect(requests.some(request => request.messages?.some(message => message.role === "tool" && message.content.includes(selected)))).toBe(true);
  expect(JSON.stringify(requests)).not.toContain("4718");
  expect(await ok(request)("office.doc.read", { id })).toBe(original);
});

test("the Docs rewrite shortcut refuses broader model requests and applies the reviewed words only on a click", async ({ page, request }) => {
  const selected = "The team will meet on Friday.";
  const revised = "We meet Friday.";
  const privateLine = "Personal budget: 47823.";
  const { id, range, original } = await selectOpeningPassage(page, request, selected, privateLine);
  const side = await openPanel(page);
  const shortcut = side.getByRole("listitem").filter({ hasText: "Suggest a clearer version" });
  await expect(shortcut).toBeVisible();
  await script([
    { toolCalls: [{ name: "office_doc_read", arguments: { id } }] },
    { toolCalls: [{ name: "office_doc_read", arguments: { id, range: { ...range, start: 1 } } }] },
    { toolCalls: [{ name: "office_doc_write", arguments: { id, mode: "replace", text: "Discard the rest" } }] },
    { toolCalls: [{ name: "office_doc_read", arguments: { id, range } }] },
    { text: revised },
  ]);
  await shortcut.click();
  await expect(side.locator(".cp-text")).toHaveText(revised);
  expect(await ok(request)("office.doc.read", { id })).toBe(original);
  const turns: { tools: string[]; messages: { role: string; content: string }[] }[] =
    (await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json()).filter((entry: { messages?: unknown[] }) => entry.messages);
  expect(turns[0].tools).toEqual(["office_doc_read"]);
  expect(turns[0].messages.some(message => message.content?.includes(selected))).toBe(false);
  const replies = turns.at(-1)!.messages.filter(message => message.role === "tool");
  expect(replies.filter(reply => reply.content.includes("Only the selected document passage"))).toHaveLength(2);
  expect(replies.some(reply => reply.content.includes(selected))).toBe(true);
  expect(JSON.stringify(turns)).not.toContain(privateLine);
  const write = page.waitForRequest(req => req.url().endsWith("/workspace-api/capabilities/office.doc.write") && req.method() === "POST");
  await expect(side.locator(".cp-review .cp-passage")).toHaveText(revised);
  await test.info().attach("document-revision", { body: await side.screenshot(), contentType: "image/png" });
  await side.getByRole("button", { name: "Replace selected passage" }).click();
  expect((await write).postDataJSON()).toEqual({ id, range, mode: "selection", text: revised });
  await expect(side.getByRole("status").filter({ hasText: "Selected passage replaced." })).toBeVisible();
  expect(await ok(request)("office.doc.read", { id })).toBe(revised + "\n" + privateLine);
});

test("an older Docs suggestion cannot replace the newer document and the selection shortcut needs a saved passage", async ({ page, request }) => {
  const { id, range } = await selectOpeningPassage(page, request, "Original opening.", "Private note.");
  const side = await openPanel(page);
  await script([
    { toolCalls: [{ name: "office_doc_read", arguments: { id, range } }] },
    { text: "Proposed opening." },
  ]);
  await side.getByRole("listitem").filter({ hasText: "Suggest a clearer version" }).click();
  await expect(side.locator(".cp-text")).toHaveText("Proposed opening.");
  await ok(request)("office.doc.write", { id, text: "Another editor's sentence.", mode: "replace" });
  await side.getByRole("button", { name: "Replace selected passage" }).click();
  await expect(side.getByRole("status").filter({ hasText: /selection changed|passage could not be changed/i })).toBeVisible();
  expect(await ok(request)("office.doc.read", { id })).toBe("Another editor's sentence.");
  const invalid = { prompt: "Summarize", docAction: "summarizePassage" };
  expect((await capability(request, "copilot.run.start", invalid)).status).toBe(403);
  const answer = await request.post(`${SERVER}/workspace-api/mcp?toolsets=all`, {
    headers: { accept: "application/json, text/event-stream" },
    data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "copilot_run_start", arguments: invalid } },
  });
  expect((await answer.json()).result.isError).toBe(true);
});

test("the Slides shortcut summarizes the active native slide without reading or editing its neighbors", async ({ page, request }) => {
  const { id } = await tool(request, "office_document_create", { kind: "slide", name: "Project milestones" });
  const added = await tool(request, "office_slide_add", { id, slides: [
    { layout: "title", title: "Approved launch", notes: "Release on Friday afternoon." },
    { layout: "title", title: "Budget review", notes: "Confidential reserve figure." },
  ] });
  await page.goto(`/#/file/${id}`);
  await saved(page);
  const resolved = page.waitForResponse(response => response.url().endsWith("/capabilities/copilot.context.resolve") && response.ok());
  const side = await openPanel(page);
  const { selection } = await (await resolved).json();
  const selected = added.slides.find((slide: { id: string }) => slide.id === selection.slide);
  const neighbor = added.slides.find((slide: { id: string }) => slide.id !== selection.slide);
  expect(selected).toBeDefined();
  const read = { id, slideId: selected.id };
  await script([
    { toolCalls: [{ name: "office_slide_read", arguments: { id } }] },
    { toolCalls: [{ name: "office_slide_read", arguments: { id, slideId: neighbor.id } }] },
    { toolCalls: [{ name: "office_slide_change", arguments: { id, slide: selected.id, change: "set_title", text: "Unrequested edit" } }] },
    { toolCalls: [{ name: "office_slide_read", arguments: read }] },
    { text: "The selected milestone is summarized." },
  ]);
  await side.getByRole("listitem").filter({ hasText: "Summarize this slide" }).click();
  await expect(side.locator(".cp-text")).toHaveText("The selected milestone is summarized.");
  const { requests, first } = await officeModelContext();
  expect(first.tools).toEqual(["office_slide_read"]);
  const replies = requests.at(-1)!.messages.filter((message: { role: string }) => message.role === "tool");
  expect(replies.filter((message: { content: string }) => message.content.includes("only the selected slide"))).toHaveLength(2);
  const wire = JSON.stringify(requests);
  expect(wire).toContain(selected.notes);
  expect(wire).not.toContain(neighbor.notes);
  expect(wire).not.toContain(neighbor.elements[0].text);
  expect((await tool(request, "office_slide_read", { id })).slides).toEqual(added.slides);
  await tool(request, "office_slide_change", { id, change: "move", slide: selected.id, to: selected.number === 1 ? 2 : 1 });
  expect((await ok(request)("office.slide.read", read)).slides).toEqual([expect.objectContaining({ id: selected.id, notes: selected.notes })]);
  await tool(request, "office_slide_change", { id, change: "delete", slide: selected.id });
  expect((await capability(request, "office.slide.read", read)).status).toBeGreaterThanOrEqual(400);
});

test("a request to rewrite this slide keeps the other slide intact (COP-03, COP-09)", async ({ page, request }) => {
  const presentation = await tool(request, "office_document_create", { kind: "slide", name: "Project update" });
  const id = presentation.id;
  const original = "We anticipate opening the pilot for participants next week.";
  const revised = "The pilot opens next week.";
  await tool(request, "office_slide_add", { id, slides: [{ layout: "title", title: original }] });
  await page.goto(`/#/file/${id}`);
  await saved(page);
  await page.getByRole("menubar").getByRole("menuitem", { name: "Slide", exact: true }).click();
  await page.getByRole("menuitem", { name: "Duplicate slide", exact: true }).click();
  const read = () => tool(request, "office_slide_read", { id });
  await expect.poll(async () => (await read()).slides.length).toBe(2);
  const active = (await read()).slides[1].id;
  const side = await openPanel(page);
  await script([
    { toolCalls: [{ name: "office_slide_read", arguments: { id } }] },
    { toolCalls: [{ name: "office_slide_change", arguments: { id, change: "set_title", slide: active, text: revised } }] },
    { text: revised },
  ]);
  await composer(page).fill("Make the title on this slide shorter. Leave the other slide as it is.");
  await composer(page).press("Enter");
  await expect(step(page, "office.slide.change")).toContainText("Done");
  await expect(side.locator(".cp-text")).toHaveText(revised);
  const { first, context } = await officeModelContext();
  expect(context.selection).toEqual({ slide: active });
  expect(JSON.stringify(first.messages)).not.toContain(original);
  const result = (await read()).slides;
  expect(result[0].elements).toEqual(expect.arrayContaining([expect.objectContaining({ text: original })]));
  expect(result[1].elements).toEqual(expect.arrayContaining([expect.objectContaining({ text: revised })]));
});

test("a call that leaves the workspace waits for Allow; moving to another app keeps the task on its sheet; Stop ends a run (SAT-02)", async ({ page, request }) => {
  const sheet = await budget(request, page);
  const side = await openPanel(page);
  await script([
    { toolCalls: [{ name: "modelsfixture_text_summarize", arguments: { text: "Rent 1000, food 300." } }] },
    { text: "Rent and food." },
    { text: "The budget is mostly rent." },
  ]);
  await composer(page).fill("Summarize this budget with the summary service.");
  await composer(page).press("Enter");
  const ask = side.getByRole("alertdialog", { name: "Copilot wants to go ahead with this" });
  await expect(ask).toContainText("modelsfixture.text.summarize");
  await expect(ask).toContainText("This sends information outside the workspace.");
  await expect(step(page, "modelsfixture.text.summarize")).toContainText("Waiting for you");

  // Reopening a running conversation must restore the question even if its event stream was already open.
  await side.getByRole("button", { name: "New conversation" }).click();
  await expect(ask).toHaveCount(0);
  await side.getByRole("button", { name: "Conversations" }).click();
  await side.getByRole("button", { name: /^Summarize this budget/ }).click();
  await expect(ask).toContainText("modelsfixture.text.summarize");

  // The person moves to Sites meanwhile: the panel stays, sees the new app, and the task still works on the sheet.
  await page.evaluate(() => { location.hash = "#/sites"; });
  await expect(page.getByRole("button", { name: "Blank site", exact: true })).toBeVisible();
  await expect(panel(page).getByRole("status").filter({ hasText: "This app doesn't share what's on screen with Copilot" })).toBeVisible();
  await expect(panel(page).locator(".cp-target")).toHaveText("Still working on Budget");
  await panel(page).getByRole("button", { name: "Allow", exact: true }).click();
  await expect(step(page, "modelsfixture.text.summarize")).toContainText("Done");
  await expect(panel(page).locator(".cp-turn").last()).toHaveAttribute("data-state", "done");
  await expect(panel(page).locator(".cp-target")).toHaveCount(0);
  const id = await panel(page).locator(".cp-turn").last().getAttribute("data-run");
  const finished = await capability(request, "copilot.run.read", { id });
  expect(finished.status).toBe(200);
  expect(finished.body.run.target.resource.id).toBe(sheet);

  await script([{ text: "Once upon a time there was a budget that kept growing and growing and growing.", delayMs: 300 }]);
  await composer(page).fill("Tell me a long story.");
  await composer(page).press("Enter");
  await expect(panel(page).locator(".cp-turn").last().locator(".cp-text")).toContainText("Once");
  await panel(page).getByRole("button", { name: "Stop" }).click();
  await expect(panel(page).locator(".cp-turn").last()).toHaveAttribute("data-state", "cancelled");
  await expect(panel(page).locator(".cp-turn").last()).toContainText("Stopped.");
});

test("a person changes their agent.md: their items take effect with their source, a locked one stays the organization's, and the policy stays (SAT-03)", async ({ page, request }) => {
  await setForOrganization(request, "copilot.profile.style", "formal", "The house style is formal.");
  await setForOrganization(request, "copilot.policy", "Never share anyone's salary.");
  await page.goto("/");
  const side = await openPanel(page);
  await side.getByRole("button", { name: "Personal settings" }).click();
  const settingsDialog = page.getByRole("dialog", { name: "Personal settings" });
  await settingsDialog.getByRole("tab", { name: "Instructions & style" }).click();
  await expect(settingsDialog.getByRole("region", { name: "Your organization's policy" })).toContainText("Never share anyone's salary.");
  await expect(settingsDialog.getByLabel("Style")).toBeDisabled();
  await expect(settingsDialog.locator('[data-item="style"]')).toContainText("Locked by your organization: The house style is formal.");
  await settingsDialog.getByLabel("Name").fill("Mochi");
  await settingsDialog.getByLabel("Instructions").fill("Answer in short lists.");
  await settingsDialog.getByRole("button", { name: "Save" }).click();
  await expect(settingsDialog.getByRole("status").filter({ hasText: "Saved." })).toBeVisible();
  await expect(settingsDialog.locator('[data-item="name"]')).toContainText("Yours");

  await settingsDialog.getByRole("button", { name: "Close" }).click();
  await expect(settingsDialog).toHaveCount(0);
  await script([{ text: "- Hello" }]);
  await composer(page).fill("Hi");
  await composer(page).press("Enter");
  await expect(side.locator(".cp-turn")).toHaveAttribute("data-state", "done");
  const [asked] = await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json() as { messages: { content: string }[] }[];
  const system = asked.messages[0].content;
  expect(system.startsWith("You are Mochi,")).toBe(true);
  expect(system.indexOf("<policy>")).toBeLessThan(system.indexOf("<preferences>\nAnswer in short lists."));
  expect(system).toContain("Write formally and precisely.");
});

test("a page that goes away does not stop a run: the conversation is found again, still answering (COP-12)", async ({ page }) => {
  await page.goto("/");
  await openPanel(page);
  await script([{ text: "A careful answer that arrives slowly, piece by piece, while the page reloads.", delayMs: 250 }]);
  await composer(page).fill("Answer slowly.");
  await composer(page).press("Enter");
  await expect(panel(page).locator(".cp-text")).toContainText("A careful");
  await page.reload();
  const side = await openPanel(page);
  await side.getByRole("button", { name: "Conversations" }).click();
  await side.getByRole("button", { name: /^Answer slowly\./ }).click();
  await expect(side.locator(".cp-turn")).toHaveAttribute("data-state", "done", { timeout: 15_000 });
  await expect(side.locator(".cp-text")).toHaveText("A careful answer that arrives slowly, piece by piece, while the page reloads.");
  await side.getByRole("button", { name: "New conversation" }).click();
  await expect(side.locator(".cp-turn")).toHaveCount(0);
  await side.getByRole("button", { name: "Conversations" }).click();
  await side.getByRole("button", { name: 'Delete "Answer slowly."' }).click();
  await expect(side.getByText("No conversations yet.")).toBeVisible();
});

test.describe("voice input in the composer (V2)", () => {
  const VOICE = "copilot.voice";
  let speech: Awaited<ReturnType<typeof startSpeechStub>>;
  let ears: string;
  const hears = (text: string) => fetch(`http://127.0.0.1:${speech.port}/stub/say`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
  const modelAsked = async () => await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json() as { messages: { role: string; content: string }[] }[];
  const mic = (page: Page) => panel(page).getByRole("button", { name: "Start voice input" });
  const status = (page: Page) => panel(page).locator(".ow-voice-status");
  /** Taps the microphone and speaks until the first words are shown. */
  async function speak(page: Page, text: string) {
    await hears(text);
    await mic(page).click();
    await expect(status(page)).toHaveText("Listening");
    await expect(panel(page).locator(".ow-voice-words")).not.toBeEmpty({ timeout: 15_000 });
  }

  test.beforeEach(async ({ page, request, baseURL }) => {
    await synthesizedMicrophone(page, baseURL!);
    await capability(request, "models.voice.set", { use: VOICE, ending: null, silenceSeconds: null, language: null });
  });
  test.afterEach(async ({ request }) => {
    if (ears) await capability(request, "models.connection.remove", { id: ears });
    ears = "";
    await speech?.close();
  });
  /** A speech model for the organization, as an administrator chooses one in Admin › Apps › AI models. */
  async function speechModel(request: APIRequestContext) {
    speech = await startSpeechStub();
    const made = await capability(request, "models.connection.create", { preset: "openai", name: "Speech stand-in", address: speech.url, key: SPEECH_KEY });
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    ears = made.body.id;
    expect((await capability(request, "models.connection.test", { id: ears })).body.ok).toBe(true);
    expect((await capability(request, "models.default.set", { kind: "transcription", model: { connection: ears, model: "gpt-realtime-whisper" } })).status).toBe(200);
    await turnOnWithDefaults(ok(request), ["copilot.dictation"]);
  }

  test("the microphone stands in the composer and says why it cannot listen; with a speech model, a spoken prompt is sent with the open sheet and shown as spoken (VAT-01)", async ({ page, request }) => {
    const sheet = await budget(request, page);
    const side = await openPanel(page);
    // Voice input not turned on yet: the microphone is there, disabled, with the reason as its tooltip, and the card keeps its size.
    await turnOff(ok(request), ["copilot.dictation"]);
    await expect(mic(page)).toHaveAttribute("aria-disabled", "true");
    await expect(mic(page)).toHaveAttribute("title", /Voice input in Copilot is turned off for your organization/);
    await expect(side.locator(".cp-composer")).toHaveCSS("height", "88px");
    await speechModel(request);
    await mic(page).focus();
    await expect(mic(page)).toHaveAttribute("aria-disabled", "false");
    await expect(mic(page)).toHaveAttribute("title", /^Start voice input \((Ctrl|⌘)\+Shift\+S\)$/);
    // In the 2-tier composer bar the microphone sits beside Send under the field.
    await expect(mic(page)).toHaveCSS("width", "32px");
    await expect(side.locator(".cp-composer")).toHaveCSS("width", "326px");
    await expect(side.locator(".cp-composer")).toHaveCSS("height", "88px");
    const [micBox, sendBox, fieldBox] = await Promise.all([mic(page).boundingBox(), side.getByRole("button", { name: "Send", exact: true }).boundingBox(), composer(page).boundingBox()]);
    expect(micBox!.y).toBeGreaterThanOrEqual(fieldBox!.y + fieldBox!.height);
    expect(Math.round(micBox!.y)).toBe(Math.round(sendBox!.y));
    expect(micBox!.x).toBeLessThan(sendBox!.x);

    await script([{ text: "The costs add up to **1300**." }]);
    await speak(page, "What do the costs add up to?");
    // While it listens, the voice input's Send is the one Send; the composer's own gives way.
    await expect(mic(page)).toHaveCount(0);
    await expect(side.getByRole("button", { name: "Stop voice input" })).toHaveAttribute("aria-pressed", "true");
    await expect(side.getByRole("button", { name: "Send", exact: true })).toBeHidden();
    await expect(side.locator(".cp-turn")).toHaveCount(0);
    await side.getByRole("button", { name: "Send transcript" }).click();

    const prompt = side.locator(".cp-prompt");
    await expect(prompt).toHaveText("What do the costs add up to?");
    await expect(prompt).toHaveAttribute("data-input", "voice");
    await expect(prompt.getByRole("img", { name: "Spoken" })).toBeVisible();
    await expect(side.locator(".cp-text strong")).toHaveText("1300");
    await expect(side.locator(".cp-turn")).toHaveAttribute("data-state", "done");
    await expect(side.getByRole("textbox", { name: /^Ask / })).toHaveValue("");
    // The run is the person's spoken prompt with what was open, as a typed one has it.
    const id = await side.locator(".cp-turn").getAttribute("data-run");
    const { run } = (await capability(request, "copilot.run.read", { id })).body;
    expect([run.input, run.prompt, run.target.resource.id, run.context.sight]).toEqual(["voice", "What do the costs add up to?", sheet, "content"]);
    const [asked] = await modelAsked();
    expect(asked.messages[0].content).toMatch(/<context-[0-9a-f]+>[\s\S]*"name": "Budget"/);
    expect(asked.messages.at(-1)).toEqual({ role: "user", content: "What do the costs add up to?" });

    // A typed turn carries no mark, and the conversation found again in the history still shows which was spoken.
    await script([{ text: "You're welcome." }]);
    await composer(page).fill("Thanks.");
    await composer(page).press("Enter");
    await expect(side.locator(".cp-turn").last()).toHaveAttribute("data-state", "done");
    await expect(side.locator(".cp-prompt").last()).toHaveAttribute("data-input", "text");
    await side.getByRole("button", { name: "New conversation" }).click();
    await side.getByRole("button", { name: "Conversations" }).click();
    await side.getByRole("button", { name: /^What do the costs add up to\?/ }).click();
    await expect(side.locator(".cp-prompt")).toHaveText(["What do the costs add up to?", "Thanks."]);
    await expect(side.getByRole("img", { name: "Spoken" })).toHaveCount(1);
    await expect(side.locator(".cp-prompt").first().getByRole("img", { name: "Spoken" })).toBeVisible();
  });

  test("voice shortcuts cancel and send while a skill chip owns focus (VAT-01)", async ({ page, request }) => {
    await speechModel(request);
    const name = `Voice recap ${Date.now()}`;
    const skill = await ok(request)("copilot.skill.create", { markdown: `---\nname: ${name}\ndescription: Summarize progress.\n---\n\nList the highlights.` });
    await ok(request)("copilot.skill.turnon", { id: skill.id });
    try {
      await page.goto("/");
      const side = await openPanel(page);
      const field = composer(page);
      await expect(mic(page)).toHaveAttribute("aria-disabled", "false");
      await field.fill("@Voice recap");
      await side.getByRole("option", { name: new RegExp(name) }).click();
      await expect(field.locator(".cp-skill-token")).toHaveText(name);
      await hears("Discard this.");
      await field.press("Control+Shift+s");
      await expect(status(page)).toHaveText("Listening");
      await field.press("Escape");
      await expect(status(page)).toHaveText("Voice input cancelled");
      await expect(side.locator(".cp-turn")).toHaveCount(0);
      await script([{ text: "The release is ready." }]);
      await hears("Summarize the release.");
      await field.press("Control+Shift+s");
      await expect(side.locator(".ow-voice-words")).not.toBeEmpty({ timeout: 15_000 });
      await field.press("Enter");
      const sent = side.locator(".cp-prompt");
      await expect(sent).toHaveAttribute("data-input", "voice");
      await expect(sent.locator(".cp-skill-token")).toHaveText(name);
      await expect(sent).toHaveText(`${name} Summarize the release.`);
    } finally {
      await ok(request)("copilot.skill.turnoff", { id: skill.id });
    }
  });

  test("Stop leaves what was said in the composer; speaking again adds at the cursor, it is edited, and nothing is sent until Send (VAT-02)", async ({ page, request }) => {
    await speechModel(request);
    await page.goto("/");
    const side = await openPanel(page);
    // The 2-tier composer bar: the microphone stands beside Send.
    await expect(mic(page)).toHaveAttribute("aria-disabled", "false");
    await expect(mic(page)).toHaveCSS("width", "32px");
    const [micBox, sendBox] = await Promise.all([mic(page).boundingBox(), side.getByRole("button", { name: "Send", exact: true }).boundingBox()]);
    expect(Math.round(micBox!.y)).toBe(Math.round(sendBox!.y));
    expect(micBox!.x).toBeLessThan(sendBox!.x);

    await speak(page, "Plan the team offsite");
    await side.getByRole("button", { name: "Stop and review transcript" }).click();
    await expect(composer(page)).toHaveValue("Plan the team offsite");
    await expect(composer(page)).toBeFocused();
    await expect(status(page)).toHaveText("Transcript ready to review");
    await expect(side.locator(".cp-turn")).toHaveCount(0);

    // Speaking again, with the cursor after "Plan": the first text stays and the second goes in there.
    await composer(page).evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(4, 4));
    await speak(page, "very carefully");
    await side.getByRole("button", { name: "Stop and review transcript" }).click();
    await expect(composer(page)).toHaveValue("Plan very carefully the team offsite");
    // The cursor is after what was said, so typing goes on from there.
    await expect(composer(page)).toBeFocused();
    expect(await composer(page).evaluate((input: HTMLTextAreaElement) => input.selectionStart)).toBe("Plan very carefully".length);
    await composer(page).pressSequentially(" and kindly");
    await expect(composer(page)).toHaveValue("Plan very carefully and kindly the team offsite");
    // To the end of the text, wherever its lines break.
    await composer(page).evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(input.value.length, input.value.length));
    await composer(page).pressSequentially(" in May.");
    await expect(side.locator(".cp-turn")).toHaveCount(0);
    expect(await modelAsked()).toEqual([]);
    expect((await capability(request, "copilot.session.list", {})).body).toEqual([]);

    await script([{ text: "Here is a plan." }]);
    await side.getByRole("button", { name: "Send", exact: true }).click();
    const prompt = side.locator(".cp-prompt");
    await expect(prompt).toHaveText("Plan very carefully and kindly the team offsite in May.");
    // What was said, reviewed and edited is still the person's spoken prompt.
    await expect(prompt.getByRole("img", { name: "Spoken" })).toBeVisible();
    await expect(side.locator(".cp-turn")).toHaveAttribute("data-state", "done");
    await expect(composer(page)).toHaveValue("");
    expect((await modelAsked()).length).toBe(1);

    // Cancel puts nothing in the composer and sends nothing.
    await composer(page).fill("Keep this");
    await speak(page, "Forget what I said");
    await page.keyboard.press("Escape");
    await expect(status(page)).toHaveText("Voice input cancelled");
    await expect(composer(page)).toHaveValue("Keep this");
    await expect(side.locator(".cp-turn")).toHaveCount(1);
  });

  test("speaking while Copilot works neither stops the run nor starts another: Send says it to the run, as typing does (VOI-021)", async ({ page, request }) => {
    await speechModel(request);
    await page.goto("/");
    const side = await openPanel(page);
    await script([
      { toolCalls: [{ name: "modelsfixture_text_summarize", arguments: { text: "Rent 1000, food 300." } }] },
      { text: "Rent and food." },
      { text: "- Rent 1000\n- Food 300" },
    ]);
    await composer(page).fill("Summarize the budget with the summary service.");
    await composer(page).press("Enter");
    const turn = side.locator(".cp-turn");
    await expect(side.getByRole("alertdialog", { name: "Copilot wants to go ahead with this" })).toBeVisible();
    await expect(turn).toHaveAttribute("data-state", "waiting");
    const during = side.getByRole("textbox", { name: "Add something while Copilot works" });
    await expect(during).toBeVisible();

    await speak(page, "Use bullet points please.");
    await expect(turn).toHaveAttribute("data-state", "waiting");
    await side.getByRole("button", { name: "Send transcript" }).click();
    await expect(status(page)).toHaveText("Sent");
    await expect(during).toHaveValue("");
    await expect(turn).toHaveCount(1);
    await expect(turn).toHaveAttribute("data-state", "waiting");
    const id = await turn.getAttribute("data-run");
    await expect.poll(async () => ((await capability(request, "copilot.run.read", { id, after: 0 })).body.events as { type: string; text?: string; input?: string }[])
      .filter((event) => event.type === "steered").map((event) => [event.text, event.input])).toEqual([["Use bullet points please.", "voice"]]);

    await side.getByRole("button", { name: "Allow", exact: true }).click();
    await expect(turn).toHaveAttribute("data-state", "done");
    await expect(side.locator(".cp-text li")).toHaveText(["Rent 1000", "Food 300"]);
    expect((await modelAsked()).at(-1)!.messages.at(-1)).toEqual({ role: "user", content: "Use bullet points please." });
  });
});

test.describe("tidied transcripts and answers read aloud (V5)", () => {
  const VOICE = "copilot.voice";
  let speech: Awaited<ReturnType<typeof startSpeechStub>>;
  let ears = "";
  const hears = (text: string) => fetch(`http://127.0.0.1:${speech.port}/stub/say`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
  /** What a model of the stand-in answers next: the fast model that tidies, the speech model that reads. */
  const scriptFor = (model: string, responses: object[]) =>
    fetch(`http://127.0.0.1:${stub.port}/stub/script`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model, responses }) });
  type Asked = { path: string; model?: string; input?: string; voice?: string; messages: { role: string; content: string }[] };
  const stubAsked = async () => await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json() as Asked[];
  const mic = (page: Page) => panel(page).getByRole("button", { name: "Start voice input" });
  const proposal = (page: Page) => panel(page).getByRole("group", { name: "Tidied transcript" });
  /** Taps the microphone, speaks until the first words are shown, and ends with Send. */
  async function speakAndSend(page: Page, text: string) {
    await hears(text);
    await mic(page).click();
    await expect(panel(page).locator(".ow-voice-words")).not.toBeEmpty({ timeout: 15_000 });
    await panel(page).getByRole("button", { name: "Send transcript" }).click();
  }
  /** A speech model for the microphone, as an administrator chooses one in Admin › Apps › AI models. */
  async function speechModel(request: APIRequestContext) {
    speech = await startSpeechStub();
    const made = await capability(request, "models.connection.create", { preset: "openai", name: "Speech stand-in", address: speech.url, key: SPEECH_KEY });
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    ears = made.body.id;
    expect((await capability(request, "models.connection.test", { id: ears })).body.ok).toBe(true);
    expect((await capability(request, "models.default.set", { kind: "transcription", model: { connection: ears, model: "gpt-realtime-whisper" } })).status).toBe(200);
    await turnOnWithDefaults(ok(request), ["copilot.dictation"]);
  }

  const readButton = (page: Page, turn = 0) => panel(page).locator(".cp-turn").nth(turn).getByRole("button", { name: "Read aloud", exact: true });
  const stopButton = (page: Page, turn = 0) => panel(page).locator(".cp-turn").nth(turn).getByRole("button", { name: "Stop reading", exact: true });
  const readStatus = (page: Page, turn = 0) => panel(page).locator(".cp-turn").nth(turn).locator(".cp-read-status");
  /** Asks Copilot by typing, and waits for its answer. */
  async function ask(page: Page, prompt: string, turn = 0) {
    await composer(page).fill(prompt);
    await composer(page).press("Enter");
    await expect(panel(page).locator(".cp-turn").nth(turn)).toHaveAttribute("data-state", "done");
  }

  test.beforeEach(async ({ page, request, baseURL }) => {
    await synthesizedMicrophone(page, baseURL!);
    await capability(request, "models.voice.set", { use: VOICE, ending: null, silenceSeconds: null, language: null });
    await capability(request, "copilot.speech.set", { readAloud: null });
    await setForOrganization(request, "models.voice.tidy", []);
    for (const kind of ["fast", "speech"]) expect((await capability(request, "models.default.set", { kind, model: null })).status).toBe(200);
    await turnOff(ok(request), VOICE_FEATURES);
  });
  test.afterEach(async ({ request }) => {
    await capability(request, "copilot.speech.set", { readAloud: null });
    await setForOrganization(request, "models.voice.tidy", []);
    for (const kind of ["fast", "speech"]) await capability(request, "models.default.set", { kind, model: null });
    await turnOff(ok(request), VOICE_FEATURES);
    if (ears) await capability(request, "models.connection.remove", { id: ears });
    ears = "";
    await speech?.close();
  });

  test("V5-04: with tidying on, what was said waits in the composer tidied, with the words as said beside it; Undo brings them back, nothing is sent until Send, and the model saw the words said alone (VOI-013)", async ({ page, request }) => {
    await speechModel(request);
    expect((await capability(request, "models.default.set", { kind: "fast", model: { connection, model: "gpt-4.1-mini" } })).status).toBe(200);
    await turnOnWithDefaults(ok(request), ["models.tidying"]);
    await setForOrganization(request, "models.voice.tidy", [VOICE]);
    await page.goto("/");
    const side = await openPanel(page);
    await mic(page).focus();
    await expect(mic(page)).toHaveAttribute("aria-disabled", "false");

    // Something typed first, which the model must not see; then the person speaks and ends with Send.
    const spoken = "um so what do the the costs add up to";
    await composer(page).fill("About the budget:");
    await composer(page).evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(input.value.length, input.value.length));
    await scriptFor("gpt-4.1-mini", [{ text: "So, what do the costs add up to?" }]);
    await speakAndSend(page, spoken);
    // The tidied words stand in the composer as a proposal, the words as said are shown, and nothing was sent.
    await expect(proposal(page)).toContainText("Tidied before sending. You said:");
    await expect(proposal(page).locator("q")).toHaveText(spoken);
    await expect(composer(page)).toHaveValue("About the budget: So, what do the costs add up to?");
    await expect(side.locator(".cp-turn")).toHaveCount(0);
    expect((await capability(request, "copilot.session.list", {})).body).toEqual([]);
    // The fast model was asked once, with its instructions and the words said: not what was typed, not what is open.
    const tidy = (await stubAsked()).filter((asked) => asked.model === "gpt-4.1-mini");
    expect(tidy.map((asked) => asked.messages.map((message) => message.role))).toEqual([["system", "user"]]);
    expect(tidy[0].messages[1].content).toBe(spoken);
    expect(JSON.stringify(tidy)).not.toContain("About the budget");

    // Undo: the words as said are back, the proposal is gone, and still nothing was sent.
    await proposal(page).getByRole("button", { name: "Use what I said" }).click();
    await expect(composer(page)).toHaveValue(`About the budget: ${spoken}`);
    await expect(proposal(page)).toHaveCount(0);
    await expect(side.locator(".cp-turn")).toHaveCount(0);

    // Said again and sent as proposed: the prompt is the tidied one, marked as spoken, and the words as said are let go.
    await composer(page).fill("");
    await scriptFor("gpt-4.1-mini", [{ text: "What do the costs add up to?" }]);
    await script([{ text: "They add up to **1300**." }]);
    await speakAndSend(page, spoken);
    await expect(composer(page)).toHaveValue("What do the costs add up to?");
    await expect(proposal(page).locator("q")).toHaveText(spoken);
    await composer(page).press("Enter");
    const prompt = side.locator(".cp-prompt");
    await expect(prompt).toHaveText("What do the costs add up to?");
    await expect(prompt).toHaveAttribute("data-input", "voice");
    await expect(proposal(page)).toHaveCount(0);
    await expect(side.locator(".cp-turn")).toHaveAttribute("data-state", "done");
    const { run } = (await capability(request, "copilot.run.read", { id: await side.locator(".cp-turn").getAttribute("data-run") })).body;
    expect([run.input, run.prompt]).toEqual(["voice", "What do the costs add up to?"]);
  });

  test("V5-04: an answer of the model with words that were not said is not taken, and with tidying off no model is asked: the words go at once, as they were said (VOI-013, VOI-002)", async ({ page, request }) => {
    await speechModel(request);
    expect((await capability(request, "models.default.set", { kind: "fast", model: { connection, model: "gpt-4.1-mini" } })).status).toBe(200);
    await turnOnWithDefaults(ok(request), ["models.tidying"]);
    await setForOrganization(request, "models.voice.tidy", [VOICE]);
    await page.goto("/");
    const side = await openPanel(page);
    await mic(page).focus();
    await expect(mic(page)).toHaveAttribute("aria-disabled", "false");
    // The stand-in answers a prompt it was told nothing about with words of its own, as a model that took the
    // transcript for a request would. Speak and send then does what it does without tidying.
    await script([{ text: "They add up to **1300**." }]);
    await speakAndSend(page, "what do the costs add up to");
    await expect(side.locator(".cp-prompt")).toHaveText("what do the costs add up to");
    await expect(side.locator(".cp-prompt")).toHaveAttribute("data-input", "voice");
    await expect(proposal(page)).toHaveCount(0);
    await expect(side.locator(".cp-turn")).toHaveAttribute("data-state", "done");
    expect((await stubAsked()).filter((asked) => asked.model === "gpt-4.1-mini")).toHaveLength(1);

    // An administrator turns tidying off again: the next thing said reaches no tidying model.
    await setForOrganization(request, "models.voice.tidy", []);
    await mic(page).focus();
    await script([{ text: "You're welcome." }]);
    await speakAndSend(page, "um thanks");
    await expect(side.locator(".cp-prompt").nth(1)).toHaveText("um thanks");
    await expect(side.locator(".cp-turn").nth(1)).toHaveAttribute("data-state", "done");
    expect((await stubAsked()).filter((asked) => asked.model === "gpt-4.1-mini")).toHaveLength(1);
  });

  test("V5-09: without a speech model the device's own voice reads an answer when its person asks: the answer's text alone, by a voice that stays on the device, with nothing sent to the server; it stops on the stop control, on typing, on a new prompt and on leaving (VOI-022, VOI-007)", async ({ page }) => {
    // The browser's usual voice is its maker's service; one voice reads on the device.
    await deviceVoices(page, [{ name: "Maker cloud voice", lang: "en-US", localService: false, default: true }, { name: "On-device voice", lang: "en-US", localService: true }]);
    await page.goto("/");
    const side = await openPanel(page);
    // An answer after a call, with marks and a code block: only its words are for a voice.
    await script([{ toolCalls: [{ name: "drive_file_list", arguments: {} }] }, { text: "You have **no** files.\n\n```\n[]\n```" }]);
    await ask(page, "Which files do I have?");
    await expect(side.locator(".cp-step")).toHaveCount(1);
    // Off unless asked for: the answer arrived and nothing was read.
    await expect(readButton(page)).toHaveAttribute("aria-pressed", "false");
    await expect(readButton(page)).toHaveAttribute("aria-disabled", "false");
    expect(await voiceFixture(page)).toEqual({ said: [], speaking: false });

    const sent: { path: string; body: string }[] = [];
    page.on("request", (request) => { const url = new URL(request.url()); if (url.pathname.startsWith("/workspace-api/")) sent.push({ path: url.pathname, body: request.postData() ?? "" }); });
    await readButton(page).click();
    await expect(stopButton(page)).toHaveAttribute("aria-pressed", "true");
    await expect(readStatus(page)).toHaveText("Reading aloud with this device's voice");
    expect(await voiceFixture(page)).toEqual({ said: [{ text: "You have no files.", voice: "On-device voice", local: true, lang: "en-US" }], speaking: true });
    // The page asked what may read, and sent the server neither the answer nor a request to speak it.
    expect(sent.map((request) => request.path)).toContain("/workspace-api/capabilities/models.speech.get");
    expect(sent.filter((request) => request.path.endsWith("/copilot.run.speak") || request.body.includes("no files"))).toEqual([]);

    // The stop control.
    await stopButton(page).click();
    await expect(readButton(page)).toHaveAttribute("aria-pressed", "false");
    await expect(readStatus(page)).toHaveText("");
    expect((await voiceFixture(page)).speaking).toBe(false);
    // Typing into the composer.
    await readButton(page).click();
    await expect(readStatus(page)).toHaveText("Reading aloud with this device's voice");
    await composer(page).pressSequentially("T");
    await expect(readButton(page)).toBeVisible();
    expect((await voiceFixture(page)).speaking).toBe(false);
    // A new prompt: the first answer stops being read, and the new one is not read, since nobody asked.
    await readButton(page).click();
    await expect(readStatus(page)).toHaveText("Reading aloud with this device's voice");
    await script([{ text: "You're welcome." }]);
    await composer(page).fill("Thanks.");
    await side.getByRole("button", { name: "Send", exact: true }).click();
    await expect(side.locator(".cp-turn").nth(1)).toHaveAttribute("data-state", "done");
    await expect(readButton(page, 0)).toBeVisible();
    await expect(readButton(page, 1)).toHaveAttribute("aria-pressed", "false");
    expect(await voiceFixture(page)).toMatchObject({ speaking: false, said: [{ text: "You have no files." }, { text: "You have no files." }, { text: "You have no files." }] });
    // Leaving the conversation: a new one, and the panel closed.
    await readButton(page, 1).click();
    // The stop control shows while the reading is set up; what is said is known once the voice speaks.
    await expect(readStatus(page, 1)).toHaveText("Reading aloud with this device's voice");
    expect((await voiceFixture(page)).said.at(-1)).toMatchObject({ text: "You're welcome.", local: true });
    await side.getByRole("button", { name: "New conversation" }).click();
    await expect(side.locator(".cp-turn")).toHaveCount(0);
    expect((await voiceFixture(page)).speaking).toBe(false);
    await side.getByRole("button", { name: "Conversations" }).click();
    await side.getByRole("button", { name: /^Which files do I have\?/ }).click();
    await readButton(page, 0).click();
    await expect(stopButton(page, 0)).toBeVisible();
    await side.getByRole("button", { name: "Close", exact: true }).click();
    await expect(side).toHaveCount(0);
    expect((await voiceFixture(page)).speaking).toBe(false);
  });

  test("V5-09: a device whose only voice is its maker's service reads nothing, and neither does any device once the organization turned engines on the device off: the button says why (VOI-007)", async ({ page, request }) => {
    await deviceVoices(page, [{ name: "Maker cloud voice", lang: "en-US", localService: false, default: true }]);
    await page.goto("/");
    const side = await openPanel(page);
    await script([{ text: "The costs add up to **1300**." }]);
    await ask(page, "What do the costs add up to?");
    await expect(readButton(page)).toHaveAttribute("aria-disabled", "true");
    await expect(readButton(page)).toHaveAttribute("title", /Copilot answers read aloud is turned off for your organization.*This device has no voice of its own that reads on the device/);
    await readButton(page).click({ force: true });
    await expect(readButton(page)).toHaveAttribute("aria-pressed", "false");
    expect(await voiceFixture(page)).toEqual({ said: [], speaking: false });
    await setForOrganization(request, "models.voice.onDevice", false);
    try {
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(readButton(page)).toHaveAttribute("title", /does not allow the device's own voice/);
      await expect(side.locator(".cp-turn")).toHaveCount(1);
    } finally {
      await setForOrganization(request, "models.voice.onDevice", true);
    }
  });

  test("V5-10: with a speech model the answer is read by it, its text alone; a person who chose to have answers read hears each new one as it arrives, until they turn that off (VOI-022, VOI-040)", async ({ page, request }) => {
    // A device with a voice of its own: the organization's speech model still reads first.
    await deviceVoices(page, [{ name: "On-device voice", lang: "en-US", localService: true }]);
    expect((await capability(request, "models.default.set", { kind: "speech", model: { connection, model: "tts-1" } })).status).toBe(200);
    await turnOnWithDefaults(ok(request), ["copilot.answersAloud"]);
    await page.goto("/");
    const side = await openPanel(page);
    await script([{ toolCalls: [{ name: "drive_file_list", arguments: {} }] }, { text: "You have **no** files." }]);
    await ask(page, "Which files do I have?");
    // Nothing is read until the person asks.
    expect((await stubAsked()).filter((asked) => asked.path === "/v1/audio/speech")).toEqual([]);
    await scriptFor("tts-1", [{ seconds: 20 }]);
    await readButton(page).click();
    await expect(stopButton(page)).toHaveAttribute("aria-pressed", "true");
    await expect(readStatus(page)).toHaveText("Reading aloud");
    // The speech model was sent the answer's words and the organization's voice; the device's voice said nothing.
    expect((await stubAsked()).filter((asked) => asked.path === "/v1/audio/speech").map((asked) => [asked.model, asked.input, asked.voice])).toEqual([["tts-1", "You have no files.", "alloy"]]);
    expect((await voiceFixture(page)).said).toEqual([]);
    await stopButton(page).click();
    await expect(readButton(page)).toHaveAttribute("aria-pressed", "false");

    // The person's choice, in Personal settings › Voice & speech: each new answer is read as it arrives.
    await side.getByRole("button", { name: "Personal settings" }).click();
    const settingsDialog = page.getByRole("dialog", { name: "Personal settings" });
    await settingsDialog.getByRole("tab", { name: "Voice & speech" }).click();
    const always = settingsDialog.getByRole("checkbox", { name: "Read answers aloud" });
    await expect(always).not.toBeChecked();
    await always.click();
    await expect(always).toBeChecked();
    await expect.poll(async () => (await capability(request, "copilot.speech.get")).body.readAloud).toBe(true);
    await settingsDialog.getByRole("button", { name: "Close" }).click();
    await expect(settingsDialog).toHaveCount(0);
    await script([{ text: "You're welcome." }]);
    await scriptFor("tts-1", [{ seconds: 20 }]);
    await ask(page, "Thanks.", 1);
    await expect(stopButton(page, 1)).toHaveAttribute("aria-pressed", "true");
    await expect(readStatus(page, 1)).toHaveText("Reading aloud");
    expect((await stubAsked()).filter((asked) => asked.path === "/v1/audio/speech").map((asked) => asked.input)).toEqual(["You have no files.", "You're welcome."]);

    // Turned off again: the reading ends, and the next answer is not read.
    await side.getByRole("button", { name: "Personal settings" }).click();
    await settingsDialog.getByRole("tab", { name: "Voice & speech" }).click();
    await expect(always).toBeChecked();
    await always.click();
    await expect(always).not.toBeChecked();
    await settingsDialog.getByRole("button", { name: "Close" }).click();
    await expect(settingsDialog).toHaveCount(0);
    await expect(readButton(page, 1)).toHaveAttribute("aria-pressed", "false");
    await script([{ text: "Goodbye." }]);
    await ask(page, "Bye.", 2);
    await expect(readButton(page, 2)).toHaveAttribute("aria-pressed", "false");
    expect((await stubAsked()).filter((asked) => asked.path === "/v1/audio/speech")).toHaveLength(2);
  });
});

test("Copilot shows the time it read a request in, asks which day ambiguous words mean, and a choice asks again with that date (G8, GAT-28)", async ({ page, request }) => {
  // On a Saturday, weeks from Monday make "next Sunday" two days; on any other day, weeks from Sunday make "next Saturday" so.
  const saturday = new Date().getUTCDay() === 6;
  const [formatLocale, words] = saturday ? ["de-DE", "next Sunday"] : ["en-US", "next Saturday"];
  const before = (await capability(request, "localization.preferences.get")).body as { preferences: Record<string, { version: number }> };
  const version = (field: string) => before.preferences[field]?.version ?? 0;
  expect((await capability(request, "localization.preferences.update", { changes: {
    formatLocale: { value: formatLocale, expectedVersion: version("formatLocale") }, timeZone: { value: "UTC", expectedVersion: version("timeZone") },
  } })).status).toBe(200);
  try {
    await page.goto("/");
    const side = await openPanel(page);
    await script([
      // The model guesses a day: its call carries a date, and is refused until the person says which.
      { toolCalls: [{ name: "modelsfixture_text_summarize", arguments: { text: "The review on 2026-12-05." } }] },
      { text: "Which day do you mean?" },
    ]);
    await composer(page).fill(`Summarize the plan for the review ${words}.`);
    await composer(page).press("Enter");
    await expect(side.locator(".cp-turn").first()).toHaveAttribute("data-state", "done");
    const time = side.getByRole("group", { name: "Times in this request" });
    await expect(time).toContainText("Read in UTC, with weeks starting on");
    await expect(time).toContainText(`Which do you mean by “${words}”?`);
    // The call that would have changed something was refused until the person says which day.
    await expect(step(page, "modelsfixture.text.summarize")).toHaveClass(/cp-step-refused/);
    const choices = time.getByRole("button", { name: /^I mean / });
    await expect(choices).toHaveCount(2);
    await test.info().attach("time-clarification", { body: await side.screenshot(), contentType: "image/png" });
    const run = (await capability(request, "copilot.session.list")).body[0] as { id: string };
    const turns = (await capability(request, "copilot.session.read", { id: run.id })).body.turns as { time: { mentions: { candidates: { value: { date: string } }[] }[] } }[];
    const later = turns[0].time.mentions[0].candidates[1].value.date;
    await script([{ text: `The review is on ${later}.` }]);
    await choices.nth(1).click();
    await expect(side.locator(".cp-prompt").nth(1)).toHaveText(later);
    await expect(side.locator(".cp-turn").nth(1)).toHaveAttribute("data-state", "done");
    await expect(side.locator(".cp-turn").nth(1).locator(".cp-time li")).toHaveAttribute("data-state", "resolved");
  } finally {
    const now = (await capability(request, "localization.preferences.get")).body as { preferences: Record<string, { version: number }> };
    await capability(request, "localization.preferences.reset", { expectedVersions: { formatLocale: now.preferences.formatLocale.version, timeZone: now.preferences.timeZone.version } });
  }
});

test("Option A side panel: calm header Tools menu, resize/expand with Escape collapse, 2-tier composer + menu, unified Personal settings modal, and context chip text", async ({ page }) => {
  await page.goto("/");
  const side = await openPanel(page);

  // Calm Option A panel: no quickbar mode pills and no inline audio settings gear in the composer.
  await expect(side.locator(".cp-bp-quickbar")).toHaveCount(0);
  await expect(side.locator(".cp-composer .ow-voice-mic")).toBeVisible();
  await expect(side.locator(".cp-composer .ow-voice-settings")).toHaveCount(0);

  // Context chip renders without empty resource name artifacts.
  const contextChip = side.locator(".cp-context");
  await expect(contextChip).toBeVisible();
  await expect(contextChip).not.toContainText("Sees  and");

  // The full page is one click away. Tools can also expand the panel over the current app.
  await expect(side.getByRole("button", { name: "Open full page" })).toBeVisible();
  const toolsButton = side.getByRole("button", { name: "Tools", exact: true });
  await toolsButton.click();
  const toolsMenu = side.getByRole("menu", { name: "Tools" });
  await expect(toolsMenu).toBeVisible();
  for (const label of ["Gems", "Research", "Daily briefing", "Connectors", "Expand panel in place"]) {
    await expect(toolsMenu.getByRole("menuitem", { name: label, exact: true })).toBeVisible();
  }
  await toolsButton.click();
  await expect(toolsMenu).toHaveCount(0);

  // Docked panel exposes a vertical resize separator; Expand enters full-window mode and Escape collapses back to docked.
  const resizer = side.locator(".side-panel-resizer");
  await expect(resizer).toBeVisible();
  await expect(resizer).toHaveAttribute("role", "separator");
  await toolsButton.click();
  const expand = toolsMenu.getByRole("menuitem", { name: "Expand panel in place" });
  const enterIcon = await fullscreenIcon(expand);
  await expand.click();
  await expect(side).toHaveAttribute("data-panel-expanded", "true");
  expect(await fullscreenIcon(side.getByRole("button", { name: "Dock to side" }))).not.toBe(enterIcon);
  await expect(resizer).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(side).toBeVisible();
  await expect(side).not.toHaveAttribute("data-panel-expanded", "true");
  await expect(resizer).toBeVisible();

  // Composer "+" menu offers @ Skills.
  const addButton = side.getByRole("button", { name: "Add to prompt", exact: true });
  await addButton.click();
  const addMenu = side.getByRole("menu", { name: "Add to prompt" });
  await expect(addMenu).toBeVisible();
  await expect(addMenu.getByRole("menuitem", { name: "Skills", exact: true })).toBeVisible();
  await addButton.click();
  await expect(addMenu).toHaveCount(0);

  // Unified Personal settings modal lists the expected categories.
  await side.getByRole("button", { name: "Personal settings", exact: true }).click();
  const settingsDialog = page.getByRole("dialog", { name: "Personal settings" });
  await expect(settingsDialog).toBeVisible();
  for (const tabName of ["My agent", "Instructions & style", "Voice & speech", "Connected apps & security"]) {
    await expect(settingsDialog.getByRole("tab", { name: tabName, exact: true })).toBeVisible();
  }
  await settingsDialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(settingsDialog).toHaveCount(0);
});

test("a new conversation clears unsent files and an Admin question replaces a saved source draft", async ({ page }) => {
  await page.goto("/#/admin/files");
  const setting = page.locator('[data-ask-setting="files.maxUploadMegabytes"]');
  await expect(setting).toBeVisible();
  const side = await openPanel(page);
  await side.locator('input[type="file"]').setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes") });
  await expect(side.locator('.cp-attachments-tray [data-state="ready"]')).toBeVisible();
  await side.getByRole("button", { name: "New conversation" }).click();
  await expect(side.locator(".cp-attachments-tray")).toHaveCount(0);

  await composer(page).fill("Find @Drive files");
  await side.getByRole("option", { name: /Drive files/ }).click();
  await expect(side.getByRole("button", { name: "Remove Drive files" })).toBeVisible();
  await side.locator(".cp-header").getByRole("button", { name: "Close" }).click();
  await expect(side).toHaveCount(0);
  await setting.click();
  await expect(composer(page)).toHaveValue(/Why does setting files\.maxUploadMegabytes not apply/);
  await expect(side.getByRole("button", { name: "Remove Drive files" })).toHaveCount(0);
  await expect(side.locator(".cp-context")).toHaveAttribute("data-admin-setting", "files.maxUploadMegabytes");
});

test("Drive-backed attachments: local PNG upload into Copilot/<conversation>, Drive picker reference, multimodal vision input, and copilot.upload.prepare over HTTP and MCP", async ({ page, request }) => {
  const existingDoc = await tool(request, "office_document_create", {
    kind: "doc",
    name: "Launch Brief",
    text: "Ship the Q4 attachment release on Friday.",
  }) as { id: string };

  await page.goto("/");
  const side = await openPanel(page);

  // Composer "+" menu offers local upload, Drive picker, and Skills.
  const addButton = side.getByRole("button", { name: "Add to prompt", exact: true });
  await addButton.click();
  const addMenu = side.getByRole("menu", { name: "Add to prompt" });
  await expect(addMenu).toBeVisible();
  for (const label of ["Upload from computer", "Add from Drive", "Skills"]) {
    await expect(addMenu.getByRole("menuitem", { name: label, exact: true })).toBeVisible();
  }
  await addButton.click();
  await expect(addMenu).toHaveCount(0);

  // Uploading a valid 1x1 PNG makes the conversation's folder via copilot.upload.prepare and renders a 56x56 thumbnail.
  const tinyPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  const prepareResponse = page.waitForResponse(
    (response) => response.url().endsWith("/capabilities/copilot.upload.prepare") && response.ok(),
  );
  await side.locator('input[type="file"]').setInputFiles({
    name: "diagram.png",
    mimeType: "image/png",
    buffer: tinyPng,
  });
  const prepared = (await (await prepareResponse).json()) as { conversation: string; folder: string };
  expect(prepared.folder).toBeTruthy();

  const tray = side.locator(".cp-attachments-tray");
  const thumb = tray.locator(".cp-att-thumb");
  await expect(thumb).toBeVisible();
  await expect(thumb).toHaveAttribute("data-state", "ready");
  await expect(thumb).toHaveCSS("width", "56px");
  await expect(thumb).toHaveCSS("height", "56px");
  await expect(thumb.locator('img[alt="diagram.png"]')).toBeVisible();

  type DriveEntry = { id: string; name: string; kind: string; parentId: string | null };
  const afterUpload = (await tool(request, "drive_file_list", {})) as DriveEntry[];
  // Nothing was said yet, so the conversation has no title to name its folder by.
  const folder = afterUpload.find((entry) => entry.id === prepared.folder);
  expect(folder).toMatchObject({ kind: "folder", name: "New conversation" });
  expect(afterUpload.find((entry) => entry.id === folder!.parentId)).toMatchObject({ name: "Copilot", parentId: null });
  expect(afterUpload.filter((entry) => entry.name === "Copilot temporary files")).toEqual([]);
  const uploadedImage = afterUpload.find((entry) => entry.parentId === folder!.id && entry.name === "diagram.png");
  expect(uploadedImage).toMatchObject({ kind: "upload", name: "diagram.png" });

  // Adding an existing Drive doc via "+" -> "Add from Drive" attaches a file card without duplicating it into the folder.
  await addButton.click();
  await side.getByRole("menu", { name: "Add to prompt" }).getByRole("menuitem", { name: "Add from Drive", exact: true }).click();
  const picker = page.getByRole("dialog", { name: "Add from Drive" });
  await expect(picker).toBeVisible();
  // The workspace's one picker (OD3): the image uploaded already is shown as added; the brief is chosen and added.
  await expect(picker.getByRole("tab", { name: "Upload" })).toBeVisible();
  await expect(picker.getByRole("option", { name: /diagram\.png/ })).toContainText("Already added");
  const docRow = picker.getByRole("option", { name: /Launch Brief/ });
  await expect(docRow).toBeVisible();
  await docRow.click();
  await expect(docRow).toHaveAttribute("aria-selected", "true");
  await picker.getByRole("button", { name: "Add", exact: true }).click();
  await expect(picker).toHaveCount(0);

  const fileCard = tray.locator(".cp-att-card", { hasText: "Launch Brief" });
  await expect(fileCard).toBeVisible();
  await expect(fileCard).toHaveAttribute("data-state", "ready");

  const afterPick = (await tool(request, "drive_file_list", {})) as DriveEntry[];
  expect(afterPick.filter((entry) => entry.parentId === folder!.id).map((entry) => entry.id)).toEqual([uploadedImage!.id]);
  expect(afterPick.find((entry) => entry.id === existingDoc.id)?.parentId).toBeNull();

  // Submitting sends both attachment ids to copilot.run.start, renders clickable turn attachments, and passes vision + context to the model.
  await script([{ text: "I reviewed the diagram image and Launch Brief." }]);
  const startRequest = page.waitForRequest(
    (req) => req.url().endsWith("/capabilities/copilot.run.start") && req.method() === "POST",
  );
  await composer(page).fill("Summarize the attached brief and diagram.");
  await composer(page).press("Enter");
  const startPayload = (await startRequest).postDataJSON() as { prompt: string; session?: string; attachments?: string[] };
  expect(startPayload.attachments).toEqual([uploadedImage!.id, existingDoc.id]);
  expect(startPayload.session).toBe(prepared.conversation);

  const turn = side.locator(".cp-turn").first();
  await expect(turn).toHaveAttribute("data-state", "done");
  await expect(tray).toHaveCount(0);

  const sentAttachments = turn.locator(".cp-turn-attachments");
  const sentImage = sentAttachments.locator("a.cp-turn-att-image");
  await expect(sentImage).toBeVisible();
  await expect(sentImage).toHaveAttribute("href", `#/file/${uploadedImage!.id}`);
  await expect(sentImage.locator('img[alt="diagram.png"]')).toBeVisible();

  const sentCard = sentAttachments.locator("a.cp-turn-att-card", { hasText: "Launch Brief" });
  await expect(sentCard).toBeVisible();
  await expect(sentCard).toHaveAttribute("href", `#/file/${existingDoc.id}`);

  const runId = await turn.getAttribute("data-run");
  const readRun = (await capability(request, "copilot.run.read", { id: runId! })).body as {
    run: { attachments?: { id: string; name: string; kind: string; mediaType?: string; state?: string }[] };
  };
  expect(readRun.run.attachments).toMatchObject([
    { id: uploadedImage!.id, name: "diagram.png", kind: "upload", mediaType: "image/png", state: "ok" },
    { id: existingDoc.id, name: "Launch Brief", kind: "doc", state: "ok" },
  ]);

  type StubChatRequest = {
    path: string;
    messages?: { role: string; content: string | { type: string; text?: string; image_url?: { url?: string } }[] }[];
  };
  const stubRequests = (await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json()) as StubChatRequest[];
  const chatRequest = stubRequests.find((entry) => entry.path === "/v1/chat/completions");
  expect(chatRequest).toBeTruthy();
  const systemMessage = chatRequest!.messages?.find((message) => message.role === "system");
  const systemText = typeof systemMessage?.content === "string" ? systemMessage.content : "";
  expect(systemText).toContain("diagram.png");
  expect(systemText).toContain("Launch Brief");
  expect(systemText).toContain('"inlineImage": true');
  expect(systemText).toContain('"readTool": "office_doc_read"');

  const userMessage = [...(chatRequest!.messages ?? [])].reverse().find((message) => message.role === "user");
  expect(Array.isArray(userMessage?.content)).toBe(true);
  const parts = userMessage!.content as { type: string; text?: string; image_url?: { url?: string } }[];
  expect(parts.some((part) => part.type === "text" && part.text?.includes("Summarize the attached brief and diagram."))).toBe(true);
  expect(parts.some((part) => part.type === "image_url" && Boolean(part.image_url?.url?.startsWith("data:image/png;base64,")))).toBe(true);

  // The first message gave the conversation its title, and the folder took it.
  const afterTurn = (await tool(request, "drive_file_list", {})) as DriveEntry[];
  expect(afterTurn.find((entry) => entry.id === prepared.folder)?.name).toBe("Summarize the attached brief and diagram.");
  expect(afterTurn.filter((entry) => entry.name === "diagram.png").map((entry) => entry.parentId)).toEqual([prepared.folder]);
  // A later upload in the conversation goes to the same folder.
  const laterPrepare = page.waitForResponse((response) => response.url().endsWith("/capabilities/copilot.upload.prepare") && response.ok());
  await side.locator('input[type="file"]').setInputFiles({ name: "later.txt", mimeType: "text/plain", buffer: Buffer.from("later") });
  expect(await (await laterPrepare).json()).toEqual(prepared);
  await expect(tray.locator(".cp-att-card", { hasText: "later.txt" })).toHaveAttribute("data-state", "ready");
  // What is dragged over the conversation is said to be kept in Drive.
  const drag = (type: string) => side.locator(".cp-conversation").evaluate((element, name) => {
    const data = new DataTransfer();
    data.items.add(new File(["x"], "x.txt"));
    element.dispatchEvent(new DragEvent(name, { bubbles: true, cancelable: true, dataTransfer: data }));
  }, type);
  await drag("dragenter");
  await expect(side.locator(".cp-drop-overlay")).toContainText("Saved to Copilot in your Drive");
  await drag("dragleave");
  await expect(side.locator(".cp-drop-overlay")).toHaveCount(0);

  // copilot.upload.prepare answers the same folder for the same conversation over HTTP, and is registered + callable on MCP.
  const sameConversation = { conversation: prepared.conversation };
  const firstPrepare = await capability(request, "copilot.upload.prepare", sameConversation);
  expect(firstPrepare.status).toBe(200);
  expect(firstPrepare.body).toEqual(prepared);

  const mcpTools: { name: string }[] = [];
  let cursor: string | undefined;
  do {
    const listed = (await (await request.post(`${SERVER}/workspace-api/mcp?toolsets=all`, {
      headers: { Accept: "application/json, text/event-stream" },
      data: { jsonrpc: "2.0", id: 1, method: "tools/list", params: cursor ? { cursor } : {} },
    })).json()) as { result: { tools: { name: string }[]; nextCursor?: string } };
    mcpTools.push(...listed.result.tools);
    cursor = listed.result.nextCursor;
  } while (cursor);
  expect(mcpTools.some((entry) => entry.name === "copilot_upload_prepare")).toBe(true);
  expect(await tool(request, "copilot_upload_prepare", sameConversation)).toEqual(prepared);
});
