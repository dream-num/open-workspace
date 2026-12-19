import { expect, test, type Locator, type Page } from "@playwright/test";
import type { IDocumentBody } from "@univerjs/core";
import { api, call, closeAccounts, prepareAccounts, visit } from "./support/accounts";
import { menu, saved } from "./support/workspace";

/*
 * @ in the comments of the editors (MN3, decision 0094, points 1, 2 and 5), on the server with accounts: in the draft of
 * a new thread, of a reply and of an edited comment, the workspace's own people panel opens, its keys are taken before
 * the comment's editor, and the pick is the comment's own mention of the person. Nobody is told of a draft; once it is
 * sent the author sees the platform's notice with Undo, and the person is told after the organization's delay. Someone
 * who may only comment mentions people like anyone.
 */

interface Listed { notifications: { title: string; app: string; category: string }[] }
interface Threads { threads: { threadId: string; comments: { commentId: string; replyToCommentId?: string; author: { id: string }; text: string; mentions: { person: { id: string } }[] }[] }[] }

const DELAY_KEY = "notifications.mention.delaySeconds";
const DELAY_SECONDS = 12;
const notice = (page: Page) => page.getByTestId("mention-notice");
const panel = (page: Page) => page.getByTestId("office-mention-panel");
const person = (page: Page, name: RegExp) => panel(page).getByRole("option", { name });
const idOf = async (page: Page): Promise<string> => (await (await page.request.get(api("session"))).json()).principal.user.id;
const version = async (hedy: Page) => (await call<{ key: string; own?: { version: number } }[]>(hedy, "admin.setting.list", { scope: "organization" }))
  .find((setting) => setting.key === DELAY_KEY)?.own?.version ?? 0;
const told = async (page: Page) => (await call<Listed>(page, "notifications.notification.list", { limit: 100 })).notifications
  .filter((entry) => entry.app === "office" && entry.category === "mention").map((entry) => entry.title);
async function clear(page: Page) {
  const { notifications } = await call<{ notifications: { id: string }[] }>(page, "notifications.notification.list", { limit: 100 });
  if (notifications.length) await call(page, "notifications.notification.remove", { ids: notifications.map((entry) => entry.id) });
}
const pastTheDelay = (page: Page) => page.waitForTimeout(DELAY_SECONDS * 1000 + 3000);
/** The comments of a document as they are kept: each one's words, without the space after a last mention, and whom it mentions. */
const kept = async (page: Page, id: string) => (await call<Threads>(page, "office.comment.list", { id })).threads
  .map((thread) => thread.comments.map((comment) => ({ text: comment.text.trim(), mentions: comment.mentions.map((mention) => mention.person.id) })));
/** A thread's card, in the side panel or beside its place. */
const card = (page: Page, text: string): Locator => page.locator('[id^="PANEL-"], [id^="CELL-"]').filter({ hasText: text }).filter({ visible: true }).first();
/**
 * Opens the side panel of comments. A document opened with its caret in a commented text opens the panel itself, and the
 * button closes it then: it is pressed again where the two met. A board and a smart table have a button of the SDK's too.
 */
async function openComments(page: Page) {
  const title = page.locator('[data-u-comp="sidebar"]').getByText("Comments", { exact: true });
  await expect(async () => {
    if (!await title.isVisible()) await page.getByRole("button", { name: "Comments", exact: true }).first().click();
    await expect(title).toBeVisible({ timeout: 2000 });
  }).toPass({ timeout: 20_000 });
}
/** Opens a thread by its words and puts the caret in its reply field, which is drawn once the thread is open. */
async function reply(thread: Locator, text: string) {
  await thread.getByText(text).first().click();
  await thread.locator("canvas").last().click();
}

let accounts: Page[];
const originallyQuiet: Page[] = [];
let ada: string, grace: string;
test.beforeAll(async ({ browser }, info) => {
  info.setTimeout(120_000);
  accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [hedy, adaPage, gracePage] = accounts;
  // These notification assertions require opt-in even when the test directory retained an earlier choice.
  for (const page of [adaPage, gracePage]) {
    if ((await call<{ quiet: boolean }>(page, "office.mention.preference.get")).quiet) {
      originallyQuiet.push(page);
      await call(page, "office.mention.preference.set", { quiet: false });
    }
  }
  ada = await idOf(adaPage);
  grace = await idOf(gracePage);
  await call(hedy, "admin.setting.change", { key: DELAY_KEY, value: DELAY_SECONDS, expectedVersion: await version(hedy) });
});
test.afterAll(async () => {
  if (accounts?.[0]) await call(accounts[0], "admin.setting.change", { key: DELAY_KEY, expectedVersion: await version(accounts[0]) }).catch(() => {});
  try {
    for (const page of originallyQuiet) await call(page, "office.mention.preference.set", { quiet: true });
  } finally {
    originallyQuiet.length = 0;
    await closeAccounts(accounts ?? []);
  }
});

test("Docs: someone who may only comment mentions a person in a new thread; the panel's keys send nothing and keep the draft, nobody is told before it is sent, and the mention reaches the other's editor", async () => {
  test.setTimeout(180_000);
  const [, adaPage, gracePage] = accounts;
  await clear(adaPage);
  const doc = await call<{ id: string }>(adaPage, "office.document.create", { kind: "doc", name: `Reviewed ${Date.now()}`, text: "Office acceptance paragraph" });
  await call(adaPage, "drive.access.grant", { id: doc.id, subject: { kind: "user", id: grace }, role: "commenter" });
  await visit(gracePage, `#/file/${doc.id}`);
  await saved(gracePage, 120_000);
  await gracePage.locator(".univer-host canvas:visible").last().click({ position: { x: 550, y: 100 } });
  for (const _ of "Office acceptance paragraph") await gracePage.keyboard.press("ArrowLeft");
  for (const _ of "Office") await gracePage.keyboard.press("Shift+ArrowRight");
  await gracePage.getByRole("button", { name: "Insert comment", exact: true }).click();
  const send = gracePage.getByRole("button", { name: "Comment", exact: true });
  await expect(send).toBeVisible();

  // Escape closes the panel and nothing else; the arrows move in it; Enter picks, and breaks no line.
  await gracePage.keyboard.type("Ask @lov");
  await expect(person(gracePage, /Ada Lovelace/)).toBeVisible({ timeout: 15_000 });
  await gracePage.keyboard.press("Escape");
  await expect(panel(gracePage)).toHaveCount(0);
  await expect(send).toBeVisible();
  for (const _ of "@lov") await gracePage.keyboard.press("Backspace");
  await gracePage.keyboard.type("@ada");
  await expect(person(gracePage, /Ada Lovelace/)).toBeVisible({ timeout: 15_000 });
  await gracePage.keyboard.press("ArrowDown");
  await gracePage.keyboard.press("ArrowUp");
  await gracePage.keyboard.press("Enter");
  await expect(panel(gracePage)).toHaveCount(0);
  await expect(send, "picking a person sends nothing").toBeVisible();
  // Backspace takes the space after the mention, then the mention whole.
  for (const _ of ["the space", "the mention"]) await gracePage.keyboard.press("Backspace");
  // Enter while a word is composed is the input method's: it picks nobody. What it composed is searched for then.
  await gracePage.keyboard.type("@ad");
  await expect(person(gracePage, /Ada Lovelace/)).toBeVisible({ timeout: 15_000 });
  const keys = await gracePage.context().newCDPSession(gracePage);
  // Both "ad" and "ada" match Ada. Wait for the committed text's results before picking her.
  const composed = gracePage.waitForResponse((response) => response.url() === api("capabilities/organization.people.search")
    && response.request().postDataJSON()?.query === "ada");
  await keys.send("Input.imeSetComposition", { text: "a", selectionStart: 1, selectionEnd: 1 });
  await keys.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 229 });
  await expect(person(gracePage, /Ada Lovelace/), "the panel is still open").toBeVisible();
  await keys.send("Input.insertText", { text: "a" });
  await composed;
  await expect(person(gracePage, /Ada Lovelace/)).toBeVisible({ timeout: 15_000 });
  await gracePage.keyboard.press("Enter");
  await expect(panel(gracePage)).toHaveCount(0);
  await gracePage.keyboard.type("first");
  // A draft: nobody is mentioned yet.
  await gracePage.waitForTimeout(1500);
  await expect(notice(gracePage)).toHaveCount(0);
  expect(await kept(gracePage, doc.id)).toEqual([]);

  await send.click();
  await expect.poll(() => kept(gracePage, doc.id), { timeout: 20_000 }).toEqual([[{ text: "Ask @Ada Lovelace first", mentions: [ada] }]]);
  await expect(notice(gracePage)).toContainText(/^Ada Lovelace will be notified in \d+ seconds?/, { timeout: 15_000 });
  await expect.poll(() => told(adaPage), { timeout: 40_000 }).toEqual(["Grace Hopper mentioned you in a comment"]);

  const root = (await call<Threads>(adaPage, "office.comment.list", { id: doc.id })).threads[0].comments[0];
  const selection = async () => {
    const response = await adaPage.request.get(api("files/" + doc.id + "/content"));
    expect(response.status()).toBe(200);
    const { dataStream, customDecorations } = (await response.json()).body as IDocumentBody;
    return customDecorations?.filter((mark) => mark.id === root.commentId).map((mark) => dataStream.slice(mark.startIndex, mark.endIndex + 1)) ?? [];
  };
  await expect.poll(selection, { timeout: 15_000 }).toEqual(["Office"]);

  // Ada's editor shows the mention as one, and so does Grace's after it is opened again.
  for (const page of [adaPage, gracePage]) {
    await visit(page, "#/files");
    await visit(page, `#/file/${doc.id}`);
    await saved(page, 60_000);
    await openComments(page);
    const thread = card(page, "Ask");
    const mention = thread.getByRole("button", { name: "@Ada Lovelace", exact: true });
    const profile = page.getByRole("dialog", { name: "Ada Lovelace", exact: true });
    if (page === adaPage) await mention.hover();
    else await mention.focus();
    await expect(profile.locator(".pc-name")).toHaveText("Ada Lovelace");
    await expect(mention).toHaveAttribute("aria-expanded", "true");
    await mention.press("Escape");
    await expect(profile).toHaveCount(0);
    await expect(mention).toHaveAttribute("aria-expanded", "false");
  }
  const author = card(adaPage, "Ask").getByRole("button", { name: "Grace Hopper", exact: true }).first();
  await author.hover();
  const profile = adaPage.getByRole("dialog", { name: "Grace Hopper", exact: true });
  await expect(profile.locator(".pc-name")).toHaveText("Grace Hopper");
  await author.focus();
  await author.press("Escape");
  await expect(profile).toHaveCount(0);
  await expect.poll(selection).toEqual(["Office"]);
  // Her own thread is hers to delete, with commenting alone.
  await card(gracePage, "Ask").hover();
  await card(gracePage, "Ask").getByRole("button", { name: "More options", exact: true }).first().click();
  await gracePage.getByRole("button", { name: "Delete", exact: true }).filter({ visible: true }).first().click();
  await expect.poll(() => kept(adaPage, doc.id), { timeout: 20_000 }).toEqual([]);
  await expect.poll(selection, { timeout: 15_000 }).toEqual([]);
});

test("Silent mentions follow the author across Office files and keep the choice made on insertion", async () => {
  test.setTimeout(150_000);
  const [, author, reader] = accounts;
  const preference = (page: Page) => call<{ quiet: boolean }>(page, "office.mention.preference.get", {});
  const original = await preference(author);
  const toggle = panel(author).getByRole("switch", { name: "Silent mentions" });
  const mentions = async (id: string) => (await call<{ mentions: { withoutNotifying?: true }[] }>(author, "office.mention.list", { id })).mentions;
  await clear(reader);
  try {
    await call(author, "office.mention.preference.set", { quiet: false });
    const doc = await call<{ id: string }>(author, "office.document.create", { kind: "doc", name: "Site plan" });
    await call(author, "drive.access.grant", { id: doc.id, subject: { kind: "user", id: grace }, role: "viewer" });
    await visit(author, `#/file/${doc.id}`);
    await saved(author, 90_000);
    await author.locator(".univer-host canvas:visible").last().click({ position: { x: 600, y: 200 } });
    await author.keyboard.type("Reviewed by @hop");
    await expect(person(author, /Grace Hopper/)).toBeVisible({ timeout: 15_000 });
    await expect(toggle).not.toBeChecked();
    await toggle.click();
    await expect(toggle).toBeChecked();
    await expect(toggle).toBeEnabled();
    await expect(person(author, /Grace Hopper/)).toHaveAttribute("aria-selected", "true");
    await author.keyboard.press("Enter");
    await expect.poll(() => mentions(doc.id), { timeout: 15_000 }).toMatchObject([{ withoutNotifying: true }]);
    expect(await preference(author)).toEqual({ quiet: true });
    expect(await preference(reader)).toEqual({ quiet: false });

    const sheet = await call<{ id: string }>(reader, "office.document.create", { kind: "sheet", name: "Visit schedule", rows: [["Date"]] });
    await call(reader, "drive.access.grant", { id: sheet.id, subject: { kind: "user", id: ada }, role: "commenter" });
    await call(reader, "office.comment.add", { id: sheet.id, cell: "A1", text: "Who can attend?" });
    await visit(author, `#/file/${sheet.id}`);
    await saved(author, 90_000);
    await openComments(author);
    const thread = author.locator('[id^="PANEL-"]').filter({ hasText: "Who can attend?" }).first();
    const root = thread.locator("[data-comment-id]").first();
    const send = thread.locator('button[data-u-comp="button"]').filter({ hasText: /^Reply$/ });
    await root.hover();
    await root.getByRole("button", { name: "Reply", exact: true }).click();
    await expect(send).toBeEnabled();
    await author.keyboard.type("I can attend. @gra");
    await expect(toggle).toBeChecked();
    await author.keyboard.press("Alt+m");
    await expect(toggle).not.toBeChecked();
    await expect(toggle).toBeEnabled();
    await author.keyboard.press("Escape");
    for (const _ of "@gra") await author.keyboard.press("Backspace");
    await send.click();
    await expect.poll(() => mentions(sheet.id)).toMatchObject([{ withoutNotifying: true }]);
    await pastTheDelay(author);
    expect(await told(reader)).toEqual([]);

    await visit(author, `#/file/${sheet.id}`);
    await saved(author, 90_000);
    await openComments(author);
    await root.hover();
    await root.getByRole("button", { name: "Reply", exact: true }).click();
    await expect(send).toBeEnabled();
    await thread.locator("canvas:visible").last().click();
    await author.keyboard.press("ControlOrMeta+a");
    await author.keyboard.type("Please confirm @hop");
    await expect(person(author, /Grace Hopper/)).toBeVisible({ timeout: 15_000 });
    await expect(toggle).not.toBeChecked();
    // Keep typing while the real access check is in flight.
    const resume = Promise.withResolvers<void>();
    await author.route(api("capabilities/drive.file.access.check"), async (route) => {
      await resume.promise;
      await route.continue();
    }, { times: 1 });
    try {
      await person(author, /Grace Hopper/).click();
      await author.keyboard.type("today");
    } finally { resume.resolve(); }
    await expect(panel(author)).toHaveCount(0);
    await author.keyboard.type(".");
    await send.click();
    await expect.poll(async () => (await kept(author, sheet.id))[0].at(-1)).toEqual({ text: "Please confirm @Grace Hopper today.", mentions: [grace] });
    await expect.poll(() => told(reader), { timeout: 40_000 }).toEqual(["Ada Lovelace mentioned you in a comment"]);
  } finally {
    await call(author, "office.mention.preference.set", original);
  }
});

test("Sheets: the owner can resolve and reopen a thread after another person's reply", async () => {
  test.setTimeout(120_000);
  const [owner, commenter] = accounts;
  const { id } = await call<{ id: string }>(owner, "office.document.create", { kind: "sheet", name: "Visit estimates", rows: [["Rail"]] });
  await call(owner, "drive.access.grant", { id, subject: { kind: "user", id: ada }, role: "commenter" });
  const { threadId } = await call<{ threadId: string }>(owner, "office.comment.add", { id, cell: "A1", text: "Both trips?" });
  await call(commenter, "office.comment.reply", { id, threadId, text: "Yes, both trips." });

  await visit(owner, `#/file/${id}`);
  await saved(owner, 60_000);
  await openComments(owner);
  const thread = owner.locator(`[id^="PANEL-"][id$="-${threadId}"]`);
  const resolve = thread.getByRole("button", { name: "Mark as resolved and hide discussion", exact: true });
  const reopen = thread.getByRole("button", { name: "Re-open", exact: true });
  const resolved = async () => (await call<{ threads: { resolved: boolean }[] }>(commenter, "office.comment.list", { id, threadId })).threads[0].resolved;
  await expect(resolve.locator("svg")).toBeVisible();
  await resolve.hover();
  await expect(owner.getByRole("tooltip").filter({ hasText: "Mark as resolved" })).toHaveCount(1);
  await resolve.click();
  await expect(reopen.locator("svg")).toBeVisible();
  await expect.poll(resolved).toBe(true);
  await reopen.click();
  await expect(resolve).toBeVisible();
  await expect.poll(resolved).toBe(false);
});

test("Sheets: another account and a fresh page show the exact reply being answered, even after removing the prefilled mention", async () => {
  test.setTimeout(150_000);
  const [hedy, adaPage, gracePage] = accounts;
  const { id } = await call<{ id: string }>(hedy, "office.document.create", { kind: "sheet", name: "Cost review", rows: [["Estimate"]] });
  for (const user of [ada, grace]) await call(hedy, "drive.access.grant", { id, subject: { kind: "user", id: user }, role: "commenter" });
  const { threadId } = await call<{ threadId: string }>(hedy, "office.comment.add", { id, cell: "A1", text: "Cost review" });
  await call(hedy, "office.comment.add", { id, cell: "B2", text: "Other review" });
  const first = await call<{ commentId: string }>(adaPage, "office.comment.reply", { id, threadId, text: "First estimate" });
  const second = await call<{ commentId: string }>(adaPage, "office.comment.reply", { id, threadId, text: "Second estimate" });
  async function open(page: Page) {
    await visit(page, `#/file/${id}`);
    await saved(page, 60_000);
    await openComments(page);
  }
  const thread = (page: Page) => page.locator(`[id^="PANEL-"][id$="-${threadId}"]`);
  for (const page of [adaPage, gracePage]) await open(page);
  const selected = thread(gracePage).locator(`[data-comment-id="${second.commentId}"]`);
  await selected.hover();
  await selected.getByRole("button", { name: "Reply", exact: true }).click();
  await thread(gracePage).locator("canvas").last().click();
  await gracePage.keyboard.press(process.platform === "darwin" ? "Meta+a" : "Control+a");
  await gracePage.keyboard.type("Approved estimate");
  await thread(gracePage).getByRole("button", { name: "Reply", exact: true }).last().click();
  const comments = async () => (await call<Threads>(adaPage, "office.comment.list", { id, threadId })).threads[0].comments;
  await expect.poll(async () => (await comments()).at(-1)).toMatchObject({ author: { id: grace }, text: "Approved estimate", mentions: [], replyToCommentId: second.commentId });
  const { commentId } = (await comments()).at(-1)!;
  const row = (page: Page) => thread(page).locator(`[data-comment-id="${commentId}"]`);
  const quote = (page: Page) => row(page).locator(`[data-reply-to-comment-id="${second.commentId}"]`);
  await expect(quote(adaPage)).toContainText("Second estimate");
  await open(gracePage);
  await expect(quote(gracePage)).toContainText("Second estimate");
  await quote(gracePage).click();
  await expect(selected).toHaveAttribute("data-reply-highlight", "true");
  await expect(thread(gracePage).locator("[data-reply-highlight]")).toHaveCount(1);
  await expect(thread(gracePage).locator("[data-comment-id]")).toHaveCount(4);
  await call(adaPage, "office.comment.delete", { id, threadId, commentId: second.commentId });
  await open(gracePage);
  await expect(quote(gracePage)).toContainText("Deleted comment");
  await expect(quote(gracePage).locator("[data-reply-jump]")).toHaveCount(0);
  await expect(row(gracePage)).toContainText("Approved estimate");

  const abandoned = thread(gracePage).locator(`[data-comment-id="${first.commentId}"]`);
  await abandoned.hover();
  await abandoned.getByRole("button", { name: "Reply", exact: true }).click();
  await card(gracePage, "Other review").getByText("Other review", { exact: true }).click();
  await reply(thread(gracePage), "Cost review");
  await gracePage.keyboard.type("General update");
  await thread(gracePage).getByRole("button", { name: "Reply", exact: true }).last().click();
  await expect.poll(async () => (await comments()).at(-1)?.text).toBe("General update");
  expect((await comments()).at(-1)?.replyToCommentId).toBeUndefined();
});

test("Sheets: a person picked with the mouse in a new thread is taken back by Undo and not told; one picked in a reply is told once", async () => {
  test.setTimeout(240_000);
  const [, adaPage, gracePage] = accounts;
  await clear(gracePage);
  const book = await call<{ id: string }>(adaPage, "office.document.create", { kind: "sheet", name: `Budget ${Date.now()}`, rows: [["Owner"]] });
  await call(adaPage, "drive.access.grant", { id: book.id, subject: { kind: "user", id: grace }, role: "viewer" });
  await visit(adaPage, `#/file/${book.id}`);
  await saved(adaPage, 120_000);
  await adaPage.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]').click({ position: { x: 90, y: 34 } });
  await menu(adaPage, "Insert", "Comment");
  const send = adaPage.getByRole("button", { name: "Comment", exact: true });
  await expect(send).toBeVisible();
  await adaPage.keyboard.type("Check with @gra");
  await person(adaPage, /Grace Hopper/).click();
  await expect(panel(adaPage)).toHaveCount(0);
  await expect(send, "picking a person leaves the draft open").toBeVisible();
  await adaPage.keyboard.type("soon");
  await send.click();
  await expect.poll(() => kept(adaPage, book.id), { timeout: 20_000 }).toEqual([[{ text: "Check with @Grace Hopper soon", mentions: [grace] }]]);
  await notice(adaPage).getByRole("button", { name: "Undo" }).click({ timeout: 15_000 });
  await expect.poll(() => kept(adaPage, book.id), { timeout: 20_000 }).toEqual([[{ text: "Check with soon", mentions: [] }]]);
  await pastTheDelay(adaPage);
  expect(await told(gracePage)).toEqual([]);

  // A quick confirmation after changing the search must not pick the previous person or submit the reply.
  await openComments(adaPage);
  await reply(card(adaPage, "Check with soon"), "Check with soon");
  await adaPage.keyboard.type("@ada");
  await expect(person(adaPage, /Ada Lovelace/)).toBeVisible();
  const pending = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const search = api("capabilities/organization.people.search");
  await adaPage.route(search, async route => {
    if (route.request().postDataJSON()?.query === "gra") {
      pending.resolve();
      await release.promise;
    }
    await route.continue();
  });
  try {
    for (const key of "ada") await adaPage.keyboard.press("Backspace");
    await adaPage.keyboard.type("gra");
    await pending.promise;
    await adaPage.keyboard.press("Enter");
    await expect(person(adaPage, /Ada Lovelace/)).toHaveCount(0);
    await expect(panel(adaPage)).toBeVisible();
    release.resolve();
    await expect(person(adaPage, /Grace Hopper/)).toBeVisible({ timeout: 15_000 });
  } finally {
    release.resolve();
    await adaPage.unroute(search);
  }
  await adaPage.keyboard.press("Tab");
  await expect(panel(adaPage)).toHaveCount(0);
  await adaPage.keyboard.type("please");
  await card(adaPage, "Check with soon").getByRole("button", { name: "Reply", exact: true }).last().click();
  await expect.poll(() => kept(adaPage, book.id), { timeout: 20_000 }).toEqual([[{ text: "Check with soon", mentions: [] }, { text: "@Grace Hopper please", mentions: [grace] }]]);
  await expect.poll(() => told(gracePage), { timeout: 40_000 }).toEqual(["Ada Lovelace mentioned you in a comment"]);

  await gracePage.bringToFront();
  await visit(gracePage, "#/files");
  await gracePage.getByRole("button", { name: /^Notifications: [1-9]/ }).click();
  const opened = gracePage.waitForEvent("popup");
  await gracePage.getByRole("list", { name: "Notifications" }).getByText("Ada Lovelace mentioned you in a comment").click();
  const editor = await opened;
  await expect(editor.locator('[data-u-comp="sidebar"] [data-comment-active="true"]')).toContainText("please", { timeout: 20_000 });
  await editor.close();
  await expect(gracePage).toHaveURL(/#\/files$/);
});

test("an edited comment tells only whom it newly names; the SDK's own Reply button mentions the comment's author", async () => {
  test.setTimeout(180_000);
  const [, adaPage, gracePage] = accounts;
  await clear(gracePage);
  await clear(adaPage);
  const book = await call<{ id: string }>(adaPage, "office.document.create", { kind: "sheet", name: `Edited ${Date.now()}`, rows: [["Owner"]] });
  await call(adaPage, "drive.access.grant", { id: book.id, subject: { kind: "user", id: grace }, role: "commenter" });
  await call(adaPage, "office.comment.add", { id: book.id, cell: "B2", text: "Who owns this?" });
  await visit(adaPage, `#/file/${book.id}`);
  await saved(adaPage, 120_000);
  await openComments(adaPage);
  const thread = card(adaPage, "Who owns this?");
  await thread.hover();
  await thread.getByRole("button", { name: "More options", exact: true }).first().click();
  await adaPage.getByRole("button", { name: "Edit", exact: true }).filter({ visible: true }).first().click();
  await adaPage.keyboard.press(process.platform === "darwin" ? "Meta+ArrowRight" : "End");
  await adaPage.keyboard.type(" @hop");
  await expect(person(adaPage, /Grace Hopper/)).toHaveAttribute("aria-selected", "true", { timeout: 15_000 });
  await adaPage.keyboard.press("Enter");
  await adaPage.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => kept(adaPage, book.id), { timeout: 20_000 }).toEqual([[{ text: "Who owns this? @Grace Hopper", mentions: [grace] }]]);
  await expect.poll(() => told(gracePage), { timeout: 40_000 }).toEqual(["Ada Lovelace mentioned you in a comment"]);
  // Edited again, the comment keeps its mention, and Grace is not told a second time.
  const mentioning = card(adaPage, "Who owns this?");
  await mentioning.hover();
  await mentioning.getByRole("button", { name: "More options", exact: true }).first().click();
  await adaPage.getByRole("button", { name: "Edit", exact: true }).filter({ visible: true }).first().click();
  await adaPage.keyboard.press(process.platform === "darwin" ? "Meta+ArrowRight" : "End");
  await adaPage.keyboard.type("today");
  await adaPage.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => kept(adaPage, book.id), { timeout: 20_000 }).toEqual([[{ text: "Who owns this? @Grace Hopper today", mentions: [grace] }]]);
  await pastTheDelay(adaPage);
  expect(await told(gracePage)).toHaveLength(1);

  await visit(gracePage, `#/file/${book.id}`);
  await saved(gracePage, 60_000);
  await openComments(gracePage);
  const read = card(gracePage, "Who owns this?");
  await read.getByText("Who owns this?").hover();
  await read.getByRole("button", { name: "Reply", exact: true }).first().click();
  await gracePage.keyboard.type("I do");
  await read.getByRole("button", { name: "Reply", exact: true }).last().click();
  await expect.poll(async () => (await kept(adaPage, book.id))[0][1], { timeout: 20_000 }).toEqual({ text: "@Ada Lovelace I do", mentions: [ada] });
  await expect.poll(() => told(adaPage), { timeout: 40_000 }).toEqual(["Grace Hopper mentioned you in a comment"]);
});

test("Slides, boards and smart tables: @ works in their comments too, and Escape closes the panel before it closes a draft", async () => {
  test.setTimeout(240_000);
  const [, adaPage] = accounts;
  const deck = await call<{ id: string }>(adaPage, "office.document.create", { kind: "slide", name: `Pitch ${Date.now()}`, slides: [{ title: "Opening" }] });
  const { slides: [slide] } = await call<{ slides: { id: string; elements: { id: string }[] }[] }>(adaPage, "office.slide.read", { id: deck.id });
  const board = await call<{ id: string }>(adaPage, "office.document.create", { kind: "board", name: `Ideas ${Date.now()}` });
  const { added: [sticky] } = await call<{ added: string[] }>(adaPage, "office.board.add", { id: board.id, items: [{ type: "sticky", text: "Idea" }] });
  const table = await call<{ id: string }>(adaPage, "office.document.create", { kind: "base", name: `Tasks ${Date.now()}` });
  const { records: [record] } = await call<{ records: { id: string }[] }>(adaPage, "office.base.write", { id: table.id, records: [{ values: { Name: "Call" } }] });
  for (const [id, place] of [[deck.id, { pageId: slide.id, elementId: slide.elements[0].id }], [board.id, { elementId: sticky }], [table.id, { recordId: record.id }]] as const) {
    await call(adaPage, "drive.access.grant", { id, subject: { kind: "user", id: grace }, role: "viewer" });
    await call(adaPage, "office.comment.add", { id, ...place, text: "Is this right?" });
    await visit(adaPage, `#/file/${id}`);
    await saved(adaPage, 120_000);
    await openComments(adaPage);
    const thread = card(adaPage, "Is this right?");
    await reply(thread, "Is this right?");
    await adaPage.keyboard.type("@gra");
    await expect(person(adaPage, /Grace Hopper/)).toBeVisible({ timeout: 15_000 });
    await adaPage.keyboard.press("Escape");
    await expect(panel(adaPage)).toHaveCount(0);
    for (const _ of "@gra") await adaPage.keyboard.press("Backspace");
    await adaPage.keyboard.type("@hopp");
    await expect(person(adaPage, /Grace Hopper/)).toHaveAttribute("aria-selected", "true", { timeout: 15_000 });
    await adaPage.keyboard.press("Enter");
    await expect(panel(adaPage)).toHaveCount(0);
    await adaPage.keyboard.type("knows");
    await thread.getByRole("button", { name: "Reply", exact: true }).last().click();
    await expect.poll(() => kept(adaPage, id), { timeout: 20_000 }).toEqual([[{ text: "Is this right?", mentions: [] }, { text: "@Grace Hopper knows", mentions: [grace] }]]);
  }
});
