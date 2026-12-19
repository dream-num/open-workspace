import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { LocaleType, UniverInstanceType } from "@univerjs/core";
import { ShapeTypeEnum } from "@univerjs-pro/engine-shape";
import { getSlidesEmptySnapshot, PageElementTypeEnum } from "@univerjs-pro/slides";
import { ExchangeFormat, exportToBuffer, FormulaCalculationMode, importBuffer } from "@univerjs-pro/exchange-node";
import { fileRef } from "@open-workspace/core/files";
import { passageAnchorHref } from "@open-workspace/core/anchors";
import { routes } from "@open-workspace/core/api";
import type { KnowledgePassage } from "@open-workspace/core/knowledge";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { COLLABORATION, type Collaboration } from "@open-workspace/office-server/collaboration";
import { COLLABORATION_STORAGE, type CollaborationStorage } from "@open-workspace/office-server/storage";
import { CAPABILITIES, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Caller } from "@open-workspace/server-core/documents";
import { OFFICE_UPLOAD_PASSAGES, PASSAGE_SOURCES, type CanonicalPassages, type OfficeUploadPassages, type PassageSources } from "@open-workspace/server-core/knowledge";
import { MODELS, type ModelService } from "@open-workspace/server-core/models";
import type { ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./modules.ts";
import { accountsServer, type Headers } from "./testing.ts";

const caller: Caller = { workspace: "default", user: "ada", context: { workspace: "default", actor: { kind: "person", id: "ada", name: "Ada" },
  channel: "page", scopes: ["read", "write"], requestId: "sheet-edit" } };

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": original Office files, chart dependencies and live thread access", async t => {
  let collaboration!: Collaboration, sources!: PassageSources, originals!: OfficeUploadPassages, registry!: CapabilityRegistry, models!: ModelService;
  const probe: ServerModule = {
    manifest: { id: "officeindexfixture", version: "1.0.0", platform: 1, testing: true, requires: [COLLABORATION, PASSAGE_SOURCES, OFFICE_UPLOAD_PASSAGES, CAPABILITIES, MODELS] },
    start(_host, services) {
      collaboration = services.get(COLLABORATION);
      sources = services.get(PASSAGE_SOURCES);
      originals = services.get(OFFICE_UPLOAD_PASSAGES);
      registry = services.get(CAPABILITIES);
      models = services.get(MODELS);
      return {};
    },
  };
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const site = await accountsServer(t, {
    WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "organization,authorization,files,drive,office,exchange,models,knowledge,officeindexfixture",
    ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }),
  }, [...installed, probe]).finally(() => { if (pg) t.after(() => pg.stop()); });
  const ada = await site.person("ada", "owner"), bob = await site.person("bob", "member");
  const ok = async (id: string, input: object, who: Headers = ada) => {
    const result = await site.capability(id, input, who);
    assert.equal(result.status, 200, id + " " + JSON.stringify(result.body));
    return result.body;
  };
  const search = async (query: string, who: Headers = ada): Promise<KnowledgePassage[]> =>
    (await ok("knowledge.search", { query, type: "drive.file", ranking: "keyword" }, who)).passages;
  const find = async (id: string, query: string, anchor: string) => {
    let hit: KnowledgePassage | undefined;
    await t.waitFor(async () => {
      hit = (await search(query)).find(p => p.resource.id === id && p.anchor.kind === anchor);
      assert.ok(hit, query + " in " + anchor);
    }, { timeout: 20_000 });
    return hit!;
  };
  const upload = async (name: string, bytes: Buffer) => {
    const made = await site.call("POST", routes.files, { name, kind: "upload", parentId: null, size: bytes.length, mediaType: "application/octet-stream" }, ada);
    assert.equal(made.status, 201);
    const id: string = made.body.id;
    assert.equal((await site.call("PUT", routes.fileBytes(id), bytes, { ...ada, "content-type": "application/octet-stream" })).status, 200);
    return id;
  };
  const convert = t.mock.method(originals, "read");
  const book = await readFile(join(import.meta.dirname, "../../../tests/fixtures/sales-chart.xlsx"));
  const original = await upload("Original.XLSX", book);
  await find(original, "Revenue", "cell");
  await find(original, "Revenue", "chart");
  assert.deepEqual(await search("Revenue", bob), []);
  assert.equal((await site.call("GET", routes.file(original), undefined, ada)).body.kind, "upload");
  assert.equal(convert.mock.callCount(), 1);
  const legacyName = await upload("Legacy.xls", book);
  await find(legacyName, "Revenue", "chart");
  const mismatch = await upload("Mismatched.doc", book);
  await find(mismatch, "Mismatched", "file");
  assert.ok(!(await search("Revenue")).some(p => p.resource.id === mismatch));
  const markdown = await upload("Plan.md", Buffer.from("# Plan 🚀\r\n\r\n**Moonstoneword**"));
  const section = await find(markdown, "Moonstoneword", "paragraph");
  assert.deepEqual(section.anchor, { kind: "paragraph", start: "# Plan 🚀\r\n\r\n".length });
  assert.deepEqual(await search("Moonstoneword", bob), []);
  const binary = await upload("Binary.md", Buffer.from("Hiddenbinary\x00"));
  await find(binary, "Binary", "file");
  assert.deepEqual(await search("Hiddenbinary"), []);
  const cached = await upload("Cached.xlsx", await readFile(join(import.meta.dirname, "../../../modules/translation/server/fixtures/array-cache.xlsx")));
  await find(cached, "Ocean", "cell");
  assert.ok((await search("Lake")).some(p => p.resource.id === cached && p.text === "Lake"));
  assert.ok(!(await search("Red")).some(p => p.resource.id === cached && p.text === "Red"));
  const letter = await upload("Letter.docx", await readFile(join(import.meta.dirname, "fixtures/office-picture.docx")));
  await find(letter, "picture", "paragraph");
  const deck = getSlidesEmptySnapshot("presentation", LocaleType.EN_US, "Notes");
  const page = deck.slides[deck.slideOrder[0]];
  page.elements = { caption: { id: "caption", type: PageElementTypeEnum.Shape,
    shapeData: { shapeType: ShapeTypeEnum.Rect, shapeText: { text: "Pineappleword", isHorizontal: true } },
    transform: { left: 12, top: 15, width: 210, height: 40 } } };
  page.elementOrder = ["caption"];
  const slides = await upload("Slides.pptx", Buffer.from(await exportToBuffer(deck, { type: UniverInstanceType.UNIVER_SLIDE, format: ExchangeFormat.PPTX })));
  await find(slides, "Pineappleword", "slide");
  const invalid = await upload("Brokenword report.docx", Buffer.from("Untrustedpayload"));
  await find(invalid, "Brokenword", "file");
  assert.deepEqual(await search("Untrustedpayload"), []);

  const copy = await site.call("POST", routes.fileConversion(original), { kind: "sheet" }, ada);
  assert.equal(copy.status, 201);
  const id: string = copy.body.id;
  const initial = await importBuffer(book, { type: UniverInstanceType.UNIVER_SHEET, unitId: id,
    fileName: "Original.xlsx", formulaCalculation: FormulaCalculationMode.NO });
  const opened = await site.call("POST", routes.fileUnit(id), { initial }, ada);
  assert.equal(opened.status, 200);
  const first = await find(id, "Revenue", "chart");
  const reader = sources.canonical!("sheet")! as Required<CanonicalPassages>;
  const headsBefore = await reader.revisions("default", [id, "missing", id]);
  assert.deepEqual(headsBefore, await reader.revisions("default", [id]));
  assert.equal(headsBefore.get(id), String(opened.body.revision));
  assert.equal((await reader.revisions("other", [id, "missing"])).size, 0);
  const delta = t.mock.method(reader, "changes");
  const write = (revision: number, row: number, value: string) => collaboration.submit(caller, id, [{
    id: "sheet.mutation.set-range-values", params: { unitId: id, subUnitId: initial.sheetOrder[0], cellValue: { [row]: { 1: { v: value, t: 1 } } } },
  }], revision);
  const next = await write(opened.body.revision, 0, "Turnoverword");
  assert.equal((await reader.revisions("default", [id, "missing"])).get(id), String(next));
  const renamed = await find(id, "Turnoverword", "chart");
  assert.equal(renamed.id, first.id);
  assert.equal((await search("Revenue")).some(p => p.resource.id === id), false);
  const changed = await delta.mock.calls[0]?.result;
  assert.deepEqual(changed?.passages.map(p => p.anchor.kind), ["cell", "chart"]);
  delta.mock.resetCalls();
  const last = await write(next, 2, "Regionalword");
  await find(id, "Regionalword", "cell");
  assert.deepEqual((await delta.mock.calls[0]?.result)?.passages.map(p => p.anchor.kind), ["cell"]);
  assert.equal((await find(id, "Turnoverword", "chart")).id, first.id);

  assert.ok(first.anchor.kind === "chart");
  delta.mock.resetCalls();
  await collaboration.submit(caller, id, [{
    id: "sheet.mutation.remove-chart", params: { unitId: id, subUnitId: first.anchor.sheetId, chartId: first.anchor.chartId },
  }], last);
  await find(id, "Turnoverword", "cell");
  assert.equal((await search("Turnoverword")).some(p => p.anchor.kind === "chart"), false);
  const removed = await delta.mock.calls[0]?.result;
  assert.equal(removed?.passages.length, 0);
  assert.equal(removed?.keys.length, 1);

  const { threadId, commentId } = await ok("office.comment.add", { id, cell: "A1", text: "Discussionword" });
  const root = await find(id, "Discussionword", "comment");
  delta.mock.resetCalls();
  const reply = await ok("office.comment.reply", { id, threadId, text: "Reviewedword" });
  const answer = await find(id, "Reviewedword", "comment");
  assert.deepEqual((await delta.mock.calls[0]?.result)?.passages.map(p => p.anchor.kind), ["comment"]);
  const heads = await reader.revisions("default", [id, "missing"]);
  assert.equal(heads.size, 1);
  assert.ok(heads.get(id)?.includes(":"));
  const revision = Number(heads.get(id)!.split(":")[0]);
  const read = t.mock.method(reader, "read");
  delta.mock.resetCalls();
  await write(revision, 4, "Threadededitword");
  await find(id, "Threadededitword", "cell");
  assert.deepEqual((await delta.mock.calls[0]?.result)?.passages.map(p => p.anchor.kind), ["cell"]);
  assert.equal(read.mock.callCount(), 0);
  assert.equal((await find(id, "Reviewedword", "comment")).id, answer.id);
  read.mock.restore();
  assert.ok(root.anchor.kind === "comment" && root.anchor.commentId === commentId);
  assert.ok(answer.anchor.kind === "comment" && answer.anchor.threadId === threadId && answer.anchor.commentId === reply.commentId);
  const href = passageAnchorHref(answer.resource, answer.anchor);
  assert.ok(href?.includes("thread=" + encodeURIComponent(threadId)) && href.includes("comment=" + encodeURIComponent(reply.commentId)));
  assert.deepEqual(await search("Reviewedword", bob), []);
  const subject = { kind: "user", id: "bob" };
  await ok("drive.access.grant", { id, subject, role: "viewer" });
  assert.equal((await search("Reviewedword", bob))[0]?.id, answer.id);
  assert.ok((await search("Turnoverword", bob)).some(p => p.resource.id === id));
  const notebook = await ok("knowledge.notebook.create", { title: "Review" }, bob);
  await ok("knowledge.notebook.source.add", { notebookId: notebook.id, kind: "resource", resource: answer.resource }, bob);
  const program = (await site.app("Bob's agent", bob, "read")).headers;
  assert.equal((await search("Reviewedword", program))[0]?.id, answer.id);
  const admit = registry.admitRead.bind(registry);
  let commentsAllowed = false;
  const restricted: CapabilityRegistry["admitRead"] = async (tool, input, context, mode) => {
    if (tool === "office.comment.list" && input.id === id && input.threadId === threadId && !commentsAllowed) return false;
    return admit(tool, input, context, mode);
  };
  const policy = t.mock.method(registry, "admitRead", restricted);
  assert.deepEqual(await search("Reviewedword", program), []);
  assert.equal((await site.capability("knowledge.passage.get", { id: answer.id }, program)).status, 404);
  assert.ok((await search("Turnoverword", program)).some(p => p.resource.id === id));
  let prompt = "", revokeBeforeInference = false;
  const generate: ModelService["generate"] = async input => {
    if (revokeBeforeInference) commentsAllowed = false;
    await input.authorize?.();
    prompt = JSON.stringify(input.messages);
    return { text: "", output: { found: false, used: [], answer: "" }, toolCalls: [], finish: "stop", usage: {} };
  };
  const available = t.mock.method(models, "available", async () => ({ state: "ready" as const }));
  const model = t.mock.method(models, "generate", generate);
  const ask = { notebookId: notebook.id, question: "Review the sheet" };
  await ok("knowledge.notebook.ask", ask, program);
  assert.match(prompt, /Turnoverword/);
  assert.doesNotMatch(prompt, /Discussionword|Reviewedword/);
  commentsAllowed = true;
  await ok("knowledge.notebook.ask", ask, program);
  assert.match(prompt, /Discussionword/);
  prompt = "";
  revokeBeforeInference = true;
  assert.equal((await site.capability("knowledge.notebook.ask", ask, program)).status, 403);
  assert.equal(prompt, "");
  model.mock.restore();
  available.mock.restore();
  policy.mock.restore();
  await ok("drive.access.revoke", { id, subject });
  assert.deepEqual(await search("Reviewedword", bob), []);
  assert.deepEqual(await search("Turnoverword", bob), []);
  assert.equal((await site.capability("knowledge.passage.get", { id: answer.id }, bob)).status, 404);
  await ok("office.comment.edit", { id, threadId, commentId: reply.commentId, text: "Revisedword" });
  assert.deepEqual(await search("Reviewedword"), []);
  assert.equal((await find(id, "Revisedword", "comment")).id, answer.id);
  const historical = { query: "Revisedword", type: "drive.file", asOf: Date.now() };
  assert.equal((await ok("knowledge.search", historical)).passages.length, 1);
  await ok("office.comment.delete", { id, threadId, commentId: reply.commentId });
  assert.deepEqual(await search("Revisedword"), []);
  assert.deepEqual((await ok("knowledge.search", historical)).passages, []);
  assert.equal((await site.capability("knowledge.passage.get", { id: answer.id }, ada)).status, 404);
  assert.equal((await find(id, "Discussionword", "comment")).id, root.id);
});

async function sheetFixture(t: TestContext) {
  let collaboration!: Collaboration, sources!: PassageSources, database!: CollaborationStorage["database"];
  const probe: ServerModule = {
    manifest: { id: "snapshotfixture", version: "1.0.0", platform: 1, testing: true, requires: [COLLABORATION, PASSAGE_SOURCES, COLLABORATION_STORAGE] },
    start(_host, services) {
      collaboration = services.get(COLLABORATION);
      sources = services.get(PASSAGE_SOURCES);
      database = services.get(COLLABORATION_STORAGE).database;
      return {};
    },
  };
  const site = await accountsServer(t, {
    WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "off",
    WORKSPACE_MODULES: "organization,authorization,files,drive,office,exchange,knowledge,snapshotfixture",
  }, [...installed, probe]);
  const ada = await site.person("ada", "owner");
  const { id } = (await site.capability("office.document.create", { name: "Sheet", kind: "sheet" }, ada)).body;
  return { site, ada, id, resource: fileRef("default", id), reader: sources.canonical!("sheet")!, database, collaboration };
}

test("a lagging sheet reader resumes at the last saved snapshot and withdraws formula caches until the next save", async t => {
  const { site, ada, id, resource, reader, database, collaboration } = await sheetFixture(t);
  const bytes = await readFile(join(import.meta.dirname, "../../../modules/translation/server/fixtures/array-cache.xlsx"));
  const initial = await importBuffer(bytes, { type: UniverInstanceType.UNIVER_SHEET, unitId: id, fileName: "array-cache.xlsx",
    formulaCalculation: FormulaCalculationMode.NO });
  const opened = await site.call("POST", routes.fileUnit(id), { initial }, ada);
  assert.equal(opened.status, 200);
  const start: number = opened.body.revision;
  let revision = start;
  const texts = async () => (await reader.read(resource, String(revision))).map(p => p.text);
  const write = async () => {
    revision = await collaboration.submit(caller, id, [{
      id: "sheet.mutation.set-range-values", params: { unitId: id, subUnitId: initial.sheetOrder[0], cellValue: { 0: { 0: { v: "change" + revision, t: 1 } } } },
    }], revision);
  };
  const before = await texts();
  assert.ok(before.includes("Ocean") && before.includes("Lake"));
  await write();
  assert.equal(await reader.changes!(resource, String(start), String(revision)), undefined);
  const after = await texts();
  assert.ok(after.some(text => text.startsWith("=")));
  assert.ok(!after.includes("Ocean") && !after.includes("Lake") && !after.includes("Blue"));

  // The real collaboration service persists a new snapshot after 50 edits, outside submit.
  const db = { userID: "workspace", customData: { trusted: true }, request: {} };
  while (revision < start + 50) await write();
  await t.waitFor(async () => {
    assert.equal((await database.getSnapshotInfo(db, id))?.rev, revision);
    const jobs = await site.database.work.tasks.list({ workspace: "default", queue: "knowledge.index", limit: 100 });
    assert.ok(jobs.some(job => {
      const input = job.input as { id?: string; rebuild?: boolean };
      return input?.id === id && input.rebuild;
    }));
  }, { timeout: 20_000 });
  assert.ok((await texts()).includes("Blue"));
  while (revision < start + 102) await write();
  assert.equal(await reader.changes!(resource, String(start), String(revision)), undefined);
  const caughtUp = await texts();
  assert.ok(caughtUp.includes("change" + (revision - 1)));
  assert.ok(!caughtUp.includes("Blue"));
});

test("a sheet delta can touch 10,000 distinct cells and falls back to a complete read above the limit", async t => {
  const { id, resource, reader, collaboration } = await sheetFixture(t);
  const opened = await collaboration.open(caller, id, { id, name: "Items", appVersion: "", locale: "enUS", sheetOrder: ["items"], styles: {},
    sheets: { items: { id: "items", name: "Items", rowCount: 10_001, columnCount: 1, cellData: {} } } });
  const start = String(opened.revision);
  await reader.read(resource, start);
  const submit = (revision: number, cellValue: object) => collaboration.submit(caller, id, [{
    id: "sheet.mutation.set-range-values", params: { unitId: id, subUnitId: "items", cellValue },
  }], revision);
  const cells = Object.fromEntries(Array.from({ length: 10_000 }, (_, row) => [row, { 0: { v: row, t: 2 } }]));
  const limit = await submit(opened.revision, cells);
  assert.equal((await reader.changes!(resource, start, String(limit)))?.passages.length, 10_000);
  const above = await submit(limit, { 10000: { 0: { v: "Lastword", t: 1 } } });
  assert.equal(await reader.changes!(resource, start, String(above)), undefined);
  const all = await reader.read(resource, String(above));
  assert.equal(all.length, 10_001);
  assert.ok(all.some(p => p.text === "Lastword"));
});
