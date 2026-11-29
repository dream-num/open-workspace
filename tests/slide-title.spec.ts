import { expect, test } from "@playwright/test";
import { turnOnWithDefaults } from "./support/features";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";
import { menu, saved } from "./support/workspace";

test("a Slides author reviews a title suggestion before replacing the saved title", async ({ page }, info) => {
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
    const connection = await call("models.connection.create", { preset: "openai-compatible", name: "Slide title model", address: model.url, key: STUB_KEY });
    await call("models.connection.test", { id: connection.id });
    await call("models.default.set", { kind: "chat", model: { connection: connection.id, model: "gpt-4.1" } });
    await turnOnWithDefaults(call, ["copilot.assistant"]);
    const control = "http://127.0.0.1:" + model.port + "/stub/";
    await page.request.post(control + "reset");
    const { id } = await call("office.document.create", { kind: "slide", name: "Release decisions" });
    const { slides } = await call("office.slide.add", { id, slides: [
      { title: "The project's early launch starts next Friday", body: "Private logistics", notes: "Private payments" },
      { title: "A separate budget review", body: "Private budget", notes: "Private reserve" },
    ] });
    await page.goto(site.origin + "/#/file/" + id);
    await saved(page);
    const sourceResponse = () => page.waitForResponse(async response => response.url().endsWith("/capabilities/copilot.context.resolve") && response.ok() &&
      (await response.json()).contentRefs.some((ref: { input: { titleRevision?: number } }) => ref.input.titleRevision !== undefined));
    const resolving = sourceResponse();
    await page.getByRole("button", { name: "Ask Copilot" }).click();
    const side = page.getByRole("complementary", { name: "Ask Copilot" });
    const resolved = await (await resolving).json();
    const source = resolved.contentRefs.find((ref: { input: { titleRevision?: number } }) => ref.input.titleRevision !== undefined).input;
    const selected = slides.find((slide: { id: string }) => slide.id === source.slideId);
    const neighbor = slides.find((slide: { id: string }) => slide.id !== source.slideId);
    const read = () => call("office.slide.read", { id });
    const original = (await read()).slides;
    const revised = "Friday launch";
    await page.request.post(control + "script", { data: { model: "gpt-4.1", responses: [
      { toolCalls: [{ name: "office_slide_read", arguments: { id, slideId: neighbor.id } }] },
      { toolCalls: [{ name: "office_slide_read", arguments: { id, slideId: source.slideId } }] },
      { toolCalls: [{ name: "office_slide_change", arguments: { id, slide: source.slideId, change: "set_title", text: "Unreviewed edit" } }] },
      { toolCalls: [{ name: "office_slide_read", arguments: source }] },
      { text: JSON.stringify({ title: revised }) },
    ] } });
    await side.getByRole("listitem").filter({ hasText: "Suggest a clearer slide title" }).click();
    await expect(side.locator(".cp-text")).toHaveText(revised);
    const requests = (await (await page.request.get(control + "requests")).json() as { path: string; tools: string[]; responseFormat?: { schema: { required: string[] } } }[]).filter(entry => entry.path === "/v1/chat/completions");
    const first = requests[0];
    expect(first.tools).toEqual(["office_slide_read"]);
    expect(requests.at(-1)?.tools).toEqual([]);
    expect(requests.at(-1)?.responseFormat?.schema.required).toEqual(["title"]);
    expect(JSON.stringify(first)).not.toContain(selected.elements[0].text);
    const wire = JSON.stringify(requests);
    expect(wire).toContain(selected.elements.find((element: { role: string }) => ["title", "centerTitle"].includes(element.role)).text);
    expect(wire).not.toContain(neighbor.elements[0].text);
    for (const hidden of ["Private logistics", "Private payments", "Private budget", "Private reserve"]) expect(wire).not.toContain(hidden);
    expect((await read()).slides).toEqual(original);
    const apply = side.getByRole("button", { name: "Replace slide title" });
    await expect(apply).toBeVisible();
    await info.attach("reviewed-slide-title", { body: await side.screenshot(), contentType: "image/png" });
    await info.attach("desktop-panel", { body: JSON.stringify({ panel: await side.boundingBox(), apply: await apply.boundingBox() }), contentType: "application/json" });
    await apply.click();
    await expect(side.getByRole("status").filter({ hasText: "Slide title replaced" })).toBeVisible();
    expect((await read()).slides).toEqual(original.map((slide: { id: string }) => slide.id === neighbor.id ? neighbor : {
      ...selected, elements: selected.elements.map((element: { role: string }) => ["title", "centerTitle"].includes(element.role) ? { ...element, text: revised } : element),
    }));
    // A different editor saves after the next suggestion. The stale result cannot overwrite that save.
    await page.reload();
    await saved(page);
    const nextSource = sourceResponse();
    await page.getByRole("button", { name: "Ask Copilot" }).click();
    const next = (await (await nextSource).json()).contentRefs.find((ref: { input: { titleRevision?: number } }) => ref.input.titleRevision !== undefined).input;
    expect(next.titleRevision).toBeGreaterThan(source.titleRevision);
    await side.getByRole("button", { name: "New conversation" }).click();
    await page.request.post(control + "script", { data: { model: "gpt-4.1", responses: [
      { toolCalls: [{ name: "office_slide_read", arguments: next }] }, { text: JSON.stringify({ title: "An outdated suggestion" }) },
    ] } });
    await side.getByRole("listitem").filter({ hasText: "Suggest a clearer slide title" }).click();
    await expect(side.locator(".cp-text")).toHaveText("An outdated suggestion");
    const current = "A later saved title";
    await call("office.slide.change", { id, change: "set_title", slide: next.slideId, text: current });
    await apply.click();
    await expect(side.getByRole("status").filter({ hasText: /request a new suggestion/i })).toBeVisible();
    expect((await read()).slides.find((slide: { id: string }) => slide.id === next.slideId).elements[0].text).toBe(current);
  } finally {
    try { await model.close(); } finally { await site.stop(); }
  }
});

test("a Slides author reviews the selected body text and applies its exact paragraphs", async ({ page }, info) => {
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
      expect(response.ok(), id + ": " + (response.ok() ? "" : await response.text())).toBe(true);
      return response.json();
    };
    const connection = await call("models.connection.create", { preset: "openai-compatible", name: "Slide wording model", address: model.url, key: STUB_KEY });
    await call("models.connection.test", { id: connection.id });
    await call("models.default.set", { kind: "chat", model: { connection: connection.id, model: "gpt-4.1" } });
    await turnOnWithDefaults(call, ["copilot.assistant"]);
    const control = "http://127.0.0.1:" + model.port + "/stub/";
    await page.request.post(control + "reset");
    const { id } = await call("office.document.create", { kind: "slide", name: "Operations" });
    const { slides } = await call("office.slide.add", { id, slides: [
      { layout: "title_and_body", body: "The gates open on Monday\nMeet at the front", notes: "Private speaker notes" },
    ] });
    await page.goto(site.origin + "/#/file/" + id);
    await saved(page);
    await menu(page, "Edit", "Select all");
    const resolved = page.waitForResponse(async response => response.url().endsWith("/capabilities/copilot.context.resolve") && response.ok() &&
      (await response.json()).contentRefs.some((ref: { input: { element?: string } }) => ref.input.element === slides[0].elements[0].id));
    await page.getByRole("button", { name: "Ask Copilot" }).click();
    const source = (await (await resolved).json()).contentRefs.find((ref: { input: { element?: string } }) => ref.input.element).input;
    const side = page.getByRole("complementary", { name: "Ask Copilot" });
    const paragraphs = [["Gates open Monday"], ["Meet at the entrance 🚀"]];
    await page.request.post(control + "script", { data: { model: "gpt-4.1", responses: [
      { toolCalls: [{ name: "office_slide_read", arguments: source }] }, { text: JSON.stringify({ paragraphs }) },
    ] } });
    await info.attach("selected-text-before", { body: await side.screenshot(), contentType: "image/png" });
    await side.getByRole("listitem").filter({ hasText: "Rewrite this text box" }).click();
    const exact = paragraphs.flat().join("\n");
    await expect(side.locator(".cp-passage")).toHaveText(exact, { useInnerText: true });
    const read = () => call("office.slide.read", { id });
    expect((await read()).slides).toEqual(slides);
    const requests = (await (await page.request.get(control + "requests")).json()).filter((r: { path: string }) => r.path === "/v1/chat/completions");
    expect(requests[0].tools).toEqual(["office_slide_read"]);
    expect(requests.at(-1).tools).toEqual([]);
    expect(JSON.stringify(requests)).not.toContain("Private speaker notes");
    const apply = side.getByRole("button", { name: "Replace selected text" });
    await info.attach("selected-text-review", { body: await side.screenshot(), contentType: "image/png" });
    await info.attach("desktop-controls", { body: JSON.stringify({ panel: await side.boundingBox(), apply: await apply.boundingBox() }), contentType: "application/json" });
    await apply.click();
    await expect(side.getByRole("status").filter({ hasText: "Selected text replaced" })).toBeVisible();
    await info.attach("selected-text-applied", { body: await side.screenshot(), contentType: "image/png" });
    const current = (await read()).slides[0];
    expect(current.elements).toEqual([{ ...slides[0].elements[0], text: exact }]);
    expect(current.notes).toBe(slides[0].notes);
  } finally {
    try { await model.close(); } finally { await site.stop(); }
  }
});
