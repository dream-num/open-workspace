import { expect, test } from "@playwright/test";
import { call, closeAccounts, prepareAccounts, sessionUserId, visit } from "./support/accounts";
import { loadAdminConversation } from "./support/admin";

test("Admin opens the selected settings panel and only requests a conversation roster on demand", async ({ browser }) => {
  const pages = await prepareAccounts(browser, "Ada Lovelace");
  const [admin, ada] = pages;
  const name = `Admin settings ${Date.now()}`;
  let conversation = "";
  try {
    conversation = (await call<{ id: string }>(admin, "chat.conversation.create", {
      kind: "space", name, people: [await sessionUserId(ada)],
    })).id;
    const rosters: Record<string, unknown>[] = [];
    const views: string[] = [];
    admin.on("request", request => {
      if (request.url().endsWith("/capabilities/chat.admin.conversation.list")) rosters.push(request.postDataJSON());
      if (request.url().endsWith("/capabilities/mail.admin.overview.get")) views.push(request.postDataJSON().view);
    });
    await admin.setViewportSize({ width: 390, height: 844 });
    await visit(admin, "#/admin/p/mail.settings");
    await expect(admin.getByRole("region", { name: "Status" })).toBeVisible();
    expect(views).toEqual(["summary"]);
    await admin.getByRole("tab", { name: "Domains", exact: true }).click();
    await expect(admin.getByRole("link", { name: "Manage company domains" }).first()).toHaveAttribute("href", "#/admin/p/organization.domains");
    await admin.getByRole("tab", { name: "External accounts" }).click();
    await expect(admin.getByRole("region", { name: "Mailboxes people connect" })).toBeVisible();
    await admin.locator('a[href$="?provider=microsoft"]').click();
    await expect(admin.getByRole("combobox", { name: "Provider settings" })).toHaveValue("microsoft");
    await expect(admin.getByRole("region", { name: "Microsoft application's client id", exact: true })).toBeVisible();
    await admin.goBack();
    await admin.goBack();
    await expect(admin.getByRole("tab", { name: "Domains", exact: true })).toHaveAttribute("aria-selected", "true");
    await visit(admin, "#/admin/p/chat.settings/spaces");
    const row = admin.getByRole("row").filter({ hasText: name });
    await loadAdminConversation(admin, row);
    await expect(row).toBeVisible();
    expect(rosters[0]).toEqual({ limit: 20, summary: true });
    for (const request of rosters.slice(1)) expect(request).toEqual({ limit: 20, summary: true, after: expect.any(String) });
    await row.getByText("View members").click();
    await expect(row).toContainText("Ada Lovelace");
    expect(rosters.at(-1)).toMatchObject({ conversation, memberLimit: 20 });
    await visit(admin, "#/admin/p/notifications.settings/push");
    await admin.getByLabel("Delivery channel").selectOption("apns");
    await expect(admin.getByRole("region", { name: "FCM service account", exact: true })).toBeHidden();
    await expect(admin.locator("main")).toContainText("APNs");
    expect(await admin.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally {
    if (conversation) await call(admin, "chat.admin.conversation.delete", { conversation });
    await closeAccounts(pages);
  }
});

test("Shared external contacts preview an import before publishing and skip repeated addresses", async ({ browser }) => {
  const pages = await prepareAccounts(browser);
  const [admin] = pages;
  const email = `contact-${Date.now()}@example.test`;
  try {
    await visit(admin, "#/admin/p/contacts.external");
    const preview = async () => {
      await admin.getByRole("button", { name: "Import CSV" }).click();
      const dialog = admin.getByRole("dialog");
      await dialog.locator('input[type="file"]').setInputFiles({
        name: "contacts.csv", mimeType: "text/csv",
        buffer: Buffer.from(`Name,Given Name,Family Name,E-mail 1 - Value,E-mail 2 - Value,Mobile Phone,Business Phone\r\nAlex Smith,Alex,Smith,${email},office-${email},12345,67890\r\n`),
      });
      await dialog.getByRole("button", { name: "Preview import" }).click();
      return dialog;
    };
    const dialog = await preview();
    await expect(dialog.getByRole("status")).toContainText("1 to add");
    await expect(dialog).toContainText(email);
    await dialog.getByRole("button", { name: "Confirm import" }).click();
    const row = admin.locator(".ct-admin-row").filter({ hasText: email });
    await row.getByRole("button", { name: "Edit external contact" }).click();
    await dialog.getByLabel("Notes").fill("Edited after import");
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toBeHidden();
    const saved = await call<{ contacts: { emails: string[] }[] }>(admin, "contacts.external.list");
    expect(saved.contacts.find(entry => entry.emails.includes(email))).toMatchObject({
      name: { full: "Alex Smith", given: "Alex", family: "Smith" }, emails: [email, `office-${email}`],
      phones: [{ value: "12345", kind: "mobile" }, { value: "67890", kind: "work" }], notes: "Edited after import",
    });
    const duplicate = await preview();
    await expect(duplicate.getByRole("status")).toContainText("1 duplicates to skip");
    await expect(duplicate.getByRole("button", { name: "Confirm import" })).toBeDisabled();
  } finally {
    const result = await call<{ contacts: { id: string; emails: string[]; version: number }[] }>(admin, "contacts.external.list");
    const contact = result.contacts.find(row => row.emails.includes(email));
    if (contact) await call(admin, "contacts.external.delete", { id: contact.id, expectedVersion: contact.version });
    await closeAccounts(pages);
  }
});
