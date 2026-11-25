import { expect, test, type Page } from "@playwright/test";
import { api, call, closeAccounts, make, PAGE, prepareAccounts, remove, visit } from "./support/accounts";
import { securityKey, useSecurityKey } from "./support/authenticator";
import { madeSheet, saved, startEmpty, tool } from "./support/workspace";

/*
 * Drafts kept on a conflict (EN1; ENT-001, ENT-002; EAT-09), as the person meets them. Two tabs of one sheet: one tab's
 * change is held on its way to the server while the other restores an earlier version, so the first meets the SDK's
 * conflict with a change the server never took. What it held is kept as the person's draft beside the file, offered,
 * compared, and kept as a copy. The Finance sheet keeps no draft anywhere (ENT-025): refused to a browser nobody
 * approved, and in one an approver approved, where it opens, the same conflict between two tabs keeps nothing in the
 * browser's storage or on the server once its tabs close. The server's side is apps/api/src/drafts.test.ts.
 */

/** Every key of the page's storage, every IndexedDB database's name and every key in them, as text. */
async function storedIn(page: Page) {
  return page.evaluate(async () => {
    const databases = indexedDB.databases ? (await indexedDB.databases()).map((entry) => entry.name ?? "") : [];
    const keys: string[] = [];
    for (let index = 0; index < localStorage.length; index++) keys.push(`${localStorage.key(index)}=${localStorage.getItem(localStorage.key(index)!)}`);
    for (let index = 0; index < sessionStorage.length; index++) keys.push(`${sessionStorage.key(index)}=${sessionStorage.getItem(sessionStorage.key(index)!)}`);
    const values: string[] = [];
    for (const name of databases) {
      const db = await new Promise<IDBDatabase>((resolve, reject) => { const open = indexedDB.open(name); open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error); });
      for (const store of Array.from(db.objectStoreNames)) {
        const all = await new Promise<unknown[]>((resolve) => { const read = db.transaction(store).objectStore(store).getAllKeys(); read.onsuccess = () => resolve(read.result); read.onerror = () => resolve([]); });
        values.push(...all.map((key) => `${name}/${store}/${String(key)}`));
      }
      db.close();
    }
    const cached = "caches" in window ? await Promise.all((await caches.keys()).map(async (name) => (await (await caches.open(name)).keys()).map((request) => request.url))) : [];
    return [...databases, ...keys, ...values, ...cached.flat()].join("\n");
  });
}

/** Holds a tab's changes on their way to the server, as on a network that stalls; answers what lets them go. */
async function holdChanges(page: Page) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  await page.route((url) => url.pathname.includes("/universer-api/comb"), async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await released;
    await route.abort();
  });
  return release;
}

/** In another tab of the file, restores the version the file was made with, which the first tab cannot follow. */
async function restoreFirstVersion(other: Page) {
  await other.getByRole("button", { name: "Version history", exact: true }).click();
  await expect(other.getByText("Edit History").first()).toBeVisible({ timeout: 20_000 });
  await other.getByText("Workbook created", { exact: true }).last().click();
  await other.getByRole("button", { name: "Restore this version" }).first().click();
  await other.getByRole("button", { name: "Confirm", exact: true }).click();
}

const canvas = (page: Page) => page.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]');
const A3 = { x: 76, y: 81 };

test.describe("one person", () => {
  test.beforeEach(startEmpty);

  test("EAT-09: a conflict between two tabs of an ordinary sheet keeps the draft and offers it to compare and keep as a copy", async ({ page, context, request }) => {
    test.setTimeout(150_000);
    const { book } = await madeSheet(request);
    // A second version to go back to.
    await tool(request, "office_sheet_write", { id: book.id, cell: "A5", rows: [["Second"]] });
    await page.goto(`/#/file/${book.id}`);
    await saved(page);
    const other = await context.newPage();
    await other.goto(`/#/file/${book.id}`);
    await saved(other);

    // The first tab's change does not reach the server: its submission waits, as on a network that stalls.
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    await page.route((url) => url.pathname.includes("/universer-api/comb"), async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await released;
      await route.abort();
    });
    await canvas(page).click({ position: A3 });
    await page.keyboard.type("Mine");
    await page.keyboard.press("Enter");
    await expect(page.locator(".save-status")).toContainText("Saving", { timeout: 20_000 });

    // The other tab restores the version before the program's: the first tab cannot follow with its change waiting.
    await other.getByRole("button", { name: "Version history", exact: true }).click();
    await expect(other.getByText("Edit History").first()).toBeVisible({ timeout: 20_000 });
    // The version before the program's is the workbook as made; the program's is the current one, which cannot be restored.
    await other.getByText("Workbook created", { exact: true }).last().click();
    await other.getByRole("button", { name: "Restore this version" }).first().click();
    await other.getByRole("button", { name: "Confirm", exact: true }).click();

    // The first tab keeps what it held as a draft beside the file, says so, and offers the choices.
    const dialog = page.getByRole("dialog", { name: "Your changes are kept as a draft" });
    await expect(dialog).toBeVisible({ timeout: 45_000 });
    await expect(dialog).toContainText("This file changed somewhere else while you were editing it");
    const drafts = await tool(request, "drive_draft_list", { id: book.id }) as { fileId: string; reason: string }[];
    expect(drafts.map((draft) => [draft.fileId, draft.reason])).toEqual([[book.id, "conflict"]]);
    for (const name of ["Compare", "Download my changes", "Keep mine as a copy", "Later", "Keep theirs"]) {
      await expect(dialog.getByRole("button", { name, exact: true })).toBeEnabled();
    }
    // Compared with the file: the cell the tab changed, with what each holds.
    await dialog.getByRole("button", { name: "Compare", exact: true }).click();
    const compared = dialog.getByRole("table", { name: "Your draft compared with the file" });
    await expect(compared.getByRole("row").filter({ hasText: "Sheet1!A3" })).toContainText("Mine");
    await dialog.getByRole("button", { name: "Later", exact: true }).click();
    await expect(page.getByRole("region", { name: "Your draft" })).toContainText("You have a draft of this file");
    release();
    await page.close();

    // The draft is the server's, not the tab's: the file opened again offers it.
    const again = await context.newPage();
    await again.goto(`/#/file/${book.id}`);
    const offer = again.getByRole("region", { name: "Your draft" });
    await expect(offer).toContainText("You have a draft of this file", { timeout: 30_000 });
    await offer.getByRole("button", { name: "Review", exact: true }).click();
    const review = again.getByRole("dialog", { name: "Your changes are kept as a draft" });
    await review.getByRole("button", { name: "Keep mine as a copy", exact: true }).click();
    // The copy opens, named after the file; the draft is gone and the file stays as the other tab left it.
    await expect(again.getByLabel("File name", { exact: true })).toHaveValue("Budget (my changes)", { timeout: 30_000 });
    await saved(again, 60_000);
    expect(await tool(request, "drive_draft_list", { id: book.id })).toEqual([]);
    const files = await tool(request, "drive_file_list", {}) as { id: string; name: string }[];
    const copy = files.find((file) => file.name === "Budget (my changes)")!;
    expect(JSON.stringify(await tool(request, "drive_file_read", { id: copy.id }))).toContain("Mine");
    expect(JSON.stringify(await tool(request, "drive_file_read", { id: book.id }))).not.toContain("Mine");
  });
});

test("EAT-09: the Finance sheet keeps no draft, on the server or in the browser", async ({ browser }) => {
  test.setTimeout(120_000);
  const [hedy, ada] = await prepareAccounts(browser, "Ada Lovelace");
  const made: string[] = [];
  try {
    const drive = await call<{ id: string }>(hedy, "drive.drive.create", { name: `Finance ${Date.now()}` });
    made.push(drive.id);
    const members = await call<{ userId: string; name: string }[]>(hedy, "organization.member.list");
    const adaId = members.find((member) => member.name === "Ada Lovelace")!.userId;
    await call(hedy, "drive.drive.member.add", { id: drive.id, userId: adaId, role: "contentManager" });
    const finance = await make(ada, "sheet", "Finance sheet", drive.id);
    await call(hedy, "authorization.protection.set", { resource: { type: "drive.file", id: drive.id } });

    // What an editor of the Finance sheet would hand over on a conflict is refused, with the reason.
    const refused = await ada.request.post(api("capabilities/drive.draft.keep"), { data: { id: finance, content: { id: finance, sheets: {} }, reason: "conflict" } });
    expect(refused.status()).toBe(403);
    expect(((await refused.json()) as { message: string }).message).toBe("protected: a protected file keeps no draft, in the browser or on the server");
    expect(await call(ada, "drive.draft.list", { id: finance })).toEqual([]);

    // Opened in this browser it is refused, and the page keeps nothing of it once the tab is gone.
    await visit(ada, `#/file/${finance}`);
    await expect(ada.getByText("protected: open it in an approved browser", { exact: false })).toBeVisible({ timeout: 60_000 });
    await expect(ada.getByRole("region", { name: "Your draft" })).toHaveCount(0);
    await visit(ada, "#/files");
    const stored = await ada.evaluate(async () => {
      const names = indexedDB.databases ? (await indexedDB.databases()).map((entry) => entry.name ?? "") : [];
      const keys = [...Array(localStorage.length).keys()].map((index) => `${localStorage.key(index)}=${localStorage.getItem(localStorage.key(index)!)}`);
      return [...names, ...keys].join("\n");
    });
    expect(stored).not.toContain(finance);
  } finally {
    for (const id of made) await call(hedy, "authorization.protection.remove", { resource: { type: "drive.file", id } }).catch(() => undefined);
    for (const id of made) await remove(hedy, id).catch(() => undefined);
    await closeAccounts([hedy, ada]);
  }
});

test("EAT-09: a conflict between two tabs of the Finance sheet, in an approved browser, leaves nothing in the browser or on the server", async ({ browser }) => {
  test.setTimeout(240_000);
  const [hedy, ada] = await prepareAccounts(browser, "Ada Lovelace");
  const made: string[] = [];
  try {
    // Ada's browser has her security key, for the one WebAuthn check that ties her to the browser's key.
    await useSecurityKey(ada.context(), securityKey());
    const drive = await call<{ id: string }>(hedy, "drive.drive.create", { name: `Finance ${Date.now()}` });
    made.push(drive.id);
    const members = await call<{ userId: string; name: string }[]>(hedy, "organization.member.list");
    const adaId = members.find((member) => member.name === "Ada Lovelace")!.userId;
    await call(hedy, "drive.drive.member.add", { id: drive.id, userId: adaId, role: "contentManager" });
    // The Finance sheet, made and then changed by a program before the drive is protected: two versions to go between.
    const book = await call<{ id: string }>(ada, "office.document.create", { kind: "sheet", name: "Finance sheet", folder: drive.id, rows: [["Item", "Cost"], ["Pens", 1.5]] });
    await call(ada, "office.sheet.write", { id: book.id, cell: "A5", rows: [["Second"]] });
    await call(hedy, "authorization.protection.set", { resource: { type: "drive.file", id: drive.id } });

    // Ada asks for this browser on her account's security page; an administrator approves it.
    await visit(ada, `#/security?protect=drive.file:${drive.id}`);
    const section = ada.getByRole("region", { name: "Browsers for protected files" });
    await section.getByRole("button", { name: "Ask for approval", exact: true }).click();
    await expect(section.getByRole("status")).toHaveText("Asked. An approver will approve this browser.", { timeout: 30_000 });
    const { browsers } = await call<{ browsers: { key: string; user: string }[] }>(hedy, "authorization.approval.list", { state: "pending" });
    const asked = browsers.find((entry) => entry.user === adaId)!;
    await call(hedy, "authorization.approval.approve", { key: asked.key, user: adaId });

    // The sheet opens here, in two tabs.
    await visit(ada, `#/file/${book.id}`);
    await saved(ada, 60_000);
    // A page from browser.newPage() owns its context, which takes no newPage(): the second tab is opened by the first,
    // as a person opens one, and shares its storage.
    const [other] = await Promise.all([ada.context().waitForEvent("page"), ada.evaluate((url) => { window.open(url, "_blank"); }, `${PAGE}/#/file/${book.id}`)]);
    await other.waitForLoadState();
    await saved(other, 60_000);

    // The first tab's change waits on its way to the server while the other restores the first version.
    const release = await holdChanges(ada);
    await canvas(ada).click({ position: A3 });
    await ada.keyboard.type("Mine");
    await ada.keyboard.press("Enter");
    await expect(ada.locator(".save-status")).toContainText("Saving", { timeout: 20_000 });
    await restoreFirstVersion(other);

    // The first tab says its changes are kept nowhere, and offers nothing that would keep them.
    const dialog = ada.getByRole("dialog", { name: "Your changes could not be saved" });
    await expect(dialog).toBeVisible({ timeout: 45_000 });
    await expect(dialog).toContainText("This file is protected, so your changes are not kept anywhere: not in this browser and not on the server.");
    for (const name of ["Compare", "Download my changes", "Keep mine as a copy", "Later"]) await expect(dialog.getByRole("button", { name, exact: true })).toHaveCount(0);
    expect(await call(ada, "drive.draft.list", { id: book.id })).toEqual([]);
    await expect(ada.getByRole("region", { name: "Your draft" })).toHaveCount(0);
    await dialog.getByRole("button", { name: "Keep theirs", exact: true }).click();
    release();

    // Once the sheet's tabs are gone, nothing of it is in the browser's storage, its caches or on the server. The first
    // tab is the browser's first page, whose closing would end the profile: it leaves the sheet for Drive instead.
    await other.close();
    await visit(ada, "#/files");
    await ada.waitForLoadState("networkidle");
    expect(await storedIn(ada)).not.toContain(book.id);
    expect(await call(ada, "drive.draft.list", { id: book.id })).toEqual([]);
  } finally {
    for (const id of made) await call(hedy, "authorization.protection.remove", { resource: { type: "drive.file", id } }).catch(() => undefined);
    for (const id of made) await remove(hedy, id).catch(() => undefined);
    await closeAccounts([hedy, ada]);
  }
});
