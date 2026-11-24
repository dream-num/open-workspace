import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";
import { SERVER, startEmpty, tool } from "./support/workspace";

/*
 * Copilot in the page (C1): the button in every header opens the panel on the right, as Gemini's side panel does; the
 * conversation shows what Copilot sees of the open app, its calls as they happen, its questions and its answer; the
 * person's agent.md is changed there. The model is the stand-in of support/model-stub.mjs, told what to answer: no real
 * provider is called. The acceptance scenarios SAT-02, SAT-03 and SAT-04 are seen here as a person sees them.
 */

let stub: Awaited<ReturnType<typeof startModelStub>>;
let connection: string;
const script = (responses: object[]) =>
  fetch(`http://127.0.0.1:${stub.port}/stub/script`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: "gpt-4.1", responses }) });
async function capability(request: APIRequestContext, id: string, input: object = {}) {
  const response = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data: input });
  return { status: response.status(), body: await response.json() };
}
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
});
test.afterAll(async ({ request }) => {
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

const panel = (page: Page) => page.getByRole("complementary", { name: "Ask Copilot" });
const composer = (page: Page) => panel(page).getByRole("textbox", { name: "Ask Copilot" });
async function openPanel(page: Page) {
  await page.getByRole("button", { name: "Ask Copilot" }).click();
  await expect(panel(page)).toBeVisible();
  return panel(page);
}
async function budget(request: APIRequestContext, page: Page) {
  const book = await tool(request, "office_document_create", { kind: "sheet", name: "Budget", rows: [["Item", "Cost"], ["Rent", 1000], ["Food", 300]] });
  await page.goto(`/#/file/${book.id}`);
  await expect(page.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]')).toBeVisible();
  return book.id as string;
}
const step = (page: Page, capabilityId: string) => panel(page).locator(`.cp-step[data-capability="${capabilityId}"]`);

test("desktop Docs uses the measured Gemini panel and a narrow window keeps the full-width panel", async ({ page, request }) => {
  const doc = await tool(request, "office_document_create", { kind: "doc", name: "Meeting notes", text: "Plan the agenda." });
  await page.setViewportSize({ width: 1868, height: 1041 });
  await page.goto(`/#/file/${doc.id}`);
  const side = await openPanel(page);
  await expect(side).toHaveCSS("width", "412px");
  await expect(side).toHaveCSS("border-radius", "16px");
  await expect(side).toHaveCSS("border-top-color", "rgb(225, 227, 225)");
  await expect(side).toHaveCSS("right", "8px");
  await expect(page.locator("#root")).toHaveCSS("margin-right", "420px");
  await expect(side.getByRole("button", { name: "New conversation" })).toHaveCSS("width", "32px");
  await expect(side.getByRole("button", { name: "Send", exact: true })).toHaveCSS("height", "32px");
  const form = side.locator(".cp-composer");
  await expect(form).toHaveCSS("width", "378px");
  await expect(form).toHaveCSS("height", "94px");
  await expect(side.locator(".cp-chip").first()).toHaveCSS("width", "378px");
  await expect(side.locator(".cp-chip").first()).toHaveCSS("height", "40px");
  await expect(composer(page)).toBeEnabled();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(side).toHaveCSS("width", "390px");
  await expect(page.locator("#root")).toHaveCSS("margin-right", "0px");
  await expect(side.getByRole("button", { name: "Close", exact: true })).toHaveCSS("width", "40px");
  await side.getByRole("button", { name: "Close", exact: true }).click();
  await expect(side).toHaveCount(0);
});

test("desktop Sheets and Slides use the same measured panel as Docs", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await budget(request, page);
  const inSheet = await openPanel(page);
  await expect(inSheet).toHaveCSS("width", "412px");
  await expect(inSheet).toHaveCSS("border-radius", "16px");
  await expect(inSheet).toHaveCSS("right", "8px");
  await expect(page.locator("#root")).toHaveCSS("margin-right", "420px");
  await expect(inSheet.locator(".cp-composer")).toHaveCSS("width", "378px");
  await expect(inSheet.locator(".cp-composer")).toHaveCSS("height", "94px");
  await inSheet.getByRole("button", { name: "Close", exact: true }).click();
  await expect(inSheet).toHaveCount(0);

  const deck = await tool(request, "office_document_create", { kind: "slide", name: "Quarterly review" });
  await page.goto(`/#/file/${deck.id}`);
  const inSlides = await openPanel(page);
  await expect(inSlides).toHaveCSS("width", "412px");
  await expect(inSlides).toHaveCSS("border-radius", "16px");
  await expect(inSlides.getByRole("button", { name: "Send", exact: true })).toHaveCSS("height", "32px");
  await expect(inSlides.locator(".cp-composer")).toHaveCSS("width", "378px");
});

test("from an app without a context provider the panel says Copilot does not see the app, and still answers (SAT-04)", async ({ page }) => {
  await page.goto("/");
  const side = await openPanel(page);
  // The page narrows beside the panel, which stands on the right as Gemini's does.
  const box = (await side.boundingBox())!;
  expect(Math.round(box.x + box.width)).toBe(1440);
  expect(Math.round(box.width)).toBe(360);
  await expect(page.getByRole("button", { name: "Ask Copilot" })).toHaveAttribute("aria-pressed", "true");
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
  await side.getByRole("button", { name: "Your agent.md" }).click();
  await expect(side.getByRole("region", { name: "Your organization's policy" })).toContainText("Never share anyone's salary.");
  await expect(side.getByLabel("Style")).toBeDisabled();
  await expect(side.locator('[data-item="style"]')).toContainText("Locked by your organization: The house style is formal.");
  await side.getByLabel("Name").fill("Mochi");
  await side.getByLabel("Instructions").fill("Answer in short lists.");
  await side.getByRole("button", { name: "Save" }).click();
  await expect(side.getByRole("status").filter({ hasText: "Saved." })).toBeVisible();
  await expect(side.locator('[data-item="name"]')).toContainText("Yours");

  await side.getByRole("button", { name: "Back" }).click();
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
