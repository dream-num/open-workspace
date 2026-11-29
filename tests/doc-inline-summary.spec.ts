import { expect, test } from "@playwright/test";
import { turnOnWithDefaults } from "./support/features";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";
import { saved } from "./support/workspace";

test("Docs and Smart Docs insert, discard and refresh one reviewed summary paragraph", async ({ page }, info) => {
  test.setTimeout(120_000);
  const site = await freshServer(WITH_AI, "embedded");
  const model = await startModelStub();
  try {
    await page.goto(site.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "A model that works" })).toBeVisible();
    const call = async (id: string, input: object) => {
      const response = await page.request.post(site.origin + "/workspace-api/capabilities/" + id, { data: input });
      expect(response.status(), id + ": " + (response.ok() ? "" : await response.text())).toBe(200);
      return response.json();
    };
    const connection = await call("models.connection.create", { preset: "openai-compatible", name: "Summary writer", address: model.url, key: STUB_KEY });
    await call("models.connection.test", { id: connection.id });
    await call("models.default.set", { kind: "chat", model: { connection: connection.id, model: "gpt-4.1" } });
    await turnOnWithDefaults(call, ["copilot.assistant"]);
    const control = "http://127.0.0.1:" + model.port + "/stub/";
    const script = (text: string) => page.request.post(control + "script", { data: { model: "gpt-4.1", responses: [{ text: JSON.stringify({ text }) }] } });
    for (const kind of ["doc", "smartdoc"]) {
      const original = "The first boat leaves at eight.";
      const { id } = await call("office.document.create", { kind, name: "Ferry timetable", text: original });
      const body = () => call("office.doc.read", { id });
      const open = async () => {
        await page.goto(site.origin + "/#/file/" + id);
        await saved(page);
        await page.getByRole("button", { name: "Ask Copilot" }).click();
      };
      await open();
      const side = page.getByRole("complementary", { name: "Ask Copilot" });
      const initial = side.getByText("Insert or refresh a document summary", { exact: true });
      const refresh = side.getByRole("button", { name: "Refresh document summary" });
      const accept = side.getByRole("button", { name: "Accept summary" });
      if (await side.locator(".cp-turn").count()) await side.getByRole("button", { name: "New conversation" }).click();
      await script("This suggestion is discarded.");
      await initial.click();
      await expect(accept).toBeVisible();
      await side.getByRole("button", { name: "Discard summary" }).click();
      await expect(accept).toHaveCount(0);
      expect(await body()).toBe(original);
      const first = "Early departure confirmed.";
      await script(first);
      await refresh.click();
      await expect(side.locator(".cp-passage").last()).toHaveText(first);
      await info.attach(kind + "-inline-summary-review", { body: await side.screenshot(), contentType: "image/png" });
      await info.attach(kind + "-inline-summary-geometry", { body: JSON.stringify({ panel: await side.boundingBox(), accept: await accept.boundingBox() }), contentType: "application/json" });
      await accept.click();
      await expect(side.getByText("Summary saved in the document.", { exact: true })).toBeVisible();
      expect(await body()).toBe(first + "\n" + original);
      await side.getByRole("button", { name: "Close", exact: true }).click();
      await call("office.doc.write", { id, text: "The second trip is cancelled." });
      await page.reload();
      await saved(page);
      await page.getByRole("button", { name: "Ask Copilot" }).click();
      await page.request.post(control + "reset");
      const revised = "Only the eight o'clock sailing remains.";
      await script(revised);
      await initial.click();
      await expect(side.locator(".cp-passage").last()).toHaveText(revised);
      const requests = (await (await page.request.get(control + "requests")).json()).filter((r: { path: string }) => r.path === "/v1/chat/completions");
      expect(requests).toHaveLength(1);
      expect(JSON.stringify(requests[0].messages)).toContain(original);
      expect(JSON.stringify(requests[0].messages)).toContain("second trip is cancelled");
      expect(JSON.stringify(requests[0].messages)).not.toContain(first);
      await accept.click();
      await expect(side.getByText("Summary saved in the document.", { exact: true })).toBeVisible();
      expect(await body()).toBe(revised + "\n" + original + "\nThe second trip is cancelled.");
      await side.getByRole("button", { name: "Close", exact: true }).click();
      await info.attach(kind + "-accepted-inline-summary", { body: await page.screenshot(), contentType: "image/png" });
    }
  } finally {
    try { await model.close(); } finally { await site.stop(); }
  }
});
