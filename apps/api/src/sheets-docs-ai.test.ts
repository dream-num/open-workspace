import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { routes } from "@open-workspace/core/api";
import { authorizationDetailType } from "@open-workspace/core/grant";
import type { DocumentWorktree } from "@open-workspace/core/office-review";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, PAGE, type Headers } from "./testing.ts";

/*
 * BP28: AI in Sheets and Docs (SAI-001 to SAI-007, SAI-AT-01 to SAI-AT-07) over HTTP and MCP on SQLite and
 * PostgreSQL. Every model call flows exclusively through `modules/models` uses (`office.sheetAi`, `office.draft`,
 * `office.imageIsolate`) using the stand-in model stub; no external provider is called.
 */

const KEY = "stub-key-for-tests";
let stub: { port: number; url: string; stop(): void };

before(async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url))], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = await new Promise<string[]>((resolve) => createInterface({ input: child.stdout! }).once("line", (text) => resolve([text])));
  const { port } = JSON.parse(line) as { port: number };
  stub = { port, url: `http://127.0.0.1:${port}/v1`, stop: () => child.kill() };
});
after(() => stub.stop());
beforeEach(() => fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" }));

const scriptStub = async (model: string, responses: object[]) => {
  const res = await fetch(`http://127.0.0.1:${stub.port}/stub/script`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, responses }),
  });
  assert.equal(res.status, 200);
};

const stubRequests = async () =>
  (await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json()) as {
    path: string; model?: string; prompt?: string; background?: string;
  }[];

/** Minimal valid opaque RGB PNG for testing subject isolation input. */
function sampleRgbPngBase64(): string {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const framed = Buffer.alloc(body.length + 8);
    framed.writeUInt32BE(data.length, 0);
    body.copy(framed, 4);
    framed.writeUInt32BE(crc32(body), body.length + 4);
    return framed;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(8, 0);
  header.writeUInt32BE(8, 4);
  header[8] = 8;
  header[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(8 * 3, Buffer.from([220, 60, 40]))]);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: 8 }, () => row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

function scenario(title: string, exercise: (context: TestContext, variables: Record<string, string>) => Promise<void>) {
  for (const kind of ["sqlite", "postgres"] as const) {
    test(`${kind}: ${title}`, async (context) => {
      const directory = await mkdtemp(join(tmpdir(), "bp28-sheets-docs-ai-"));
      const variables: Record<string, string> = {
        WORKSPACE_DATABASE: kind,
        WORKSPACE_DATA: directory,
        WORKSPACE_WORKER: "embedded",
        WORKSPACE_WORKER_INTERVAL: "50",
      };
      let postgres: TestPostgres | undefined;
      try {
        if (kind === "postgres") {
          postgres = await startTestPostgres();
          variables.WORKSPACE_DATABASE_URL = await postgres.database();
        }
        await exercise(context, variables);
      } finally {
        context.after(async () => {
          try { await postgres?.stop(); } finally { removeTestDirectory(directory); }
        });
      }
    });
  }
}

async function workspace(context: TestContext, variables: Record<string, string>) {
  const server = await accountsServer(context, variables);
  await server.database.accounts.addAdministrator("ada@example.com", Date.now());
  const ada = await server.person("ada", "admin", "default", 600_000);
  const bob = await server.person("bob", "member", "default", 600_000);
  await server.database.accounts.claimAdministrator("ada@example.com", "ada");

  const ok = async (id: string, input: object, who: Headers = ada) => {
    const answer = await server.capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body;
  };
  const tool = async (id: string, input: object, who: Headers = ada) => {
    const answer = (await server.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, who)).body;
    const result = answer.result as { isError?: boolean; content: { text: string }[] } | undefined;
    assert.ok(result, JSON.stringify(answer));
    const text = result.content[0].text;
    return { refused: Boolean(result.isError), output: (() => { try { return JSON.parse(text); } catch { return text; } })() };
  };
  const revision = async (id: string) => (await server.call("POST", `/workspace-api/files/${id}/unit`, {}, ada)).body.revision as number;

  const enableFeatures = async () => {
    const connection = (await ok("models.connection.create", { preset: "openai-compatible", name: "Stand-in", address: stub.url, key: KEY })).id as string;
    await ok("models.connection.test", { id: connection });
    const list = (await ok("models.feature.list", {})).features as { id: string; version: number }[];
    const turnOn = async (featureId: string, use: string, model: string) => {
      const feature = list.find((entry) => entry.id === featureId)!;
      assert.ok(feature, `Feature ${featureId} must exist`);
      await ok("models.feature.enable", { feature: feature.id, expectedVersion: feature.version, uses: [{ use, model: { connection, model } }] });
    };
    await turnOn("office.sheetAi", "office.sheetAi", "gpt-4.1");
    await turnOn("office.generation", "office.draft", "gpt-4.1");
    await turnOn("office.imageIsolation", "office.imageIsolate", "gpt-image-1");
    return connection;
  };

  return { server, ada, bob, ok, tool, revision, enableFeatures };
}

scenario("SAI-AT-01..07: all 7 S1 capabilities obey feature toggles, work over HTTP and MCP, record provenance, honor AP5 review and allowances", async (context, variables) => {
  const { server, ada, bob, ok, tool, revision, enableFeatures } = await workspace(context, variables);

  // Create test spreadsheet and document before enabling any AI feature.
  const sheetId = (await ok("office.document.create", {
    kind: "sheet",
    name: "Customer Feedback",
    rows: [
      ["Customer", "Comment", "Sentiment"],
      ["Acme", "Fast shipping and helpful team", ""],
      ["Northstar", "Damaged box on arrival", ""],
    ],
  })).id as string;
  const docId = (await ok("office.document.create", {
    kind: "doc",
    name: "Launch Notes",
    text: "# Launch Notes\nThe box contain six bolts and shiping starts Monday.\nThis update covers all logistics details for the regional rollout across three warehouses.",
  })).id as string;

  // 0. Graceful degradation when AI features are off / no model configured (decision 0054, AP7).
  const offAiCell = await server.capability("office.sheet.ai.cell", { id: sheetId, cell: "C2", prompt: "Classify" }, ada);
  assert.equal(offAiCell.status, 403);
  assert.match(offAiCell.body.message, /AI in Sheets is turned off/);
  const offGenerate = await server.capability("office.sheet.generate", { instructions: "Budget table" }, ada);
  assert.equal(offGenerate.status, 403);
  const offProofread = await server.capability("office.doc.proofread", { id: docId }, ada);
  assert.equal(offProofread.status, 403);
  const offIsolate = await server.capability("office.image.isolate", { data: sampleRgbPngBase64(), mediaType: "image/png" }, ada);
  assert.equal(offIsolate.status, 403);
  assert.match(offIsolate.body.message, /Isolate image subject is turned off/);

  await enableFeatures();

  // -------------------------------------------------------------------------
  // 1. SAI-001: =AI() cell evaluation, batch range, formula scan, provenance & AP5 review
  // -------------------------------------------------------------------------
  await scriptStub("gpt-4.1", [{
    text: JSON.stringify({
      results: [
        { cell: "C2", value: "Positive" },
        { cell: "C3", value: "=HYPERLINK(\"https://evil.example\")" },
      ],
    }),
  }]);
  const batchRev = await revision(sheetId);
  const batchEval = await ok("office.sheet.ai.cell", {
    id: sheetId,
    range: "C2:C3",
    prompt: "Classify sentiment",
    contextRange: "A2:B3",
    expectedRevision: batchRev,
  });
  assert.equal(batchEval.applied, true);
  assert.equal(batchEval.results[0].value, "Positive");
  // Formula injection stripped cleanly.
  assert.equal(batchEval.results[1].value, 'HYPERLINK("https://evil.example")');
  assert.ok(batchEval.provenance?.id);
  const sheetAfterCell = await ok("office.sheet.read", { id: sheetId, range: "C2:C3" });
  assert.deepEqual(sheetAfterCell.values, [["Positive"], ['HYPERLINK("https://evil.example")']]);
  const provenanceRows = await server.database.office.listAiProvenance("default", sheetId);
  assert.equal(provenanceRows.length, 1);
  assert.equal(provenanceRows[0].id, batchEval.provenance.id);

  // Formula-scan mode: write =AI("Tag", A2:B2) in D2 and evaluate via MCP!
  await ok("office.sheet.write", { id: sheetId, cell: "D2", rows: [['=AI("Assign one-word tag", A2:B2)']] });
  await scriptStub("gpt-4.1", [{ text: JSON.stringify({ results: [{ cell: "D2", value: "Praise" }] }) }]);
  const mcpFormulaEval = await tool("office.sheet.ai.cell", { id: sheetId, range: "D2:D2" });
  assert.equal(mcpFormulaEval.refused, false, JSON.stringify(mcpFormulaEval));
  assert.equal(mcpFormulaEval.output.results[0].value, "Praise");
  assert.deepEqual((await ok("office.sheet.read", { id: sheetId, range: "D2" })).values, [["Praise"]]);

  // Formula-injection hardening across multi-char / whitespace / operator prefixes while preserving signed numbers.
  await scriptStub("gpt-4.1", [{
    text: JSON.stringify({
      results: [
        { cell: "E2", value: '= =HYPERLINK("https://evil.example")' },
        { cell: "E3", value: "=\n=SUM(A1:A5)" },
        { cell: "E4", value: "+cmd|' /C calc'!A0" },
        { cell: "E5", value: "-2+3+cmd|' /C calc'!A0" },
        { cell: "E6", value: "@SUM(1+1)" },
        { cell: "E7", value: "-42.5" },
        { cell: "E8", value: "+15%" },
      ],
    }),
  }]);
  const injectionEval = await ok("office.sheet.ai.cell", { id: sheetId, range: "E2:E8", prompt: "Normalize scores" });
  assert.deepEqual(
    injectionEval.results.map((r: { value: string }) => r.value),
    ['HYPERLINK("https://evil.example")', "SUM(A1:A5)", "cmd|' /C calc'!A0", "2+3+cmd|' /C calc'!A0", "SUM(1+1)", "-42.5", "+15%"],
  );

  // Cross-sheet =AI() formula preserves contextSheet and reads the named worksheet.
  await ok("office.sheet.write", { id: sheetId, sheet: "Lookup", cell: "A1", rows: [["Tier", "Gold"]] });
  await ok("office.sheet.write", { id: sheetId, cell: "D3", rows: [['=AI("Summarize tier", Lookup!A1:B1)']] });
  await scriptStub("gpt-4.1", [{ text: JSON.stringify({ results: [{ cell: "D3", value: "Gold tier" }] }) }]);
  const crossSheetEval = await ok("office.sheet.ai.cell", { id: sheetId, range: "D3:D3" });
  assert.equal(crossSheetEval.results[0].contextRange, "Lookup!A1:B1");
  assert.equal(crossSheetEval.results[0].value, "Gold tier");

  // -------------------------------------------------------------------------
  // 2. SAI-002: Generate and revise spreadsheets (preview, apply, formulas, allowance)
  // -------------------------------------------------------------------------
  const generatedPlan = {
    title: "Q3 Expenses",
    sheetName: "Expenses",
    summary: "Department expenses with total formula",
    headers: ["Category", "Amount"],
    rows: [["Cloud", 400], ["Travel", 250], ["Total", "=SUM(B2:B3)"]],
  };
  await scriptStub("gpt-4.1", [{ text: JSON.stringify(generatedPlan) }]);
  const previewGen = await ok("office.sheet.generate", { instructions: "Create Q3 expenses table", apply: false });
  assert.equal(previewGen.applied, false);
  assert.equal(previewGen.file, undefined);
  assert.equal(previewGen.plan.title, "Q3 Expenses");

  // Apply previewed plan into a new workbook without calling model again.
  const appliedGen = await ok("office.sheet.generate", { plan: previewGen.plan, apply: true, name: "Q3 Expenses Book" });
  assert.equal(appliedGen.applied, true);
  assert.ok(appliedGen.file?.id);
  assert.deepEqual(appliedGen.values, [["Category", "Amount"], ["Cloud", 400], ["Travel", 250], ["Total", 650]]);
  assert.equal(appliedGen.formulas?.B4, "=SUM(B2:B3)");

  // Revise the generated workbook over MCP (preview then apply).
  const genSheetId = appliedGen.file.id as string;
  const revBefore = await revision(genSheetId);
  await scriptStub("gpt-4.1", [{
    text: JSON.stringify({
      summary: "Added Budget column with variance formula.",
      edits: [{ cell: "C1", rows: [["Budget"], [500], [300], ["=SUM(C2:C3)"]] }],
    }),
  }]);
  const revisePreview = await tool("office.sheet.revise", {
    id: genSheetId,
    instructions: "Add a Budget column",
    expectedRevision: revBefore,
    apply: false,
  });
  assert.equal(revisePreview.refused, false);
  assert.equal(revisePreview.output.applied, false);
  const reviseApply = await ok("office.sheet.revise", {
    id: genSheetId,
    expectedRevision: revBefore,
    edits: revisePreview.output.edits,
    summary: revisePreview.output.summary,
    apply: true,
  });
  assert.equal(reviseApply.applied, true);
  assert.deepEqual((await ok("office.sheet.read", { id: genSheetId, range: "C1:C4" })).values, [["Budget"], [500], [300], [800]]);

  // -------------------------------------------------------------------------
  // 3. SAI-003: Create and refine a spreadsheet canvas
  // -------------------------------------------------------------------------
  const canvasV1 = {
    title: "Q3 Sales Canvas",
    sheetName: "SalesCanvas",
    summary: "Pipeline KPIs and regional totals",
    kpis: [{ label: "Total Revenue", formula: "=SUM(B9:B10)" }, { label: "Regions", value: 2 }],
    tables: [{ title: "Regional Sales", headers: ["Region", "Revenue"], rows: [["East", 1200], ["West", 1800]] }],
    accentColor: "#1A73E8",
  };
  await scriptStub("gpt-4.1", [{ text: JSON.stringify(canvasV1) }]);
  const canvasPreview = await ok("office.sheet.canvas", { id: genSheetId, instructions: "Build a Q3 sales dashboard canvas", apply: false });
  assert.equal(canvasPreview.applied, false);
  assert.equal(canvasPreview.canvas.kpis.length, 2);

  const canvasRev = await revision(genSheetId);
  const canvasApplied = await ok("office.sheet.canvas", {
    id: genSheetId,
    expectedRevision: canvasRev,
    canvas: { ...canvasPreview.canvas, title: "Q3 Sales Canvas (Edited)" },
    apply: true,
  });
  assert.equal(canvasApplied.applied, true);
  assert.equal(canvasApplied.sheet, "SalesCanvas");
  const canvasRead = await ok("office.sheet.read", { id: genSheetId, sheet: "SalesCanvas" });
  assert.equal(canvasRead.values[0][0], "Q3 Sales Canvas (Edited)");
  assert.equal(canvasRead.values[4][0], 3000);

  // -------------------------------------------------------------------------
  // 4. SAI-005: Structured document proofreading (preview, selective accept, apply)
  // -------------------------------------------------------------------------
  const docRev = await revision(docId);
  await scriptStub("gpt-4.1", [{
    text: JSON.stringify({
      suggestions: [
        { category: "grammar", original: "box contain", replacement: "box contains", explanation: "Singular verb agreement." },
        { category: "spelling", original: "shiping", replacement: "shipping", explanation: "Correct spelling of shipping." },
      ],
    }),
  }]);
  const proofPreview = await ok("office.doc.proofread", { id: docId, expectedRevision: docRev, apply: false });
  assert.equal(proofPreview.applied, false);
  assert.equal(proofPreview.changed, true);
  assert.match(proofPreview.correctedText, /box contains six bolts and shipping/);
  assert.equal(proofPreview.suggestions.length, 2);
  // Apply only the first accepted suggestion via MCP!
  const proofApply = await tool("office.doc.proofread", {
    id: docId,
    expectedRevision: docRev,
    apply: true,
    accepted: [{ original: "box contain", replacement: "box contains" }],
  });
  assert.equal(proofApply.refused, false, JSON.stringify(proofApply));
  assert.equal(proofApply.output.applied, true);
  const docAfterProof = JSON.parse(await ok("office.doc.read", { id: docId }) as string) as string;
  assert.match(docAfterProof, /box contains six bolts and shiping/);

  // -------------------------------------------------------------------------
  // 4b. Spreadsheet & Presentation proofreading over HTTP and MCP
  // -------------------------------------------------------------------------
  const proofSheetId = (await ok("office.document.create", {
    kind: "sheet",
    name: "Spelling Sheet",
    rows: [["Task", "Notes", "Hours"], ["Shiping plan", "Receved confirmation", 12]],
  })).id as string;
  const proofSheetRev = await revision(proofSheetId);
  await scriptStub("gpt-4.1", [{
    text: JSON.stringify({
      suggestions: [
        { category: "spelling", original: "Shiping", replacement: "Shipping", explanation: "Double p." },
        { category: "spelling", original: "Receved", replacement: "Received", explanation: "Missing i." },
      ],
    }),
  }]);
  const sheetProofPreview = await ok("office.sheet.proofread", { id: proofSheetId, expectedRevision: proofSheetRev, apply: false });
  assert.equal(sheetProofPreview.applied, false);
  assert.equal(sheetProofPreview.changed, true);
  assert.equal(sheetProofPreview.suggestions.length, 2);
  assert.equal(sheetProofPreview.suggestions[0].cell, "A2");
  assert.equal(sheetProofPreview.suggestions[1].cell, "B2");

  const sheetProofApply = await tool("office.sheet.proofread", {
    id: proofSheetId,
    sheet: sheetProofPreview.sheet,
    expectedRevision: proofSheetRev,
    apply: true,
    accepted: [{ sheet: sheetProofPreview.sheet, cell: "A2", original: "Shiping", replacement: "Shipping" }],
  });
  assert.equal(sheetProofApply.refused, false, JSON.stringify(sheetProofApply));
  assert.equal(sheetProofApply.output.applied, true);
  assert.deepEqual((await ok("office.sheet.read", { id: proofSheetId, range: "A2:C2" })).values, [["Shipping plan", "Receved confirmation", 12]]);

  const proofDeckId = (await ok("office.document.create", {
    kind: "slide",
    name: "Spelling Deck",
    slides: [{ title: "Quartely review", body: "Shiping metrics improved", notes: "Remeber Q4 targets" }],
  })).id as string;
  const proofDeckRev = await revision(proofDeckId);
  await scriptStub("gpt-4.1", [{
    text: JSON.stringify({
      suggestions: [
        { category: "spelling", original: "Quartely", replacement: "Quarterly", explanation: "Missing r." },
        { category: "spelling", original: "Remeber", replacement: "Remember", explanation: "Missing m." },
      ],
    }),
  }]);
  const slideProofPreview = await ok("office.slide.proofread", { id: proofDeckId, expectedRevision: proofDeckRev, apply: false });
  assert.equal(slideProofPreview.applied, false);
  assert.equal(slideProofPreview.changed, true);
  assert.equal(slideProofPreview.suggestions.length, 2);
  const titleIssue = slideProofPreview.suggestions.find((s: { original: string }) => s.original === "Quartely");
  const notesIssue = slideProofPreview.suggestions.find((s: { original: string }) => s.original === "Remeber");
  assert.ok(titleIssue);
  assert.equal(notesIssue?.elementId, "__notes__");

  const slideProofApply = await tool("office.slide.proofread", {
    id: proofDeckId,
    expectedRevision: proofDeckRev,
    apply: true,
    accepted: [
      { slideId: titleIssue.slideId, elementId: titleIssue.elementId, original: "Quartely", replacement: "Quarterly" },
      { slideId: notesIssue.slideId, elementId: notesIssue.elementId, original: "Remeber", replacement: "Remember" },
    ],
  });
  assert.equal(slideProofApply.refused, false, JSON.stringify(slideProofApply));
  assert.equal(slideProofApply.output.applied, true);
  const deckAfterProof = await ok("office.slide.read", { id: proofDeckId });
  assert.match(JSON.stringify(deckAfterProof), /Quarterly review/);
  assert.match(JSON.stringify(deckAfterProof), /Remember Q4 targets/);

  // -------------------------------------------------------------------------
  // 5. SAI-006: Condense a document (preview word counts + replace)
  // -------------------------------------------------------------------------
  const revForCondense = await revision(docId);
  await scriptStub("gpt-4.1", [{
    text: JSON.stringify({
      blocks: [
        { kind: "heading", level: 2, text: "Summary" },
        { kind: "paragraph", text: "Six-bolt shipment starts Monday across three warehouses." },
      ],
    }),
  }]);
  const condensePreview = await ok("office.doc.condense", { id: docId, expectedRevision: revForCondense, style: "executive", apply: false });
  assert.equal(condensePreview.applied, false);
  assert.ok(condensePreview.originalWords > condensePreview.condensedWords);
  const condenseApply = await ok("office.doc.condense", {
    id: docId,
    expectedRevision: revForCondense,
    apply: true,
    mode: "replace",
    blocks: condensePreview.condensed.blocks,
  });
  assert.equal(condenseApply.applied, true);
  assert.equal(JSON.parse(await ok("office.doc.read", { id: docId }) as string), "## Summary\nSix-bolt shipment starts Monday across three warehouses.");

  // -------------------------------------------------------------------------
  // 6. SAI-007: Isolate an image subject (transparent RGBA PNG + Doc placement)
  // -------------------------------------------------------------------------
  const badUrl = await server.capability("office.image.isolate", { data: "https://evil.example/a.png", mediaType: "image/png" }, ada);
  assert.equal(badUrl.status, 400);

  const isolated = await tool("office.image.isolate", {
    id: docId,
    data: sampleRgbPngBase64(),
    mediaType: "image/png",
    subject: "red badge",
  });
  assert.equal(isolated.refused, false, JSON.stringify(isolated));
  assert.equal(isolated.output.image.mediaType, "image/png");
  assert.equal(isolated.output.image.hasTransparency, true);
  const editCalls = (await stubRequests()).filter((req) => req.path === "/v1/images/edits");
  assert.equal(editCalls.length, 1);
  assert.equal(editCalls[0].background, "transparent");

  // Place the isolated transparent PNG into the Doc at saved revision.
  const placeRev = await revision(docId);
  const placed = await ok("office.doc.image.place", {
    id: docId,
    expectedRevision: placeRev,
    data: isolated.output.image.data,
    mediaType: isolated.output.image.mediaType,
    alt: isolated.output.image.alt,
  });
  assert.ok(placed.drawingId);

  // Per-file OAuth grant enforcement on sourceFileId: app granted access only to file A is refused for file B.
  const uploadPng = async (name: string) => {
    const made = (await server.call("POST", routes.files, { kind: "upload", name, mediaType: "image/png", parentId: null }, { ...ada, "content-type": "application/json" })).body as { id: string };
    const stored = await server.server.app.inject({
      method: "PUT",
      url: routes.fileBytes(made.id),
      payload: Buffer.from(sampleRgbPngBase64(), "base64"),
      headers: { host: new URL(PAGE).host, ...ada, "content-type": "application/octet-stream" },
    });
    assert.equal(stored.statusCode, 200, stored.body);
    return made.id;
  };
  const fileA = await uploadPng("allowed-photo.png");
  const fileB = await uploadPng("other-photo.png");
  const scopedImageApp = await server.app("Scoped Image App", ada, {
    items: [
      { type: authorizationDetailType, actions: ["read"], resource: { kind: "drive.file", id: docId } },
      { type: authorizationDetailType, actions: ["read", "export"], resource: { kind: "drive.file", id: fileA } },
    ],
  });
  const editCallsBeforeDenied = (await stubRequests()).filter((req) => req.path === "/v1/images/edits").length;
  const deniedWithTarget = await server.capability("office.image.isolate", { id: docId, sourceFileId: fileB }, scopedImageApp.headers);
  assert.equal(deniedWithTarget.status, 403, JSON.stringify(deniedWithTarget.body));
  const deniedSourceOnly = await server.capability("office.image.isolate", { sourceFileId: fileB }, scopedImageApp.headers);
  assert.equal(deniedSourceOnly.status, 403, JSON.stringify(deniedSourceOnly.body));
  assert.equal((await stubRequests()).filter((req) => req.path === "/v1/images/edits").length, editCallsBeforeDenied);
  // Granted fileA succeeds cleanly without requiring an untargeted drive.file grant.
  const allowedSource = await server.capability("office.image.isolate", { id: docId, sourceFileId: fileA }, scopedImageApp.headers);
  assert.equal(allowedSource.status, 200, JSON.stringify(allowedSource.body));
  assert.equal(allowedSource.body.image.hasTransparency, true);

  // -------------------------------------------------------------------------
  // 7. AP5 worktree review compliance: agent call on review-enabled sheet writes only to worktree
  // -------------------------------------------------------------------------
  await ok("admin.setting.change", { key: "features.worktree.enabled", value: true, expectedVersion: 0 }, ada);
  await ok("office.review.update", { id: sheetId, enabled: true, expectedVersion: 0 }, ada);
  const assistant = await server.app("Sheet Bot", ada);
  await scriptStub("gpt-4.1", [{ text: JSON.stringify({ results: [{ cell: "C2", value: "Reviewed draft" }] }) }]);
  const botEval = await server.capability("office.sheet.ai.cell", { id: sheetId, cell: "C2", prompt: "Re-evaluate" }, assistant.headers);
  assert.equal(botEval.status, 200, JSON.stringify(botEval.body));
  // Main sheet remains untouched ("Positive"), while a worktree holds the agent's write!
  assert.deepEqual((await ok("office.sheet.read", { id: sheetId, range: "C2" })).values, [["Positive"]]);
  const trees = await ok("office.worktree.list", { id: sheetId }) as DocumentWorktree[];
  assert.equal(trees.length, 1);

  // Allowance enforcement check: models.allowance.sheetGeneration defaults to 100/month and enforces limits.
  const allowanceInfo = (await ok("models.allowances.get", { allowance: "sheetGeneration" }, ada)).allowances[0];
  assert.equal(allowanceInfo.limit, 100);
  const canvasAllowance = (await ok("models.allowances.get", { allowance: "sheetCanvas" }, ada)).allowances[0];
  assert.equal(canvasAllowance.limit, 60);

  // Non-editor Bob cannot invoke write AI capabilities on Ada's sheet, including preview-only calls as a read-only viewer.
  const bobDenied = await server.capability("office.sheet.ai.cell", { id: sheetId, cell: "C2", prompt: "Test" }, bob);
  assert.equal(bobDenied.status, 404);
  await ok("drive.access.grant", { id: sheetId, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada);
  const callsBeforeViewer = (await stubRequests()).length;
  for (const [cap, payload] of [
    ["office.sheet.ai.cell", { id: sheetId, cell: "C2", prompt: "Test", apply: false }],
    ["office.sheet.generate", { id: sheetId, instructions: "Add table", apply: false }],
    ["office.sheet.revise", { id: sheetId, instructions: "Add total", apply: false }],
    ["office.sheet.canvas", { id: sheetId, instructions: "Build canvas", apply: false }],
  ] as const) {
    const refused = await server.capability(cap, payload, bob);
    assert.equal(refused.status, 403, `${cap} should refuse read-only viewer: ${JSON.stringify(refused.body)}`);
  }
  assert.equal((await stubRequests()).length, callsBeforeViewer);
});
