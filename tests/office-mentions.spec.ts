import { expect, test, type Page, type Request } from "@playwright/test";
import { api, call, closeAccounts, prepareAccounts, visit } from "./support/accounts";
import { downloadSnapshot, menu, saved } from "./support/workspace";

/*
 * @ in the text of the editors (MN2, decision 0094, points 1, 2 and 4), on the server with accounts. Ada types @ in a
 * document's body and in a cell, picks Grace from the workspace's own panel, and the mention is a field with Grace's id;
 * she sees the platform's notice with Undo, and Undo takes the mention out of the text as well as off Grace's list.
 * Left in place, Grace's bell shows it after the organization's delay; the mention survives reopening and is in a second
 * person's editor. In a cell that is a formula, the panel does not open. The formula bar and the text of shapes in
 * Slides, Docs and Sheets take a mention the same way.
 */

interface Listed { notifications: { title: string; app: string; category: string; link?: string }[] }
interface Mentions { mentions: { person: { id: string; name: string }; place: string; cell?: string; pageId?: string; elementId?: string }[] }

const DELAY_KEY = "notifications.mention.delaySeconds";
const DELAY_SECONDS = 12;
const notice = (page: Page) => page.getByTestId("mention-notice");
const panel = (page: Page) => page.getByTestId("office-mention-panel");
// Other scenarios in the same directory also invite people named Grace. Enter and Tab pick the active option.
async function findGrace(page: Page, prefix: string, delay = 0) {
  await page.keyboard.type(prefix + "@hop", { delay });
  const grace = panel(page).getByRole("option", { name: /Grace Hopper/ });
  await expect(grace).toBeVisible({ timeout: 15_000 });
  await expect(grace).toHaveAttribute("aria-selected", "true");
}

const idOf = async (page: Page): Promise<string> => (await (await page.request.get(api("session"))).json()).principal.user.id;
const version = async (hedy: Page) => (await call<{ key: string; own?: { version: number } }[]>(hedy, "admin.setting.list", { scope: "organization" }))
  .find((setting) => setting.key === DELAY_KEY)?.own?.version ?? 0;
const officeMentions = async (page: Page, fileId: string) => (await call<Listed>(page, "notifications.notification.list", { limit: 100 })).notifications
  .filter((entry) => entry.app === "office" && entry.category === "mention" && entry.link?.startsWith(`/#/file/${fileId}?`));
async function followMention(page: Page, id: string) {
  await expect.poll(() => officeMentions(page, id), { timeout: 40_000 }).toHaveLength(1);
  const [entry] = await officeMentions(page, id);
  await page.bringToFront();
  await visit(page, entry.link!.slice(1));
  await expect(page.getByRole("status").filter({ hasText: "Opened the location of the mention." })).toBeVisible({ timeout: 35_000 });
  await saved(page, 60_000);
}

async function clear(page: Page) {
  const { notifications } = await call<{ notifications: { id: string }[] }>(page, "notifications.notification.list", { limit: 100 });
  if (notifications.length) await call(page, "notifications.notification.remove", { ids: notifications.map((entry) => entry.id) });
}
/** The SDK's keys for a line's two ends are the system's: Home and End, or Command with an arrow on a Mac. */
const lineStart = process.platform === "darwin" ? "Meta+ArrowLeft" : "Home";
const lineEnd = process.platform === "darwin" ? "Meta+ArrowRight" : "End";
/** Where the editor draws, once it has its size: the large canvas, not a slide's picture in the list beside it. */
async function stageOf(page: Page) {
  const large = async () => {
    const boxes = await Promise.all((await page.locator(".univer-host canvas:visible").all()).map((canvas) => canvas.boundingBox()));
    return boxes.find((box) => box && box.width > 800 && box.height > 400);
  };
  await expect.poll(async () => Boolean(await large()), { timeout: 30_000 }).toBe(true);
  return (await large())!;
}
const pastTheDelay = (page: Page) => page.waitForTimeout(DELAY_SECONDS * 1000 + 3000);
/** The people the server reads as mentioned in a file, from its committed content. */
const mentioned = async (page: Page, id: string) => (await call<Mentions>(page, "office.mention.list", { id })).mentions;

let accounts: Page[];
let grace: string;
test.beforeAll(async ({ browser }, info) => {
  // Three people sign in through the test directory: on a loaded machine that takes more than the default.
  info.setTimeout(120_000);
  accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [hedy, , gracePage] = accounts;
  grace = await idOf(gracePage);
  await call(hedy, "admin.setting.change", { key: DELAY_KEY, value: DELAY_SECONDS, expectedVersion: await version(hedy) });
});
test.afterAll(async () => {
  if (accounts?.[0]) await call(accounts[0], "admin.setting.change", { key: DELAY_KEY, expectedVersion: await version(accounts[0]) }).catch(() => {});
  await closeAccounts(accounts ?? []);
});

test("Docs: @ opens the workspace's panel, the pick is a field with the person's id, Undo takes it out and tells nobody; left in, the bell shows it, and it survives reopening and reaches a second editor", async () => {
  test.setTimeout(180_000);
  const [, ada, gracePage] = accounts;
  await clear(gracePage);
  const doc = await call<{ id: string }>(ada, "office.document.create", { kind: "doc", name: `Launch plan ${Date.now()}` });
  await visit(ada, `#/file/${doc.id}`);
  await saved(ada, 120_000);
  await ada.locator(".univer-host canvas:visible").last().click({ position: { x: 600, y: 200 } });

  // @ at the start of a word opens the panel; what follows narrows it; Enter picks.
  await findGrace(ada, "Ask ");
  await ada.keyboard.press("Enter");
  const access = ada.getByRole("dialog").filter({ has: ada.getByRole("button", { name: "Share and mention" }) });
  await expect(access).toContainText("Grace Hopper");
  expect(await mentioned(ada, doc.id)).toEqual([]);
  await access.getByRole("button", { name: "Share and mention" }).click();
  await expect(access).toHaveCount(0);
  await expect(panel(ada)).toHaveCount(0);
  await ada.keyboard.type("to review");
  await expect.poll(() => mentioned(ada, doc.id), { timeout: 20_000 }).toEqual([expect.objectContaining({ person: { id: grace, name: "Grace Hopper" }, place: "text" })]);
  await expect(notice(ada)).toContainText(/^Grace Hopper will be notified in \d+ seconds?/, { timeout: 15_000 });

  // Undo: the mention leaves the text, and Grace is never told.
  await notice(ada).getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(() => mentioned(ada, doc.id), { timeout: 20_000 }).toEqual([]);
  await pastTheDelay(ada);
  expect(await officeMentions(gracePage, doc.id)).toEqual([]);

  // An address is no question, and text that only looks like a mention is none.
  await ada.locator(".univer-host canvas:visible").last().click({ position: { x: 600, y: 200 } });
  await ada.keyboard.press(lineEnd);
  await ada.keyboard.type(" mail ada@example.com and @Grace Hopper by hand");
  await expect(panel(ada)).toHaveCount(0);

  // Picked again and left in place: Grace's bell shows it once the delay ends.
  await ada.keyboard.press("Enter");
  await ada.keyboard.type("Thanks @gra");
  await ada.getByRole("option", { name: /Grace Hopper/ }).click();
  await expect(notice(ada)).toContainText(/^Grace Hopper will be notified/, { timeout: 20_000 });
  await visit(gracePage, "#/files");
  await expect(gracePage.getByRole("button", { name: /^Notifications: [1-9]\d* unread$/ })).toBeVisible({ timeout: 40_000 });
  await expect.poll(() => officeMentions(gracePage, doc.id), { timeout: 40_000 }).toEqual([expect.objectContaining({ title: "Ada Lovelace mentioned you", link: expect.stringContaining(`/#/file/${doc.id}?mentionId=`) })]);
  await expect(notice(ada)).toHaveCount(0);

  // Reopened, the mention is still the field; in Grace's own editor too.
  await saved(ada, 30_000);
  await visit(ada, `#/file/${doc.id}`);
  await saved(ada, 120_000);
  const field = (snapshot: { data: { body: { dataStream: string; customRanges?: { rangeType: number; properties?: { instruction?: string } }[] } } }) =>
    snapshot.data.body.customRanges?.filter((range) => range.rangeType === 1).map((range) => range.properties?.instruction);
  expect(field(await downloadSnapshot(ada))).toEqual([`APP_MENTION "${encodeURIComponent(grace)}"`]);
  await followMention(gracePage, doc.id);
  expect(field(await downloadSnapshot(gracePage))).toEqual([`APP_MENTION "${encodeURIComponent(grace)}"`]);
  await clear(gracePage);
});

test("cancel leaves a private document unchanged and a quiet mention keeps it private", async () => {
  test.setTimeout(120_000);
  const [, ada, gracePage] = accounts;
  const doc = await call<{ id: string }>(ada, "office.document.create", { kind: "doc", name: `Private brief ${Date.now()}` });
  const pick = async () => {
    await visit(ada, `#/file/${doc.id}`);
    await saved(ada, 60_000);
    await ada.locator(".univer-host canvas:visible").last().click({ position: { x: 600, y: 200 } });
    await ada.keyboard.press(lineEnd);
    await ada.keyboard.type(" Ask @gra");
    await panel(ada).getByRole("option", { name: /Grace Hopper/ }).click();
    return ada.getByRole("dialog").filter({ has: ada.getByRole("radio", { name: "Mention without notifying" }) });
  };
  const first = await pick();
  await first.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(await mentioned(ada, doc.id)).toEqual([]);
  const second = await pick();
  await second.getByRole("radio", { name: "Mention without notifying" }).check();
  await second.getByRole("button", { name: "Mention without notifying", exact: true }).click();
  await expect.poll(() => mentioned(ada, doc.id)).toEqual([expect.objectContaining({ person: { id: grace, name: "Grace Hopper" }, withoutNotifying: true })]);
  await expect(notice(ada)).toHaveCount(0);
  const privateRead = await gracePage.request.post(api("capabilities/office.mention.list"), { data: { id: doc.id } });
  expect([403, 404]).toContain(privateRead.status());
});

test("Smart Docs: a mention opens the text and a missing anchor is reported", async () => {
  const [, ada, reader] = accounts;
  const { id } = await call<{ id: string }>(ada, "office.document.create", { kind: "smartdoc", name: "Agenda", text: "Review" });
  await call(ada, "office.mention.create", { id, person: grace, share: "viewer" });
  await followMention(reader, id);
  await visit(reader, `#/file/${id}?mentionId=deleted`);
  await expect(reader.locator('[data-anchor-status="unavailable"]')).toHaveText("The source location is unavailable.", { timeout: 30_000 });
});

test("a spreadsheet reader opens a mentioned person's card from the saved cell and closes it with Escape", async () => {
  test.setTimeout(120_000);
  const [, ada, gracePage] = accounts;
  const book = await call<{ id: string }>(ada, "office.document.create", { kind: "sheet", name: `People ${Date.now()}` });
  await call(ada, "office.mention.create", { id: book.id, person: grace, cell: "A2", share: "viewer" });
  await followMention(gracePage, book.id);
  const canvas = gracePage.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]');
  await canvas.hover({ position: { x: 76, y: 58 } });
  const profile = gracePage.getByRole("dialog", { name: "Grace Hopper", exact: true });
  await expect(profile.locator(".pc-name")).toHaveText("Grace Hopper");
  await gracePage.keyboard.press("Escape");
  await expect(profile).toHaveCount(0);
});

test("Sheets: @ in a cell writes the field into the cell's text and Undo takes it out; in a formula the panel stays closed", async () => {
  test.setTimeout(150_000);
  const [, ada, gracePage] = accounts;
  await clear(gracePage);
  const book = await call<{ id: string }>(ada, "office.document.create", { kind: "sheet", name: `Owners ${Date.now()}` });
  await call(ada, "drive.access.grant", { id: book.id, subject: { kind: "user", id: grace }, role: "viewer" });
  await visit(ada, `#/file/${book.id}`);
  await saved(ada, 120_000);
  const canvas = ada.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]');

  // A2: "Owner @hop", picked, then the cell is committed.
  await canvas.click({ position: { x: 76, y: 58 } });
  await findGrace(ada, "Owner ");
  await ada.keyboard.press("Enter");
  await expect(panel(ada)).toHaveCount(0);
  await ada.keyboard.press("Enter");
  await expect.poll(() => mentioned(ada, book.id), { timeout: 20_000 }).toEqual([expect.objectContaining({ person: { id: grace, name: "Grace Hopper" }, place: "cell", cell: "A2" })]);
  expect((await call<{ values: unknown[][] }>(ada, "office.sheet.read", { id: book.id, range: "A2" })).values).toEqual([["Owner @Grace Hopper "]]);
  await expect(notice(ada)).toContainText(/^Grace Hopper will be notified/, { timeout: 15_000 });

  // Undo takes it out of the cell, and Grace is not told.
  await notice(ada).getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(() => mentioned(ada, book.id), { timeout: 20_000 }).toEqual([]);
  expect((await call<{ values: unknown[][] }>(ada, "office.sheet.read", { id: book.id, range: "A2" })).values).toEqual([["Owner "]]);
  await pastTheDelay(ada);
  expect(await officeMentions(gracePage, book.id)).toEqual([]);

  // A3 is a formula: @ there asks for nobody.
  await canvas.click({ position: { x: 76, y: 81 } });
  await ada.keyboard.type("=1+ @gra");
  await ada.waitForTimeout(1500);
  await expect(panel(ada)).toHaveCount(0);
  await ada.keyboard.press("Escape");
});

test("Docs: the panel's keys, the editor's own Undo and Redo within the delay, and a second person's editor seeing the mention as it is written", async () => {
  test.setTimeout(180_000);
  const [, ada, gracePage] = accounts;
  await clear(gracePage);
  const doc = await call<{ id: string }>(ada, "office.document.create", { kind: "doc", name: `Keys ${Date.now()}` });
  await call(ada, "drive.access.grant", { id: doc.id, subject: { kind: "user", id: grace }, role: "viewer" });
  // Grace has the document open while Ada writes.
  await visit(gracePage, `#/file/${doc.id}`);
  await saved(gracePage, 120_000);
  await visit(ada, `#/file/${doc.id}`);
  await saved(ada, 120_000);
  await ada.locator(".univer-host canvas:visible").last().click({ position: { x: 600, y: 200 } });

  // Escape closes the panel, and it stays closed while Ada types on after that @.
  await findGrace(ada, "");
  await ada.keyboard.press("ArrowDown");
  await ada.keyboard.press("ArrowUp");
  await expect(panel(ada).getByRole("option", { name: /Grace Hopper/ })).toHaveAttribute("aria-selected", "true");
  await ada.keyboard.press("Escape");
  await expect(panel(ada)).toHaveCount(0);
  await ada.keyboard.type("p");
  await ada.waitForTimeout(800);
  await expect(panel(ada)).toHaveCount(0);

  // Tab picks, and Grace's editor has the field without reopening.
  await findGrace(ada, " and ");
  await ada.keyboard.press("Tab");
  await expect(panel(ada)).toHaveCount(0);
  const fields = async (page: Page) => ((await downloadSnapshot(page)) as { data: { body: { customRanges?: { rangeType: number }[] } } }).data.body.customRanges?.filter((range) => range.rangeType === 1).length ?? 0;
  await expect.poll(() => fields(gracePage), { timeout: 30_000 }).toBe(1);

  // The editor's own Undo takes the pick back within the delay: the mention leaves the text, and the notice goes.
  await ada.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => mentioned(ada, doc.id), { timeout: 30_000 }).toEqual([]);
  await expect(notice(ada)).toHaveCount(0, { timeout: 15_000 });
  expect(await officeMentions(gracePage, doc.id)).toEqual([]);
  // Redo puts it back before the delay ended: it is held again, the notice returns, and Grace is told once.
  await ada.keyboard.press("ControlOrMeta+y");
  await expect.poll(() => mentioned(ada, doc.id), { timeout: 30_000 }).toEqual([expect.objectContaining({ person: { id: grace, name: "Grace Hopper" } })]);
  await expect(notice(ada)).toContainText(/^Grace Hopper will be notified/, { timeout: 15_000 });
  await expect.poll(() => officeMentions(gracePage, doc.id), { timeout: 40_000 }).toHaveLength(1);
  await pastTheDelay(ada);
  expect(await officeMentions(gracePage, doc.id)).toHaveLength(1);
  await clear(gracePage);
});

test("Sheets: a cell whose draft became a formula while it holds a mention is not committed, with the reason", async () => {
  test.setTimeout(150_000);
  const [, ada] = accounts;
  const book = await call<{ id: string }>(ada, "office.document.create", { kind: "sheet", name: `Formula ${Date.now()}` });
  await call(ada, "drive.access.grant", { id: book.id, subject: { kind: "user", id: grace }, role: "viewer" });
  await visit(ada, `#/file/${book.id}`);
  await saved(ada, 120_000);
  await ada.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]').click({ position: { x: 76, y: 58 } });
  await findGrace(ada, "1+ ");
  await ada.keyboard.press("Enter");
  await expect(panel(ada)).toHaveCount(0);
  await ada.keyboard.press(lineStart);
  await ada.keyboard.type("=");
  await ada.keyboard.press("Enter");
  await expect(ada.getByText("A mention cannot be in a formula. Remove the mention, or write the cell as text.")).toBeVisible({ timeout: 15_000 });
  await ada.keyboard.press("Escape");
  await ada.waitForTimeout(1500);
  expect((await call<{ values: unknown[][] }>(ada, "office.sheet.read", { id: book.id })).values).toEqual([]);
});

test("Sheets: the formula bar is a place to mention someone, and closed for formulas like the cell", async () => {
  test.setTimeout(150_000);
  const [, ada, gracePage] = accounts;
  await clear(gracePage);
  const book = await call<{ id: string }>(ada, "office.document.create", { kind: "sheet", name: `Bar ${Date.now()}` });
  await call(ada, "drive.access.grant", { id: book.id, subject: { kind: "user", id: grace }, role: "viewer" });
  await visit(ada, `#/file/${book.id}`);
  await saved(ada, 120_000);
  const canvas = ada.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]');
  const bar = ada.locator('[data-u-comp="formula-bar"] canvas').first();

  // A2 is written in the bar: the panel opens under the @ there, not in the cell that mirrors it.
  await canvas.click({ position: { x: 76, y: 58 } });
  await bar.click({ position: { x: 100, y: 14 } });
  await findGrace(ada, "Owner ");
  await expect(panel(ada)).toHaveCount(1);
  const [under, line] = [await panel(ada).boundingBox(), await bar.boundingBox()];
  expect(Math.abs(under!.y - (line!.y + line!.height))).toBeLessThan(20);
  await ada.keyboard.press("Enter");
  await expect(panel(ada)).toHaveCount(0);
  await ada.keyboard.press("Enter");
  await expect.poll(() => mentioned(ada, book.id), { timeout: 20_000 }).toEqual([expect.objectContaining({ person: { id: grace, name: "Grace Hopper" }, place: "cell", cell: "A2" })]);
  expect((await call<{ values: unknown[][] }>(ada, "office.sheet.read", { id: book.id, range: "A2" })).values).toEqual([["Owner @Grace Hopper "]]);
  await expect(notice(ada)).toContainText(/^Grace Hopper will be notified/, { timeout: 15_000 });
  await notice(ada).getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(() => mentioned(ada, book.id), { timeout: 20_000 }).toEqual([]);

  // A3 is a formula written in the bar.
  await canvas.click({ position: { x: 76, y: 81 } });
  await bar.click({ position: { x: 100, y: 14 } });
  await ada.keyboard.type("=1+ @gra");
  await ada.waitForTimeout(1500);
  await expect(panel(ada)).toHaveCount(0);
  await ada.keyboard.press("Escape");
});

test("Slides: @ in a placeholder mentions someone; Undo takes it out, and left in place the person is told once", async () => {
  test.setTimeout(180_000);
  const [, ada, gracePage] = accounts;
  await clear(gracePage);
  const deck = await call<{ id: string }>(ada, "office.document.create", { kind: "slide", name: `Deck ${Date.now()}`, slides: [{ layout: "title_and_body", title: "Plan", body: "Ask" }] });
  await call(ada, "drive.access.grant", { id: deck.id, subject: { kind: "user", id: grace }, role: "viewer" });
  await visit(ada, `#/file/${deck.id}`);
  await saved(ada, 120_000);
  // The slide's own canvas, by its place on the screen: the shape's text editor lays another one over it.
  const stage = await stageOf(ada);
  const body = { x: stage.x + 576, y: stage.y + 440 };
  // Above the slide: the notice, with its Undo, is at the bottom left.
  const beside = { x: stage.x + 1100, y: stage.y + 60 };
  const pick = async () => {
    await ada.mouse.dblclick(body.x, body.y);
    await ada.waitForTimeout(1000);
    await ada.keyboard.press(lineEnd);
    await findGrace(ada, " ", 30);
    await ada.keyboard.press("Enter");
    await expect(panel(ada)).toHaveCount(0);
    await expect.poll(() => mentioned(ada, deck.id), { timeout: 20_000 })
      .toEqual([expect.objectContaining({ person: { id: grace, name: "Grace Hopper" }, place: "shape", pageId: expect.any(String), elementId: expect.any(String) })]);
    await expect(notice(ada)).toContainText(/^Grace Hopper will be notified/, { timeout: 15_000 });
  };

  // Undo with the text still open: it leaves the open editor too, so that closing it does not bring the mention back.
  await pick();
  await notice(ada).getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(() => mentioned(ada, deck.id), { timeout: 20_000 }).toEqual([]);
  await ada.mouse.click(beside.x, beside.y);
  await pastTheDelay(ada);
  expect(await mentioned(ada, deck.id)).toEqual([]);
  expect(await officeMentions(gracePage, deck.id)).toEqual([]);

  // Picked again and left in place.
  await pick();
  await ada.mouse.click(beside.x, beside.y);
  await expect.poll(() => officeMentions(gracePage, deck.id), { timeout: 40_000 }).toEqual([expect.objectContaining({ title: "Ada Lovelace mentioned you", link: expect.stringContaining(`/#/file/${deck.id}?mentionId=`) })]);
  await followMention(gracePage, deck.id);
  expect(await mentioned(ada, deck.id)).toHaveLength(1);
  await clear(gracePage);
});

test("Slides: @ in a table's cell mentions someone, and Undo takes it out of the cell", async () => {
  test.setTimeout(150_000);
  const [, ada, gracePage] = accounts;
  await clear(gracePage);
  const deck = await call<{ id: string }>(ada, "office.document.create", { kind: "slide", name: `Table ${Date.now()}`, slides: [{ layout: "blank" }] });
  await call(ada, "drive.access.grant", { id: deck.id, subject: { kind: "user", id: grace }, role: "viewer" });
  await visit(ada, `#/file/${deck.id}`);
  await saved(ada, 120_000);
  const stage = await stageOf(ada);
  await menu(ada, "Insert", "Table");
  await ada.locator('.office-table-cell[data-row="2"][data-col="2"]').click();
  type Deck = { width: number; height: number; slides: { elements: { id: string; type: string; left: number; top: number }[] }[] };
  const read = () => call<Deck>(ada, "office.slide.read", { id: deck.id });
  await expect.poll(async () => (await read()).slides[0].elements.length, { timeout: 20_000 }).toBe(1);
  const { width, height, slides: [{ elements: [table] }] } = await read();
  // The slide is drawn 960 wide, in the middle of the stage.
  const scale = 960 / width;
  async function pick() {
    await ada.mouse.dblclick(stage.x + (stage.width - 960) / 2 + table.left * scale + 20, stage.y + (stage.height - height * scale) / 2 + table.top * scale + 15);
    await ada.waitForTimeout(1000);
    await findGrace(ada, "see ", 30);
    await ada.keyboard.press("Enter");
    await expect(panel(ada)).toHaveCount(0);
    await ada.mouse.click(stage.x + 1100, stage.y + 60);
    await expect.poll(() => mentioned(ada, deck.id), { timeout: 20_000 })
      .toEqual([expect.objectContaining({ person: { id: grace, name: "Grace Hopper" }, place: "shape", elementId: table.id })]);
  }
  await pick();
  await notice(ada).getByRole("button", { name: "Undo", exact: true }).click({ timeout: 15_000 });
  await expect.poll(() => mentioned(ada, deck.id), { timeout: 20_000 }).toEqual([]);
  await pick();
  await followMention(gracePage, deck.id);
});

for (const kind of ["doc", "sheet"] as const) test(`${kind === "doc" ? "Docs" : "Sheets"}: @ in the text of a shape mentions someone, and Undo takes it out of the shape`, async () => {
  test.setTimeout(150_000);
  const [, ada, gracePage] = accounts;
  await clear(gracePage);
  const file = await call<{ id: string }>(ada, "office.document.create", { kind, name: `Shape ${Date.now()}` });
  await call(ada, "drive.access.grant", { id: file.id, subject: { kind: "user", id: grace }, role: "viewer" });
  await visit(ada, `#/file/${file.id}`);
  await saved(ada, 120_000);
  const stage = await stageOf(ada);
  const shape = kind === "doc" ? { x: 475, y: 157 } : { x: 155, y: 130 };
  await menu(ada, "Insert", "Drawing");
  await ada.locator(".office-shape-gallery").getByRole("button", { name: "Rectangle", exact: true }).click();
  await ada.waitForTimeout(1000);
  async function pick() {
    await ada.mouse.dblclick(stage.x + shape.x, stage.y + shape.y);
    await ada.waitForTimeout(1000);
    await findGrace(ada, "see ", 30);
    await ada.keyboard.press("Enter");
    await expect(panel(ada)).toHaveCount(0);
    await ada.keyboard.type("ok", { delay: 30 });
    // These editors write a shape's text when its editing ends.
    await ada.mouse.click(stage.x + 900, stage.y + 620);
    await expect.poll(() => mentioned(ada, file.id), { timeout: 20_000 })
      .toEqual([expect.objectContaining({ person: { id: grace, name: "Grace Hopper" }, place: "shape", elementId: expect.any(String) })]);
  }
  await pick();
  await expect(notice(ada)).toContainText(/^Grace Hopper will be notified/, { timeout: 15_000 });
  await notice(ada).getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(() => mentioned(ada, file.id), { timeout: 20_000 }).toEqual([]);
  await pastTheDelay(ada);
  expect(await officeMentions(gracePage, file.id)).toEqual([]);
  await pick();
  await followMention(gracePage, file.id);
});

test("Boards: picking a person in a shape supports Undo, one notification and a silent mention", async () => {
  test.setTimeout(180_000);
  const [, ada, gracePage] = accounts;
  await clear(gracePage);
  const { id } = await call<{ id: string }>(ada, "office.document.create", { kind: "board", name: "Project outline" });
  const { added: [elementId] } = await call<{ added: string[] }>(ada, "office.board.add", {
    id, items: [{ type: "shape", text: "Owner", width: 290, height: 145, color: "#b4d8ff" }],
  });
  await call(ada, "drive.access.grant", { id, subject: { kind: "user", id: grace }, role: "viewer" });
  const original = await call<{ quiet: boolean }>(ada, "office.mention.preference.get");
  const target = { person: { id: grace, name: "Grace Hopper" }, place: "shape", pageId: expect.any(String), elementId };
  const pick = async (silent = false) => {
    // The board centers its only element in the available canvas above the bottom bar.
    const { width, height } = ada.viewportSize()!;
    await ada.mouse.dblclick(width / 2, height / 2 - 40);
    await ada.waitForTimeout(1000);
    await ada.keyboard.press(lineEnd);
    await ada.keyboard.type(" @gra", { delay: 30 });
    await expect(panel(ada).getByRole("option", { name: /Grace Hopper/ })).toBeVisible({ timeout: 15_000 });
    const toggle = panel(ada).getByRole("switch", { name: "Silent mentions" });
    await expect(toggle).toBeEnabled();
    if (silent) {
      await ada.keyboard.press("Alt+m");
      await expect(toggle).toBeChecked();
      await expect(toggle).toBeEnabled();
    }
    await ada.keyboard.press("Enter");
    await expect(panel(ada)).toHaveCount(0);
    await ada.mouse.click(width / 2 + 335, height / 2 + 200);
  };
  try {
    await call(ada, "office.mention.preference.set", { quiet: false });
    await visit(ada, `#/file/${id}`);
    await saved(ada, 120_000);
    await pick();
    await expect.poll(() => mentioned(ada, id), { timeout: 20_000 }).toEqual([expect.objectContaining(target)]);
    await notice(ada).getByRole("button", { name: "Undo", exact: true }).click({ timeout: 15_000 });
    await expect.poll(() => mentioned(ada, id), { timeout: 20_000 }).toEqual([]);
    await pastTheDelay(ada);
    expect(await officeMentions(gracePage, id)).toEqual([]);

    await pick();
    await expect.poll(() => officeMentions(gracePage, id), { timeout: 40_000 })
      .toEqual([expect.objectContaining({ title: "Ada Lovelace mentioned you", link: expect.stringContaining(`/#/file/${id}?mentionId=`) })]);
    await visit(ada, `#/file/${id}`);
    await saved(ada, 60_000);
    await followMention(gracePage, id);
    await ada.bringToFront();
    const board = await call<{ elements: { text?: string }[] }>(gracePage, "office.board.read", { id });
    expect(board.elements[0].text?.trim()).toMatch(/^Owner\s+@Grace Hopper$/);
    await pick(true);
    await expect.poll(() => mentioned(gracePage, id), { timeout: 20_000 }).toMatchObject([target, { ...target, withoutNotifying: true }]);
    await pastTheDelay(ada);
    expect(await officeMentions(gracePage, id)).toHaveLength(1);
  } finally {
    await call(ada, "office.mention.preference.set", { quiet: original.quiet });
  }
});

test("Base: Person and Group picks persist and notify the reader, silent assignments stay quiet", async () => {
  test.setTimeout(180_000);
  const [hedy, ada, reader] = accounts;
  await clear(reader);
  const original = await call<{ quiet: boolean }>(ada, "office.mention.preference.get");
  const name = `Design ${Date.now().toString().slice(-6)}`;
  const group = await call<{ id: string }>(hedy, "organization.group.create", { name });
  await call(hedy, "organization.group.member.add", { id: group.id, kind: "user", member: grace, role: "member" });
  const { id } = await call<{ id: string }>(ada, "office.document.create", { kind: "base", name: "Project owners" });
  await call(ada, "office.base.write", { id, records: [{ values: { Name: "Project review" } }, { values: { Name: "Follow-up" } }] });
  await call(ada, "drive.access.grant", { id, subject: { kind: "user", id: grace }, role: "viewer" });
  const rows = async () => (await call<{ records: { values: { Owner?: string; Team?: string[] } }[] }>(reader, "office.base.read", { id })).records;
  const addField = async (type: "Person" | "Group", title: string, x: number) => {
    // The grid draws its add-field button after the last column.
    await ada.mouse.click(x, 162);
    await expect(ada.getByText("Field title", { exact: true })).toBeVisible();
    await ada.keyboard.press(process.platform === "darwin" ? "Meta+a" : "Control+a");
    await ada.keyboard.type(title);
    await ada.getByText("Text", { exact: true }).last().click();
    await ada.getByText(type, { exact: true }).last().click();
    await ada.getByText("Confirm", { exact: true }).last().click();
    await expect(ada.getByText("Field title", { exact: true })).toHaveCount(0);
    await saved(ada, 20_000);
  };
  const lookups: { kinds: string[]; ids?: string[]; query?: string; offset?: number }[] = [];
  const recordLookup = (request: Request) => {
    if (request.url() === api("capabilities/organization.people.search")) lookups.push(request.postDataJSON());
  };
  ada.on("request", recordLookup);
  const openPicker = async (member: boolean, row: number) => {
    const search = ada.getByRole("combobox", { name: member ? "Search members" : "Search groups", exact: true });
    // After reload the save indicator can be ready before the grid accepts input.
    await expect(async () => {
      if (!await search.isVisible()) await ada.mouse.dblclick(member ? 540 : 710, 202 + 42 * row);
      await expect(search).toBeVisible({ timeout: 2000 });
    }).toPass({ timeout: 20_000 });
    return search;
  };
  const choose = async (member: boolean, row: number) => {
    const start = lookups.length;
    const search = await openPicker(member, row);
    const query = member ? "Grace" : name;
    await search.fill(query);
    await expect.poll(() => lookups.slice(start)).toContainEqual(expect.objectContaining({
      kinds: [member ? "person" : "group"], query, offset: 0,
    }));
    const option = ada.getByRole("option", { name: member ? "Grace Hopper" : name, exact: true });
    await expect(option).toBeVisible();
    if (member) await expect.poll(() => option.locator("img").evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    await option.click();
    await ada.mouse.click(1000, 600);
  };
  try {
    await call(ada, "office.mention.preference.set", { quiet: false });
    await visit(ada, `#/file/${id}`);
    await saved(ada, 90_000);
    expect(lookups).toEqual([]);
    await addField("Person", "Owner", 510);
    await addField("Group", "Team", 670);
    await choose(true, 0);
    await expect.poll(async () => (await rows())[0].values.Owner).toBe(grace);
    await expect(notice(ada)).toContainText("Grace Hopper", { timeout: 15_000 });
    await expect.poll(() => officeMentions(reader, id), { timeout: 40_000 })
      .toEqual([expect.objectContaining({ link: expect.stringContaining(`/#/file/${id}?baseField=`) })]);
    await followMention(reader, id);
    await ada.bringToFront();
    await choose(false, 0);
    await expect.poll(async () => (await rows())[0].values.Team).toEqual([group.id]);
    await expect(notice(ada)).toContainText("Grace Hopper", { timeout: 15_000 });
    await expect.poll(() => officeMentions(reader, id), { timeout: 40_000 }).toHaveLength(2);

    await call(ada, "office.mention.preference.set", { quiet: true });
    lookups.length = 0;
    await ada.reload();
    await saved(ada, 60_000);
    await expect.poll(() => lookups).toEqual(expect.arrayContaining([
      expect.objectContaining({ kinds: ["person"], ids: [grace] }),
      expect.objectContaining({ kinds: ["group"], ids: [group.id] }),
    ]));
    expect(lookups.every(input => input.ids?.length === 1)).toBe(true);
    for (const [row, key] of [[0, "Tab"], [1, "Shift+Tab"]] as const) {
      const search = await openPicker(true, row);
      await search.fill("Ada");
      await expect(ada.getByRole("option", { name: "Ada Lovelace", exact: true })).toBeVisible();
      await search.press(key);
      await ada.mouse.click(1000, 600);
      await saved(ada, 20_000);
    }
    const unchanged = await rows();
    expect(unchanged[0].values.Owner).toBe(grace);
    expect(unchanged[1].values.Owner).toBeFalsy();
    await choose(true, 1);
    await expect.poll(async () => (await rows())[1].values.Owner).toBe(grace);
    await choose(false, 1);
    await expect.poll(async () => (await rows())[1].values).toMatchObject({ Owner: grace, Team: [group.id] });
    await pastTheDelay(ada);
    expect(await officeMentions(reader, id)).toHaveLength(2);
    expect(await officeMentions(hedy, id)).toEqual([]);
  } finally {
    ada.off("request", recordLookup);
    await call(ada, "office.mention.preference.set", { quiet: original.quiet });
  }
});
