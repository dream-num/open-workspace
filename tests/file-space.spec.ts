import { expect, test, type Page, type Response } from "@playwright/test";
import { api, call, closeAccounts, prepareAccounts, remove, visit } from "./support/accounts";
import { menuItem, row } from "./support/workspace";

/*
 * Freeing a file's space by a person's choice (OD2, step 4; issue #1287): the file's details in Drive say how much of
 * it are pictures only older versions use, its owner frees them after a confirmation that says what becomes of older
 * versions, the presentation looks as before, its version history shows the picture as removed, and an editor who does
 * not manage the file finds no such action. Through the API on both databases: apps/api/src/file-space.test.ts.
 */

// Pictures of 8 by 8 pixels, red and blue, the red one with bytes after its end, so that its size shows.
const RED = Buffer.concat([Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGO4IyeHFTEMLQkAid1GAXiz9RcAAAAASUVORK5CYII=", "base64"), Buffer.alloc(1024 * 1024)]);
const BLUE = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGOQk7uDFTEMLQkAKt1GAadPUTUAAAAASUVORK5CYII=", "base64");

/** Waits for the bytes of the picture `name` of the document `unit`, as the editor and its version history draw it. */
const drawn = (page: Page, name: string, unit: string) => page.waitForResponse((response: Response) =>
  response.url().includes(`/universer-api/file/${name}/download?unitID=${unit}`) && response.status() === 200, { timeout: 60_000 });
const saved = (page: Page) => expect(page.locator(".save-status")).toContainText("Saved to Drive", { timeout: 60_000 });
/** The slide as it is drawn, once two pictures of it in a row are the same. */
async function slideShown(page: Page) {
  const canvas = page.locator(".univer-host canvas:visible").last();
  let last = await canvas.screenshot();
  await expect.poll(async () => { const next = await canvas.screenshot(); const same = next.equals(last); last = next; return same; }, { timeout: 30_000, intervals: [1000] }).toBe(true);
  return last;
}
async function details(page: Page, name: string, hash: string) {
  await visit(page, hash);
  await page.getByRole("radio", { name: "List layout" }).click();
  await row(page, name).click({ button: "right" });
  await menuItem(page, "File information").click();
  const dialog = page.getByRole("dialog").filter({ has: page.getByRole("heading", { name, exact: true }) });
  await expect(dialog).toBeVisible();
  return dialog;
}

test("OD2-AT-20, OD2-AT-23 and OD2-AT-24: the owner frees the pictures only older versions use from the file's details; the content looks the same, an older version shows the picture as removed, and an editor has no such action", async ({ browser }) => {
  test.setTimeout(300_000);
  const [hedy, grace] = await prepareAccounts(browser, "Grace Hopper");
  let id: string | undefined;
  try {
    const name = `Launch review ${Date.now()}`;
    const deck = await call<{ id: string }>(hedy, "office.document.create", { kind: "slide", name, slides: [{ layout: "title_and_body", title: "Quarter", body: "Numbers" }] });
    id = deck.id;
    await visit(hedy, `#/file/${id}`);
    await saved(hedy);
    const slide = (await call<{ slides: { id: string }[] }>(hedy, "office.slide.read", { id })).slides[0].id;
    const place = async (bytes: Buffer, left: number) => {
      const { revision } = await (await hedy.request.post(api(`files/${id}/unit`), { data: {} })).json() as { revision: number };
      return (await call<{ element: { id: string; fileId: string } }>(hedy, "office.slide.image.place", {
        id, slideId: slide, expectedRevision: revision, data: bytes.toString("base64"), mediaType: "image/png", left, top: 300, width: 160, height: 120,
      })).element;
    };
    const red = await place(RED, 80);
    await place(BLUE, 400);
    await call(hedy, "office.slide.change", { id, slide, change: "delete_element", element: red.id });
    const members = await call<{ userId: string; name: string }[]>(hedy, "organization.member.list");
    await call(hedy, "drive.access.grant", { id, subject: { kind: "user", id: members.find((member) => member.name === "Grace Hopper")!.userId }, role: "editor" });
    await hedy.reload();
    await saved(hedy);
    const before = await slideShown(hedy);

    // Grace may edit the file and does not manage it: its details say nothing of freeing.
    const hers = await details(grace, name, "#/shared");
    await expect(hers.getByRole("heading", { name: "Approvals & version history" })).toBeVisible();
    await expect(hers.getByRole("heading", { name: "Storage" })).toHaveCount(0);
    await expect(call(grace, "drive.file.space.free", { id })).rejects.toThrow();

    // Its owner reads how much only older versions use, and what freeing it means.
    const dialog = await details(hedy, name, "#/files");
    await expect(dialog.getByText(/^This file takes 1\.0 MB, of which 1\.0 MB are pictures only older versions use\.$/)).toBeVisible();
    await dialog.getByRole("button", { name: "Free up space" }).click();
    const confirm = hedy.getByRole("dialog").filter({ has: hedy.getByRole("heading", { name: "Free up 1.0 MB?" }) });
    await expect(confirm.getByText("The current content stays exactly as it is.")).toBeVisible();
    await expect(confirm.getByText("Those pictures will show as removed in older versions, also when you restore one, undo their removal or paste a picture you cut earlier.")).toBeVisible();
    await expect(confirm.getByText("This can't be undone.")).toBeVisible();
    // Cancelled, nothing changes.
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(confirm).toBeHidden();
    expect(await call<unknown[]>(hedy, "drive.file.part.list", { id })).toHaveLength(2);
    await dialog.getByRole("button", { name: "Free up space" }).click();
    await confirm.getByRole("button", { name: "Free up space" }).click();
    await expect(dialog.getByText("1.0 MB freed.")).toBeVisible();
    await expect(dialog.getByText(/^This file takes [\d.]+ (bytes|B|KB)\.$/)).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Free up space" })).toHaveCount(0);
    expect(await call<unknown[]>(hedy, "drive.file.part.list", { id })).toHaveLength(1);

    // The presentation is drawn as it was, pixel for pixel.
    await visit(hedy, `#/file/${id}`);
    await saved(hedy);
    await expect.poll(async () => (await slideShown(hedy)).equals(before), { timeout: 30_000 }).toBe(true);

    // The versions in which the picture was placed show it as removed: opened one after the other, they draw it.
    let picture: Buffer | undefined;
    void drawn(hedy, red.fileId, id).then(async (response) => { picture = Buffer.from(await response.body()); }, () => undefined);
    await hedy.getByRole("button", { name: "Version history", exact: true }).click();
    const versions = hedy.locator("button[aria-pressed]:enabled").filter({ hasText: /\d:\d\d/ });
    await expect(versions.first()).toBeVisible({ timeout: 30_000 });
    const together = await versions.count();
    // The changes made together are one entry, which opens into each of them.
    await versions.first().locator("xpath=..").locator("button[aria-expanded=false]").click();
    await expect.poll(() => versions.count(), { timeout: 30_000 }).toBeGreaterThan(together);
    for (let index = 1; index < await versions.count(); index += 1) {
      await versions.nth(index).click();
      await expect(versions.nth(index)).toHaveAttribute("aria-pressed", "true", { timeout: 30_000 });
      await slideShown(hedy);
    }
    expect(picture?.equals(RED)).toBe(false);
    expect([picture!.readUInt32BE(16), picture!.readUInt32BE(20)]).toEqual([320, 240]);
  } finally {
    if (id) await remove(hedy, id).catch(() => undefined);
    await closeAccounts([hedy, grace]);
  }
});
