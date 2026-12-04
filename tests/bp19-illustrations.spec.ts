import { expect, test } from "@playwright/test";
import { turnOnWithDefaults } from "./support/features";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";
import { downloadSnapshot, saved } from "./support/workspace";

/*
 * Illustrations in Slides and images in Docs (BP19 step F; GEN-009, GEN-011, GEN-014, GEN-AT-10): the author
 * describes a picture, previews the generated image before anything changes, and inserts it onto the slide or into
 * the document on a click. The image engine is the stand-in of tests/support.
 */

async function setUp(page: import("@playwright/test").Page, enableIllustrations = false) {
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
  const connection = await call("models.connection.create", { preset: "openai-compatible", name: "Image model", address: model.url, key: STUB_KEY });
  await call("models.connection.test", { id: connection.id });
  await call("models.default.set", { kind: "chat", model: { connection: connection.id, model: "gpt-4.1" } });
  await call("models.default.set", { kind: "image", model: { connection: connection.id, model: "gpt-image-1" } });
  await turnOnWithDefaults(call, enableIllustrations ? ["copilot.assistant", "office.illustrations"] : ["copilot.assistant"]);
  await page.request.post("http://127.0.0.1:" + model.port + "/stub/reset");
  return { site, model, call };
}

const openPanelForSlide = async (page: import("@playwright/test").Page) => {
  const ready = page.waitForResponse(async (response) => response.url().endsWith("/capabilities/copilot.context.resolve") && response.ok() &&
    typeof (await response.json()).viewState?.presentation?.revision === "number");
  await page.locator('button[data-panel="copilot"]').click();
  await ready;
  return page.getByRole("complementary", { name: /^Ask / });
};

const openPanelForDoc = async (page: import("@playwright/test").Page) => {
  const ready = page.waitForResponse(async (response) => response.url().endsWith("/capabilities/copilot.context.resolve") && response.ok() &&
    typeof (await response.json()).viewState?.document?.revision === "number");
  await page.locator('button[data-panel="copilot"]').click();
  await ready;
  return page.getByRole("complementary", { name: /^Ask / });
};

test("GEN-AT-10: a Slides author describes an illustration, sees the preview before anything changes, and inserts it onto the slide on a click", async ({ page }, info) => {
  test.setTimeout(120_000);
  const { site, model, call } = await setUp(page, false);
  try {
    const deck = await call("office.document.create", {
      kind: "slide",
      name: "East Bridge Presentation",
      slides: [{ layout: "title_and_body", title: "East Bridge Reopening", body: "Load test passed\nTwo piers rebuilt", notes: "Opening slide." }],
    });
    await page.goto(site.origin + "/#/file/" + deck.id);
    await saved(page);

    // While Illustrations and images is off, the button is shown disabled with the reason.
    const side = await openPanelForSlide(page);
    await expect(side.getByRole("button", { name: "Create an illustration" })).toBeDisabled();
    await expect(side.getByText(/Illustrations and images is turned off for your organization/)).toBeVisible();

    // Enable the image feature and reopen the panel.
    await turnOnWithDefaults(call, ["office.illustrations"]);
    await page.locator('button[data-panel="copilot"]').click();
    await openPanelForSlide(page);

    await side.getByRole("button", { name: "Create an illustration" }).click();
    const form = side.getByRole("region", { name: "Create an illustration" });
    await form.getByLabel("Describe the picture").fill("A clean flat illustration of the East Bridge at sunrise");
    await form.getByLabel("Style (optional)").fill("flat vector illustration");
    await form.getByLabel("Aspect ratio").selectOption("landscape");
    await form.getByLabel("Use the selected slide as context").check();

    await form.getByRole("button", { name: "Create", exact: true }).click();
    const preview = form.getByRole("article", { name: "Preview of the image" });
    const img = preview.locator("img");
    await expect(img).toBeVisible();
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);

    // Checked context checkbox includes the selected slide's text in the draw prompt.
    const slideReqs = (await (await page.request.get("http://127.0.0.1:" + model.port + "/stub/requests")).json()) as { path: string; prompt?: string }[];
    const slideDraw = slideReqs.find((req) => req.path === "/v1/images/generations");
    expect(slideDraw?.prompt).toContain("East Bridge Reopening");

    // Nothing changed on the slide before clicking Insert.
    const before = await call("office.slide.read", { id: deck.id });
    expect(before.slides[0].elements.filter((el: { type: string }) => el.type === "image")).toHaveLength(0);
    await info.attach("slide-illustration-preview", { body: await side.screenshot(), contentType: "image/png" });

    await form.getByRole("button", { name: "Insert", exact: true }).click();
    await expect(form.getByRole("status").filter({ hasText: "The illustration was inserted into this slide." })).toBeVisible();

    const after = await call("office.slide.read", { id: deck.id });
    const images = after.slides[0].elements.filter((el: { type: string }) => el.type === "image");
    expect(images).toHaveLength(1);
    expect(images[0].left).toBeGreaterThanOrEqual(0);
    expect(images[0].top).toBeGreaterThanOrEqual(0);
    expect(images[0].left + images[0].width).toBeLessThanOrEqual(after.width);
    expect(images[0].top + images[0].height).toBeLessThanOrEqual(after.height);

    // Live open Slides editor received the collaborative update.
    await expect.poll(async () => {
      const snap = await downloadSnapshot(page);
      const slide = Object.values(snap.data.slides ?? {})[0] as { elements?: Record<string, { type?: string; imageSourceType?: string }> } | undefined;
      return Object.values(slide?.elements ?? {}).filter((el) => el.type === "image" && el.imageSourceType === "UUID").length;
    }, { timeout: 20_000 }).toBe(1);
  } finally {
    try { await model.close(); } finally { await site.stop(); }
  }
});

test("GEN-AT-10: a Docs author describes an image, sees the preview before anything changes, and inserts it into the document on a click", async ({ page }, info) => {
  test.setTimeout(120_000);
  const { site, model, call } = await setUp(page, false);
  try {
    const doc = await call("office.document.create", {
      kind: "doc",
      name: "East Bridge Report",
      text: "# Overview\nThe East Bridge reopens this Friday.",
    });
    await page.goto(site.origin + "/#/file/" + doc.id);
    await saved(page);

    // While Illustrations and images is off, the button is shown disabled with the reason.
    const side = await openPanelForDoc(page);
    await expect(side.getByRole("button", { name: "Create an image" })).toBeDisabled();
    await expect(side.getByText(/Illustrations and images is turned off for your organization/)).toBeVisible();

    // Enable the image feature and reopen the panel.
    await turnOnWithDefaults(call, ["office.illustrations"]);
    await page.locator('button[data-panel="copilot"]').click();
    await openPanelForDoc(page);

    await side.getByRole("button", { name: "Create an image" }).click();
    const form = side.getByRole("region", { name: "Create an image" });
    // Intentionally short prompt (< 60 chars) with "Use this document as context" unchecked: document text must NOT leak!
    await form.getByLabel("Describe the picture").fill("Steel arch bridge");
    await form.getByLabel("Style (optional)").fill("clean technical diagram");
    await form.getByLabel("Aspect ratio").selectOption("square");
    await expect(form.getByLabel("Use this document as context")).not.toBeChecked();

    await form.getByRole("button", { name: "Create", exact: true }).click();
    const preview = form.getByRole("article", { name: "Preview of the image" });
    const img = preview.locator("img");
    await expect(img).toBeVisible();
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);

    // Verify unchecked context checkbox did NOT forward document text even for a brief prompt (B2).
    const docReqs = (await (await page.request.get("http://127.0.0.1:" + model.port + "/stub/requests")).json()) as { path: string; prompt?: string }[];
    const docDraw = docReqs.find((req) => req.path === "/v1/images/generations");
    expect(docDraw?.prompt).toContain("Steel arch bridge");
    expect(docDraw?.prompt).not.toContain("East Bridge reopens this Friday");

    // Nothing changed in the document before clicking Insert.
    const snapBefore = await downloadSnapshot(page);
    expect(snapBefore.data.drawingsOrder ?? []).toHaveLength(0);
    await info.attach("doc-image-preview", { body: await side.screenshot(), contentType: "image/png" });

    await form.getByRole("button", { name: "Insert", exact: true }).click();
    await expect(form.getByRole("status").filter({ hasText: "The image was inserted into this document." })).toBeVisible();

    // Live open Docs editor received the inline image drawing.
    await expect.poll(async () => {
      const snap = await downloadSnapshot(page);
      const order: string[] = snap.data.drawingsOrder ?? [];
      if (!order.length) return 0;
      const drawing = snap.data.drawings?.[order[0]];
      return drawing?.imageSourceType === "UUID" && (snap.data.body?.customBlocks?.length ?? 0) >= 1 ? order.length : 0;
    }, { timeout: 20_000 }).toBe(1);
  } finally {
    try { await model.close(); } finally { await site.stop(); }
  }
});
