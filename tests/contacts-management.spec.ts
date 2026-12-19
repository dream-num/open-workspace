import { expect, test } from "@playwright/test";
import { CORE, freshServer, makeAdministrator, skipStarterPack } from "./support/first-run";

test("BP50: personal contact selection, recovery, editing and compact navigation", async ({ page }, info) => {
  test.setTimeout(180_000);
  const server = await freshServer(CORE + ",contacts");
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await skipStarterPack(page);
    await page.getByRole("button", { name: "Open the workspace" }).click();
    await page.goto(server.origin + "/#/contacts");
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const box = (name: string) => page.getByRole("checkbox", { name, exact: true });
    const row = (name: string) => page.locator(".ct-book-row").filter({ has: page.getByRole("checkbox", { name: "Select " + name, exact: true }) });
    const dialog = page.getByRole("dialog");
    await button("Create label").click();
    await dialog.getByLabel("Label name").fill("Design team");
    await dialog.getByRole("button", { name: "Save" }).click();
    await button("Create multiple contacts").click();
    await dialog.getByRole("textbox").fill("Alex Morgan <alex@example.net>\nBlair Jones <blair@example.net>\nClara Ross <clara@example.net>");
    await dialog.getByRole("button", { name: "Save" }).click();
    const alex = row("Alex Morgan");
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      for (const scheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await expect(alex).toBeInViewport();
        if (width === 390) {
          await expect(button("Contacts navigation")).toBeVisible();
          await expect(button("Trash")).toBeHidden();
          expect((await alex.boundingBox())!.y).toBeLessThan(422);
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        await info.attach(`contacts-list-${width}-${scheme}`, { body: await page.screenshot(), contentType: "image/png" });
      }
    }
    await button("Contacts navigation").click();
    await expect(dialog).toBeVisible();
    expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await dialog.getByRole("button", { name: "Trash", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Trash is empty" })).toBeVisible();
    await button("Contacts navigation").click();
    await dialog.getByRole("button", { name: "My contacts", exact: true }).click();

    await alex.getByRole("button", { name: "More actions" }).click();
    const rowMenu = page.getByRole("menu", { name: "Alex Morgan" });
    await expect(rowMenu.getByRole("menuitem")).toHaveText([
      "Print", "Export", "Hide from contacts", "Delete",
    ]);
    await rowMenu.getByRole("menuitem", { name: "Export", exact: true }).click();
    await expect(dialog.getByLabel("Contacts to export")).toHaveValue("selected");
    const download = page.waitForEvent("download");
    await dialog.getByRole("button", { name: "Export", exact: true }).click();
    expect((await download).suggestedFilename()).toContain("selected");
    await expect(page.locator(".ct-notice")).toContainText("1");

    // Verify contact counts in sidebar and heading, default Frequently contacted list, and Hide from contacts.
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(page.locator(".ct-sidebar .ct-nav-count")).toHaveText("3");
    await expect(page.locator(".ct-heading-count")).toHaveText("(3)");

    await page.locator(".ct-sidebar").getByRole("button", { name: "Frequently contacted", exact: true }).click();
    await expect(page.getByRole("button", { name: "Alex Morgan", exact: true })).toBeVisible();
    await button("View contact card for Alex Morgan").hover();
    await expect(page.locator(".pc-popup")).toContainText("Alex Morgan");
    await page.keyboard.press("Escape");
    await expect(page.getByText("alex@example.net", { exact: true })).toBeVisible();

    await page.locator(".ct-sidebar").getByRole("button", { name: "My contacts", exact: true }).click();
    await row("Clara Ross").hover();
    await row("Clara Ross").getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menu", { name: "Clara Ross" }).getByRole("menuitem", { name: "Hide from contacts", exact: true }).click();
    await expect(page.locator(".ct-notice")).toContainText("Other contacts");
    await expect(page.locator(".ct-sidebar .ct-nav-count")).toHaveText("2");
    await expect(page.locator(".ct-heading-count")).toHaveText("(2)");
    await page.locator(".ct-sidebar").getByRole("button", { name: "Other contacts", exact: true }).click();
    await expect(page.getByText("Clara Ross")).toBeVisible();
    await page.locator(".ct-list-row").filter({ hasText: "Clara Ross" }).getByRole("button", { name: "Add to contacts" }).click();
    await expect(page.locator(".ct-sidebar .ct-nav-count")).toHaveText("3");
    await page.locator(".ct-sidebar").getByRole("button", { name: "My contacts", exact: true }).click();
    await page.setViewportSize({ width: 390, height: 844 });

    await alex.getByRole("button", { name: /Alex Morgan/ }).click();
    await expect(page.getByRole("link", { name: "alex@example.net" })).toHaveAttribute("href", /^mailto:alex(?:@|%40)example\.net$/u);
    await button("Edit contact").click();
    const editor = page.getByRole("dialog", { name: "Edit contact" });
    const save = editor.getByRole("button", { name: "Save" });
    await expect(save).toBeInViewport();
    await expect(save).toBeDisabled();
    await editor.getByLabel("Company", { exact: true }).fill("Draft company");
    await page.keyboard.press("Escape");
    const discard = page.getByRole("dialog", { name: "Discard unsaved changes?" });
    await discard.getByRole("button", { name: "Keep editing" }).click();
    await expect(editor.getByLabel("Company", { exact: true })).toHaveValue("Draft company");
    await page.keyboard.press("Escape");
    await discard.getByRole("button", { name: "Discard changes" }).click();
    await button("Edit contact").click();
    await expect(editor.getByLabel("Company", { exact: true })).toHaveValue("");
    const picture = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
    await editor.locator('input[type="file"]').setInputFiles({ name: "portrait.png", mimeType: "image/png", buffer: picture });
    await expect(editor.getByRole("button", { name: "Remove picture" })).toBeVisible();
    await editor.getByRole("button", { name: "Favorite" }).click();
    await editor.getByRole("button", { name: "Add a custom field" }).click();
    await editor.getByLabel("Field name").fill("Office");
    await editor.getByLabel("Value", { exact: true }).fill("North");
    await save.click();
    await expect(page.getByText("North", { exact: true })).toBeVisible();
    await expect(button("Favorite")).toHaveAttribute("aria-pressed", "true");
    await button("Edit contact").click();
    await editor.getByLabel("Company", { exact: true }).fill("Temporary company");
    await save.click();
    await expect(page.getByText("Temporary company", { exact: true }).first()).toBeVisible();
    await button("Undo").click();
    await expect(page.getByText("Temporary company", { exact: true })).toHaveCount(0);
    await expect(page.getByText("North", { exact: true })).toBeVisible();
    await button("Back to contacts").click();

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
    await button("List settings").click();
    await dialog.getByRole("checkbox", { name: "Compact rows" }).check();
    await dialog.getByRole("combobox", { name: "Column 1", exact: true }).selectOption("phone");
    await dialog.getByRole("button", { name: "Done" }).click();
    await page.reload();
    await button("List settings").click();
    await expect(dialog.getByRole("checkbox", { name: "Compact rows" })).toBeChecked();
    await expect(dialog.getByRole("combobox", { name: "Column 1", exact: true })).toHaveValue("phone");
    await dialog.getByRole("button", { name: "Done" }).click();

    const choosePair = async () => {
      await box("Select Alex Morgan").check();
      await box("Select Blair Jones").check();
      await expect(page.getByText("2 selected", { exact: true })).toBeVisible();
    };
    await choosePair();
    await button("Manage labels").click();
    await dialog.getByRole("combobox").first().selectOption({ label: "Design team" });
    await dialog.getByRole("button", { name: "Confirm" }).click();
    await expect(alex).toContainText("Design team");
    await expect(row("Blair Jones")).toContainText("Design team");
    await expect(row("Clara Ross")).not.toContainText("Design team");

    await choosePair();
    await button("Merge contacts").click();
    await dialog.getByRole("button", { name: "Confirm" }).click();
    await expect(row("Blair Jones")).toHaveCount(0);
    await button("Undo").click();
    await expect(row("Blair Jones")).toBeVisible();

    const trashPair = async () => {
      await choosePair();
      await button("Delete contact").click();
      await expect(dialog).toContainText("30 days");
      await dialog.getByRole("button", { name: "Delete contact" }).click();
      await expect(dialog).toHaveCount(0);
      await expect(alex).toHaveCount(0);
      await expect(row("Blair Jones")).toHaveCount(0);
      await expect(row("Clara Ross")).toBeVisible();
    };
    await trashPair();
    await button("Undo").click();
    await expect(alex).toBeVisible();
    await trashPair();
    await page.reload();
    await button("Trash").click();
    await expect(button("Recover Alex Morgan")).toBeVisible();
    await button("Recover Alex Morgan").click();
    await expect(button("Recover Alex Morgan")).toHaveCount(0);
    await box("Select Blair Jones").check();
    await button("Delete forever").click();
    await expect(dialog).toContainText("cannot be undone");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(button("Recover Blair Jones")).toBeVisible();
    await button("Delete forever").click();
    await dialog.getByRole("button", { name: "Confirm" }).click();
    await expect(page.getByRole("heading", { name: "Trash is empty" })).toBeVisible();
    await button("My contacts").click();
    await alex.getByRole("button", { name: /Alex Morgan/ }).click();
    await expect(page.getByText("North", { exact: true })).toBeVisible();
    await expect(button("Favorite")).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".ct-person .ct-avatar img")).toBeVisible();
  } finally { await server.stop(); }
});

test("BP50: select all spans every result and duplicate review supports dismiss, merge all and undo", async ({ page }) => {
  test.setTimeout(120_000);
  const server = await freshServer(CORE + ",contacts");
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await skipStarterPack(page);
    await page.getByRole("button", { name: "Open the workspace" }).click();
    const batch = Array.from({ length: 53 }, (_, index) => `Subscriber ${index},subscriber-${index}@example.net`);
    const rows = ["Name,E-mail 1 - Value", ...batch, "Avery Cole,avery@example.net", "Avery Cole,product@example.net",
      "Kai Quinn,kai@example.net", "Kai Quinn,support@example.net"];
    const imported = await page.request.post(server.origin + "/workspace-api/capabilities/contacts.csv.import", {
      headers: { origin: server.origin }, data: { csv: rows.join("\r\n") },
    });
    expect(imported.ok(), await imported.text()).toBe(true);
    await page.goto(server.origin + "/#/contacts");
    await page.getByRole("searchbox", { name: "Search your contacts" }).fill("Subscriber");
    await expect(page.getByRole("button", { name: "Load more contacts" })).toBeVisible();
    await expect(page.locator(".ct-book-row").filter({ hasText: "Subscriber" })).toHaveCount(50);
    const selectAll = page.getByRole("checkbox", { name: "Select all contacts" });
    await selectAll.click();
    await expect(selectAll).toBeChecked();
    await expect(page.getByText("53 selected", { exact: true })).toBeVisible();
    await expect(page.locator(".ct-book-row")).toHaveCount(53);
    await expect(page.getByRole("link", { name: "Send email" })).toHaveAttribute("href", /subscriber-52/);
    await page.getByRole("button", { name: "Clear selection" }).click();

    await page.getByRole("button", { name: /^Merge & fix/ }).click();
    const pairs = page.locator(".ct-match-card");
    await expect(pairs).toHaveCount(2);
    await pairs.filter({ hasText: "Avery Cole" }).getByRole("button", { name: "Dismiss" }).click();
    await expect(pairs).toHaveCount(1);
    await expect(pairs).toContainText("Kai Quinn");
    await page.getByRole("button", { name: "Merge all" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Confirm" }).click();
    await expect(page.getByRole("heading", { name: "No duplicate contacts found." })).toBeVisible();
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(pairs).toHaveCount(1);
    await expect(pairs).toContainText("Kai Quinn");
    await page.reload();
    await page.getByRole("button", { name: /^Merge & fix/ }).click();
    await expect(pairs).toHaveCount(1);
    await expect(pairs).toContainText("Kai Quinn");

    for (const [name, email] of [["Subscriber 0", "subscriber-0@example.net"], ["External desk", "desk@example.net"]]) {
      const result = await page.request.post(server.origin + "/workspace-api/capabilities/contacts.other.record", {
        headers: { origin: server.origin }, data: { name, email, source: "mail" },
      });
      expect(result.ok(), await result.text()).toBe(true);
    }
    await page.getByRole("button", { name: "Frequently contacted" }).click();
    await expect(page.getByRole("button", { name: "Subscriber 0", exact: true })).toBeVisible();
    const external = page.locator(".ct-list-row").filter({ hasText: "External desk" });
    await external.getByRole("button", { name: "Add to contacts" }).click();
    await expect(page.locator(".ct-notice")).toContainText("Added to your contacts");
    await page.getByRole("button", { name: "Subscriber 0", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Subscriber 0" })).toBeVisible();
  } finally { await server.stop(); }
});
