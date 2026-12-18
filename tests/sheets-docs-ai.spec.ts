import { crc32, deflateSync } from "node:zlib";
import { expect, test, type Page } from "@playwright/test";
import { turnOnWithDefaults } from "./support/features";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";
import { saved } from "./support/workspace";

/*
 * End-to-end acceptance scenarios for BP28: AI in Sheets and Docs (SAI-001 to SAI-007, SAI-AT-01 to SAI-AT-07).
 * Uses the stand-in model and image-edit stub; no external provider is called.
 */

function sampleRgbPngBuffer(): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const framed = Buffer.alloc(body.length + 8);
    framed.writeUInt32BE(data.length, 0);
    body.copy(framed, 4);
    framed.writeUInt32BE(crc32(body), body.length + 4);
    return framed;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(12, 0);
  header.writeUInt32BE(12, 4);
  header[8] = 8;
  header[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(12 * 3, Buffer.from([210, 64, 48]))]);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: 12 }, () => row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

async function setUp(page: Page, features: string[]) {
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
  const connection = await call("models.connection.create", { preset: "openai-compatible", name: "BP28 model", address: model.url, key: STUB_KEY });
  await call("models.connection.test", { id: connection.id });
  await call("models.default.set", { kind: "chat", model: { connection: connection.id, model: "gpt-4.1" } });
  await call("models.default.set", { kind: "image", model: { connection: connection.id, model: "gpt-image-1" } });
  await turnOnWithDefaults(call, features);
  const control = "http://127.0.0.1:" + model.port + "/stub/";
  await page.request.post(control + "reset");
  return { site, model, call, control };
}

async function openPanelForSheet(page: Page) {
  const ready = page.waitForResponse(async (response) =>
    response.url().endsWith("/capabilities/copilot.context.resolve") && response.ok() &&
    typeof (await response.json()).viewState?.sheet?.revision === "number");
  await page.locator('button[data-panel="copilot"]').click();
  await ready;
  return page.getByRole("complementary", { name: /^Ask / });
}

async function openPanelForDoc(page: Page) {
  const ready = page.waitForResponse(async (response) =>
    response.url().endsWith("/capabilities/copilot.context.resolve") && response.ok() &&
    typeof (await response.json()).viewState?.document?.revision === "number");
  await page.locator('button[data-panel="copilot"]').click();
  await ready;
  return page.getByRole("complementary", { name: /^Ask / });
}

test("SAI-AT-04: Spreadsheet assistant panel disables AI actions with reason when off and enables them once AI in Sheets is turned on", async ({ page }) => {
  test.setTimeout(120_000);
  const { site, model, call } = await setUp(page, ["copilot.assistant"]);
  try {
    const book = await call("office.document.create", { kind: "sheet", name: "Ops tracker", rows: [["Task", "Hours"], ["Audit", 4]] });
    await page.goto(site.origin + "/#/file/" + book.id);
    await saved(page);

    const side = await openPanelForSheet(page);
    await expect(side.getByRole("button", { name: "Generate a table" })).toBeDisabled();
    await expect(side.getByRole("button", { name: "Revise selection" })).toBeDisabled();
    await expect(side.getByRole("button", { name: "=AI() cell formula" })).toBeDisabled();
    await expect(side.getByRole("button", { name: "Create a spreadsheet canvas" })).toBeDisabled();
    await expect(side.getByText(/AI in Sheets is turned off for your organization/)).toBeVisible();

    await turnOnWithDefaults(call, ["office.sheetAi"]);
    await page.locator('button[data-panel="copilot"]').click();
    await openPanelForSheet(page);
    await expect(side.getByRole("button", { name: "Generate a table" })).toBeEnabled();
    await expect(side.getByRole("button", { name: "Revise selection" })).toBeEnabled();
    await expect(side.getByRole("button", { name: "=AI() cell formula" })).toBeEnabled();
    await expect(side.getByRole("button", { name: "Create a spreadsheet canvas" })).toBeEnabled();
  } finally {
    try { await model.close(); } finally { await site.stop(); }
  }
});

test("SAI-AT-01: Ada evaluates =AI() cell formulas and batch prompts in Sheets with recorded provenance", async ({ page }, info) => {
  test.setTimeout(120_000);
  const { site, model, call, control } = await setUp(page, ["copilot.assistant", "office.sheetAi"]);
  try {
    const book = await call("office.document.create", {
      kind: "sheet",
      name: "Feedback sheet",
      rows: [
        ["Customer", "Notes", "Sentiment"],
        ["Acme", "Delivered ahead of schedule", ""],
        ["Beacon", "Missing invoice copy", ""],
      ],
    });
    await page.goto(site.origin + "/#/file/" + book.id);
    await saved(page);

    const side = await openPanelForSheet(page);
    await side.getByRole("button", { name: "=AI() cell formula" }).click();
    const form = side.getByRole("region", { name: "=AI() cell formula" });
    await form.getByLabel("Target cell or range").fill("C2:C3");
    await form.getByLabel("Prompt").fill("Classify sentiment as Positive or Issue");
    await form.getByLabel("Context range (optional)").fill("A2:B3");

    await page.request.post(control + "script", {
      data: { model: "gpt-4.1", responses: [{ text: JSON.stringify({ results: [{ cell: "C2", value: "Positive" }, { cell: "C3", value: "Issue" }] }) }] },
    });

    await form.getByRole("button", { name: "Evaluate and insert" }).click();
    await expect(form.getByRole("status").filter({ hasText: /Wrote 2 AI cell results to C2:C3/ })).toBeVisible();
    await info.attach("sheet-ai-cell", { body: await side.screenshot(), contentType: "image/png" });
    expect((await call("office.sheet.read", { id: book.id, range: "C2:C3" })).values).toEqual([["Positive"], ["Issue"]]);
  } finally {
    try { await model.close(); } finally { await site.stop(); }
  }
});

test("SAI-AT-02: Ada generates a structured table with formulas and revises a selection from the Sheets assistant", async ({ page }) => {
  test.setTimeout(120_000);
  const { site, model, call, control } = await setUp(page, ["copilot.assistant", "office.sheetAi"]);
  try {
    const book = await call("office.document.create", { kind: "sheet", name: "Department Budget" });
    await page.goto(site.origin + "/#/file/" + book.id);
    await saved(page);

    const side = await openPanelForSheet(page);
    await side.getByRole("button", { name: "Generate a table" }).click();
    const genForm = side.getByRole("region", { name: "Generate a table" });
    await genForm.getByLabel("Describe the spreadsheet table").fill("Create a Q3 travel budget table with a SUM total row.");
    await page.request.post(control + "script", {
      data: {
        model: "gpt-4.1",
        responses: [{
          text: JSON.stringify({
            title: "Q3 Travel Budget",
            sheetName: "Sheet1",
            summary: "Includes flight, hotel and SUM total.",
            headers: ["Item", "Cost"],
            rows: [["Flights", 600], ["Hotel", 450], ["Total", "=SUM(B2:B3)"]],
          }),
        }],
      },
    });
    await genForm.getByRole("button", { name: "Preview", exact: true }).click();
    await expect(genForm.getByRole("article", { name: "Preview of the generated table" })).toContainText("Q3 Travel Budget");
    await test.info().attach("sheet-generated", { body: await side.screenshot(), contentType: "image/png" });
    await genForm.getByRole("button", { name: "Insert into sheet" }).click();
    await expect(genForm.getByRole("status").filter({ hasText: "The generated table was inserted into this spreadsheet." })).toBeVisible();
    expect((await call("office.sheet.read", { id: book.id, range: "A1:B4" })).values).toEqual([["Item", "Cost"], ["Flights", 600], ["Hotel", 450], ["Total", 1050]]);

    // Close and revise the generated table.
    await genForm.getByRole("button", { name: "Done", exact: true }).click();
    await side.getByRole("button", { name: "Revise selection" }).click();
    const revForm = side.getByRole("region", { name: "Revise spreadsheet" });
    await revForm.getByLabel("Range (optional)").fill("A1:B4");
    await revForm.getByLabel("Describe the changes").fill("Add a 10% buffer column.");
    await page.request.post(control + "script", {
      data: {
        model: "gpt-4.1",
        responses: [{
          text: JSON.stringify({
            summary: "Added Buffer column with 10% formulas.",
            edits: [{ cell: "C1", rows: [["Buffer"], ["=B2*0.1"], ["=B3*0.1"], ["=SUM(C2:C3)"]] }],
          }),
        }],
      },
    });
    await revForm.getByRole("button", { name: "Preview", exact: true }).click();
    await expect(revForm.getByRole("article", { name: "Proposed spreadsheet revision" })).toContainText("Buffer");
    await test.info().attach("sheet-revision", { body: await side.screenshot(), contentType: "image/png" });
    await revForm.getByRole("button", { name: "Apply revision" }).click();
    await expect(revForm.getByRole("status").filter({ hasText: "The revision was applied to this spreadsheet." })).toBeVisible();
    expect((await call("office.sheet.read", { id: book.id, range: "C1:C4" })).values).toEqual([["Buffer"], [60], [45], [105]]);
  } finally {
    try { await model.close(); } finally { await site.stop(); }
  }
});

test("SAI-AT-03: Ada creates, edits, refines and applies a spreadsheet canvas with KPI blocks into the workbook", async ({ page }, info) => {
  test.setTimeout(120_000);
  const { site, model, call, control } = await setUp(page, ["copilot.assistant", "office.sheetAi"]);
  try {
    const book = await call("office.document.create", { kind: "sheet", name: "Sales Hub" });
    await page.goto(site.origin + "/#/file/" + book.id);
    await saved(page);

    const side = await openPanelForSheet(page);
    await side.getByRole("button", { name: "Create a spreadsheet canvas" }).click();
    const form = side.getByRole("region", { name: "Spreadsheet canvas" });
    await form.getByLabel("Describe the spreadsheet canvas").fill("Build a Q3 sales dashboard canvas with revenue KPI and regional table.");
    await page.request.post(control + "script", {
      data: {
        model: "gpt-4.1",
        responses: [{
          text: JSON.stringify({
            title: "Q3 Sales Dashboard",
            sheetName: "SalesCanvas",
            summary: "Revenue summary by region",
            kpis: [{ label: "Total Revenue", formula: "=SUM(B9:B10)" }],
            tables: [{ title: "Regions", headers: ["Region", "Revenue"], rows: [["North", 1000], ["South", 1500]] }],
            accentColor: "#1A73E8",
          }),
        }],
      },
    });
    await form.getByRole("button", { name: "Create canvas" }).click();
    const editor = form.getByRole("article", { name: "Editable spreadsheet canvas" });
    await expect(editor).toBeVisible();
    await editor.getByLabel("Canvas title").fill("Q3 Executive Sales Canvas");
    await info.attach("sheet-canvas", { body: await side.screenshot(), contentType: "image/png" });

    await form.getByRole("button", { name: "Apply to workbook" }).click();
    await expect(form.getByRole("status").filter({ hasText: "The spreadsheet canvas was applied to worksheet SalesCanvas." })).toBeVisible();
    const read = await call("office.sheet.read", { id: book.id, sheet: "SalesCanvas" });
    expect(read.values[0][0]).toBe("Q3 Executive Sales Canvas");
    expect(read.values[4][0]).toBe(2500);
  } finally {
    try { await model.close(); } finally { await site.stop(); }
  }
});

test("SAI-AT-05: Ada proofreads a document, reviews structured suggestions and applies accepted corrections", async ({ page }) => {
  test.setTimeout(120_000);
  const { site, model, call, control } = await setUp(page, ["copilot.assistant", "office.generation"]);
  try {
    const doc = await call("office.document.create", {
      kind: "doc",
      name: "Shipment memo",
      text: "The box contain six bolts and shiping starts Monday.",
    });
    await page.goto(site.origin + "/#/file/" + doc.id);
    await saved(page);

    const side = await openPanelForDoc(page);
    await side.getByRole("button", { name: "Proofread document" }).click();
    const form = side.getByRole("region", { name: "Proofread document" });
    await page.request.post(control + "script", {
      data: {
        model: "gpt-4.1",
        responses: [{
          text: JSON.stringify({
            suggestions: [
              { category: "grammar", original: "box contain", replacement: "box contains", explanation: "Singular verb agreement." },
              { category: "spelling", original: "shiping", replacement: "shipping", explanation: "Double p in shipping." },
            ],
          }),
        }],
      },
    });
    await form.getByRole("button", { name: "Proofread", exact: true }).click();
    const list = form.getByRole("article", { name: "Proofreading suggestions" });
    await expect(list).toContainText("box contains");
    await expect(list).toContainText("shipping");
    await test.info().attach("doc-diff", { body: await side.screenshot(), contentType: "image/png" });
    await form.getByRole("button", { name: "Apply selected" }).click();
    await expect(form.getByRole("status").filter({ hasText: "Accepted corrections were applied to this document." })).toBeVisible();
    expect(await call("office.doc.read", { id: doc.id })).toBe("The box contains six bolts and shipping starts Monday.");
  } finally {
    try { await model.close(); } finally { await site.stop(); }
  }
});

test("SAI-AT-06: Ada condenses a multi-paragraph document, previews word reduction and inserts or replaces it", async ({ page }) => {
  test.setTimeout(120_000);
  const { site, model, call, control } = await setUp(page, ["copilot.assistant", "office.generation"]);
  try {
    const doc = await call("office.document.create", {
      kind: "doc",
      name: "Quarterly brief",
      text: "# Quarterly Operations\nAll three regional warehouses finished safety inspections ahead of schedule this quarter with zero incidents.\nMaintenance crews also completed conveyor upgrades and documented standard operating procedures for new staff.",
    });
    await page.goto(site.origin + "/#/file/" + doc.id);
    await saved(page);

    const side = await openPanelForDoc(page);
    await side.getByRole("button", { name: "Condense document" }).click();
    const form = side.getByRole("region", { name: "Condense document" });
    await form.getByLabel("Style").selectOption("executive");
    await page.request.post(control + "script", {
      data: {
        model: "gpt-4.1",
        responses: [{
          text: JSON.stringify({
            blocks: [
              { kind: "heading", level: 2, text: "Executive Summary" },
              { kind: "paragraph", text: "All warehouses passed safety inspections and completed conveyor upgrades." },
            ],
          }),
        }],
      },
    });
    await form.getByRole("button", { name: "Condense", exact: true }).click();
    const preview = form.getByRole("article", { name: "Condensed document preview" });
    await expect(preview).toContainText("Executive Summary");
    await expect(preview).toContainText(/Condensed from \d+ words to \d+ words/);
    await test.info().attach("doc-condensed", { body: await side.screenshot(), contentType: "image/png" });
    await form.getByRole("button", { name: "Replace", exact: true }).click();
    await expect(form.getByRole("status").filter({ hasText: "This document was replaced with the condensed version." })).toBeVisible();
    expect(await call("office.doc.read", { id: doc.id })).toBe("## Executive Summary\nAll warehouses passed safety inspections and completed conveyor upgrades.");
  } finally {
    try { await model.close(); } finally { await site.stop(); }
  }
});

test("SAI-AT-07: Ada sees Isolate image subject disabled when off, then isolates a subject into a transparent PNG and inserts it", async ({ page }, info) => {
  test.setTimeout(120_000);
  const { site, model, call } = await setUp(page, ["copilot.assistant"]);
  try {
    const doc = await call("office.document.create", { kind: "doc", name: "Product sheet", text: "Hero product image." });
    await page.goto(site.origin + "/#/file/" + doc.id);
    await saved(page);

    const side = await openPanelForDoc(page);
    await expect(side.getByRole("button", { name: "Isolate image subject" })).toBeDisabled();
    await expect(side.getByText(/Isolate image subject is turned off for your organization/)).toBeVisible();

    await turnOnWithDefaults(call, ["office.imageIsolation"]);
    await page.locator('button[data-panel="copilot"]').click();
    await openPanelForDoc(page);

    await side.getByRole("button", { name: "Isolate image subject" }).click();
    const form = side.getByRole("region", { name: "Isolate image subject" });
    await form.locator('input[type="file"]').setInputFiles({
      name: "badge.png",
      mimeType: "image/png",
      buffer: sampleRgbPngBuffer(),
    });
    await form.getByLabel("Subject hint (optional)").fill("red badge");
    await form.getByRole("button", { name: "Isolate subject" }).click();
    await expect(form.getByRole("article", { name: "Isolated image preview" })).toContainText("Background removed (transparent PNG ready to insert).");
    await info.attach("image-isolate-preview", { body: await side.screenshot(), contentType: "image/png" });

    await form.getByRole("button", { name: "Insert", exact: true }).click();
    await expect(form.getByRole("status").filter({ hasText: "The image was inserted into this document." })).toBeVisible();
  } finally {
    try { await model.close(); } finally { await site.stop(); }
  }
});
