import { expect, test } from "@playwright/test";
import { turnOnWithDefaults } from "./support/features";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";
import { downloadSnapshot, menu, saved } from "./support/workspace";

/*
 * A presentation from instructions in Slides' panel (BP19; GEN-001, GEN-002, GEN-015): the plan a person reviews,
 * and the slides made from the plan they approved. The model is the stand-in, told what to answer.
 */

const plan = {
  title: "Reopening the East Bridge",
  slides: [
    { title: "Why the bridge closed", points: ["Storm damage in March", "Two piers needed repair"] },
    { title: "What was repaired", points: ["Both piers rebuilt"] },
    { title: "Safety checks", points: ["Load test passed on 12 June"] },
    { title: "Traffic on opening day", points: ["One lane each way until noon"] },
    { title: "What happens next", points: ["Lighting in autumn"] },
  ],
};

test("GEN-AT-02 and GEN-AT-03: a Slides author plans a presentation from instructions and a document, changes the plan and approves it, and every added slide has speaker notes", async ({ page }, info) => {
  test.setTimeout(120_000);
  const site = await freshServer(WITH_AI, "embedded");
  const model = await startModelStub();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(site.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "A model that works" })).toBeVisible();
    const call = async (id: string, input: object) => {
      const response = await page.request.post(site.origin + "/workspace-api/capabilities/" + id, { data: input });
      expect(response.status(), id + ": " + (response.ok() ? "" : await response.text())).toBe(200);
      return response.json();
    };
    const connection = await call("models.connection.create", { preset: "openai-compatible", name: "Presentation model", address: model.url, key: STUB_KEY });
    await call("models.connection.test", { id: connection.id });
    await call("models.default.set", { kind: "chat", model: { connection: connection.id, model: "gpt-4.1" } });
    await turnOnWithDefaults(call, ["copilot.assistant"]);
    const control = "http://127.0.0.1:" + model.port + "/stub/";
    const brief = await call("office.document.create", { kind: "smartdoc", name: "Bridge brief", text: "# East Bridge\n\nThe load test passed on 12 June. Both piers were rebuilt." });
    const { id } = await call("office.document.create", { kind: "slide", name: "Council briefing", slides: [{ title: "Agenda" }] });
    const withRevision = () => page.waitForResponse(async response => response.url().endsWith("/capabilities/copilot.context.resolve") && response.ok() &&
      typeof (await response.json()).viewState?.presentation?.revision === "number");
    const side = page.getByRole("complementary", { name: /^Ask / });
    const start = side.getByRole("button", { name: "Create a presentation" });

    // GEN-015: until an administrator turns the feature on, the entry is shown disabled with the reason.
    await page.goto(site.origin + "/#/file/" + id);
    await saved(page);
    let resolving = withRevision();
    await page.locator('button[data-panel="copilot"]').click();
    await resolving;
    await expect(start).toBeDisabled();
    await expect(side.getByText(/Generated presentations is turned off for your organization/)).toBeVisible();
    await turnOnWithDefaults(call, ["office.generation"]);
    await page.reload();
    await saved(page);
    resolving = withRevision();
    await page.locator('button[data-panel="copilot"]').click();
    await resolving;
    await expect(start).toBeEnabled();
    await page.request.post(control + "reset");

    // She describes the presentation and adds a document from Drive; nothing is asked of a model before Next.
    await start.click();
    const form = side.getByRole("region", { name: "Create a presentation" });
    const instructions = "Five slides on reopening the East Bridge, for the town council";
    await form.getByLabel("Describe the presentation").fill(instructions);
    await form.locator("summary").filter({ hasText: "Sources" }).click();
    await form.getByLabel("Bridge brief").check();
    const chats = async () => (await (await page.request.get(control + "requests")).json() as { path: string; messages: { role: string; content: string }[] }[]).filter(entry => entry.path === "/v1/chat/completions");
    expect(await chats()).toEqual([]);
    await page.request.post(control + "script", { data: { model: "gpt-4.1", responses: [{ promptIncludes: "<instructions>", text: JSON.stringify(plan) }] } });
    await form.getByRole("button", { name: "Next" }).click();
    const steps = form.getByRole("list", { name: "Slides of the plan" }).getByRole("listitem");
    await expect(steps).toHaveCount(5);
    await expect(form.getByLabel("Title of the presentation")).toHaveValue(plan.title);
    await expect(form.getByLabel("Title of slide 3")).toHaveValue("Safety checks");
    await expect(form.getByLabel("What slide 1 says, a line each")).toHaveValue("Storm damage in March\nTwo piers needed repair");
    const planning = await chats();
    expect(planning).toHaveLength(1);
    const asked = planning[0].messages.find(message => message.role === "user")!.content;
    expect(asked).toContain(instructions);
    expect(asked).toContain("The load test passed on 12 June");
    // The plan changes nothing: the presentation is as it was made.
    const read = () => call("office.slide.read", { id });
    const before = (await read()).slides;
    expect(before).toHaveLength(1);
    await info.attach("presentation-plan", { body: await side.screenshot(), contentType: "image/png" });
    const approve = form.getByRole("button", { name: "Approve" });
    await info.attach("desktop-controls", { body: JSON.stringify({ panel: await side.boundingBox(), approve: await approve.boundingBox(), step: await steps.first().boundingBox() }), contentType: "application/json" });

    // She renames a step and deletes one.
    await form.getByLabel("Title of slide 2").fill("The repair, pier by pier");
    await form.getByRole("button", { name: "Delete slide 4" }).click();
    await expect(steps).toHaveCount(4);
    // A step without a title holds the approval back, and says why.
    await form.getByLabel("Title of slide 3").fill("");
    await expect(approve).toBeDisabled();
    await expect(form.getByText("Give every slide of the plan a title to approve it.")).toBeVisible();
    await form.getByLabel("Title of slide 3").fill("Safety checks");
    // She goes on editing the presentation while the plan is shown: the plan stays as she left it, and is approved
    // at the revision the presentation has once her change is saved.
    await menu(page, "Slide", "New slide");
    await saved(page);
    await expect(form.getByLabel("Title of slide 2")).toHaveValue("The repair, pier by pier");
    await expect(steps).toHaveCount(4);
    await page.request.post(control + "script", { data: { model: "gpt-4.1", responses: [{ promptIncludes: "<plan>", text: JSON.stringify({ slides: [1, 2, 3, 4].map(number => ({
      body: ["Point A of slide " + number, "Point B of slide " + number], notes: number === 3 ? "" : "The presenter explains slide " + number + ".",
    })) }) }] } });
    await approve.click();
    await expect(form.getByRole("status").filter({ hasText: "4 slides were added to this presentation, each with speaker notes" })).toBeVisible({ timeout: 60_000 });
    await info.attach("presentation-made", { body: await side.screenshot(), contentType: "image/png" });
    const made = (await read()).slides as { notes?: string; elements: { role?: string; text?: string }[] }[];
    // Her own new slide is where she put it, and the plan's slides follow at the end, in the plan's order.
    expect(made).toHaveLength(6);
    expect(made.map(slide => slide.elements.find(element => /title/i.test(element.role ?? ""))?.text).filter(Boolean)).toEqual(
      ["Agenda", "Why the bridge closed", "The repair, pier by pier", "Safety checks", "What happens next"]);
    const added = made.slice(2);
    // Where the model wrote no notes, the plan's own points are what the presenter says.
    expect(added.map(slide => slide.notes)).toEqual([
      "The presenter explains slide 1.", "The presenter explains slide 2.", "Safety checks. Load test passed on 12 June.", "The presenter explains slide 4.",
    ]);
    expect(added[0].elements.find(element => element.role === "body")?.text).toBe("Point A of slide 1\nPoint B of slide 1");
    // The open editor has the added slides, as the collaboration service gave them to it.
    await expect.poll(async () => (await downloadSnapshot(page)).data.slideOrder.length, { timeout: 20_000 }).toBe(6);
    const writing = await chats();
    expect(writing).toHaveLength(2);
    expect(writing[1].messages.find(message => message.role === "user")!.content).toContain("The repair, pier by pier");
    // Done returns to the conversation, and the source document was changed by nothing.
    await form.getByRole("button", { name: "Done" }).click();
    await expect(start).toBeVisible();
    expect(await call("office.doc.read", { id: brief.id })).toContain("The load test passed on 12 June");
  } finally {
    try { await model.close(); } finally { await site.stop(); }
  }
});
