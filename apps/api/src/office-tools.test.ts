import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readConfig } from "@open-workspace/server-core/config";
import { compose } from "./server.ts";
import { accountsServer } from "./testing.ts";

/*
 * The document tools for presentations, smart tables and whiteboards, and the export into Drive (T1), as the server
 * puts them together: each is called over HTTP and over MCP, as a person's program would, and changes the file as a
 * participant of collaboration.
 */

async function workspace(context: TestContext, variables: Record<string, string> = {}) {
  const data = mkdtempSync(join(tmpdir(), "workspace-office-tools-"));
  const server = await compose(readConfig({ WORKSPACE_DATA: data, WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process", WORKSPACE_WORKER_INTERVAL: "50", ...variables }));
  context.after(async () => {
    await server.close();
    rmSync(data, { recursive: true, force: true });
  });
  const call = async (method: "GET" | "POST", url: string, payload?: object) => {
    const response = await server.app.inject({ method, url, payload });
    return { status: response.statusCode, headers: response.headers, body: response.body.startsWith("{") || response.body.startsWith("[") || response.body.startsWith("\"") ? JSON.parse(response.body) : response.body };
  };
  /** A capability over HTTP, answering its output; a refusal fails the test with its reason. */
  const http = async (id: string, input: object) => {
    const answer = await call("POST", `/workspace-api/capabilities/${id}`, input);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body;
  };
  /** The same capability as an MCP tool, as an assistant calls it on this machine. */
  const mcp = async (id: string, input: object) => {
    const response = await server.app.inject({
      method: "POST", url: "/workspace-api/mcp", headers: { host: "127.0.0.1:3010", accept: "application/json, text/event-stream" },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: id.replaceAll(".", "_"), arguments: input } },
    });
    const { result } = JSON.parse(response.body) as { result: { isError?: boolean; content: { text: string }[] } };
    const text = result.content[0].text;
    // A text output comes as it is, anything else as JSON.
    const parsed = (() => { try { return JSON.parse(text); } catch { return text; } })();
    return { refused: Boolean(result.isError), output: result.isError ? text : parsed };
  };
  const made = async (kind: string, name: string) => (await http("office.document.create", { kind, name })).id as string;
  return { server, call, http, mcp, made };
}

test("a program makes the slides of a presentation and changes them, over HTTP and MCP (T1)", async (context) => {
  const { http, mcp, made } = await workspace(context);
  const deck = await made("slide", "Quarterly review");

  // A new presentation's empty first slide is taken by the first one added.
  const added = await http("office.slide.add", { id: deck, slides: [
    { title: "Quarterly review", body: "Second quarter" , layout: "title" },
    { title: "Results", body: "Revenue up 12%\nCosts flat", notes: "Start with revenue." },
  ] });
  assert.equal(added.slides.length, 2);
  assert.deepEqual(added.slides.map((slide: { layout: string }) => slide.layout), ["title", "title_and_body"]);
  const results = added.slides[1];
  assert.deepEqual(results.elements.map((element: { role: string; text: string }) => [element.role, element.text]), [["title", "Results"], ["body", "Revenue up 12%\nCosts flat"]]);
  assert.equal(results.notes, "Start with revenue.");

  // The same presentation, read and changed by an assistant over MCP.
  const read = await mcp("office.slide.read", { id: deck });
  assert.equal(read.refused, false);
  assert.deepEqual(read.output.slides.map((slide: { elements: { text: string }[] }) => slide.elements[0].text), ["Quarterly review", "Results"]);
  const retitled = await mcp("office.slide.change", { id: deck, change: "set_title", slide: 2, text: "Results by region" });
  assert.equal(retitled.output.slides[1].elements.find((element: { role: string }) => element.role === "title").text, "Results by region");
  // The element keeps its place: the title is still the first thing on the slide.
  assert.equal(retitled.output.slides[1].elements[0].id, results.elements[0].id);
  const copied = await mcp("office.slide.change", { id: deck, change: "duplicate", slide: 2 });
  assert.equal(copied.output.slides.length, 3);
  assert.equal(copied.output.slides[2].elements[0].text, "Results by region");
  assert.notEqual(copied.output.slides[2].id, copied.output.slides[1].id);
  const moved = await http("office.slide.change", { id: deck, change: "move", slide: 3, to: 1 });
  assert.equal(moved.slides[0].elements[0].text, "Results by region");
  const removed = await http("office.slide.change", { id: deck, change: "delete", slide: 1 });
  assert.deepEqual(removed.slides.map((slide: { number: number }) => slide.number), [1, 2]);

  // What the tools refuse is said in words the caller can act on, on both ways in.
  const wrong = await mcp("office.slide.change", { id: deck, change: "set_body", slide: 9, text: "x" });
  assert.equal(wrong.refused, true);
  assert.match(wrong.output, /There is no slide 9\. The presentation has 2 slides/);
  assert.match((await mcp("office.slide.add", { id: deck, slides: [{ layout: "title_only", body: "x" }] })).output, /has no place for body text/);
});

test("a program keeps the records of a smart table, by field and option names, over HTTP and MCP (T1)", async (context) => {
  const { http, mcp, made } = await workspace(context);
  const tracker = await made("base", "Orders");

  // The fields a person would add in the grid: a select with its options, a number, a date and a checkbox.
  const first = await http("office.base.read", { id: tracker });
  assert.equal(first.tables.length, 1);
  assert.deepEqual(first.fields.map((field: { name: string; primary?: boolean }) => [field.name, field.primary ?? false]), [["Name", true]]);
  await http("office.base.reshape", { id: tracker, change: "add_field", name: "Status", type: "singleSelect", options: ["Open", "Shipped"] });
  await http("office.base.reshape", { id: tracker, change: "add_field", name: "Amount", type: "number" });
  await mcp("office.base.reshape", { id: tracker, change: "add_field", name: "Due", type: "date" });
  const shape = await mcp("office.base.reshape", { id: tracker, change: "add_field", name: "Paid", type: "checkbox" });
  assert.deepEqual(shape.output.fields.map((field: { name: string; type: string }) => `${field.name}:${field.type}`), ["Name:text", "Status:singleSelect", "Amount:number", "Due:date", "Paid:checkbox"]);

  const written = await http("office.base.write", { id: tracker, records: [
    { values: { Name: "Paper", Status: "Open", Amount: 12.5, Due: "2026-11-30" } },
    { values: { Name: "Ink", status: "shipped", Amount: "7", Paid: true } },
  ] });
  assert.deepEqual(written.records.map((entry: { values: object }) => entry.values), [
    { Name: "Paper", Status: "Open", Amount: 12.5, Due: "2026-11-30" },
    { Name: "Ink", Status: "Shipped", Amount: 7, Paid: true },
  ]);
  const [paper, ink] = written.records.map((entry: { id: string }) => entry.id);

  // An assistant changes one field of one record and deletes another.
  const changed = await mcp("office.base.write", { id: tracker, records: [{ id: paper, values: { Status: "Shipped", Due: null } }], delete: [ink] });
  assert.deepEqual(changed.output.records[0].values, { Name: "Paper", Status: "Shipped", Amount: 12.5 });
  const read = await mcp("office.base.read", { id: tracker });
  assert.equal(read.output.total, 1);
  assert.deepEqual(read.output.records, [{ id: paper, values: { Name: "Paper", Status: "Shipped", Amount: 12.5 } }]);

  // A value the field cannot hold is refused before anything is written, and says what it takes.
  const refused = await mcp("office.base.write", { id: tracker, records: [{ values: { Name: "Glue" } }, { values: { Status: "Lost" } }] });
  assert.equal(refused.refused, true);
  assert.match(refused.output, /Status has no option "Lost"\. Its options are: Open, Shipped/);
  assert.equal((await http("office.base.read", { id: tracker })).total, 1);
  assert.match((await mcp("office.base.write", { id: tracker, records: [{ values: { Due: "next week" } }] })).output, /Due takes a date such as 2026-11-22/);

  // Tables come and go as a person adds them beside the first.
  const added = await http("office.base.reshape", { id: tracker, change: "add_table", name: "Suppliers" });
  assert.deepEqual(added.tables.map((entry: { name: string }) => entry.name), ["Table 1", "Suppliers"]);
  await http("office.base.write", { id: tracker, table: "Suppliers", records: [{ values: { Name: "Acme" } }] });
  assert.deepEqual((await http("office.base.read", { id: tracker, table: "Suppliers" })).records.map((entry: { values: object }) => entry.values), [{ Name: "Acme" }]);
});

test("a program puts notes, shapes and connectors on a whiteboard and changes them, over HTTP and MCP (T1)", async (context) => {
  const { http, mcp, made } = await workspace(context);
  const board = await made("board", "Retrospective");

  // Two notes and a decision joined by connectors, named by keys within the call.
  const added = await http("office.board.add", { id: board, items: [
    { type: "sticky", key: "went-well", text: "Shipped on time", color: "green" },
    { type: "sticky", key: "to-improve", text: "Too many meetings", color: "orange" },
    { type: "shape", key: "decision", shape: "diamond", text: "Fewer meetings?", left: 200, top: 300 },
    { type: "connector", from: "to-improve", to: "decision", text: "leads to" },
    { type: "text", text: "Sprint 12", left: 0, top: -120 },
  ] });
  assert.equal(added.added.length, 5);
  const byId = new Map(added.elements.map((element: { id: string }) => [element.id, element]));
  const [note, other, decision, connector, title] = added.added.map((id: string) => byId.get(id)) as { type: string; subtype?: string; text?: string; left: number; top: number; from?: string; to?: string }[];
  assert.deepEqual([note.type, note.subtype, note.text], ["shape", "foldedCorner", "Shipped on time"]);
  // A note without a place goes to the right of what is there.
  assert.ok(other.left > note.left, JSON.stringify([note, other]));
  assert.deepEqual([decision.subtype, decision.text, decision.left, decision.top], ["diamond", "Fewer meetings?", 200, 300]);
  assert.deepEqual([connector.type, connector.from, connector.to], ["connector", added.added[1], added.added[2]]);
  assert.deepEqual([title.type, title.text], ["text", "Sprint 12"]);

  // An assistant reads the board and changes it.
  const read = await mcp("office.board.read", { id: board });
  assert.equal(read.output.elements.length, 5);
  await mcp("office.board.change", { id: board, change: "set_text", element: added.added[0], text: "Shipped a day early" });
  await mcp("office.board.change", { id: board, change: "move", element: added.added[2], left: 400, top: 320 });
  const after = await http("office.board.change", { id: board, change: "delete", element: added.added[4] });
  assert.equal(after.elements.length, 4);
  const moved = after.elements.find((element: { id: string }) => element.id === added.added[2]);
  assert.deepEqual([moved.left, moved.top], [400, 320]);
  assert.equal(after.elements.find((element: { id: string }) => element.id === added.added[0]).text, "Shipped a day early");

  // A connector to something that is not there is refused, and nothing of the call is kept.
  const refused = await mcp("office.board.add", { id: board, items: [{ type: "sticky", text: "Lost" }, { type: "connector", from: "nowhere", to: added.added[0] }] });
  assert.equal(refused.refused, true);
  assert.match(refused.output, /Item 2: from names no element on the board/);
  assert.equal((await http("office.board.read", { id: board })).elements.length, 4);
});

test("a program exports a document to an Office file kept in Drive, over HTTP and MCP (T1)", async (context) => {
  const { call, http, mcp, made } = await workspace(context);
  const folder = (await http("drive.folder.create", { name: "Reports" })).id as string;
  const book = (await http("office.document.create", { kind: "sheet", name: "Budget", folder, rows: [["Item", "Cost"], ["Paper", 12]] })).id as string;

  // The export lands beside the document, named after it, as an upload of the right type.
  const xlsx = await http("office.document.export", { id: book });
  assert.deepEqual([xlsx.kind, xlsx.name, xlsx.parentId, xlsx.mediaType], ["upload", "Budget.xlsx", folder, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"]);
  assert.ok(xlsx.size > 1000);
  const bytes = await call("GET", `/workspace-api/files/${xlsx.id}/content`);
  assert.equal(bytes.status, 200);
  assert.equal(bytes.headers["content-type"], "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");

  // A CSV of the sheet, asked for by an assistant, holds the cells as text.
  const csv = await mcp("office.document.export", { id: book, format: "csv", name: "Budget export", folder: null });
  assert.equal(csv.refused, false, JSON.stringify(csv.output));
  assert.deepEqual([csv.output.name, csv.output.parentId], ["Budget export.csv", null]);
  assert.match((await mcp("drive.file.read", { id: csv.output.id })).output, /^Item,Cost\r?\nPaper,12/);

  // A presentation and a whiteboard become PowerPoint files, a smart table an Excel file.
  const deck = await made("slide", "Plan");
  await http("office.slide.add", { id: deck, slides: [{ title: "Plan", body: "One\nTwo" }] });
  assert.equal((await mcp("office.document.export", { id: deck })).output.name, "Plan.pptx");
  const board = await made("board", "Map");
  await http("office.board.add", { id: board, items: [{ type: "sticky", text: "Start" }] });
  assert.equal((await http("office.document.export", { id: board })).name, "Map.pptx");
  const base = await made("base", "Stock");
  await http("office.base.write", { id: base, records: [{ values: { Name: "Paper" } }] });
  assert.equal((await http("office.document.export", { id: base })).name, "Stock.xlsx");

  // A format the kind has not is refused with the ones it has.
  assert.match((await mcp("office.document.export", { id: deck, format: "docx" })).output, /A slide file is exported as pptx/);
});

test("each change a tool makes is an event that names the file and the tool, and an export names the file it made (T1)", async (context) => {
  const { http, mcp, made } = await workspace(context);
  const deck = await made("slide", "Launch");
  const tracker = await made("base", "Leads");
  const board = await made("board", "Ideas");
  const book = (await http("office.document.create", { kind: "sheet", name: "Budget", rows: [["Item"]] })).id as string;
  await http("office.slide.add", { id: deck, slides: [{ title: "Launch" }] });
  await mcp("office.base.write", { id: tracker, records: [{ values: { Name: "Acme" } }] });
  await mcp("office.board.add", { id: board, items: [{ type: "sticky", text: "Idea" }] });
  await http("office.sheet.write", { id: book, rows: [["Paper"]], cell: "A2" });
  // A read changes nothing, and tells nothing.
  await http("office.slide.read", { id: deck });
  const exported = await http("office.document.export", { id: book });

  const events = await http("admin.event.list", { limit: 50 }) as { type: string; subject?: string; data: Record<string, unknown>; actorid: string }[];
  const changes = events.filter((event) => event.type === "office.document.changed").reverse();
  assert.deepEqual(changes.map((event) => [event.subject, event.data.kind, event.data.capability]), [
    [deck, "slide", "office.slide.add"], [tracker, "base", "office.base.write"], [board, "board", "office.board.add"], [book, "sheet", "office.sheet.write"],
  ]);
  assert.ok(changes.every((event) => typeof event.data.revision === "number" && event.actorid));
  const [export_] = events.filter((event) => event.type === "office.document.exported");
  assert.deepEqual(export_.data, { id: book, kind: "sheet", format: "xlsx", file: exported.id });
  // The new file is Drive's like any other.
  assert.ok(events.some((event) => event.type === "files.file.created" && event.data.id === exported.id));
});

test("a document tool's call is a task of the documents queue the person sees, and its answer is theirs alone (T5)", async (context) => {
  const { http, made } = await workspace(context);
  const book = await made("sheet", "Salaries");
  await http("office.sheet.write", { id: book, rows: [["Ada", 120000]] });
  const read = await http("office.sheet.read", { id: book, range: "A1:B1" });
  assert.deepEqual(read.values, [["Ada", 120000]]);

  // The person's tasks list each call, done, in the documents queue.
  const mine = await http("workspace.task.list", {}) as { kind: string; queue: string; state: string; output?: unknown }[];
  const calls = mine.filter((task) => task.queue === "documents");
  assert.deepEqual(calls.map((task) => [task.kind, task.state]).reverse(), [["office.document.create", "done"], ["office.sheet.write", "done"], ["office.sheet.read", "done"]]);
  // What a call answered is sealed for the call: the organization's task lists do not show the document's content.
  const listed = JSON.stringify(await http("admin.task.list", { queue: "documents" }));
  assert.ok(!listed.includes("120000") && !listed.includes("Ada"), listed);
});

test("a call that finds no room in the documents queue gives its place up and changes nothing (T5)", async (context) => {
  // No worker runs here, so nothing takes the task: the call waits its turn, as the person sees, and then gives up.
  const { http, call, server } = await workspace(context, { WORKSPACE_WORKER: "off", WORKSPACE_OFFICE_DOCUMENTS_WAIT_SECONDS: "1" });
  const asked = server.app.inject({ method: "POST", url: "/workspace-api/capabilities/office.document.create", payload: { kind: "sheet", name: "Never", rows: [[1]] } });
  let waiting: { kind: string; state: string; position?: number } | undefined;
  for (let tries = 0; tries < 40 && !waiting; tries++) {
    waiting = (await http("workspace.task.list", { states: ["queued"] }) as { kind: string; state: string; position?: number }[]).find((task) => task.kind === "office.document.create");
    if (!waiting) await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.deepEqual(waiting && [waiting.state, waiting.position], ["queued", 0]);
  const answer = await asked;
  assert.equal(answer.statusCode, 503, answer.body);
  assert.match(JSON.parse(answer.body).message, /waited 1 s for its turn .* and was not run, so nothing changed/);
  const files = (await call("GET", "/workspace-api/files")).body as { name: string }[];
  assert.ok(!files.some((file) => file.name === "Never"));
  assert.deepEqual((await http("workspace.task.list", {}) as { kind: string; state: string }[]).map((task) => [task.kind, task.state]), [["office.document.create", "cancelled"]]);
});

test("a whiteboard's PowerPoint download is a conversion of the exchange queue (T5)", async (context) => {
  const { http, call, made } = await workspace(context);
  const board = await made("board", "Flow");
  await http("office.board.add", { id: board, items: [{ type: "sticky", text: "Start" }] });
  const content = (await call("GET", `/workspace-api/files/${board}/content`)).body;
  let snapshot = content;
  // Drive's copy follows collaboration a moment later.
  for (let tries = 0; tries < 40 && !JSON.stringify(snapshot ?? "").includes("Start"); tries++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    snapshot = (await call("GET", `/workspace-api/files/${board}/content`)).body;
  }
  const answer = await call("POST", "/workspace-api/export/board", snapshot);
  assert.equal(answer.status, 200, JSON.stringify(answer.body).slice(0, 300));
  assert.equal(answer.headers["content-type"], "application/vnd.openxmlformats-officedocument.presentationml.presentation");
  const conversions = (await http("workspace.task.list", {}) as { kind: string; queue: string; state: string }[]).filter((task) => task.queue === "exchange");
  assert.deepEqual(conversions.map((task) => [task.kind, task.state]), [["exchange.board.export", "done"]]);
});

test("an export needs the right to take a copy out, which a document's settings may keep from its viewers (T1)", async (context) => {
  const { capability, mcp, person, app } = await accountsServer(context, { WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50" });
  const ada = await person("ada", "member");
  const grace = await person("grace", "member");
  const book = (await capability("office.document.create", { kind: "sheet", name: "Plan", rows: [["Secret", 1]] }, ada)).body;
  assert.equal((await capability("drive.access.grant", { id: book.id, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada)).status, 200);
  // Grace may read it, and take a copy out until Ada keeps that to editors.
  assert.equal((await capability("office.sheet.read", { id: book.id }, grace)).status, 200);
  assert.equal((await capability("office.document.export", { id: book.id, folder: null }, grace)).status, 200);
  assert.equal((await capability("drive.access.settings.update", { id: book.id, key: "take_out", value: "editor", expectedVersion: 0 }, ada)).status, 200);
  const refused = await capability("office.document.export", { id: book.id, folder: null }, grace);
  assert.deepEqual([refused.status, refused.body.code], [403, "forbidden"]);
  assert.match(refused.body.message, /Exporting Plan is not allowed to you by its settings/);
  // The same refusal reaches her assistant over MCP; Ada still exports.
  const assistant = await app("Grace's assistant", grace);
  const tool = (await mcp("tools/call", { name: "office_document_export", arguments: { id: book.id } }, assistant.headers)).body.result;
  assert.equal(tool.isError, true);
  assert.match(tool.content[0].text, /not allowed to you by its settings/);
  assert.equal((await capability("office.document.export", { id: book.id }, ada)).status, 200);
});
