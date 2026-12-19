import { expect, test, type Page } from "@playwright/test";
import { api, call, closeAccounts, make, prepareAccounts, remove, visit } from "./support/accounts";
import { resetPreferences, setLanguage } from "./support/localization";
import { downloadSnapshot, firstSheet, madeSheet, menu, saved, startEmpty, tool } from "./support/workspace";

/*
 * The editors on the collaboration service (W8; modules/office/README.md). A file opened in the workspace is the
 * service's unit: what one person, another tab or a program changes reaches everyone who has it open, the service
 * keeps the versions, and what someone may do there is the workspace's answer, asked again on every change.
 */

const typeInto = async (page: import("@playwright/test").Page, position: { x: number; y: number }, text: string) => {
  await page.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]').click({ position });
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
};
const A1 = { x: 76, y: 35 };
const A2 = { x: 76, y: 58 };

test.describe("one person", () => {
  test.beforeEach(startEmpty);

  test("two tabs of a spreadsheet see each other's edits and comments, a program's arrives while it is open, and the versions open (AT-08)", async ({ page, context, request }) => {
    // Two editors, a program's change and the history take about half a minute on a loaded machine.
    test.setTimeout(90_000);
    const { book, read } = await madeSheet(request);
    await page.goto(`/#/file/${book.id}`);
    await saved(page);
    const other = await context.newPage();
    await other.goto(`/#/file/${book.id}`);
    await saved(other);

    // What one tab types, the other shows, without reloading, and the server has it.
    await typeInto(page, A1, "Shared item");
    await expect.poll(async () => firstSheet(await downloadSnapshot(other))[0]?.[0]?.v, { timeout: 20_000 }).toBe("Shared item");
    expect(await read("A1")).toBe("Shared item");

    // A program writes as a participant: both tabs show it a moment later.
    await tool(request, "office_sheet_write", { id: book.id, cell: "A3", rows: [["Markers", 2]] });
    for (const tab of [page, other]) {
      await expect.poll(async () => firstSheet(await downloadSnapshot(tab))[2]?.[0]?.v, { timeout: 20_000 }).toBe("Markers");
    }
    await saved(page);

    // A comment is kept by the service: the other tab finds it in its comments.
    await page.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]').click({ position: A2 });
    await menu(page, "Insert", "Comment");
    await page.keyboard.type("Check the price");
    await page.getByRole("button", { name: "Comment", exact: true }).click();
    await other.getByRole("button", { name: "Comments", exact: true }).click();
    await expect(other.getByText("Check the price", { exact: true })).toBeVisible({ timeout: 20_000 });

    // Every change is a version of the service's history.
    await page.getByRole("button", { name: "Version history", exact: true }).click();
    await expect(page.getByText("Edit History").first()).toBeVisible();
  });

  // Every product but Sheets draws its history with one shared panel of the SDK, whose words come in packs of their own.
  // Without them the panel shows the ids of its messages.
  for (const [kind, language, title, current] of [
    ["slide", "en-US", "Version history", "Current version"],
    ["slide", "zh-CN", "版本历史记录", "当前版本"],
    ["doc", "en-US", "Version history", "Current version"],
    ["base", "en-US", "Version history", "Current version"],
    ["board", "en-US", "Version history", "Current version"],
  ] as const) {
    test(`the version history of a ${kind} has words in ${language}`, async ({ page, request }) => {
      await resetPreferences({ request });
      await setLanguage(request, language);
      try {
        await page.goto(`/#/${kind}`);
        await page.locator(".ph-template").first().click();
        const open = page.locator(".editor-header-actions").getByRole("button", { name: title, exact: true });
        await expect(open).toBeEnabled({ timeout: 60_000 });
        await open.click();
        await expect(page.getByText(current, { exact: true })).toBeVisible({ timeout: 20_000 });
        await expect(page.getByText(title, { exact: true }).filter({ visible: true }).first()).toBeVisible();
        await expect(page.getByText("edit-history-ui.")).toHaveCount(0);
      } finally {
        await resetPreferences({ request });
      }
    });
  }
});

let accounts: Page[];
let projectId: string | undefined;
let sheetId: string | undefined;
test.beforeAll(async ({ browser }) => { accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper"); });
// A failed assertion must not leave Ada with a collector identity in
// the next project scenario. Playwright runs teardown before a retry.
test.afterEach(async () => {
  const project = projectId, sheet = sheetId;
  projectId = sheetId = undefined;
  try {
    if (project) await call(accounts[1], "projects.project.archive", { projectId: project });
  } finally {
    if (sheet) await remove(accounts[1], sheet);
  }
});
test.afterAll(async () => { await closeAccounts(accounts ?? []); });

test("Grace follows Ada's spreadsheet as a viewer, comments once she may, and is shown out within 5 s of losing access (AT-05, AT-08)", async () => {
  test.setTimeout(180_000);
  const stamp = Date.now();
  const [, ada, grace] = accounts;
  const graceId: string = (await (await grace.request.get(api("session"))).json()).principal.user.id;

  // The comment menu offers project links only to active collectors.
  const project = await call<{ id: string }>(ada, "projects.project.create", { title: `Release ${stamp}` });
  projectId = project.id;
  const sheet = await make(ada, "sheet", `Plan ${stamp}`);
  sheetId = sheet;
  await call(ada, "drive.access.grant", { id: sheet, subject: { kind: "user", id: graceId }, role: "viewer" });
  // A first opening in a new browser loads the editor's code, which takes a while.
  await visit(ada, `#/file/${sheet}`);
  await saved(ada, 60_000);
  await visit(grace, `#/file/${sheet}`);
  await expect(grace.getByText("View only", { exact: true })).toBeVisible({ timeout: 60_000 });
  await saved(grace, 60_000);
  await expect(ada.getByRole("button", { name: "People in this file (1)", exact: true })).toBeVisible();

  // What Ada types reaches Grace while she reads.
  await typeInto(ada, A1, "Shared plan");
  await expect.poll(async () => firstSheet(await downloadSnapshot(grace))[0]?.[0]?.v, { timeout: 20_000 }).toBe("Shared plan");

  // The view-only pill explains the refusal. Grace can keep navigating without dismissing a dialog.
  await grace.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]').click({ position: A2 });
  await grace.keyboard.press("G");
  await grace.keyboard.press("ArrowUp");
  await expect(grace.locator('.univer-host [data-u-comp="defined-name"] input')).toHaveValue("A1");
  await expect(grace.getByRole("dialog")).toHaveCount(0);
  expect(firstSheet(await downloadSnapshot(grace))[1]?.[0]?.v).toBeUndefined();
  const asked = await call<{ values: unknown[][] }>(ada, "office.sheet.read", { id: sheet, range: "A1:A2" });
  expect(asked.values[0]).toEqual(["Shared plan"]);
  expect(asked.values[1]?.[0] ?? null).toBeNull();

  // Made a commenter while she has it open, Grace comments without reopening it, and Ada sees her comment: the
  // service tells her editor to ask again what she may do.
  const askedAgain = grace.waitForResponse((response) => response.url().includes("/universer-api/authz/") && response.request().method() === "POST");
  await call(ada, "drive.access.grant", { id: sheet, subject: { kind: "user", id: graceId }, role: "commenter" });
  await askedAgain;
  await expect(grace.getByText("Comment only", { exact: true })).toBeVisible({ timeout: 10_000 });
  await grace.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]').click({ position: A1 });
  await menu(grace, "Insert", "Comment");
  await grace.keyboard.type("Ship it on Friday?");
  await grace.getByRole("button", { name: "Comment", exact: true }).click();
  await ada.getByRole("button", { name: "Comments", exact: true }).click();
  await expect(ada.getByText("Ship it on Friday?", { exact: true })).toBeVisible({ timeout: 20_000 });

  // The thread she reads is one card: who wrote it and when, her reply and Resolve. What a decision may use it for
  // stays in its More menu, out of the way of people working together.
  const thread = ada.locator('[id^="PANEL-"]').filter({ hasText: "Ship it on Friday?" });
  await thread.getByText("Ship it on Friday?", { exact: true }).click();
  await expect(thread.getByText(/^\d{1,2}:\d{2}\s[AP]M Today$/)).toBeVisible();
  await expect(thread.getByText("Add to project…")).toHaveCount(0);
  await thread.getByRole("button", { name: "More options" }).first().click();
  await expect(ada.getByTestId("office-comment-use-as-evidence").filter({ visible: true })).toHaveCount(1);
  await ada.keyboard.press("Escape");
  await thread.locator("canvas").click();
  await ada.keyboard.type("Friday it is.");
  await thread.getByRole("button", { name: "Reply", exact: true }).last().click();
  await expect(thread.getByText("Friday it is.", { exact: true })).toBeVisible();
  await thread.getByRole("button", { name: "Mark as resolved and hide discussion" }).click();
  await expect(thread.getByRole("button", { name: "Re-open" })).toBeVisible();
  expect((await call<{ values: unknown[][] }>(ada, "office.sheet.read", { id: sheet, range: "A1" })).values).toEqual([["Shared plan"]]);

  // Ada takes the access away: Grace's editor closes within 5 s, without her doing anything.
  await call(ada, "drive.access.revoke", { id: sheet, subject: { kind: "user", id: graceId } });
  await expect(grace.getByText("You no longer have access to this file", { exact: true })).toBeVisible({ timeout: 5_000 });
  expect((await grace.request.post(api(`files/${sheet}/unit`), { data: {} })).status()).toBe(404);
  // A fresh visit must not disclose whether this file ever existed.
  await visit(grace, `#/file/${sheet}`);
  await expect(grace.getByRole("heading", { name: "File unavailable", exact: true })).toBeVisible();
  // Only Grace is put out: Ada keeps working.
  await typeInto(ada, A2, "Still here");
  await expect.poll(async () => (await call<{ values: unknown[][] }>(ada, "office.sheet.read", { id: sheet, range: "A2" })).values, { timeout: 10_000 })
    .toEqual([["Still here"]]);
});

const commentsPanel = (page: Page) => page.locator('[data-u-comp="sidebar"]').getByText("Comments", { exact: true });

async function seeThread(page: Page, text: string) {
  await page.bringToFront();
  const panel = commentsPanel(page);
  if (!await panel.isVisible()) await page.getByRole("button", { name: "Comments", exact: true }).click();
  await expect(panel).toBeVisible();
  await expect(page.getByText(text, { exact: true }).filter({ visible: true }).first()).toBeVisible();
}

for (const kind of ["doc", "slide"] as const) {
  test(`the ${kind} toolbar follows viewer, commenter and editor access in the open session`, async () => {
    test.setTimeout(120_000);
    const [, owner, reviewer] = accounts;
    const { principal } = await (await reviewer.request.get(api("session"))).json();
    const { id } = await call<{ id: string }>(owner, "office.document.create", {
      kind, name: `Review ${kind}`, ...(kind === "doc" ? { text: "Office acceptance paragraph" } : {}),
    });
    const grant = (role: string) => call(owner, "drive.access.grant", { id, subject: { kind: "user", id: principal.user.id }, role });
    try {
      if (kind === "slide") await call(owner, "office.slide.add", { id, slides: [{ layout: "title", title: "Review" }] });
      await grant("viewer");
      await visit(owner, `#/file/${id}`);
      await saved(owner, 30_000);
      await visit(reviewer, `#/file/${id}`);
      await saved(reviewer, 30_000);
      const editing = reviewer.getByRole("button", { name: kind === "doc" ? "Bold" : "New slide", exact: true });
      const addComment = reviewer.getByRole("button", { name: "Insert comment", exact: true });
      await expect(reviewer.getByText("View only", { exact: true })).toBeVisible();
      await expect(editing).toHaveCount(0);
      await expect(addComment).toHaveCount(0);
      const watermark = reviewer.getByRole("menuitem", { name: "Watermark", exact: true });
      await menu(reviewer, "View");
      await expect(watermark).toBeDisabled();
      await reviewer.keyboard.press("Escape");
      const print = reviewer.getByRole("button", { name: "Print", exact: true });
      await expect(print).toBeEnabled();
      if (kind === "slide") await expect(reviewer.getByRole("button", { name: "+ Add slide", exact: true })).toBeHidden();
      if (kind === "doc") await expect(reviewer.getByRole("button", { name: "Editing", exact: true })).toHaveCount(0);
      await grant("commenter");
      await expect(reviewer.getByText("Comment only", { exact: true })).toBeVisible();
      await expect(addComment).toBeEnabled();
      await expect(editing).toHaveCount(0);
      await menu(reviewer, "View");
      await expect(watermark).toBeDisabled();
      await reviewer.keyboard.press("Escape");
      if (kind === "doc") {
        await reviewer.bringToFront();
        const canvas = reviewer.locator(".univer-host canvas:visible").last();
        await canvas.click({ position: { x: 550, y: 100 } });
        await reviewer.keyboard.type("Unpermitted edit");
        await expect(reviewer.getByText("This content is protected. This action is not allowed.")).toHaveCount(0);
        for (let i = 0; i < "Office acceptance paragraph".length; i++) await reviewer.keyboard.press("ArrowLeft");
        // Docs opens the comment at the caret. Leave the initial caret outside the anchor when reopening the file.
        for (const _ of "Office ") await reviewer.keyboard.press("ArrowRight");
        for (const _ of "acceptance") await reviewer.keyboard.press("Shift+ArrowRight");
        await addComment.click();
        const submit = reviewer.getByRole("button", { name: "Comment", exact: true });
        await expect(submit).toBeVisible();
        await reviewer.keyboard.type("Please check this wording");
        await submit.click();
        const text = "Please check this wording";
        await expect(reviewer.getByText(text, { exact: true }).first()).toBeVisible();
        await seeThread(owner, text);
        await owner.getByRole("button", { name: "Comments", exact: true }).click();
        await expect(commentsPanel(owner)).toBeHidden();
        await owner.reload();
        await saved(owner, 30_000);
        await seeThread(owner, text);
        await owner.reload();
        await saved(owner, 30_000);
        await seeThread(owner, text);
        const body = (await downloadSnapshot(owner)).data.body;
        expect(body.dataStream.trim()).toBe("Office acceptance paragraph");
        expect(body.customDecorations).toContainEqual(expect.objectContaining({ startIndex: 7, endIndex: 16 }));
      }
      await grant("editor");
      await expect(editing).toBeEnabled();
      if (kind === "doc") {
        // Docs disables watermark until Univer Docs supports document-level page watermarks.
        await menu(reviewer, "View");
        await expect(watermark).toBeDisabled();
        await reviewer.keyboard.press("Escape");
        // Version history stays open even when the document has thread comments in its changesets.
        await menu(owner, "File", "Version history");
        await expect(owner.getByRole("button", { name: "Restore this version", exact: true })).toBeVisible({ timeout: 15_000 });
        await owner.waitForTimeout(4000);
        await expect(owner.getByRole("button", { name: "Restore this version", exact: true })).toBeVisible();
        await owner.getByRole("button", { name: "Back", exact: true }).click();
      } else {
        // Slides disables watermark until Univer Slides renders presentation-level watermarks visibly.
        await menu(reviewer, "View");
        await expect(watermark).toBeDisabled();
        await reviewer.keyboard.press("Escape");
        await expect(reviewer.getByRole("button", { name: "+ Add slide", exact: true })).toBeVisible();
      }
      await grant("viewer");
      await expect(editing).toHaveCount(0);
      await expect(addComment).toHaveCount(0);
      const { settings } = await call<{ settings: { key: string; version: number }[] }>(owner, "drive.access.get", { id });
      await call(owner, "drive.access.settings.update", {
        id, key: "take_out", value: "editor", expectedVersion: settings.find(setting => setting.key === "take_out")!.version,
      });
      await expect(print).toBeDisabled();
    } finally {
      await visit(reviewer, "#/files");
      await visit(owner, "#/files");
      await remove(owner, id);
    }
  });
}
