import { expect, test } from "@playwright/test";
import { CORE, freshServer, makeAdministrator, skipStarterPack } from "./support/first-run";

test("BP50: Contacts tabs, Other contacts, shared external, browsable Directory, labels, CSV/vCard import-export, PeoplePicker & hover card", async ({ page }, info) => {
  test.setTimeout(180_000);
  const server = await freshServer(CORE + ",contacts,knowledge,localization");
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await skipStarterPack(page);
    await expect(page.getByRole("heading", { name: "Your workspace is ready" })).toBeVisible();
    await page.getByRole("button", { name: "Open the workspace" }).click();

    // Seed an Engineering department and an Other contact entry via HTTP capabilities.
    const cap = async (id: string, data: object = {}) => {
      const res = await page.request.post(`${server.origin}/workspace-api/capabilities/${id}`, {
        headers: { origin: server.origin },
        data,
      });
      expect(res.ok(), `${id} failed: ${await res.text()}`).toBe(true);
      return res.json();
    };

    await cap("organization.department.create", { name: "Engineering" });
    await cap("contacts.other.record", { email: "alex.other@partner.example", name: "Alex Other", source: "mail" });
    await cap("contacts.other.record", { email: "dismiss.me@partner.example", name: "Dismiss Me", source: "mail" });

    // 1. Admin › Apps › Contacts: create an organization-wide Shared external contact.
    await page.goto(server.origin + "/#/admin/p/contacts.external");
    await expect(page.getByRole("heading", { name: "Shared external contacts", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Add external contact" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Full name").fill("Acme Support Desk");
    await dialog.getByLabel("Email", { exact: true }).fill("support@acme.example");
    await dialog.getByLabel("Company").fill("Acme Corp");
    await dialog.getByLabel("Job title").fill("Partner Support");
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Acme Support Desk")).toBeVisible();

    // 2. Open Contacts app & create a personal Label + Contact assigned to it.
    await page.goto(server.origin + "/#/contacts");
    await expect(page.getByRole("heading", { name: "My contacts", exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Create label" }).click();
    await dialog.getByLabel("Label name").fill("Clients");
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    const clientsLabel = page.getByRole("navigation", { name: "My contacts", exact: true }).getByRole("button", { name: /^Clients\b/ });
    await expect(clientsLabel).toBeVisible();

    await page.getByRole("button", { name: "Create contact", exact: true }).first().click();
    await dialog.getByLabel("Full name").fill("Clara Client");
    await dialog.getByLabel("Company").fill("Client Co");
    await dialog.getByLabel("Email", { exact: true }).fill("clara@client.example");
    await dialog.getByRole("checkbox", { name: "Clients" }).check();
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Clara Client" })).toBeVisible();
    await page.getByRole("button", { name: "Back to contacts" }).click();

    // Filter by label "Clients"
    await clientsLabel.click();
    await expect(page.getByRole("heading", { name: "Clients" })).toBeVisible();
    await expect(page.getByRole("button", { name: /Clara Client/ })).toBeVisible();

    // 3. Import Google CSV (with formula cell + new label) & verify Export modal.
    await page.getByRole("button", { name: "Import contacts", exact: true }).click();
    await dialog.getByRole("tab", { name: "Google / Outlook CSV" }).click();
    const csvBuffer = Buffer.from([
      "Name,Organization Name,Notes,Group Membership,E-mail 1 - Value,Phone 1 - Value",
      "Dana CSV,CSV Inc,=1+1,Vendors,dana@csv.example,+1 415 555 0177",
    ].join("\r\n"));
    await dialog.getByLabel("Select a CSV (.csv) file").setInputFiles({ name: "google.csv", mimeType: "text/csv", buffer: csvBuffer });
    await dialog.getByRole("button", { name: "Import contacts" }).click();
    await expect(page.locator(".ct-notice")).toContainText("Imported 1 from CSV");

    await page.getByRole("button", { name: "Export contacts" }).click();
    await dialog.getByRole("button", { name: "Export", exact: true }).click();
    await expect(page.locator(".ct-notice")).toContainText("Exported");

    // 4. Other contacts tab: promote Alex Other -> My contacts, dismiss Dismiss Me.
    await page.getByRole("button", { name: "Other contacts" }).click();
    await expect(page.getByRole("heading", { name: "Other contacts", exact: true })).toBeVisible();
    await expect(page.getByText("alex.other@partner.example")).toBeVisible();
    await page.getByRole("button", { name: "Add to contacts" }).first().click();
    await expect(page.locator(".ct-notice")).toContainText("Added to your contacts.");
    await page.getByRole("button", { name: "Dismiss" }).first().click();
    await expect(page.locator(".ct-notice")).toContainText("Dismissed from Other contacts.");

    // 5. Shared external tab: verify admin-created Acme Support Desk appears.
    await page.getByRole("button", { name: "Shared external" }).click();
    await expect(page.getByRole("heading", { name: "Shared external contacts", exact: true })).toBeVisible();
    await expect(page.getByText("Acme Support Desk")).toBeVisible();
    await expect(page.getByText("support@acme.example")).toBeVisible();

    // 6. Directory tab: verify org member + department filter + "and below" toggle + PersonName rich hover card!
    await page.getByRole("button", { name: "Directory" }).click();
    await expect(page.getByRole("heading", { name: "Directory", exact: true })).toBeVisible();
    const deptSelect = page.getByLabel("Department");
    await expect(deptSelect).toBeVisible();
    await deptSelect.selectOption({ label: "/Engineering" });
    const andBelow = page.getByLabel("and below");
    await expect(andBelow).toBeVisible();
    await expect(andBelow).toBeChecked();
    await andBelow.uncheck();
    await expect(andBelow).not.toBeChecked();
    await andBelow.check();
    await deptSelect.selectOption("");
    const personTrigger = page.locator(".ct-dir-row .pc-trigger").first();
    await expect(personTrigger).toBeVisible();
    await personTrigger.focus();
    await expect(page.locator(".pc-popup .pc-card")).toBeVisible();
    await page.keyboard.press("Escape");

    // 7. Shared PeoplePicker across workspace: search returns source badges (External / Contact / Label).
    const picker = page.getByRole("combobox", { name: "Quick lookup across the workspace" });
    await picker.fill("Acme");
    const listbox = page.getByRole("listbox", { name: "Quick lookup across the workspace" });
    await expect(listbox).toBeVisible();
    await expect(listbox).toContainText("Acme Support Desk");
    await expect(listbox.locator(".pp-badge")).toContainText("External");
    await expect(listbox).toBeInViewport({ ratio: 1 });
    await picker.press("Escape");

    // 8. CardDAV sync dialog opens and shows server URL.
    await page.getByRole("button", { name: "CardDAV sync" }).click();
    await expect(dialog.getByLabel("CardDAV server URL")).toHaveValue(`${server.origin}/workspace-api/carddav/`);
    await dialog.getByRole("button", { name: "Cancel" }).click();

    // 9. Desktop (1440x900) and Mobile (390x844) zero horizontal overflow!
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow, `Horizontal overflow at ${viewport.width}x${viewport.height}`).toBeLessThanOrEqual(1);
      await info.attach(`contacts-bp50-${viewport.width}`, { body: await page.screenshot(), contentType: "image/png" });
    }

    // 10. zh-CN localization check: switch locale to zh-CN and verify localized Contacts UI with 0 missing messages.
    await page.setViewportSize({ width: 1440, height: 900 });
    const prefs = await cap("localization.preferences.get", {}) as { preferences: { uiLocale: { version: number } } };
    await cap("localization.preferences.update", {
      changes: { uiLocale: { value: "zh-CN", expectedVersion: prefs.preferences.uiLocale.version } },
    });
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    await expect(page.getByRole("button", { name: "其他联系人" })).toBeVisible();
    await expect(page.getByRole("button", { name: "组织通讯录" })).toBeVisible();
    await expect(page.getByRole("button", { name: "共享外部联系人" })).toBeVisible();
    await expect(page.getByRole("button", { name: "CardDAV 同步" })).toBeVisible();
    const missingZh = await page.evaluate(() =>
      (globalThis as unknown as { openWorkspaceMessages?: { missing: (locale: string) => unknown[] } }).openWorkspaceMessages?.missing("zh-CN") ?? [],
    );
    expect(missingZh).toEqual([]);
  } finally {
    await server.stop();
  }
});
