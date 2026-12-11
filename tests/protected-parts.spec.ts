import { expect, test, type Page } from "@playwright/test";
import { call, closeAccounts, make, prepareAccounts, remove, sessionUserId, visit } from "./support/accounts";
import { menu, saved } from "./support/workspace";

/*
 * Protected parts of a document (PP1, decision 0095), as two people with accounts see them: in Sheets and in Docs the
 * file's owner protects a part in the editor, an editor of the file cannot change it and is refused a whole copy with
 * the part named, asks for access, and works in it once the owner names them with the workspace's picker of people.
 * What programs see, and every other editor, is tested with the server (apps/api/src/protected-parts*.test.ts).
 */

let accounts: Page[];
test.beforeAll(async ({ browser }) => { accounts = await prepareAccounts(browser, "Grace Hopper", "Ada Lovelace"); });
test.afterAll(async () => { await closeAccounts(accounts ?? []); });

interface Listed { parts: { id: string; name: string; kind: string; people?: { name: string }[] }[] }
const parts = async (page: Page, file: string) => (await call<Listed>(page, "office.part.list", { file })).parts;
const cell = async (page: Page, id: string, range: string) => (await call<{ values: unknown[][] }>(page, "office.sheet.read", { id, range: `${range}:${range}` })).values[0]?.[0];
const typeInto = async (page: Page, position: { x: number; y: number }, text: string) => {
  await page.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]').click({ position });
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
};
const A1 = { x: 76, y: 35 };
const A4 = { x: 76, y: 104 };

/** File › Protected parts: the owner names someone on a part with the picker of people. */
async function nameOn(page: Page, part: string, person: string) {
  await menu(page, "File", "Protected parts");
  const dialog = page.getByRole("dialog", { name: "Protected parts" });
  const row = dialog.getByRole("listitem", { name: part });
  await row.getByRole("combobox", { name: "Add people or groups" }).fill(person.split(" ")[0]);
  await row.getByRole("option", { name: new RegExp(person) }).click();
  await expect(row.getByRole("list", { name: "People who can change it" })).toContainText(person);
  return dialog;
}

/** File › Make a copy, refused for a protected part: the dialog names it and asks for access to it. */
async function refusedCopy(page: Page, part: string) {
  await menu(page, "File", "Make a copy");
  const dialog = page.getByRole("dialog", { name: "This file has protected parts" });
  await expect(dialog.getByRole("listitem").filter({ hasText: part })).toBeVisible();
  return dialog;
}

test("Sheets: a range the owner protects is closed to another editor, who asks for it and gets it (PP1-AT-06)", async () => {
  test.setTimeout(180_000);
  const [hedy, grace] = accounts;
  const name = `Budget ${Date.now()}`;
  const id = await make(hedy, "sheet", name);
  try {
    await call(hedy, "office.sheet.write", { id, cell: "A1", rows: [["Total", 100]] });
    await call(hedy, "drive.access.grant", { id, subject: { kind: "user", id: await sessionUserId(grace) }, role: "editor" });
    await visit(hedy, `#/file/${id}`);
    await saved(hedy, 60_000);
    await hedy.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]').click({ position: A1 });
    await menu(hedy, "Data", "Protect sheets and ranges");
    await hedy.getByRole("button", { name: "Add new permission" }).click();
    await hedy.getByPlaceholder("Enter permission description").fill("Totals");
    await test.info().attach("sheets-panel.png", { contentType: "image/png", body: await hedy.screenshot() });
    await hedy.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect.poll(async () => (await parts(hedy, id)).map((part) => [part.kind, part.name])).toEqual([["sheet.range", "Totals"]]);

    await visit(grace, `#/file/${id}`);
    await saved(grace, 60_000);
    // The first key is refused, with the reason; Enter would close the alert again.
    await grace.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]').click({ position: A1 });
    await grace.keyboard.press("M");
    const alert = grace.getByRole("dialog").filter({ hasText: "The range is protected" });
    await expect(alert).toBeVisible();
    await test.info().attach("sheets-refused.png", { contentType: "image/png", body: await grace.screenshot() });
    await alert.getByRole("button", { name: "ok" }).click();
    await expect(alert).toBeHidden();
    await typeInto(grace, A4, "Beside it");
    await expect.poll(() => cell(hedy, id, "A4")).toBe("Beside it");
    expect(await cell(hedy, id, "A1")).toBe("Total");

    const refused = await refusedCopy(grace, "Totals");
    await refused.getByRole("button", { name: "Ask for access" }).click();
    await expect(refused.getByText("Asked for access.")).toBeVisible();
    await test.info().attach("copy-refused.png", { contentType: "image/png", body: await grace.screenshot() });
    await refused.getByRole("button", { name: "Close" }).click();

    const dialog = await nameOn(hedy, "Totals", "Grace Hopper");
    await test.info().attach("protected-parts.png", { contentType: "image/png", body: await hedy.screenshot() });
    await dialog.getByRole("button", { name: "Close" }).click();
    // Grace's open editor learns of it without a reload.
    await expect(async () => {
      await typeInto(grace, A1, "Ours");
      expect(await cell(hedy, id, "A1")).toBe("Ours");
    }).toPass({ timeout: 60_000, intervals: [2000] });
  } finally { await remove(hedy, id); }
});

test("Sheets: an editor who protects a range names people on it and removes the protection, and whom they name does neither (PP1-AT-03)", async () => {
  test.setTimeout(180_000);
  const [hedy, grace, ada] = accounts;
  const id = await make(hedy, "sheet", `Forecast ${Date.now()}`);
  try {
    for (const page of [grace, ada]) await call(hedy, "drive.access.grant", { id, subject: { kind: "user", id: await sessionUserId(page) }, role: "editor" });
    await visit(grace, `#/file/${id}`);
    await saved(grace, 60_000);
    await grace.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]').click({ position: A1 });
    await menu(grace, "Data", "Protect sheets and ranges");
    await grace.getByRole("button", { name: "Add new permission" }).click();
    await grace.getByPlaceholder("Enter permission description").fill("Outlook");
    await grace.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect.poll(async () => (await parts(grace, id)).map((part) => part.name)).toEqual(["Outlook"]);

    // Hers: her own name stays on it, and Ada's is added and can be taken off again.
    const dialog = await nameOn(grace, "Outlook", "Ada Lovelace");
    const row = dialog.getByRole("listitem", { name: "Outlook" });
    await expect(row.getByRole("button", { name: "Take Ada Lovelace off" })).toBeVisible();
    await expect(row.getByRole("button", { name: "Take Grace Hopper off" })).toHaveCount(0);
    await test.info().attach("maker-parts.png", { contentType: "image/png", body: await grace.screenshot() });

    // Ada can edit the protected cells. Grace manages the people and the protection.
    await visit(ada, `#/file/${id}`);
    await saved(ada, 60_000);
    await expect(async () => {
      await typeInto(ada, A1, "Ada's");
      expect(await cell(hedy, id, "A1")).toBe("Ada's");
    }).toPass({ timeout: 60_000, intervals: [2000] });
    await menu(ada, "File", "Protected parts");
    const namedPart = ada.getByRole("dialog", { name: "Protected parts" }).getByRole("listitem", { name: "Outlook" });
    await expect(namedPart).toContainText("You can change it");
    await expect(namedPart.getByRole("button", { name: /Remove|Take/ })).toHaveCount(0);
    await expect(namedPart.getByRole("combobox", { name: "Add people or groups" })).toHaveCount(0);
    await test.info().attach("named-parts.png", { contentType: "image/png", body: await ada.screenshot() });

    await row.getByRole("button", { name: "Remove the protection of Outlook" }).click();
    await expect(dialog.getByText("Outlook")).toHaveCount(0);
    expect(await parts(hedy, id)).toEqual([]);
  } finally { await remove(hedy, id); }
});

test("Docs: a section the owner protects is closed to another editor until the owner names them (PP1-AT-06)", async () => {
  test.setTimeout(180_000);
  const [hedy, grace] = accounts;
  const id = await make(hedy, "doc", `Brief ${Date.now()}`);
  const text = async () => JSON.stringify(await call(hedy, "office.doc.read", { id }));
  try {
    await call(hedy, "drive.access.grant", { id, subject: { kind: "user", id: await sessionUserId(grace) }, role: "editor" });
    await visit(hedy, `#/file/${id}`);
    await saved(hedy, 60_000);
    const typeAt = async (page: Page, words: string) => {
      await page.locator('.univer-host canvas').first().click({ position: { x: 720, y: 170 } });
      await page.keyboard.type(words);
    };
    await typeAt(hedy, "Agreed terms. ");
    await expect.poll(text).toContain("Agreed terms.");
    // The editor's list of sections opens the workspace's dialog, where a new protection names nobody but its maker.
    await menu(hedy, "Tools", "Protect sections");
    await hedy.getByRole("button", { name: "Protect or change" }).first().click();
    await expect(hedy.getByRole("radio", { name: "Only you and the file's owner" })).toBeChecked();
    await test.info().attach("doc-dialog.png", { contentType: "image/png", body: await hedy.screenshot() });
    await hedy.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(async () => (await parts(hedy, id)).map((part) => part.kind)).toEqual(["doc.section"]);

    await visit(grace, `#/file/${id}`);
    await saved(grace, 60_000);
    await typeAt(grace, "Not agreed. ");
    await grace.waitForTimeout(3000);
    await test.info().attach("doc-refused.png", { contentType: "image/png", body: await grace.screenshot() });
    expect(await text()).not.toContain("Not agreed.");

    // The file's owner passes every part, in an editor opened afresh too.
    await visit(hedy, `#/file/${id}`);
    await saved(hedy, 60_000);
    await expect(async () => {
      await typeAt(hedy, "As agreed. ");
      expect(await text()).toContain("As agreed.");
    }).toPass({ timeout: 60_000, intervals: [2000] });

    const [part] = await parts(hedy, id);
    const dialog = await nameOn(hedy, part.name || "Unnamed protected part", "Grace Hopper");
    await dialog.getByRole("button", { name: "Close" }).click();
    // Named, she writes in the same place.
    await visit(grace, `#/file/${id}`);
    await saved(grace, 60_000);
    await expect(async () => {
      await typeAt(grace, "Countersigned. ");
      expect(await text()).toContain("Countersigned.");
    }).toPass({ timeout: 60_000, intervals: [2000] });
  } finally { await remove(hedy, id); }
});

const others = [
  { kind: "slide", seed: ["office.slide.add", { slides: [{ title: "Results", body: "Up" }] }], object: (read: any) => ({ kind: "slide.page", id: read.slides.at(-1).id }) },
  { kind: "base", seed: ["office.base.write", { records: [{ values: { Name: "First" } }] }], object: (read: any) => ({ kind: "base.record", id: read.records[0].id }) },
  { kind: "board", seed: ["office.board.add", { items: [{ type: "sticky", text: "Agreed" }] }], object: (read: any) => ({ kind: "board.element", id: read.elements[0].id }) },
] as const;
test("Slides, smart tables and whiteboards ask for each protected part as itself, and each person gets their own answer (PP1-AT-08)", async () => {
  test.setTimeout(240_000);
  const [hedy, grace] = accounts;
  const who = await sessionUserId(grace);
  const made: string[] = [];
  try {
    for (const { kind, seed, object } of others) {
      const id = await make(hedy, kind, `Protected ${kind} ${Date.now()}`);
      made.push(id);
      await call(hedy, seed[0], { id, ...seed[1] });
      await call(hedy, "drive.access.grant", { id, subject: { kind: "user", id: who }, role: "editor" });
      const part = await call<{ id: string }>(hedy, "office.part.protect", { file: id, object: object(await call(hedy, `office.${kind}.read`, { id })), name: "Agreed" });
      for (const [page, allowed] of [[hedy, true], [grace, false]] as const) {
        const answered = page.waitForResponse(async (response) => response.url().includes("/batch_allowed") && (response.request().postData() ?? "").includes(part.id), { timeout: 90_000 });
        await visit(page, `#/file/${id}`);
        const { objectActions } = await (await answered).json() as { objectActions: { objectID: string; actions: { action: number; allowed: boolean }[] }[] };
        // 1 is the SDK's UnitAction.Edit.
        expect(objectActions.find(({ objectID }) => objectID === part.id)?.actions.find(({ action }) => action === 1)?.allowed, kind).toBe(allowed);
      }
      await menu(grace, "File", "Protected parts");
      await expect(grace.getByRole("dialog", { name: "Protected parts" }).getByRole("listitem", { name: "Agreed" })).toContainText("You can't change it");
      await test.info().attach(`${kind}-parts.png`, { contentType: "image/png", body: await grace.screenshot() });
    }
  } finally { await remove(hedy, ...made); }
});
