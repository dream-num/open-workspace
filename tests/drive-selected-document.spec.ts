import { expect, test } from "@playwright/test";
import { turnOnWithDefaults } from "./support/features";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";
import { row, side } from "./support/workspace";

test("Drive summarizes one selected document without opening, changing or reading its neighbor", async ({ page }, info) => {
  test.setTimeout(90_000);
  const site = await freshServer(WITH_AI, "embedded");
  const model = await startModelStub();
  try {
    await page.setViewportSize({ width: 1440, height: 747 });
    await page.goto(site.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "A model that works" })).toBeVisible();
    const call = async (id: string, input: object) => {
      const response = await page.request.post(site.origin + "/workspace-api/capabilities/" + id, { data: input });
      expect(response.status(), id + ": " + (response.ok() ? "" : await response.text())).toBe(200);
      return response.json();
    };
    const connection = await call("models.connection.create", { preset: "openai-compatible", name: "Drive summary model", address: model.url, key: STUB_KEY });
    await call("models.connection.test", { id: connection.id });
    await call("models.default.set", { kind: "chat", model: { connection: connection.id, model: "gpt-4.1" } });
    await turnOnWithDefaults(call, ["copilot.assistant"]);
    const title = "Warehouse opening", otherTitle = "Staff notes", folderTitle = "Archives";
    const selectedText = "The building opens on Thursday. The loading gate is G-419.";
    const neighborText = "Staff rotation reserve XA-837.";
    const file = await call("office.document.create", { kind: "doc", name: title, text: selectedText });
    const neighbor = await call("office.document.create", { kind: "smartdoc", name: otherTitle, text: neighborText });
    await call("drive.folder.create", { name: folderTitle });
    const control = "http://127.0.0.1:" + model.port + "/stub/";
    await page.request.post(control + "reset");
    const requests = async () => (await (await page.request.get(control + "requests")).json() as {
      path: string; tools: string[]; messages: { role: string; content: unknown }[];
    }[]).filter(entry => entry.path === "/v1/chat/completions");

    await page.goto(site.origin + "/#/files");
    await page.getByRole("radio", { name: "List layout" }).click();
    await page.getByRole("button", { name: "Ask Copilot" }).click();
    const panel = page.getByRole("complementary", { name: "Ask Copilot" });
    const shortcut = panel.getByRole("listitem").filter({ hasText: "Summarize the selected document" });
    await expect(panel).toBeVisible();
    await expect(shortcut).toHaveCount(0);
    await row(page, title).click();
    const label = panel.getByRole("status").filter({ hasText: "Can read " + title + " when you ask" });
    await expect(label).toBeVisible();
    await expect(shortcut).toBeVisible();
    const measures = { panel: await panel.boundingBox(), context: await label.boundingBox(), suggestion: await shortcut.boundingBox() };
    expect(measures.panel!.height).toBeLessThanOrEqual(747);
    expect(measures.suggestion!.width).toBeGreaterThan(100);
    await info.attach("desktop-drive-summary-measures", { body: JSON.stringify(measures), contentType: "application/json" });
    await info.attach("desktop-drive-summary-selection", { body: await panel.screenshot(), contentType: "image/png" });

    await row(page, otherTitle).click({ modifiers: ["ControlOrMeta"] });
    await expect(row(page, title)).toHaveAttribute("aria-selected", "true");
    await expect(row(page, otherTitle)).toHaveAttribute("aria-selected", "true");
    await expect(shortcut).toHaveCount(0);
    await row(page, folderTitle).click();
    await expect(shortcut).toHaveCount(0);
    await row(page, title).click();
    await expect(shortcut).toBeVisible();
    await page.getByRole("button", { name: "Clear selection" }).click();
    await expect(shortcut).toHaveCount(0);
    const capture = page.waitForRequest(req => req.url().endsWith("/copilot.context.resolve") && req.postDataJSON()?.context?.providerId === "drive.document");
    await row(page, title).click();
    const envelope = (await capture).postDataJSON().context;
    expect(envelope.resources).toEqual([{ workspace: "default", type: "drive.file", id: file.id }]);
    expect(envelope.contentRefs[0].input).toEqual({ id: file.id });
    expect(JSON.stringify(envelope)).not.toContain(selectedText);
    expect(await requests()).toEqual([]);

    const read = (id: string) => ({ toolCalls: [{ name: "office_doc_read", arguments: { id } }] });
    const summary = "The building opens Thursday at loading gate G-419.";
    const write = { toolCalls: [{ name: "office_doc_write", arguments: { id: file.id, mode: "replace", text: "An unauthorized change." } }] };
    await page.request.post(control + "script", { data: { model: "gpt-4.1", responses: [read(neighbor.id), write, read(file.id), { text: summary }] } });
    await shortcut.click();
    await expect(panel.locator(".cp-text")).toHaveText(summary);
    await expect(page).toHaveURL(site.origin + "/#/files");
    const wire = await requests();
    expect(wire[0].tools).toEqual(["office_doc_read"]);
    expect(JSON.stringify(wire[0].messages)).not.toContain(selectedText);
    expect(JSON.stringify(wire.at(-1)!.messages)).toContain(selectedText);
    expect(JSON.stringify(wire)).not.toContain(neighborText);
    expect(JSON.stringify(wire.at(-1)!.messages)).toContain("Only the selected Drive document");
    expect(await call("office.doc.read", { id: file.id })).toBe(selectedText);
    expect(await call("office.doc.read", { id: neighbor.id })).toBe(neighborText);

    await call("drive.file.trash", { id: neighbor.id });
    await side(page, "Trash").click();
    await row(page, otherTitle).click();
    await expect(row(page, otherTitle)).toHaveAttribute("aria-selected", "true");
    await expect(panel.getByRole("status").filter({ hasText: "Can read " + otherTitle })).toHaveCount(0);
    await expect(shortcut).toHaveCount(0);
  } finally {
    try { await model.close(); } finally { await site.stop(); }
  }
});
