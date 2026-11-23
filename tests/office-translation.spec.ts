import { expect, test } from "@playwright/test";
import { tool } from "./support/workspace";

// The real editor and Drive source exercise the menus, save boundary and task UI.
// Control the asynchronous translator here so the page can pause on each state.
for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`the document's translation dialog follows its task at ${viewport.width}px`, async ({ page, request }) => {
    await page.setViewportSize(viewport);
    const source = await tool(request, "office_document_create", { kind: "doc", name: "Travel notes", text: "Hello" });
    const created = await tool(request, "office_document_create", { kind: "doc", name: "Notes de voyage", text: "Bonjour" });
    const id = "translation.document.create";
    let configured = false;
    let complete = false;
    const calls: object[] = [];
    await page.route("**/workspace-api/capabilities", route => route.fulfill({ json: [{
      id, availability: configured ? { state: "ready" } : { state: "not_configured", reason: "Choose a translator in Admin." },
    }] }));
    await page.route("**/workspace-api/capabilities/translation.document.create", route => {
      calls.push(route.request().postDataJSON());
      return route.fulfill({ json: { task: "translate-test", state: "queued" } });
    });
    await page.route("**/workspace-api/capabilities/workspace.task.get", route => route.fulfill({
      json: complete ? { id: "translate-test", state: "done", output: created } : { id: "translate-test", state: "running" },
    }));
    await page.goto(`/#/file/${source.id}`);
    if (viewport.width > 500) {
      await page.getByRole("menubar").getByRole("menuitem", { name: "Tools", exact: true }).click();
      await page.getByRole("menuitem", { name: "Translate document", exact: true }).click();
    } else {
      await page.getByRole("button", { name: "More actions", exact: true }).click();
      await page.getByRole("button", { name: "Translate document", exact: true }).click();
    }
    const dialog = page.getByRole("dialog", { name: "Translate document" });
    const submit = dialog.getByRole("button", { name: "Translate", exact: true });
    await expect(dialog.getByText("Choose a translator in Admin.")).toBeVisible();
    await expect(submit).toBeDisabled();
    configured = true;
    await dialog.getByRole("button", { name: "Check again" }).click();
    await dialog.getByLabel("New file name").fill("Notes de voyage");
    await dialog.getByLabel("Target language").fill("FR");
    await dialog.getByLabel("Organization glossary ID (optional)").fill("travel");
    await submit.click();
    await expect(dialog.getByRole("status")).toContainText("Translating");
    expect(calls).toEqual([{ id: source.id, to: "fr", name: "Notes de voyage", glossary: "travel" }]);
    complete = true;
    const link = dialog.getByRole("link", { name: "Notes de voyage" });
    await expect(link).toHaveAttribute("href", `#/file/${created.id}`);
    await link.click();
    await expect(page).toHaveURL(new RegExp(`#/file/${created.id}$`));
    await expect(page.getByRole("textbox", { name: "File name" })).toHaveValue("Notes de voyage");
  });
}
