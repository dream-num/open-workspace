import { expect, test, type Page } from "@playwright/test";
import { api, call, closeAccounts, prepareAccounts, visit } from "./support/accounts";
import { downloadSnapshot, saved } from "./support/workspace";

/*
 * @ in the text of the editors (MN2, decision 0094, points 1, 2 and 4), on the server with accounts. Ada types @ in a
 * document's body and in a cell, picks Grace from the workspace's own panel, and the mention is a field with Grace's id;
 * she sees the platform's notice with Undo, and Undo takes the mention out of the text as well as off Grace's list.
 * Left in place, Grace's bell shows it after the organization's delay; the mention survives reopening and is in a second
 * person's editor. In a cell that is a formula, the panel does not open.
 */

interface Listed { notifications: { title: string; app: string; category: string; link?: string }[] }
interface Mentions { mentions: { person: { id: string; name: string }; place: string; cell?: string }[] }

const DELAY_KEY = "notifications.mention.delaySeconds";
const DELAY_SECONDS = 8;
const notice = (page: Page) => page.getByTestId("mention-notice");
const panel = (page: Page) => page.getByTestId("office-mention-panel");
const idOf = async (page: Page): Promise<string> => (await (await page.request.get(api("session"))).json()).principal.user.id;
const version = async (hedy: Page) => (await call<{ key: string; own?: { version: number } }[]>(hedy, "admin.setting.list", { scope: "organization" }))
  .find((setting) => setting.key === DELAY_KEY)?.own?.version ?? 0;
const officeMentions = async (page: Page) => (await call<Listed>(page, "notifications.notification.list", { limit: 100 })).notifications
  .filter((entry) => entry.app === "office" && entry.category === "mention");
async function clear(page: Page) {
  const { notifications } = await call<{ notifications: { id: string }[] }>(page, "notifications.notification.list", { limit: 100 });
  if (notifications.length) await call(page, "notifications.notification.remove", { ids: notifications.map((entry) => entry.id) });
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
  await call(ada, "drive.access.grant", { id: doc.id, subject: { kind: "user", id: grace }, role: "viewer" });
  await visit(ada, `#/file/${doc.id}`);
  await saved(ada, 120_000);
  await ada.locator(".univer-host canvas:visible").last().click({ position: { x: 600, y: 200 } });

  // @ at the start of a word opens the panel; what follows narrows it; Enter picks.
  await ada.keyboard.type("Ask @gra");
  await expect(panel(ada).getByRole("option", { name: /Grace Hopper/ })).toBeVisible({ timeout: 15_000 });
  await ada.keyboard.press("Enter");
  await expect(panel(ada)).toHaveCount(0);
  await ada.keyboard.type("to review");
  await expect.poll(() => mentioned(ada, doc.id), { timeout: 20_000 }).toEqual([expect.objectContaining({ person: { id: grace, name: "Grace Hopper" }, place: "text" })]);
  await expect(notice(ada)).toContainText(/^Grace Hopper will be notified in \d+ seconds?/, { timeout: 15_000 });

  // Undo: the mention leaves the text, and Grace is never told.
  await notice(ada).getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(() => mentioned(ada, doc.id), { timeout: 20_000 }).toEqual([]);
  await pastTheDelay(ada);
  expect(await officeMentions(gracePage)).toEqual([]);

  // An address is no question, and text that only looks like a mention is none.
  await ada.locator(".univer-host canvas:visible").last().click({ position: { x: 600, y: 200 } });
  await ada.keyboard.press("End");
  await ada.keyboard.type(" mail ada@example.com and @Grace Hopper by hand");
  await expect(panel(ada)).toHaveCount(0);

  // Picked again and left in place: Grace's bell shows it once the delay ends.
  await ada.keyboard.press("Enter");
  await ada.keyboard.type("Thanks @gra");
  await ada.getByRole("option", { name: /Grace Hopper/ }).click();
  await expect(notice(ada)).toContainText(/^Grace Hopper will be notified/, { timeout: 20_000 });
  await visit(gracePage, "#/files");
  await expect(gracePage.getByRole("button", { name: "Notifications: 1 unread", exact: true })).toBeVisible({ timeout: 40_000 });
  expect(await officeMentions(gracePage)).toEqual([expect.objectContaining({ title: "Ada Lovelace mentioned you", link: `/d/${doc.id}` })]);
  await expect(notice(ada)).toHaveCount(0);

  // Reopened, the mention is still the field; in Grace's own editor too.
  await saved(ada, 30_000);
  await visit(ada, `#/file/${doc.id}`);
  await saved(ada, 120_000);
  const field = (snapshot: { data: { body: { dataStream: string; customRanges?: { rangeType: number; properties?: { instruction?: string } }[] } } }) =>
    snapshot.data.body.customRanges?.filter((range) => range.rangeType === 1).map((range) => range.properties?.instruction);
  expect(field(await downloadSnapshot(ada))).toEqual([`APP_MENTION "${encodeURIComponent(grace)}"`]);
  await visit(gracePage, `#/file/${doc.id}`);
  await saved(gracePage, 120_000);
  expect(field(await downloadSnapshot(gracePage))).toEqual([`APP_MENTION "${encodeURIComponent(grace)}"`]);
  await clear(gracePage);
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

  // A2: "Owner @gra", picked, then the cell is committed.
  await canvas.click({ position: { x: 76, y: 58 } });
  await ada.keyboard.type("Owner @gra");
  await expect(panel(ada).getByRole("option", { name: /Grace Hopper/ })).toBeVisible({ timeout: 15_000 });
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
  expect(await officeMentions(gracePage)).toEqual([]);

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
  await ada.keyboard.type("@gra");
  await expect(panel(ada).getByRole("option", { name: /Grace Hopper/ })).toBeVisible({ timeout: 15_000 });
  await ada.keyboard.press("ArrowDown");
  await ada.keyboard.press("ArrowUp");
  await expect(panel(ada).getByRole("option", { name: /Grace Hopper/ })).toHaveAttribute("aria-selected", "true");
  await ada.keyboard.press("Escape");
  await expect(panel(ada)).toHaveCount(0);
  await ada.keyboard.type("c");
  await ada.waitForTimeout(800);
  await expect(panel(ada)).toHaveCount(0);

  // Tab picks, and Grace's editor has the field without reopening.
  await ada.keyboard.type(" and @gra");
  await expect(panel(ada).getByRole("option", { name: /Grace Hopper/ })).toBeVisible({ timeout: 15_000 });
  await ada.keyboard.press("Tab");
  await expect(panel(ada)).toHaveCount(0);
  const fields = async (page: Page) => ((await downloadSnapshot(page)) as { data: { body: { customRanges?: { rangeType: number }[] } } }).data.body.customRanges?.filter((range) => range.rangeType === 1).length ?? 0;
  await expect.poll(() => fields(gracePage), { timeout: 30_000 }).toBe(1);

  // The editor's own Undo takes the pick back within the delay: the mention leaves the text, and the notice goes.
  await ada.keyboard.press("Control+z");
  await expect.poll(() => mentioned(ada, doc.id), { timeout: 30_000 }).toEqual([]);
  await expect(notice(ada)).toHaveCount(0, { timeout: 15_000 });
  expect(await officeMentions(gracePage)).toEqual([]);
  // Redo puts it back before the delay ended: it is held again, the notice returns, and Grace is told once.
  await ada.keyboard.press("Control+y");
  await expect.poll(() => mentioned(ada, doc.id), { timeout: 30_000 }).toEqual([expect.objectContaining({ person: { id: grace, name: "Grace Hopper" } })]);
  await expect(notice(ada)).toContainText(/^Grace Hopper will be notified/, { timeout: 15_000 });
  await expect.poll(() => officeMentions(gracePage), { timeout: 40_000 }).toHaveLength(1);
  await pastTheDelay(ada);
  expect(await officeMentions(gracePage)).toHaveLength(1);
  await clear(gracePage);
});

test("Sheets: a cell whose draft became a formula while it holds a mention is not committed, with the reason", async () => {
  test.setTimeout(150_000);
  const [, ada] = accounts;
  const book = await call<{ id: string }>(ada, "office.document.create", { kind: "sheet", name: `Formula ${Date.now()}` });
  await visit(ada, `#/file/${book.id}`);
  await saved(ada, 120_000);
  await ada.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]').click({ position: { x: 76, y: 58 } });
  await ada.keyboard.type("1+ @gra");
  await expect(panel(ada).getByRole("option", { name: /Grace Hopper/ })).toBeVisible({ timeout: 15_000 });
  await ada.keyboard.press("Enter");
  await ada.keyboard.press("Home");
  await ada.keyboard.type("=");
  await ada.keyboard.press("Enter");
  await expect(ada.getByText("A mention cannot be in a formula. Remove the mention, or write the cell as text.")).toBeVisible({ timeout: 15_000 });
  await ada.keyboard.press("Escape");
  await ada.waitForTimeout(1500);
  expect((await call<{ values: unknown[][] }>(ada, "office.sheet.read", { id: book.id })).values).toEqual([]);
});
