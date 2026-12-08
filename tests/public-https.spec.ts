import { expect, test } from "@playwright/test";
import { CORE, freshServer, makeAdministrator, skipStarterPack } from "./support/first-run";

test("a deployment operator saves sealed DNS settings in Admin and can turn the service off", async ({ page }) => {
  const server = await freshServer(CORE);
  try {
    await page.goto(server.link); await makeAdministrator(page);
    await skipStarterPack(page);
    await page.getByRole("button", { name: "Open the workspace" }).click();
    await page.goto(server.origin + "/#/admin/p/console.https");
    const form = page.getByRole("group", { name: "Certificate settings" });
    await form.getByLabel("Public domain").fill("work.example.org");
    await form.getByLabel("ACME account email").fill("operator@example.org");
    await form.getByLabel("Zone API token").fill("browser-test-fixture");
    await form.getByRole("button", { name: "Save settings" }).click();
    await expect(page.getByRole("button", { name: "Test DNS challenge" })).toBeEnabled();
    await page.reload();
    await expect(form.getByLabel("Public domain")).toHaveValue("work.example.org");
    await expect(form.getByLabel("Zone API token")).toHaveValue("");
    await expect(page.getByRole("button", { name: "Create enrollment QR code" })).toBeVisible();
    await page.getByRole("button", { name: "Disable public HTTPS" }).click();
    await page.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(form.getByLabel("Public domain")).toHaveValue("");
  } finally { await server.stop(); }
});
