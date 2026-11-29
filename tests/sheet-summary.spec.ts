import { expect, test } from "@playwright/test";
import { turnOnWithDefaults } from "./support/features";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";

test("the worksheet assistant asks for a smaller range when it cannot read all the requested cells", async ({ page }, info) => {
  test.setTimeout(90_000);
  const site = await freshServer(WITH_AI, "embedded");
  const model = await startModelStub();
  try {
    await page.goto(site.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "A model that works" })).toBeVisible();
    const call = async (id: string, input: object) => {
      const response = await page.request.post(site.origin + "/workspace-api/capabilities/" + id, { data: input });
      expect(response.status(), id).toBe(200);
      return response.json();
    };
    const connection = await call("models.connection.create", { preset: "openai-compatible", name: "Worksheet model", address: model.url, key: STUB_KEY });
    await call("models.connection.test", { id: connection.id });
    await call("models.default.set", { kind: "chat", model: { connection: connection.id, model: "gpt-4.1" } });
    await turnOnWithDefaults(call, ["copilot.assistant"]);
    const first = "The confirmed allocation is 17 kits.";
    const last = "A later row revises the allocation.";
    const control = "http://127.0.0.1:" + model.port + "/stub/";
    const calls = async () => ((await (await page.request.get(control + "requests")).json()) as { path: string }[]).filter(request => request.path === "/v1/chat/completions");
    const script = async () => {
      await page.request.post(control + "reset");
      await page.request.post(control + "script", { data: { model: "gpt-4.1", responses: [{ text: "An initial guess." }, { text: first }] } });
    };
    for (const limit of ["text", "rows"]) {
      const { id } = await call("office.document.create", { kind: "sheet", name: "Stock review", rows: [[first, ...(limit === "text" ? ["Inventory ".repeat(1800), last] : [])]] });
      if (limit === "rows") await call("office.sheet.write", { id, cell: "U1000", rows: [[last]] });
      await page.goto(site.origin + "/#/file/" + id);
      const grid = page.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]');
      await grid.click({ position: { x: 76, y: 35 } });
      await page.getByRole("button", { name: "Ask Copilot" }).click();
      const side = page.getByRole("complementary", { name: "Ask Copilot" });
      const restart = side.getByRole("button", { name: "New conversation" });
      if (await restart.isVisible()) await restart.click();
      await script();
      await side.getByRole("listitem").filter({ hasText: "Summarize this sheet" }).click();
      await expect(side.locator(".cp-turn").last()).toHaveAttribute("data-state", "failed");
      await expect(side.getByRole("alert")).toContainText("smaller range");
      await expect(side.locator(".cp-text")).toHaveCount(0);
      const refused = await calls();
      expect(refused).toHaveLength(1);
      expect(JSON.stringify(refused)).not.toContain(first);
      expect(JSON.stringify(refused)).not.toContain(last);
      const runId = await side.locator(".cp-turn").last().getAttribute("data-run");
      const receipt = await page.request.post(site.origin + "/workspace-api/mcp?toolsets=all", {
        headers: { accept: "application/json, text/event-stream" },
        data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "copilot_run_read", arguments: { id: runId } } },
      });
      expect(receipt.ok()).toBe(true);
      const result = (await receipt.json()).result;
      expect(result.isError).not.toBe(true);
      expect(JSON.parse(result.content[0].text).run).toMatchObject({ state: "failed", answer: "", error: expect.stringContaining("smaller range") });
      if (limit === "text") {
        const path = info.outputPath((site.databaseUrl ? "postgres" : "sqlite") + "-worksheet-limit.png");
        await side.screenshot({ path });
        await info.attach("worksheet-range-refusal", { path, contentType: "image/png" });
        await info.attach("range-limit-layout", { body: JSON.stringify({ panel: await side.boundingBox(), alert: await side.getByRole("alert").boundingBox() }), contentType: "application/json" });
      }

      await restart.click();
      await script();
      await side.getByRole("listitem").filter({ hasText: "Explain the selected cells" }).click();
      await expect(side.locator(".cp-text")).toHaveText(first);
      const accepted = await calls();
      expect(accepted).toHaveLength(2);
      expect(JSON.stringify(accepted[1])).toContain(first);
      expect(JSON.stringify(accepted)).not.toContain(last);
      expect((await call("office.sheet.read", { id, range: limit === "text" ? "C1" : "U1000" })).values).toEqual([[last]]);
      await side.getByRole("button", { name: "Close", exact: true }).click();
    }
  } finally {
    try { await model.close(); } finally { await site.stop(); }
  }
});
