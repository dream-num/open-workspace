import { expect, test } from "@playwright/test";
import { turnOnWithDefaults } from "./support/features";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";
import { saved } from "./support/workspace";

/*
 * Spoken documents and per-slide narration in desktop Chrome (BP19 step E; GEN-007, GEN-008, GEN-015, GEN-AT-08,
 * GEN-AT-09). Uses the deterministic model/speech stand-in of tests/support/model-stub.mjs.
 */

async function setUp(page: import("@playwright/test").Page, features: string[]) {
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
  const connection = await call("models.connection.create", { preset: "openai-compatible", name: "Spoken stand-in", address: model.url, key: STUB_KEY });
  await call("models.connection.test", { id: connection.id });
  await call("models.default.set", { kind: "chat", model: { connection: connection.id, model: "gpt-4.1" } });
  await call("models.default.set", { kind: "speech", model: { connection: connection.id, model: "tts-1" } });
  await turnOnWithDefaults(call, features);
  const control = "http://127.0.0.1:" + model.port + "/stub/";
  await page.request.post(control + "reset");
  return { site, model, call, control };
}

const openPanelForDoc = async (page: import("@playwright/test").Page) => {
  const ready = page.waitForResponse(async (response) => response.url().endsWith("/capabilities/copilot.context.resolve") && response.ok() &&
    typeof (await response.json()).viewState?.document?.revision === "number");
  await page.locator('button[data-panel="copilot"]').click();
  await ready;
  return page.getByRole("complementary", { name: /^Ask / });
};

const openPanelForSlides = async (page: import("@playwright/test").Page) => {
  const ready = page.waitForResponse(async (response) => response.url().endsWith("/capabilities/copilot.context.resolve") && response.ok() &&
    typeof (await response.json()).viewState?.presentation?.revision === "number");
  await page.locator('button[data-panel="copilot"]').click();
  await ready;
  return page.getByRole("complementary", { name: /^Ask / });
};

test("GEN-AT-08: Ada asks for the spoken version of a three-section document, plays the audio file beside it, and sees it marked out of date after an edit", async ({ page }, info) => {
  test.setTimeout(120_000);
  const { site, model, call } = await setUp(page, ["copilot.assistant"]);
  try {
    const folder = await call("drive.folder.create", { name: "Project Docs" });
    const target = await call("office.document.create", {
      kind: "doc", name: "East Bridge Plan", folder: folder.id,
      text: "# Introduction\nWelcome to the bridge update.\n## Progress\nAll three piers passed inspection.\n## Next Steps\nOpen to traffic Monday.",
    });
    await page.goto(site.origin + "/#/file/" + target.id);
    await saved(page);

    // While office.spoken is turned off, Listen to this document is shown disabled with the reason.
    const side = await openPanelForDoc(page);
    await expect(side.getByRole("button", { name: "Listen to this document" })).toBeDisabled();
    await expect(side.getByText(/Spoken documents and slide narration is turned off for your organization/)).toBeVisible();

    // Turn on office.spoken and reopen the panel.
    await turnOnWithDefaults(call, ["office.spoken"]);
    await page.locator('button[data-panel="copilot"]').click();
    await openPanelForDoc(page);

    await side.getByRole("button", { name: "Listen to this document" }).click();
    const region = side.getByRole("region", { name: "Listen to this document" });
    await region.getByRole("button", { name: "Create audio", exact: true }).click();

    const card = region.getByRole("article", { name: "Spoken audio" });
    await expect(card.getByRole("link", { name: "East Bridge Plan (Audio).wav" })).toBeVisible({ timeout: 30_000 });
    await expect(card).toContainText("3 sections");
    await expect(card).toContainText("Introduction");
    await expect(card).toContainText("Progress");
    await expect(card).toContainText("Next Steps");

    // The audio element loads a genuine multi-section WAV playable in Chrome (~3 seconds).
    const audio = card.locator("audio");
    await expect(audio).toBeVisible();
    await expect.poll(async () => audio.evaluate((el: HTMLAudioElement) => Number.isFinite(el.duration) ? el.duration : 0), { timeout: 15_000 }).toBeGreaterThan(2.5);
    await info.attach("spoken-doc-ready", { body: await side.screenshot(), contentType: "image/png" });

    // Confirm the audio file sits beside the document in the same Drive folder.
    const listed = await call("drive.file.list", { folder: folder.id }) as { name: string; kind: string }[];
    expect(listed.some((entry) => entry.name === "East Bridge Plan (Audio).wav" && entry.kind === "upload")).toBe(true);

    // After an edit to the document, the page says the audio is out of date.
    await call("office.doc.write", { id: target.id, text: "Traffic opens at 08:00." });
    await expect(card.getByRole("status").filter({ hasText: /Out of date/ })).toBeVisible({ timeout: 20_000 });
    await info.attach("spoken-doc-out-of-date", { body: await side.screenshot(), contentType: "image/png" });
  } finally {
    try { await model.close(); } finally { await site.stop(); }
  }
});

test("GEN-AT-09: a Slides deck where one of three slides has no notes shows three narration scripts and playable audio per slide", async ({ page }, info) => {
  test.setTimeout(120_000);
  const { site, model, call, control } = await setUp(page, ["copilot.assistant", "office.generation", "office.spoken"]);
  try {
    const deck = await call("office.document.create", {
      kind: "slide", name: "Q3 Operations",
      slides: [
        { layout: "title", title: "Q3 Operations", body: "Quarterly review", notes: "Welcome everyone to the Q3 operations review." },
        { layout: "title_and_body", title: "Budget Highlights", body: "Revenue grew 12%\nOperating costs stayed flat" },
        { layout: "title_and_body", title: "Closing", body: "Questions welcome", notes: "Thank you for joining." },
      ],
    });
    const readDeck = await call("office.slide.read", { id: deck.id }) as { slides: { id: string }[] };
    const slide2Id = readDeck.slides[1].id;

    await page.request.post(control + "script", {
      data: {
        model: "gpt-4.1",
        responses: [{
          promptIncludes: "Budget Highlights",
          text: JSON.stringify({
            scripts: [{ slideId: slide2Id, script: "Revenue grew twelve percent this quarter while operating costs stayed flat." }],
          }),
        }],
      },
    });

    await page.goto(site.origin + "/#/file/" + deck.id);
    await saved(page);

    const side = await openPanelForSlides(page);
    await side.getByRole("button", { name: "Narrate slides" }).click();
    const region = side.getByRole("region", { name: "Slide narration" });
    await region.getByRole("button", { name: "Generate narration", exact: true }).click();

    const list = region.getByRole("list");
    await expect(list.locator("li")).toHaveCount(3, { timeout: 30_000 });
    await expect(list.locator("li").nth(0)).toContainText("Speaker notes");
    await expect(list.locator("li").nth(0)).toContainText("Welcome everyone to the Q3 operations review.");
    await expect(list.locator("li").nth(1)).toContainText("Written from slide");
    await expect(list.locator("li").nth(1)).toContainText("Revenue grew twelve percent this quarter while operating costs stayed flat.");
    await expect(list.locator("li").nth(2)).toContainText("Speaker notes");
    await expect(list.locator("li").nth(2)).toContainText("Thank you for joining.");

    // Every slide has a playable audio player loaded in Chrome.
    for (let i = 0; i < 3; i++) {
      const player = list.locator("li").nth(i).locator("audio");
      await expect(player).toBeVisible();
      await expect.poll(async () => player.evaluate((el: HTMLAudioElement) => Number.isFinite(el.duration) ? el.duration : 0), { timeout: 15_000 }).toBeGreaterThan(0.5);
    }
    await info.attach("slide-narration-panel", { body: await side.screenshot(), contentType: "image/png" });
  } finally {
    try { await model.close(); } finally { await site.stop(); }
  }
});
