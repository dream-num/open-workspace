import { expect, test, type Page, type Response } from "@playwright/test";
import { api, call, closeAccounts, make, PAGE, prepareAccounts, remove, visit } from "./support/accounts";
import { menu, menuItem, row } from "./support/workspace";

/*
 * Office's pictures as parts of their document's Drive file (OD2, step 3; decision 0093): a picture inserted into a
 * Doc and a Sheet through the editors' own Insert › Image is a part of the file, renders again after a reload, renders
 * in a copy made in Drive, is seen by a viewer and not read by its address by someone without access. Through the API
 * on both databases: apps/api/src/office-pictures.test.ts.
 */

// A picture of 8 by 8 red pixels.
const RED = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGO4IyeHFTEMLQkAid1GAXiz9RcAAAAASUVORK5CYII=", "base64");

/** Waits for the bytes of the picture `name` read as a part of the document `unit`, as the editor draws it. */
const drawn = (page: Page, name: string, unit: string) => page.waitForResponse((response: Response) =>
  response.url().includes(`/universer-api/file/${name}/download?unitID=${unit}`) && response.status() === 200, { timeout: 60_000 });

/** Inserts the red picture through a menu path that opens the browser's file chooser, and answers the part's name. */
async function insertPicture(page: Page, ...path: string[]) {
  const chooser = page.waitForEvent("filechooser");
  const uploaded = page.waitForResponse((response) => response.url().includes("/universer-api/stream/file/upload"));
  await menu(page, ...path);
  await (await chooser).setFiles({ name: "red.png", mimeType: "image/png", buffer: RED });
  const answer = await uploaded;
  expect(answer.status()).toBe(200);
  return (await answer.json() as { FileId: string }).FileId;
}

const saved = (page: Page) => expect(page.locator(".save-status")).toContainText("Saved to Drive", { timeout: 60_000 });
const partNames = async (page: Page, id: string) => (await call<{ name: string; size: number; mediaType: string }[]>(page, "drive.file.part.list", { id })).map((part) => part.name);

test("OD2-AT-17: a picture inserted in a Doc and a Sheet is a part of the file, renders after a reload and in a copy, for a viewer too, and not for someone without access", async ({ browser }) => {
  test.setTimeout(300_000);
  const [hedy, ada, grace] = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const made: string[] = [];
  try {
    const stamp = Date.now();
    const doc = await make(hedy, "doc", `Site photos ${stamp}`);
    const sheet = await make(hedy, "sheet", `Site costs ${stamp}`);
    made.push(doc, sheet);

    // A Doc: Insert › Image › Upload from computer. The picture is uploaded for the document and kept as its part.
    await visit(hedy, `#/file/${doc}`);
    await saved(hedy);
    await hedy.locator(".univer-host canvas:visible").last().click({ position: { x: 320, y: 100 } });
    const inDoc = await insertPicture(hedy, "Insert", "Image", "Upload from computer");
    await saved(hedy);
    expect(await partNames(hedy, doc)).toEqual([inDoc]);
    // After a reload the document draws it from its part, its address naming the document.
    const again = drawn(hedy, inDoc, doc);
    await hedy.reload();
    const read = await again;
    expect(read.headers()["content-type"]).toBe("image/png");
    expect(Buffer.from(await read.body()).equals(RED)).toBe(true);

    // A Sheet: Insert › Image › Insert image over cells.
    await visit(hedy, `#/file/${sheet}`);
    await saved(hedy);
    const inSheet = await insertPicture(hedy, "Insert", "Image", "Insert image over cells");
    await saved(hedy);
    expect(await partNames(hedy, sheet)).toEqual([inSheet]);
    const inGrid = drawn(hedy, inSheet, sheet);
    await hedy.reload();
    await inGrid;

    // A copy made in Drive owns the picture as its own part, and draws it from there.
    await visit(hedy, "#/files");
    await hedy.getByRole("radio", { name: "List layout" }).click();
    await row(hedy, `Site photos ${stamp}`).click({ button: "right" });
    const copied = hedy.waitForResponse((response) => response.url().endsWith(`/files/${doc}/copy`) && response.request().method() === "POST");
    await menuItem(hedy, "Make a copy").click();
    const copy = (await (await copied).json() as { id: string }).id;
    made.push(copy);
    await expect(row(hedy, `Copy of Site photos ${stamp}`)).toBeVisible();
    expect(await partNames(hedy, copy)).toEqual([inDoc]);
    const inCopy = drawn(hedy, inDoc, copy);
    await visit(hedy, `#/file/${copy}`);
    await inCopy;

    // A viewer sees it.
    const members = await call<{ userId: string; name: string }[]>(hedy, "organization.member.list");
    const adaId = members.find((member) => member.name === "Ada Lovelace")!.userId;
    await call(hedy, "drive.access.grant", { id: doc, subject: { kind: "user", id: adaId }, role: "viewer" });
    const seen = drawn(ada, inDoc, doc);
    await visit(ada, `#/file/${doc}`);
    await seen;

    // Grace may not read the document: its picture's address, signed or not, gives her nothing.
    for (const path of [`file/${inDoc}/sign-url?unitID=${doc}`, `file/${inDoc}/download?unitID=${doc}`]) {
      const refused = await grace.request.get(`${PAGE}/universer-api/${path}`);
      expect(refused.status()).toBe(403);
    }
    expect((await grace.request.post(api("capabilities/drive.file.part.get"), { data: { id: doc, name: inDoc } })).ok()).toBe(false);
  } finally {
    for (const id of made) await remove(hedy, id).catch(() => undefined);
    await closeAccounts([hedy, ada, grace]);
  }
});
