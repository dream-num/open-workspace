import { writeFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { turnOnWithDefaults } from "./support/features";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";
import { saved } from "./support/workspace";

test("Docs and Smart Docs proofread an editable selection and wait for the author to apply it", async ({ page }, info) => {
  test.setTimeout(120_000);
  const site = await freshServer(WITH_AI, "embedded");
  const model = await startModelStub();
  try {
    const engine = site.databaseUrl ? "postgres" : "sqlite";
    await page.setViewportSize({ width: 1440, height: 747 });
    await page.goto(site.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "A model that works" })).toBeVisible();
    const call = async (id: string, input: object) => {
      const response = await page.request.post(site.origin + "/workspace-api/capabilities/" + id, { data: input });
      expect(response.status(), id + ": " + (response.ok() ? "" : await response.text())).toBe(200);
      return response.json();
    };
    const connection = await call("models.connection.create", { preset: "openai-compatible", name: "Proofreader", address: model.url, key: STUB_KEY });
    await call("models.connection.test", { id: connection.id });
    await call("models.default.set", { kind: "chat", model: { connection: connection.id, model: "gpt-4.1" } });
    await turnOnWithDefaults(call, ["copilot.assistant"]);
    const control = "http://127.0.0.1:" + model.port + "/stub/";
    const original = "The box contain six bolts.";
    const corrected = "The box contains six bolts.";
    const neighbor = "Private shipment code 9465.";
    const body = original + " " + neighbor;
    for (const kind of ["doc", "smartdoc"]) {
      const { id } = await call("office.document.create", { kind, name: "Workshop instructions", text: body });
      await page.goto(site.origin + "/#/file/" + id);
      await saved(page);
      await page.locator(".univer-host canvas:visible").last().click({ position: { x: 550, y: 100 } });
      for (let i = 0; i < body.length; i++) await page.keyboard.press("ArrowLeft");
      for (let i = 0; i < original.length; i++) await page.keyboard.press("Shift+ArrowRight");
      const context = page.waitForResponse(async response => response.url().endsWith("/capabilities/copilot.context.resolve") && response.ok() &&
        (await response.json()).contentRefs?.some((entry: { input: { range?: { end: number } } }) => entry.input.range?.end === original.length));
      await page.getByRole("button", { name: "Ask Copilot" }).click();
      const source = (await (await context).json()).contentRefs[0].input;
      const side = page.getByRole("complementary", { name: "Ask Copilot" });
      const restart = side.getByRole("button", { name: "New conversation" });
      if (await restart.isVisible()) await restart.click();
      const prompt = side.getByRole("listitem").filter({ hasText: "Proofread the selected passage" });
      const apply = side.getByRole("button", { name: "Apply corrections" });
      const run = async (expected: string) => {
        await page.request.post(control + "reset");
        await page.request.post(control + "script", { data: { model: "gpt-4.1", responses: [
          { toolCalls: [{ name: "office_doc_read", arguments: { id } }] },
          { toolCalls: [{ name: "office_doc_read", arguments: source }] },
          { text: JSON.stringify({ text: expected }) },
        ] } });
        await prompt.click();
        await expect(side.locator(".cp-turn").last()).toHaveAttribute("data-state", "done");
      };
      await run(corrected);
      await expect(side.locator(".cp-text").last()).toHaveText(corrected);
      expect(await call("office.doc.read", { id })).toBe(body);
      const requests = (await (await page.request.get(control + "requests")).json() as { path: string; tools: string[] }[]).filter(r => r.path === "/v1/chat/completions");
      expect(requests[0].tools).toEqual(["office_doc_read"]);
      expect(JSON.stringify(requests[0])).not.toContain(original);
      expect(requests.at(-1)?.tools).toEqual([]);
      expect(JSON.stringify(requests.at(-1))).toContain(original);
      expect(JSON.stringify(requests)).not.toContain(neighbor);
      const screenshot = info.outputPath(engine + "-" + kind + "-proofreading.png");
      const geometry = info.outputPath(engine + "-" + kind + "-geometry.json");
      await side.screenshot({ path: screenshot });
      await writeFile(geometry, JSON.stringify({ panel: await side.boundingBox(), apply: await apply.boundingBox() }));
      await info.attach("reviewed-passage", { path: screenshot, contentType: "image/png" });
      await info.attach("review-geometry", { path: geometry, contentType: "application/json" });
      await side.getByRole("button", { name: "Dismiss corrections" }).click();
      await expect(apply).toHaveCount(0);
      await side.getByRole("button", { name: "Close", exact: true }).click();
      await page.getByRole("button", { name: "Ask Copilot" }).click();
      await expect(side.locator(".cp-turn").last()).toBeVisible();
      await expect(apply).toHaveCount(0);
      expect(await call("office.doc.read", { id })).toBe(body);
      await restart.click();
      await run(original);
      await expect(side.getByRole("status").filter({ hasText: "No corrections suggested." })).toBeVisible();
      await expect(apply).toHaveCount(0);
      await restart.click();
      await run(corrected);
      if (kind === "doc") {
        await apply.click();
        await expect(side.getByRole("status").filter({ hasText: "Selected passage replaced" })).toBeVisible();
        expect(await call("office.doc.read", { id })).toBe(corrected + " " + neighbor);
      } else {
        const recent = "A second author saved this revision.";
        await call("office.doc.write", { id, mode: "replace", text: recent });
        await apply.click();
        await expect(side.getByRole("status").filter({ hasText: /selection changed|passage could not be changed/i })).toBeVisible();
        expect(await call("office.doc.read", { id })).toBe(recent);
      }
      await side.getByRole("button", { name: "Close", exact: true }).click();
    }
  } finally {
    try { await model.close(); } finally { await site.stop(); }
  }
});
