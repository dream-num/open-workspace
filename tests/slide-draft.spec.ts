import { expect, test } from "@playwright/test";
import { turnOnWithDefaults } from "./support/features";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";
import { downloadSnapshot, menu, saved } from "./support/workspace";

/*
 * One slide drafted and placed, and reworded text as bullets below the original, in Slides' panel (BP19; GEN-003,
 * GEN-004). The model is the stand-in, told what to answer.
 */

async function setUp(page: import("@playwright/test").Page) {
  const site = await freshServer(WITH_AI, "embedded");
  const model = await startModelStub();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(site.link);
  await makeAdministrator(page);
  await expect(page.getByRole("heading", { name: "A model that works" })).toBeVisible();
  const call = async (id: string, input: object) => {
    const response = await page.request.post(site.origin + "/workspace-api/capabilities/" + id, { data: input });
    expect(response.status(), id + ": " + (response.ok() ? "" : await response.text())).toBe(200);
    return response.json();
  };
  const connection = await call("models.connection.create", { preset: "openai-compatible", name: "Slide model", address: model.url, key: STUB_KEY });
  await call("models.connection.test", { id: connection.id });
  await call("models.default.set", { kind: "chat", model: { connection: connection.id, model: "gpt-4.1" } });
  await turnOnWithDefaults(call, ["copilot.assistant", "office.generation"]);
  const control = "http://127.0.0.1:" + model.port + "/stub/";
  await page.request.post(control + "reset");
  return { site, model, call, control };
}

test("GEN-AT-04: a Slides author drafts a slide, sees it before anything changes, and inserts it after the selected slide", async ({ page }, info) => {
  test.setTimeout(120_000);
  const { site, model, call, control } = await setUp(page);
  try {
    const { id } = await call("office.document.create", { kind: "slide", name: "Council briefing", slides: [
      { title: "Agenda", body: "Bridge\nBudget" }, { title: "The bridge", body: "Closed in March" },
    ] });
    await page.goto(site.origin + "/#/file/" + id);
    await saved(page);
    const ready = page.waitForResponse(async response => response.url().endsWith("/capabilities/copilot.context.resolve") && response.ok() &&
      typeof (await response.json()).viewState?.presentation?.revision === "number");
    await page.locator('button[data-panel="copilot"]').click();
    await ready;
    const side = page.getByRole("complementary", { name: /^Ask / });
    await side.getByRole("button", { name: "Draft a slide" }).click();
    const form = side.getByRole("region", { name: "Draft a slide" });
    await form.getByLabel("What should the slide say?").fill("A slide on the costs so far, as two bullets");
    const costs = { layout: "title_and_body", title: "Costs so far", body: ["Within budget", "Two piers rebuilt"], notes: "We spent less than planned." };
    await page.request.post(control + "script", { data: { model: "gpt-4.1", responses: [{ promptIncludes: "<instructions>", text: JSON.stringify(costs) }] } });
    const read = () => call("office.slide.read", { id });
    const before = (await read()).slides;
    await form.getByRole("button", { name: "Create" }).click();
    const preview = form.getByRole("article", { name: "Preview of the slide" });
    await expect(preview.getByRole("heading", { name: "Costs so far" })).toBeVisible();
    await expect(preview.getByRole("listitem")).toHaveText(["Within budget", "Two piers rebuilt"]);
    await expect(preview).toContainText("We spent less than planned.");
    expect((await read()).slides).toEqual(before);
    await info.attach("slide-draft-preview", { body: await side.screenshot(), contentType: "image/png" });
    await form.getByRole("button", { name: "Insert", exact: true }).click();
    await expect(form.getByRole("status").filter({ hasText: "The slide was added after the selected one" })).toBeVisible();
    const after = (await read()).slides as { notes?: string; elements: { role?: string; text?: string }[] }[];
    expect(after.map(slide => slide.elements.find(element => /title/i.test(element.role ?? ""))?.text)).toEqual(["Agenda", "Costs so far", "The bridge"]);
    expect(after[1].notes).toBe("We spent less than planned.");
    await expect.poll(async () => (await downloadSnapshot(page)).data.slideOrder.length, { timeout: 20_000 }).toBe(3);
  } finally {
    try { await model.close(); } finally { await site.stop(); }
  }
});

test("GEN-AT-05: a Slides author turns the selected text box into bullet points and inserts them below the original", async ({ page }, info) => {
  test.setTimeout(120_000);
  const { site, model, call, control } = await setUp(page);
  try {
    const { id } = await call("office.document.create", { kind: "slide", name: "Operations" });
    const { slides } = await call("office.slide.add", { id, slides: [{ layout: "title_and_body", body: "The gates open on Monday morning\nPlease meet at the front entrance" }] });
    await page.goto(site.origin + "/#/file/" + id);
    await saved(page);
    await menu(page, "Edit", "Select all");
    const box = slides[0].elements[0].id as string;
    const resolved = page.waitForResponse(async response => response.url().endsWith("/capabilities/copilot.context.resolve") && response.ok() &&
      (await response.json()).contentRefs.some((ref: { input: { element?: string } }) => ref.input.element === box));
    await page.locator('button[data-panel="copilot"]').click();
    const source = (await (await resolved).json()).contentRefs.find((ref: { input: { element?: string } }) => ref.input.element).input;
    const side = page.getByRole("complementary", { name: /^Ask / });
    const bullets = [["Gates open Monday"], ["Meet at the front"]];
    await page.request.post(control + "script", { data: { model: "gpt-4.1", responses: [
      { toolCalls: [{ name: "office_slide_read", arguments: source }] }, { text: JSON.stringify({ paragraphs: bullets }) },
    ] } });
    await side.getByRole("listitem").filter({ hasText: "Turn this text box into bullet points" }).click();
    await expect(side.locator(".cp-passage")).toHaveText("Gates open Monday\nMeet at the front", { useInnerText: true });
    await expect(side.locator(".cp-review").getByRole("listitem")).toHaveText(bullets.flat());
    const asked = (await (await page.request.get(control + "requests")).json()).filter((entry: { path: string }) => entry.path === "/v1/chat/completions");
    expect(JSON.stringify(asked.at(-1).messages)).toContain("Write each paragraph as one short bullet point");
    await info.attach("bullets-review", { body: await side.screenshot(), contentType: "image/png" });
    await side.getByRole("button", { name: "Insert below" }).click();
    await expect(side.getByRole("status").filter({ hasText: "The new version was added below the original." })).toBeVisible();
    const elements = (await call("office.slide.read", { id })).slides[0].elements as { id: string; type: string; text?: string; top: number }[];
    const original = elements.find(element => element.id === box)!;
    const added = elements.find(element => element.id !== box && element.type === "text")!;
    expect(original.text).toBe("The gates open on Monday morning\nPlease meet at the front entrance");
    expect(added.text).toBe("Gates open Monday\nMeet at the front");
    expect(added.top).toBeGreaterThan(original.top);
    // The open editor has the second version, each paragraph a bullet.
    await expect.poll(async () => {
      const snapshot = await downloadSnapshot(page);
      const page1 = snapshot.data.slides[snapshot.data.slideOrder[0]];
      return (page1.elements[added.id]?.textData?.body?.paragraphs ?? []).map((paragraph: { bullet?: { listType: string } }) => paragraph.bullet?.listType);
    }, { timeout: 20_000 }).toEqual(["BULLET_LIST", "BULLET_LIST"]);
  } finally {
    try { await model.close(); } finally { await site.stop(); }
  }
});
