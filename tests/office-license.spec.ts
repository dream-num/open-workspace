import { expect, test } from "@playwright/test";
import { openWorkspaceDatabase } from "../platform/database/src/open.ts";
import { CORE, freshServer, makeAdministrator } from "./support/first-run.ts";

/** Builds a minimal uncompressed ZIP archive (method 0) in memory for upload tests. */
function makeStoredZip(entries: { name: string; content: string }[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const data = Buffer.from(entry.content, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    localParts.push(local, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralDir, eocd]);
}

test("a deployment administrator reads the Office node report and verifies a license upload", async ({ page }, info) => {
  const server = await freshServer(CORE + ",files,drive,exchange,office");
  const db = await openWorkspaceDatabase(server.databaseUrl ? "postgres" : "sqlite", { directory: server.data, url: server.databaseUrl });
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect.poll(() => db.accounts.hasAdministratorSignIn()).toBe(true);
    await expect.poll(async () => Boolean((await (await page.request.get(server.origin + "/workspace-api/session")).json()).principal?.workspace?.id)).toBe(true);
    await page.goto(server.origin + "/#/admin/p/exchange.settings");
    const section = page.getByRole("region", { name: "Office server license" });
    const table = section.getByRole("table", { name: "Office machines" });
    await expect(table).toContainText("Bundled development license");
    await expect(table).toContainText("One machine");
    await expect(page.getByRole("heading", { name: "Office server license", exact: true })).toHaveCount(1);
    const upload = section.getByLabel("Univer license file (.zip or .json)");
    await upload.setInputFiles({ name: "office.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ license: "sample-invalid", licenseKey: "browser-sample-private" })) });
    await section.getByRole("button", { name: "Verify and save license" }).click();
    await expect(section.getByRole("alert")).toContainText("Univer did not accept this license pair");
    await expect(upload).toHaveValue("");
    await expect(page.locator("body")).not.toContainText("browser-sample-private");
    await upload.setInputFiles({
      name: "license-univer.zip",
      mimeType: "application/zip",
      buffer: makeStoredZip([
        { name: "license.txt", content: "zip-sample-invalid" },
        { name: "licenseKey.txt", content: "zip-sample-private" },
      ]),
    });
    await section.getByRole("button", { name: "Verify and save license" }).click();
    await expect(section.getByRole("alert")).toContainText("Univer did not accept this license pair");
    await expect(upload).toHaveValue("");
    await expect(page.locator("body")).not.toContainText("zip-sample-private");
    await section.getByRole("button", { name: "Refresh node reports" }).click();
    await expect(section.getByRole("alert")).toHaveCount(0);
    await expect(table).toContainText("Bundled development license");
    await section.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath("office-license-admin.png") });
  } finally { await db.close(); await server.stop(); }
});
