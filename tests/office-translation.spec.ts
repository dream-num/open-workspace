import { expect, test } from "@playwright/test";

// The real editor and Drive source exercise the menus, save boundary and task UI.
// Control the asynchronous translator here so the page can pause on each state.
for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`the document's translation dialog follows its task at ${viewport.width}px`, async ({ page, request }) => {
    await page.setViewportSize(viewport);
    async function document(name: string, text: string) {
      const response = await request.post("/workspace-api/capabilities/office.document.create", { data: { kind: "doc", name, text } });
      expect(response.ok()).toBe(true);
      return response.json() as Promise<{ id: string; name: string }>;
    }
    const source = await document("Travel notes", "Hello");
    const created = await document("Notes de voyage", "Bonjour");
    const id = "translation.document.create";
    let configured = false;
    let complete = false;
    const calls: object[] = [];
    const queued = new Set<string>();
    await page.route(`**/workspace-api/capabilities?availability=*${id}*`, route => route.fulfill({ json: [{
      id, availability: configured ? { state: "ready" } : { state: "not_configured", reason: "Choose a translator in Admin." },
    }] }));
    await page.route("**/workspace-api/capabilities/translation.glossary.list", route => {
      const body = route.request().postDataJSON() as { to?: string; query?: string } | null;
      const all = [{ id: "travel", from: "en", to: "fr", termCount: 3, version: 1 }];
      const glossaries = all.filter((entry) =>
        (!body?.to || entry.to === body.to)
        && (!body?.query || entry.id.toLowerCase().includes(body.query.toLowerCase())));
      return route.fulfill({ json: { glossaries } });
    });
    await page.route("**/workspace-api/capabilities/translation.document.create", route => {
      calls.push(route.request().postDataJSON());
      const key = route.request().headers()["idempotency-key"];
      expect(key).toBeTruthy();
      queued.add(key);
      if (calls.length === 1) return route.abort("connectionreset");
      return route.fulfill({ json: { id: "translate-test", state: "queued" } });
    });
    await page.route("**/workspace-api/capabilities/workspace.task.get", route => route.fulfill({
      json: complete ? { id: "translate-test", state: "done", output: created } : { id: "translate-test", state: "running" },
    }));
    await page.goto(`/#/file/${source.id}`);
    if (viewport.width > 500) {
      await page.getByRole("menubar").getByRole("menuitem", { name: "Tools", exact: true }).click();
      await page.getByRole("menuitem", { name: "Translate document", exact: true }).click();
    } else {
      await page.locator(".editor-header").getByRole("button", { name: "More actions", exact: true }).click();
      await page.getByRole("button", { name: "Translate document", exact: true }).click();
    }
    const dialog = page.getByRole("dialog", { name: "Translate document" });
    const submit = dialog.getByRole("button", { name: "Translate", exact: true });
    await expect(dialog.getByText("Choose a translator in Admin.")).toBeVisible();
    await expect(submit).toBeDisabled();
    configured = true;
    await dialog.getByRole("button", { name: "Check again" }).click();
    await dialog.getByLabel("New file name").fill("Notes de voyage");
    await dialog.getByLabel("Target language").selectOption("fr");
    await dialog.getByRole("combobox", { name: "Organization glossary (optional)" }).selectOption("travel");
    const layout = await dialog.evaluate(element => {
      const rectangle = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      const title = getComputedStyle(element.querySelector("h2")!);
      const field = element.querySelector("input")!.getBoundingClientRect();
      return { left: rectangle.left, right: rectangle.right, width: rectangle.width, height: rectangle.height,
        padding: style.padding, radius: style.borderRadius, background: style.backgroundColor, color: style.color,
        font: style.fontFamily, titleSize: title.fontSize, titleHeight: title.lineHeight, fieldHeight: field.height };
    });
    expect(layout.left).toBeGreaterThanOrEqual(0);
    expect(layout.right).toBeLessThanOrEqual(viewport.width);
    await test.info().attach("translation-dialog-layout", { contentType: "application/json", body: JSON.stringify({ viewport, ...layout }) });
    await test.info().attach("translation-dialog", { contentType: "image/png", body: await dialog.screenshot() });
    await submit.click();
    await expect(dialog.getByRole("alert")).toBeVisible();
    await submit.click();
    await expect(dialog.getByRole("status")).toContainText("Translating");
    const input = { id: source.id, to: "fr", name: "Notes de voyage", glossary: "travel" };
    expect(calls).toEqual([input, input]);
    expect(queued.size).toBe(1);
    complete = true;
    const link = dialog.getByRole("link", { name: "Notes de voyage" });
    await expect(link).toHaveAttribute("href", `#/file/${created.id}`);
    await link.click();
    await expect(page).toHaveURL(new RegExp(`#/file/${created.id}$`));
    await expect(page.getByRole("textbox", { name: "File name" })).toHaveValue("Notes de voyage");
  });
}
