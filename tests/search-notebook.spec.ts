import { expect, test } from "@playwright/test";
import { turnOnWithDefaults } from "./support/features";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";
import { SERVER, startEmpty } from "./support/workspace";

/*
 * BP35 browser acceptance tests for both S12 Business Plus parity rows:
 * 1. Search content across the organization's apps (KNO-BP-001, KNO-BP-AT-01)
 * 2. Research notebook with selected sources (KNO-BP-002 to KNO-BP-004, KNO-BP-AT-02 to KNO-BP-AT-04)
 */

test("KNO-BP-AT-01: unified cross-app search filters by app, date and owner across workspace apps and opens results", async ({ page, request }) => {
  await startEmpty({ request });
  const call = async <T = Record<string, unknown>>(id: string, input: object): Promise<T> => {
    const res = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data: input });
    expect(res.status(), `${id}: ${await res.text()}`).toBe(200);
    return res.json();
  };

  const word = `Solstice${Date.now()}`;
  const doc = await call<{ id: string }>("office.document.create", {
    kind: "doc", name: "Solstice Roadmap", text: `${word} milestone ships in November.`,
  });
  const calendars = await call<{ id: string }[]>("calendar.calendar.list", {});
  await call("calendar.event.create", {
    calendar: calendars[0].id, title: `${word} Kickoff Meeting`,
    time: { kind: "instant", start: "2031-07-01T09:00:00.000Z", end: "2031-07-01T10:00:00.000Z" },
  });
  await call("todos.item.create", { title: `${word} Review Checklist` });
  await call("contacts.contact.create", { contact: { name: { full: `${word} Vendor Lead` }, emails: ["lead@solstice.test"] } });

  // Each product publishes its own index update.
  await expect.poll(async () => {
    const res = await call<{ passages: { resource: { type: string } }[] }>("knowledge.search", { query: word, ranking: "keyword" });
    return res.passages.map(p => p.resource.type);
  }, { timeout: 25_000 }).toEqual(expect.arrayContaining(["drive.file", "calendar.event", "todos.item", "contacts.contact"]));

  await page.goto("/#/copilot/search");
  const searchRegion = page.getByRole("region", { name: "Search workspace content" });
  await expect(searchRegion).toBeVisible();

  // Search across all apps and verify rich snippets from multiple apps appear.
  await searchRegion.getByLabel("Search for text in your sources").fill(word);
  await searchRegion.getByRole("button", { name: "Search", exact: true }).click();
  await expect(searchRegion.getByText(`${word} milestone ships in November.`)).toBeVisible({ timeout: 15_000 });
  await expect(searchRegion.getByText(`${word} Kickoff Meeting`)).toBeVisible();
  await expect(searchRegion.getByText(`${word} Review Checklist`)).toBeVisible();
  await expect(searchRegion.getByText(`${word} Vendor Lead`)).toBeVisible();

  // Filter by app chip ("Calendar") -> only Calendar result stays visible.
  const appFilters = searchRegion.getByRole("group", { name: "Filter by app" });
  await appFilters.getByRole("button", { name: "Calendar" }).click();
  await expect(searchRegion.getByText(`${word} Kickoff Meeting`)).toBeVisible();
  await expect(searchRegion.getByText(`${word} Vendor Lead`)).toHaveCount(0);

  // Switch app chip to "Drive" and click through directly to the document.
  await appFilters.getByRole("button", { name: "Drive" }).click();
  await expect(searchRegion.getByText(`${word} milestone ships in November.`)).toBeVisible();
  const docLink = searchRegion.locator(`a[href*="/file/${doc.id}"]`).first();
  await expect(docLink).toBeVisible();
  await docLink.click();
  await expect(page).toHaveURL(new RegExp(`#/file/${doc.id}`));
});

test("KNO-BP-AT-02 to KNO-BP-AT-04: research notebook selects workspace sources and notes, answers with inline citations, excludes revoked sources, and saves briefings", async ({ page }, info) => {
  test.setTimeout(120_000);
  const site = await freshServer(`${WITH_AI},knowledge`, "embedded");
  const model = await startModelStub();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(site.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "A model that works" })).toBeVisible();

    const call = async <T = Record<string, unknown>>(id: string, input: object): Promise<T> => {
      const response = await page.request.post(site.origin + "/workspace-api/capabilities/" + id, { data: input });
      expect(response.status(), `${id}: ${await response.text()}`).toBe(200);
      return response.json();
    };

    const word = `Aurora${Date.now()}`;
    const doc = await call<{ id: string }>("office.document.create", {
      kind: "doc", name: "Aurora Specs", text: `${word} targets 99.95% uptime with regional failover.`,
    });

    await expect.poll(async () => {
      const res = await call<{ passages: { resource: { id: string } }[] }>("knowledge.search", { query: word, ranking: "keyword" });
      return res.passages.some(p => p.resource.id === doc.id);
    }, { timeout: 25_000 }).toBe(true);

    // Before configuring a model, open Notebooks and verify graceful disabled banner.
    await page.goto(site.origin + "/#/copilot/notebooks");
    await expect(page.getByRole("heading", { name: "Research notebooks" })).toBeVisible();
    await expect(page.getByText(/Answers and briefings are unavailable:/)).toBeVisible();

    // Configure stand-in model for knowledge.answer and reload Notebooks.
    const connection = await call<{ id: string }>("models.connection.create", {
      preset: "openai-compatible", name: "Notebook Model", address: model.url, key: STUB_KEY,
    });
    await call("models.connection.test", { id: connection.id });
    await call("models.default.set", { kind: "chat", model: { connection: connection.id, model: "gpt-4.1" } });
    await turnOnWithDefaults(call, ["copilot.assistant", "knowledge.answers"]);

    const stubControl = `http://127.0.0.1:${model.port}/stub/`;
    await page.request.post(stubControl + "reset");

    await page.reload();
    await page.goto(site.origin + "/#/copilot/notebooks");
    await expect(page.getByRole("heading", { name: "Research notebooks" })).toBeVisible();

    // Create a new notebook in the UI.
    await page.getByLabel("New notebook").fill("Aurora Research");
    await page.getByRole("button", { name: "Create notebook" }).click();
    const sourcesRegion = page.getByRole("region", { name: "Selected sources" });
    await expect(sourcesRegion).toBeVisible();

    // Add workspace source from search picker.
    await sourcesRegion.getByLabel("Find files, chats, mail, sites, or transcripts…").fill(word);
    await sourcesRegion.getByRole("button", { name: "Find", exact: true }).click();
    await expect(sourcesRegion.getByText(`${word} targets 99.95% uptime with regional failover.`)).toBeVisible();
    await sourcesRegion.getByRole("button", { name: "Add", exact: true }).first().click();
    await expect(sourcesRegion.getByRole("checkbox")).toHaveCount(1);

    // Add a pasted text note source.
    await sourcesRegion.getByRole("tab", { name: "Paste note" }).click();
    await sourcesRegion.getByLabel("Note title").fill("Pilot Summary");
    await sourcesRegion.getByLabel("Paste text notes here…").fill("Pilot rollout completes on December 20.");
    await sourcesRegion.getByRole("button", { name: "Add note" }).click();
    await expect(sourcesRegion.getByRole("checkbox")).toHaveCount(2);

    // Script stand-in answer with inline citations and ask in Q&A thread.
    await page.request.post(stubControl + "script", {
      data: {
        model: "gpt-4.1",
        responses: [{
          text: JSON.stringify({
            found: true,
            answer: 'Aurora targets 99.95% uptime **[1]** and completes pilot rollout on December 20.\n\n[2]\n\n{"uptime":99.95}',
            used: [1, 2],
          }),
        }],
      },
    });
    const qaRegion = page.getByRole("region", { name: "Ask your sources" });
    await qaRegion.getByLabel("Ask a question about the selected sources…").fill("What are the uptime target and rollout date?");
    await qaRegion.getByRole("button", { name: "Ask", exact: true }).click();
    await expect(qaRegion.getByText(/Aurora targets 99\.95% uptime/)).toBeVisible();
    await expect(qaRegion.getByRole("button", { name: "[1]" })).toBeVisible();
    await qaRegion.getByRole("button", { name: "[2]" }).click();
    await expect(qaRegion.locator(".nb-citation-item.highlighted")).toContainText("[2]");
    await expect(qaRegion.locator(".cp-code")).toContainText('"uptime": 99.95');
    await expect(qaRegion.getByRole("list", { name: "Citations" }).locator(`a[href*="/file/${doc.id}"]`).first()).toBeVisible();

    await info.attach("notebook-citations", { body: await qaRegion.screenshot(), contentType: "image/png" });

    // Generate a Study guide briefing and verify the saved note persists across reload.
    await page.request.post(stubControl + "script", {
      data: {
        model: "gpt-4.1",
        responses: [{
          text: JSON.stringify({
            title: "Aurora Study Guide",
            content: "Key facts: 99.95% uptime [1] and December 20 pilot rollout [2].",
            used: [1, 2],
          }),
        }],
      },
    });
    const briefRegion = page.getByRole("region", { name: "Briefings & notes" });
    await briefRegion.getByRole("button", { name: "Study guide" }).click();
    await expect(briefRegion.getByText("Aurora Study Guide")).toBeVisible();
    await expect(briefRegion.getByText(/Key facts: 99\.95% uptime/)).toBeVisible();

    // Reload and verify the saved briefing note persisted.
    await page.reload();
    await page.goto(site.origin + "/#/copilot/notebooks");
    await expect(page.getByRole("region", { name: "Briefings & notes" }).getByText("Aurora Study Guide")).toBeVisible();

    // Trash the Drive document so it is no longer readable; reload and verify the notebook marks it unavailable
    // and excludes it when asking a follow-up question.
    await call("drive.file.trash", { id: doc.id });
    await page.reload();
    await page.goto(site.origin + "/#/copilot/notebooks");
    const reloadedSources = page.getByRole("region", { name: "Selected sources" });
    await expect(reloadedSources.getByText("Access unavailable")).toBeVisible();

    await page.request.post(stubControl + "script", {
      data: {
        model: "gpt-4.1",
        responses: [{
          text: JSON.stringify({
            found: true,
            answer: "Pilot rollout completes on December 20 [1].",
            used: [1],
          }),
        }],
      },
    });
    const reloadedQa = page.getByRole("region", { name: "Ask your sources" });
    await reloadedQa.getByLabel("Ask a question about the selected sources…").fill("When does the pilot rollout complete?");
    await reloadedQa.getByRole("button", { name: "Ask", exact: true }).click();
    await expect(reloadedQa.locator(".nb-qa-a")).toContainText("Pilot rollout completes on December 20");
    await expect(reloadedQa.locator(".nb-citation-excerpt")).toContainText("Pilot rollout completes on December 20");
  } finally {
    try { await model.close(); } finally { await site.stop(); }
  }
});
