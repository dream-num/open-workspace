import { expect, test, type APIRequestContext } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { cell, menuItem, SERVER, startEmpty, openDriveDocument } from "./support/workspace";

/*
 * A file kept in Nextcloud, mounted in Drive and opened in the page (W11, AT-15): it is listed among the person's
 * files, the viewer and the editor show it, the editor is for viewing only, and the menus offer nothing that would
 * change it. Nextcloud is the stand-in of tests/support/nextcloud-server.mjs, started here as a process of its own;
 * the server reaches it over plain HTTP because it runs for the tests. Who may do what, over HTTP and MCP and on both
 * databases, is in apps/api/src/nextcloud.test.ts.
 */

let standIn: { address: string; child: ChildProcess };
test.beforeAll(async () => {
  const child = spawn(process.execPath, ["tests/support/nextcloud-server.mjs"], { stdio: ["ignore", "pipe", "inherit"] });
  const line = await new Promise<string>((resolve) => createInterface({ input: child.stdout! }).once("line", resolve));
  standIn = { address: `http://127.0.0.1:${(JSON.parse(line) as { port: number }).port}`, child };
});
test.afterAll(() => { standIn?.child.kill(); });
test.beforeEach(startEmpty);

const capability = async (request: APIRequestContext, id: string, data: object = {}) => {
  const response = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data });
  return { status: response.status(), body: await response.json() };
};
/** Sets or, with no value, clears the organization's Nextcloud address, against the version it has now. */
async function setAddress(request: APIRequestContext, value?: string) {
  const settings = (await capability(request, "admin.setting.list", { scope: "organization" })).body as { key: string; own?: { version: number } }[];
  const version = settings.find((setting) => setting.key === "nextcloud.address")?.own?.version ?? 0;
  expect((await capability(request, "admin.setting.change", { key: "nextcloud.address", ...(value ? { value } : {}), expectedVersion: version })).status).toBe(200);
}
const standInPost = (request: APIRequestContext, path: string, data: object) => request.post(`${standIn.address}/__stand-in${path}`, { data });

test("a Nextcloud file is mounted in Drive and opens for viewing only, in the viewer and in the editor (AT-15)", async ({ page, request }) => {
  test.setTimeout(180_000);
  await standInPost(request, "/reset", {});
  // A workbook in alice's Nextcloud, beside the notes the stand-in starts with.
  await standInPost(request, "/files", {
    account: "alice", path: "Reports/prices.xlsx", base64: (await readFile("tests/fixtures/prices.xlsx")).toString("base64"),
    contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  await setAddress(request, standIn.address);
  try {
    // The person connects their own Nextcloud account, then mounts two files: one for the viewer, one for Sheets.
    const connected = await capability(request, "nextcloud.account.connect", { login: "alice", appPassword: "alice-app-password" });
    expect([connected.status, connected.body.account]).toEqual([200, "alice"]);
    expect((await capability(request, "drive.source.mount", { provider: "nextcloud", path: "Reports/Q3 notes.md" })).status).toBe(200);
    const prices = (await capability(request, "drive.source.mount", { provider: "nextcloud", path: "Reports/prices.xlsx", openWith: "sheet" })).body as { id: string; name: string };
    expect(prices.name).toBe("prices");

    // Both are among the person's files, and their menus offer nothing that would change, copy or remove them.
    await page.goto("/#/files");
    await expect(cell(page, "Q3 notes.md")).toBeVisible();
    await expect(cell(page, "prices")).toBeVisible();
    await cell(page, "prices").click({ button: "right" });
    for (const entry of ["Rename", "Move to trash", "Download", "Make a copy"]) await expect(menuItem(page, entry)).toBeDisabled();
    await page.keyboard.press("Escape");

    // The viewer shows the notes as Nextcloud has them now.
    await cell(page, "Q3 notes.md").dblclick();
    await expect(page.locator(".dv-prose h1")).toHaveText("Third quarter");
    await expect(page.locator(".dv-prose")).toContainText("Revenue rose 12%.");

    // Sheets opens the workbook for viewing only: its name cannot be changed, and nothing is saved.
    await page.goto("/#/files");
    const editor = await openDriveDocument(cell(page, "prices"));
    await expect(editor.getByText("View only", { exact: true })).toBeVisible({ timeout: 90_000 });
    await expect(editor.getByRole("textbox", { name: "File name" })).toHaveValue("prices");
    await expect(editor.getByRole("textbox", { name: "File name" })).not.toBeEditable();
    await editor.close();

    // The server says the same to whoever asks it directly, and kept nothing of the file: it is still to be read from Nextcloud.
    expect((await request.patch(`${SERVER}/workspace-api/files/${prices.id}`, { data: { name: "Mine now" } })).status()).toBe(403);
    expect((await request.put(`${SERVER}/workspace-api/files/${prices.id}/content`, { data: { content: {}, preview: "" } })).status()).toBe(403);
    const entry = await (await request.get(`${SERVER}/workspace-api/files/${prices.id}`)).json() as { name: string; importName?: string; savedAt?: number; source?: { provider: string }; capabilities: Record<string, boolean> };
    expect(entry).toMatchObject({ name: "prices", importName: "prices.xlsx", source: { provider: "nextcloud" } });
    expect(entry.savedAt).toBeUndefined();
    expect(Object.entries(entry.capabilities).filter(([, allowed]) => allowed).map(([name]) => name)).toEqual(["canRead"]);
    // Nextcloud was only read, as alice.
    const requests = await (await request.get(`${standIn.address}/__stand-in/requests`)).json() as { method: string; path: string; account: string | null }[];
    const dav = requests.filter((sent) => sent.path.startsWith("/remote.php/"));
    expect([...new Set(dav.map((sent) => sent.method))].sort()).toEqual(["GET", "PROPFIND"]);
    expect([...new Set(dav.map((sent) => sent.account))]).toEqual(["alice"]);
    expect(dav.some((sent) => sent.method === "GET" && sent.path.endsWith("/Reports/prices.xlsx"))).toBe(true);
  } finally {
    // The next case finds the workspace as this one found it: no account connected, no address set.
    await capability(request, "nextcloud.account.disconnect");
    await setAddress(request);
  }
});
