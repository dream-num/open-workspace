import { expect, test } from "@playwright/test";
import { call, closeAccounts, prepareAccounts, visit } from "./support/accounts";

test("a library type can publish an upload that a member finds, previews and copies", async ({ browser }) => {
  test.slow();
  const pages = await prepareAccounts(browser, "Grace Hopper");
  const [admin, member] = pages;
  const type = `Field reports ${Date.now()}`;
  const title = `Autumn report ${Date.now()}`;
  try {
    await visit(admin, "#/admin/p/office.document-management");
    await admin.getByText(/Manage types/).click();
    await admin.getByLabel("Type name").fill(type);
    await admin.getByLabel("Visible to", { exact: true }).selectOption("organization");
    await admin.getByLabel("Target editor").selectOption("doc");
    await admin.getByRole("button", { name: "Create type" }).click();
    await expect(admin.getByText("Template type saved.")).toBeVisible();
    const typeId = await admin.getByLabel("Library type").inputValue();
    expect(typeId).toBeTruthy();
    await admin.getByLabel("Template title").fill(title);
    await admin.getByLabel("Description", { exact: true }).fill("Use after a field visit.");
    await admin.getByLabel("Upload a template file").setInputFiles({
      name: "field.txt", mimeType: "text/plain", buffer: Buffer.from("Morning count\nWe spotted nine swifts."),
    });
    await admin.getByLabel(/I can share this content/).check();
    await admin.getByRole("button", { name: "Publish template" }).click();
    await expect(admin.getByRole("table", { name: "Organization template gallery" })).toContainText(title);

    await visit(member, "#/doc");
    await member.getByRole("tab", { name: /Organization templates/ }).click();
    await member.getByRole("button", { name: "Template gallery" }).click();
    await member.getByLabel("Published for").selectOption("organization");
    await member.getByLabel("Template type", { exact: true }).selectOption(typeId);
    const search = member.getByRole("searchbox", { name: "Search templates" });
    await search.fill("absent");
    await expect(member.getByText("No matching templates.")).toBeVisible();
    await search.fill("field visit");
    await member.getByRole("button", { name: `Preview ${title}` }).click();
    const dialog = member.getByRole("dialog", { name: title });
    await expect(dialog).toContainText("We spotted nine swifts.");
    await dialog.getByRole("button", { name: "Use template" }).click();
    await expect(member.getByRole("menubar")).toBeVisible({ timeout: 60_000 });
    const id = member.url().split("/").at(-1);
    await call(admin, "office.template.type.update", { id: typeId, expectedVersion: 1, archived: true });
    expect(await call(member, "office.doc.read", { id })).toContain("We spotted nine swifts.");
    expect(await call(member, "office.template.org.list", { typeId })).toEqual([]);
  } finally {
    await closeAccounts(pages);
  }
});
