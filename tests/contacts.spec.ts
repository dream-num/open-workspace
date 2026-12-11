import { expect, test } from "@playwright/test";
import { CORE, freshServer, makeAdministrator, skipStarterPack } from "./support/first-run";

test("a person creates, finds, reviews and merges their own contacts in the address book", async ({ page }, info) => {
  test.setTimeout(150_000);
  const server = await freshServer(CORE + ",contacts,knowledge");
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await skipStarterPack(page);
    await expect(page.getByRole("heading", { name: "Your workspace is ready" })).toBeVisible();
    await page.getByRole("button", { name: "Open the workspace" }).click();
    await page.goto(server.origin + "/#/contacts");
    await page.getByRole("button", { name: "Create contact", exact: true }).first().click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Full name").fill("山田 太郎");
    await dialog.getByLabel("Name pronunciation").fill("やまだ たろう");
    await dialog.getByLabel("Email", { exact: true }).fill("taro@example.net");
    await dialog.getByLabel("Month", { exact: true }).fill("2");
    await dialog.getByLabel("Day", { exact: true }).fill("29");
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("heading", { name: "山田 太郎" })).toBeVisible();
    await expect(page.getByText("February 29", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Edit contact" }).click();
    await dialog.getByLabel("Phone number").fill("+81 3 5555 0123");
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("+81 3 5555 0123", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Import contacts", exact: true }).click();
    const file = Buffer.from("BEGIN:VCARD\r\nVERSION:3.0\r\nUID:desk-vendor\r\nFN:Taro Yamada\r\nEMAIL:taro@example.net\r\nEMAIL:desk@example.net\r\nEND:VCARD");
    await dialog.getByLabel("Select a vCard (.vcf) file").setInputFiles({ name: "desk.vcf", mimeType: "text/vcard", buffer: file });
    await dialog.getByRole("button", { name: "Import contacts" }).click();
    await expect(page.getByRole("heading", { name: "Possible duplicates" })).toBeVisible();
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      const bounds = await page.locator(".ct-panel").boundingBox();
      expect(bounds && bounds.x + bounds.width).toBeLessThanOrEqual(width);
      await info.attach("contact-review-" + width, { body: await page.locator(".ct-panel").screenshot(), contentType: "image/png" });
    }
    await page.getByRole("button", { name: "Review match" }).click();
    await expect(dialog).toContainText("desk@example.net");
    await dialog.getByRole("button", { name: "Merge contacts" }).click();
    await expect(page.getByRole("heading", { name: "Possible duplicates" })).toHaveCount(0);
    await expect(page.getByText("desk@example.net", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Back to contacts" }).click();
    await page.setViewportSize({ width: 1100, height: 850 });
    await page.getByRole("searchbox", { name: "Search your contacts" }).fill("やまだ");
    await page.getByRole("button", { name: /山田 太郎/ }).click();
    await expect(page.getByText("Personal address book · Imported vCard", { exact: true })).toBeVisible();
    const response = await page.request.post(server.origin + "/workspace-api/capabilities/knowledge.search", {
      headers: { origin: server.origin }, data: { query: "太郎", module: "contacts", ranking: "keyword" },
    });
    expect(response.ok()).toBe(true);
    const [citation] = (await response.json()).passages;
    await page.goto(server.origin + "/" + citation.anchor.href);
    await expect(page.getByRole("heading", { name: "山田 太郎" })).toBeVisible();
    await page.getByRole("button", { name: "Delete contact" }).click();
    await dialog.getByRole("button", { name: "Delete contact" }).click();
    await expect(page).toHaveURL(server.origin + "/#/contacts");
    await expect(page.getByRole("heading", { name: "山田 太郎" })).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole("heading", { name: "No contacts yet" })).toBeVisible();
    await page.getByRole("button", { name: "Trash", exact: true }).click();
    await expect(page.getByRole("button", { name: "Recover 山田 太郎" })).toBeVisible();
  } finally { await server.stop(); }
});
