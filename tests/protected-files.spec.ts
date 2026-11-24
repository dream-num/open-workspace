import { expect, test } from "@playwright/test";
import { api, call, closeAccounts, make, prepareAccounts, remove, visit } from "./support/accounts";

/*
 * Protected files in approved browsers (EN2), as people see them. A browser cannot use WebAuthn at an IP address,
 * which is where these tests run, so approving a browser is tested through HTTP with a software authenticator
 * (apps/api/src/protected-files.test.ts); here: protecting a shared drive in Admin, a protected file's mark and what
 * it offers in Drive, the account's security page asking for approval, and that a protected sheet leaves nothing in
 * the browser's storage while an ordinary one keeps its offline copy (EAT-09).
 */

test("an administrator protects a shared drive in Admin; Drive marks its files and offers to ask for this browser", async ({ browser }) => {
  test.setTimeout(120_000);
  const [hedy, ada] = await prepareAccounts(browser, "Ada Lovelace");
  const made: string[] = [];
  try {
    const drive = await call<{ id: string }>(hedy, "drive.drive.create", { name: `Finance ${Date.now()}` });
    made.push(drive.id);
    const members = await call<{ userId: string; name: string }[]>(hedy, "organization.member.list");
    const adaId = members.find((member) => member.name === "Ada Lovelace")!.userId;
    await call(hedy, "drive.drive.member.add", { id: drive.id, userId: adaId, role: "contentManager" });
    const budget = await make(ada, "sheet", "Budget 2027", drive.id);

    // Admin › Security › Protected files.
    await visit(hedy, "#/admin");
    await hedy.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "Protected files", exact: true }).click();
    await expect(hedy.getByRole("heading", { name: "Protected files", level: 1 })).toBeVisible();
    await hedy.getByLabel("Shared drive, folder or spreadsheet", { exact: true }).selectOption(drive.id);
    await expect(hedy.getByLabel("Verify again after (hours)", { exact: true })).toHaveValue("16");
    await expect(hedy.getByLabel("Approval lasts (days)", { exact: true })).toHaveValue("90");
    await expect(hedy.getByRole("checkbox", { name: "Verify again for every export" })).toBeChecked();
    await hedy.getByRole("button", { name: "Protect", exact: true }).click();
    const places = hedy.getByRole("table", { name: "Protected places" });
    await expect(places.getByRole("row").filter({ hasText: "Finance" })).toBeVisible();

    // Ada's Drive names the sheet, marks it, and the content is refused to this unapproved browser.
    const refused = await ada.request.get(api(`files/${budget}/content`));
    expect(refused.status()).toBe(403);
    expect(((await refused.json()) as { message: string }).message).toBe("protected: open it in an approved browser");
    await visit(ada, `#/project/${drive.id}`);
    const item = ada.getByRole("row", { name: "Budget 2027" }).or(ada.getByRole("gridcell", { name: "Budget 2027" })).first();
    await expect(item).toBeVisible();
    await expect(item.getByRole("img", { name: "Protected: opens only in an approved browser" })).toBeVisible();
    await ada.getByLabel("Actions for Budget 2027", { exact: true }).click();
    await ada.getByRole("menuitem", { name: "Ask to open in this browser", exact: true }).click();
    // The account's security page asks for this browser, for the shared drive.
    await expect(ada).toHaveURL(new RegExp(`#/security\\?protect=drive\\.file:${drive.id}`));
    const section = ada.getByRole("region", { name: "Browsers for protected files" });
    await expect(section.getByRole("heading", { name: "Ask to open protected files in this browser" })).toBeVisible();
    await expect(section.getByRole("button", { name: "Ask for approval", exact: true })).toBeVisible();
    await expect(section.getByText("No browser of yours asked to open protected files.")).toBeVisible();

    await hedy.getByRole("button", { name: /^Remove protection from / }).first().click();
    await expect(places).toHaveCount(0);
  } finally {
    for (const id of made) await call(hedy, "authorization.protection.remove", { resource: { type: "drive.file", id } }).catch(() => undefined);
    for (const id of made) await remove(hedy, id).catch(() => undefined);
    await closeAccounts([hedy, ada]);
  }
});

test("EAT-09: a protected sheet leaves nothing in the browser's storage; an ordinary one keeps its offline copy", async ({ browser }) => {
  test.setTimeout(120_000);
  const [hedy, ada] = await prepareAccounts(browser, "Ada Lovelace");
  const made: string[] = [];
  /** Every key of the page's storage and every IndexedDB database's name, as text. */
  const stored = async () => ada.evaluate(async () => {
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
    return [...databases, ...keys, ...values].join("\n");
  });
  try {
    const drive = await call<{ id: string }>(hedy, "drive.drive.create", { name: `Finance ${Date.now()}` });
    made.push(drive.id);
    const members = await call<{ userId: string; name: string }[]>(hedy, "organization.member.list");
    const adaId = members.find((member) => member.name === "Ada Lovelace")!.userId;
    await call(hedy, "drive.drive.member.add", { id: drive.id, userId: adaId, role: "contentManager" });
    const ordinary = await make(ada, "sheet", "Ordinary", null);
    made.push(ordinary);
    const finance = await make(ada, "sheet", "Finance sheet", drive.id);
    await call(hedy, "authorization.protection.set", { resource: { type: "drive.file", id: drive.id } });

    // The ordinary sheet opens and edits, as before.
    await visit(ada, `#/file/${ordinary}`);
    await expect(ada.locator(".save-status")).toContainText("Saved to Drive", { timeout: 60_000 });

    // The Finance sheet is refused here, and nothing of it is in the browser after its tab closes.
    await visit(ada, `#/file/${finance}`);
    await expect(ada.getByText("protected: open it in an approved browser", { exact: false })).toBeVisible({ timeout: 60_000 });
    await visit(ada, "#/files");
    expect(await stored()).not.toContain(finance);
    const response = await ada.request.get(api(`files/${finance}/content`));
    expect(response.headers()["cache-control"]).toBe("private, no-store");
  } finally {
    for (const id of made) await call(hedy, "authorization.protection.remove", { resource: { type: "drive.file", id } }).catch(() => undefined);
    for (const id of made) await remove(hedy, id).catch(() => undefined);
    await closeAccounts([hedy, ada]);
  }
});
