import { expect, test } from "@playwright/test";
import { openWorkspaceDatabase } from "../platform/database/src/open.ts";
import { CORE, freshServer, makeAdministrator } from "./support/first-run.ts";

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
    const upload = section.getByLabel("Univer license JSON");
    await upload.setInputFiles({ name: "office.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ license: "sample-invalid", licenseKey: "browser-sample-private" })) });
    await section.getByRole("button", { name: "Verify and save license" }).click();
    await expect(section.getByRole("alert")).toContainText("Univer did not accept this license pair");
    await expect(upload).toHaveValue("");
    await expect(page.locator("body")).not.toContainText("browser-sample-private");
    await section.getByRole("button", { name: "Refresh node reports" }).click();
    await expect(section.getByRole("alert")).toHaveCount(0);
    await expect(table).toContainText("Bundled development license");
    await section.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath("office-license-admin.png") });
  } finally { await db.close(); await server.stop(); }
});
