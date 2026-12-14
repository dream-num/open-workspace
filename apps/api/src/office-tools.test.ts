import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { inflateRawSync } from "node:zlib";
import type { TaskView } from "@open-workspace/core/task";
import { test, type TestContext } from "node:test";
import fastify from "fastify";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { COLLABORATION, type Collaboration } from "@open-workspace/office-server/collaboration";
import type { ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./modules.ts";
import { readConfig } from "@open-workspace/server-core/config";
import { accountsServer } from "./testing.ts";
import { compose } from "./server.ts";

/*
 * The document tools for presentations, smart tables and whiteboards, and the export into Drive (T1), as the server
 * puts them together: each is called over HTTP and over MCP, as a person's program would, and changes the file as a
 * participant of collaboration.
 */

async function finishedTask(current: () => Promise<TaskView>) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const task = await current();
    if (["done", "cancelled", "failed"].includes(task.state)) return task;
    assert.ok(Date.now() < deadline, `Task ${task.id} stayed ${task.state}`);
    await wait(40);
  }
}

/** Reads an OOXML member from its ZIP central directory, including entries that use data descriptors. */
function zipPart(zip: Buffer, name: string): string {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, "ZIP central directory is missing");
  let offset = zip.readUInt32LE(end + 16);
  while (zip.readUInt32LE(offset) === 0x02014b50) {
    const length = zip.readUInt16LE(offset + 28);
    const compressed = zip.readUInt32LE(offset + 20);
    if (zip.toString("utf8", offset + 46, offset + 46 + length) === name) {
      const local = zip.readUInt32LE(offset + 42);
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const body = zip.subarray(start, start + compressed);
      return (zip.readUInt16LE(offset + 10) === 8 ? inflateRawSync(body) : body).toString("utf8");
    }
    offset += 46 + length + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
  }
  throw new Error(`ZIP is missing ${name}`);
}

async function workspace(context: TestContext, variables: Record<string, string> = {}) {
  const data = mkdtempSync(join(tmpdir(), "workspace-office-tools-"));
  const server = await compose(readConfig({ WORKSPACE_DATA: data, WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process", WORKSPACE_WORKER_INTERVAL: "50", ...variables }));
  context.after(async () => {
    await server.close();
    removeTestDirectory(data);
  });
  const call = async (method: "GET" | "POST" | "PUT", url: string, payload?: object) => {
    const response = await server.app.inject({ method, url, payload });
    return { status: response.statusCode, headers: response.headers, body: response.body.startsWith("{") || response.body.startsWith("[") || response.body.startsWith("\"") ? JSON.parse(response.body) : response.body };
  };
  const finishedExport = (id: string) => finishedTask(async () =>
    (await call("POST", "/workspace-api/capabilities/workspace.task.get", { id })).body);
  /** A capability over HTTP, answering its output; a refusal fails the test with its reason. */
  const http = async (id: string, input: object) => {
    const answer = await call("POST", `/workspace-api/capabilities/${id}`, input);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    if (id !== "office.document.export") return answer.body;
    assert.equal(answer.body.kind, "workspace.capability.run");
    const task = await finishedExport(answer.body.id);
    assert.equal(task.state, "done", JSON.stringify(task.error));
    return task.output as typeof answer.body;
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
    if (id === "office.document.export" && !result.isError) {
      const task = await finishedExport(parsed.id);
      return { refused: task.state !== "done", output: task.error?.message ?? task.output as typeof parsed };
    }
    return { refused: Boolean(result.isError), output: result.isError ? text : parsed };
  };
  const made = async (kind: string, name: string) => (await http("office.document.create", { kind, name })).id as string;
  return { server, call, http, mcp, made };
}

function scenario(title: string, exercise: (context: TestContext, variables: Record<string, string>) => Promise<void>) {
  for (const kind of ["sqlite", "postgres"] as const) {
    test(`${title} (${kind})`, async (context) => {
      const variables: Record<string, string> = { WORKSPACE_DATABASE: kind };
      let postgres: TestPostgres | undefined;
      try {
        if (kind === "postgres") {
          postgres = await startTestPostgres();
          variables.WORKSPACE_DATABASE_URL = await postgres.database();
        }
        await exercise(context, variables);
      } finally {
        // Stop the API instances and workers before releasing their PostgreSQL database.
        if (postgres) context.after(() => postgres!.stop());
      }
    });
  }
}

scenario("a reviewed slide title reads only its original title and changes once at the saved revision", async (context, variables) => {
  const { call, http, mcp } = await workspace(context, variables);
  const { id } = await http("office.document.create", { kind: "slide", name: "Titles" });
  const { slides } = await http("office.slide.add", { id, slides: [
    { title: "The original title", body: "Keep my body", notes: "Keep my notes" }, { title: "Private neighbor title", body: "Other" },
  ] });
  const [active, other] = slides;
  const unit = await call("POST", `/workspace-api/files/${id}/unit`, {});
  const expectedRevision = unit.body.revision;
  assert.ok(Number.isSafeInteger(expectedRevision));
  const read = { id, slideId: active.id, titleRevision: expectedRevision };
  assert.equal(await http("office.slide.read", read), "The original title");
  assert.deepEqual(await mcp("office.slide.read", read), { refused: false, output: "The original title" });
  assert.equal((await mcp("office.slide.read", { ...read, slideId: "1" })).refused, true);
  assert.equal((await mcp("office.slide.change", { id, slide: "1", change: "set_title", text: "Wrong", expectedRevision })).refused, true);
  const update = { id, slide: active.id, change: "set_title", expectedRevision };
  const attempts = await Promise.all(["First proposal", "Second proposal"].map(text => call("POST", "/workspace-api/capabilities/office.slide.change", { ...update, text })));
  assert.equal(attempts.filter(result => result.status === 200).length, 1);
  assert.ok(attempts.some(result => result.status === 409 || result.status === 412), JSON.stringify(attempts));
  const title = attempts.find(result => result.status === 200)!.body;
  const current = await http("office.slide.read", { id });
  assert.deepEqual(current.slides[1], other);
  assert.deepEqual(current.slides[0], { ...active, elements: active.elements.map((element: { text?: string }) =>
    element.text === "The original title" ? { ...element, text: title } : element) });
  assert.equal((await mcp("office.slide.change", { ...update, text: "Stale" })).refused, true);
  assert.equal((await mcp("office.slide.read", read)).refused, true);
  assert.deepEqual((await http("office.slide.read", { id })).slides, current.slides);
});

scenario("a reviewed text box keeps mixed title styles and paragraph formatting at the saved revision", async (context, variables) => {
  const { call, http, mcp } = await workspace(context, variables);
  const source = await http("office.document.create", { kind: "slide", name: "Source" });
  const added = await http("office.slide.add", { id: source.id, slides: [{ title: "Fast launch", body: "Keep my body", notes: "Private notes" }] });
  const page = added.slides[0];
  const title = page.elements.find((element: { text?: string }) => element.text === "Fast launch");
  const snapshot = async (id: string, expected: string) => {
    for (let tries = 0; tries < 80; tries++) {
      const { body } = await call("GET", `/workspace-api/files/${id}/content`);
      if (body?.slides?.[page.id]?.elements?.[title.id]?.text === expected) return body;
      await wait(50);
    }
    assert.fail("Drive did not receive the native presentation revision");
  };
  const data = await snapshot(source.id, title.text);
  const saved = data.slides[page.id].elements[title.id];
  const runs = [{ st: 0, ed: 4, ts: { bl: 1 } }, { st: 4, ed: 11, ts: { it: 1, cl: { rgb: "#056300" } } }];
  const paragraphs = [{ startIndex: 11, paragraphId: "title", paragraphStyle: { horizontalAlign: 2 } },
    { startIndex: 17, paragraphId: "when", bullet: { listId: "dates", listType: "BULLET_LIST" } }];
  const doc = { id: title.id, documentStyle: { pageSize: { width: 400, height: 100 } },
    body: { dataStream: "Fast launch\rToday\r\n", textRuns: runs, paragraphs } };
  const config = { textData: doc, textDataByLevel: { slide: doc, master: { id: "master", body: { dataStream: "Private master\r\n" } } } };
  saved.placeholder.textConfig = config;
  const { body: { id } } = await call("POST", "/workspace-api/files", { kind: "slide", name: "Formatted title", parentId: null });
  const put = await call("PUT", `/workspace-api/files/${id}/content`, { content: { ...data, id }, preview: "" });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  const expectedRevision = (await call("POST", `/workspace-api/files/${id}/unit`, {})).body.revision;
  const read = { id, slideId: page.id, element: title.id, expectedRevision };
  assert.deepEqual(await http("office.slide.read", read), [["Fast", " launch"], ["Today"]]);
  assert.deepEqual((await mcp("office.slide.read", read)).output, [["Fast", " launch"], ["Today"]]);
  const update = { id, slide: page.id, change: "set_text", element: title.id, expectedRevision };
  assert.equal((await mcp("office.slide.change", { ...update, paragraphs: [["Unformatted"], ["Later"]] })).refused, true);
  const revised = [["Rapid", " rollout 🚀"], ["Friday"]];
  assert.deepEqual(await mcp("office.slide.change", { ...update, paragraphs: revised }), { refused: false, output: revised });
  assert.equal((await mcp("office.slide.change", { ...update, paragraphs: revised })).refused, true);
  const after = (await snapshot(id, "Rapid rollout 🚀\nFriday")).slides[page.id];
  const updated = after.elements[title.id];
  const document = updated.placeholder.textConfig.textData;
  assert.equal(document.body.dataStream, "Rapid rollout 🚀\rFriday\r\n");
  assert.deepEqual(document.body.textRuns, [{ ...runs[0], ed: 5 }, { ...runs[1], st: 5, ed: 16 }]);
  assert.deepEqual(document.body.paragraphs, [{ ...paragraphs[0], startIndex: 16 }, { ...paragraphs[1], startIndex: 23 }]);
  assert.deepEqual(updated.placeholder.textConfig.textDataByLevel, { ...config.textDataByLevel, slide: document });
  assert.deepEqual(updated.transform, saved.transform);
  assert.deepEqual(after.elementOrder, data.slides[page.id].elementOrder);
  assert.deepEqual(after.elements[page.elements[1].id], data.slides[page.id].elements[page.elements[1].id]);
});

scenario("a document passage is read at its saved revision over HTTP and MCP", async (context, variables) => {
  const { call, http, mcp } = await workspace(context, variables);
  const text = "Private opening\nLaunch 🚀\nFriday\nPrivate closing";
  const { id } = await http("office.document.create", { kind: "doc", name: "Launch notes", text });
  const unit = await call("POST", `/workspace-api/files/${id}/unit`, {});
  assert.equal(unit.status, 200);
  const start = text.indexOf("Launch");
  const end = text.indexOf("\nPrivate closing");
  const range = { start, end, revision: unit.body.revision };
  const expected = "Launch 🚀\nFriday";
  assert.equal(await http("office.doc.read", { id, range }), expected);
  assert.deepEqual(await mcp("office.doc.read", { id, range }), { refused: false, output: expected });
  for (const invalid of [{ end: text.length + 8 }, { start: end }, { start: text.indexOf("🚀") + 1 }, { segment: "unknown" }]) {
    const result = await mcp("office.doc.read", { id, range: { ...range, ...invalid } });
    assert.equal(result.refused, true, JSON.stringify(invalid));
  }
  await http("office.doc.write", { id, text: "New opening", mode: "replace" });
  const stale = await call("POST", "/workspace-api/capabilities/office.doc.read", { id, range });
  assert.deepEqual([stale.status, stale.body.code], [412, "precondition_failed"]);
  assert.equal((await mcp("office.doc.read", { id, range })).refused, true);
  assert.equal(await http("office.doc.read", { id }), "New opening");
});

scenario("rewriting a selected passage changes only its saved range over HTTP and MCP", async (context, variables) => {
  const { call, http, mcp } = await workspace(context, variables);
  for (const kind of ["doc", "smartdoc"]) {
    const initial = "Private opening\nLaunch on Friday\nPrivate closing";
    const text = kind === "smartdoc" ? initial.replaceAll("\n", "\n\n") : initial;
    const { id } = await http("office.document.create", { kind, name: "Pilot", text });
    const unit = async () => (await call("POST", `/workspace-api/files/${id}/unit`, {})).body.revision;
    const range = { start: initial.indexOf("Launch"), end: initial.indexOf("\nPrivate closing"), revision: await unit() };
    const content = "Start Friday";
    const source = await http("office.doc.read", { id, range });
    assert.equal(source, "Launch on Friday");
    const update = { id, text: content, mode: "selection", range };
    assert.equal((await mcp("office.doc.write", { ...update, mode: "replace" })).refused, true);
    assert.equal((await mcp("office.doc.write", { id, text: content, mode: "selection" })).refused, true);
    for (const text of ["bad\u0002", "broken\uD800"]) assert.equal((await mcp("office.doc.write", { ...update, text })).refused, true);
    assert.equal(await http("office.doc.read", { id }), initial);
    assert.deepEqual(await mcp("office.doc.write", update), { refused: false, output: content });
    assert.equal(await http("office.doc.read", { id }), initial.replace(source, content));
    const stale = await call("POST", "/workspace-api/capabilities/office.doc.write", { ...update, text: "Obsolete" });
    assert.deepEqual([stale.status, stale.body.code], [412, "precondition_failed"]);
    assert.equal(await http("office.doc.write", { id, range: { ...range, end: range.start + content.length, revision: await unit() }, text: "Starts\r\ntoday 🚀" }), "Starts\ntoday 🚀");
    assert.equal(await http("office.doc.read", { id }), initial.replace(source, "Starts\ntoday 🚀"));
  }
});

scenario("two simultaneous rewrites of the same passage keep one result and its neighbours", async (context, variables) => {
  const { call, http } = await workspace(context, variables);
  const { id } = await http("office.document.create", { kind: "doc", name: "Shared", text: "Before SENTENCE After" });
  const unit = await call("POST", `/workspace-api/files/${id}/unit`, {});
  const range = { start: 7, end: 15, revision: unit.body.revision };
  const answers = await Promise.all(["First", "Second"].map(text =>
    call("POST", "/workspace-api/capabilities/office.doc.write", { id, range, text })));
  const winners = answers.filter(reply => reply.status === 200);
  assert.equal(winners.length, 1, JSON.stringify(answers));
  assert.ok(answers.some(reply => [409, 412].includes(reply.status)));
  assert.equal(await http("office.doc.read", { id }), `Before ${winners[0].body} After`);
});

scenario("a document viewer can read a passage but cannot rewrite it", async (context, variables) => {
  const { capability, mcp, person, app } = await accountsServer(context, { ...variables, WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50" });
  const writer = await person("ada", "member");
  const reader = await person("grace", "member");
  const { id } = (await capability("office.document.create", { kind: "doc", name: "Invitation", text: "Hello" }, writer)).body;
  assert.equal((await capability("drive.access.grant", { id, subject: { kind: "user", id: "grace" }, role: "viewer" }, writer)).status, 200);
  const range = { start: 0, end: 5, revision: 1 };
  assert.equal(JSON.parse((await capability("office.doc.read", { id, range }, reader)).body), "Hello");
  const input = { id, range, text: "Change" };
  assert.equal((await capability("office.doc.write", input, reader)).status, 403);
  const assistant = await app("Reader assistant", reader);
  const denied = await mcp("tools/call", { name: "office_doc_write", arguments: input }, assistant.headers);
  assert.equal(denied.body.result.isError, true);
  assert.equal(JSON.parse((await capability("office.doc.read", { id }, writer)).body), "Hello");
});

scenario("a program makes the slides of a presentation and changes them, over HTTP and MCP (T1)", async (context, variables) => {
  const { call, http, mcp, made } = await workspace(context, variables);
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
  const oneSlide = await mcp("office.slide.read", { id: deck, slideId: results.id });
  assert.equal(oneSlide.refused, false);
  assert.deepEqual(oneSlide.output.slides, [results]);
  const position = await mcp("office.slide.read", { id: deck, slideId: "2" });
  assert.equal(position.refused, true);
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

  // A saved presentation can have an all-digit slide ID. A number still means its filmstrip position.
  const imported = await made("slide", "Imported presentation");
  const slide = (id: string) => ({ id, name: id, pageType: "slide", elementOrder: [], elements: {} });
  const initial = { id: imported, name: "Imported presentation", defaultPageSize: { width: 960, height: 540 },
    slideOrder: ["first", "1"], slides: { first: slide("first"), "1": slide("1") } };
  assert.equal((await call("POST", `/workspace-api/files/${imported}/unit`, { initial })).status, 200);
  const byId = await http("office.slide.change", { id: imported, change: "set_notes", slide: "1", text: "Second slide" });
  assert.equal(byId.slides[1].notes, "Second slide");
  const byNumber = await mcp("office.slide.change", { id: imported, change: "set_notes", slide: 1, text: "First slide" });
  assert.deepEqual(byNumber.output.slides.map((slide: { notes: string }) => slide.notes), ["First slide", "Second slide"]);
  const numericText = await http("office.slide.change", { id: imported, change: "set_notes", slide: "2", text: "By position" });
  assert.equal(numericText.slides[1].notes, "By position");

  // What the tools refuse is said in words the caller can act on, on both ways in.
  const wrong = await mcp("office.slide.change", { id: deck, change: "set_body", slide: 9, text: "x" });
  assert.equal(wrong.refused, true);
  assert.match(wrong.output, /There is no slide 9\. The presentation has 2 slides/);
  assert.match((await mcp("office.slide.add", { id: deck, slides: [{ layout: "title_only", body: "x" }] })).output, /has no place for body text/);
});

scenario("a program keeps the records of a smart table, by field and option names, over HTTP and MCP (T1)", async (context, variables) => {
  const { http, mcp, made } = await workspace(context, variables);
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

scenario("a program puts notes, shapes and connectors on a whiteboard and changes them, over HTTP and MCP (T1)", async (context, variables) => {
  const { http, mcp, made } = await workspace(context, variables);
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

scenario("a program exports a document to an Office file kept in Drive, over HTTP and MCP (T1)", async (context, variables) => {
  const { server, call, http, mcp, made } = await workspace(context, variables);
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

  const sheetTsv = await http("office.document.export", { id: book, format: "tsv" });
  assert.match((await mcp("drive.file.read", { id: sheetTsv.id })).output, /^Item\tCost\r?\nPaper\t12/);

  // A presentation and a whiteboard become PowerPoint files, a smart table an Excel file.
  const deck = await made("slide", "Plan");
  await http("office.slide.add", { id: deck, slides: [{ title: "Plan", body: "One\nTwo" }] });
  const pptx = (await mcp("office.document.export", { id: deck })).output;
  assert.equal(pptx.name, "Plan.pptx");
  const file = await server.app.inject({ method: "GET", url: `/workspace-api/files/${pptx.id}/content` });
  const slide = zipPart(file.rawPayload, "ppt/slides/slide1.xml");
  for (const value of ["Plan", "One", "Two"]) assert.ok(slide.includes(value), `Missing slide text: ${value}`);
  const board = await made("board", "Map");
  await http("office.board.add", { id: board, items: [{ type: "sticky", text: "Start" }] });
  const map = await http("office.document.export", { id: board });
  assert.equal(map.name, "Map.pptx");
  const mapFile = await server.app.inject({ method: "GET", url: `/workspace-api/files/${map.id}/content` });
  assert.match(zipPart(mapFile.rawPayload, "ppt/slides/slide1.xml"), /Start/);
  const base = await made("base", "Stock");
  await http("office.base.write", { id: base, records: [{ values: { Name: "Paper" } }] });
  assert.equal((await http("office.document.export", { id: base })).name, "Stock.xlsx");
  const tsv = await http("office.document.export", { id: base, format: "tsv", part: "Table 1" });
  assert.match((await mcp("drive.file.read", { id: tsv.id })).output, /^record-id\tName\r?\n[^\t\r\n]+\tPaper\r?\n$/);

  const disabled = await mcp("office.document.export", { id: book, format: "pdf" });
  assert.equal(disabled.refused, true);
  assert.match(disabled.output, /WORKSPACE_COVERS_URL/);
  assert.match((await mcp("office.document.export", { id: base, format: "pdf" })).output, /xlsx or csv or tsv/);

  // A format the kind has not is refused with the ones it has.
  assert.match((await mcp("office.document.export", { id: deck, format: "docx" })).output, /A slide file is exported as pptx/);
});

scenario("PDF printing sends the latest snapshot to the renderer and saves its output through Drive (G6)", async (context, variables) => {
  const provider = fastify();
  context.after(() => provider.close());
  const pdf = Buffer.from("%PDF-1.4\n%%EOF");
  const snapshots: unknown[] = [];
  provider.post("/private/print/sheet", (request, reply) => {
    assert.equal(request.headers.authorization, undefined);
    assert.equal(request.headers.cookie, undefined);
    snapshots.push(request.body);
    return reply.type("application/pdf").send(pdf);
  });
  provider.post("/private/print/doc", (_request, reply) => reply.type("application/pdf").send(Buffer.from("%PDF-")));
  const address = await provider.listen({ host: "127.0.0.1", port: 0 });
  const { server, http, mcp, made } = await workspace(context, { ...variables, WORKSPACE_COVERS_URL: address + "/private" });
  const book = await made("sheet", "Budget");
  await http("office.sheet.write", { id: book, rows: [["Travel"]], cell: "A1" });
  const result = await mcp("office.document.export", { id: book, format: "pdf", name: "Report.pdf" });
  assert.equal(result.refused, false, JSON.stringify(result.output));
  assert.deepEqual([result.output.name, result.output.mediaType], ["Report.pdf", "application/pdf"]);
  assert.match(JSON.stringify(snapshots[0]), /Travel/);
  const bytes = await server.app.inject({ method: "GET", url: `/workspace-api/files/${result.output.id}/content` });
  assert.deepEqual(bytes.rawPayload, pdf);
  assert.equal((await http("office.document.export", { id: book, format: "pdf" })).name, "Budget.pdf");
  const doc = await made("doc", "Broken");
  const bad = await mcp("office.document.export", { id: doc, format: "pdf" });
  assert.equal(bad.refused, true);
  assert.match(bad.output, /unavailable/);
  assert.ok(!(await http("drive.file.list", {})).some((file: { name: string }) => file.name === "Broken.pdf"));
});

scenario("each change a tool makes is an event that names the file and the tool, and an export names the file it made (T1)", async (context, variables) => {
  const { http, mcp, made } = await workspace(context, variables);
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

scenario("an export needs the right to take a copy out, which a document's settings may keep from its viewers (T1)", async (context, variables) => {
  const { capability, mcp, person, app } = await accountsServer(context, { ...variables, WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50" });
  const ada = await person("ada", "member");
  const grace = await person("grace", "member");
  const book = (await capability("office.document.create", { kind: "sheet", name: "Plan", rows: [["Secret", 1]] }, ada)).body;
  assert.equal((await capability("drive.access.grant", { id: book.id, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada)).status, 200);
  // Grace may read it, and take a copy out until Ada keeps that to editors.
  assert.equal((await capability("office.sheet.read", { id: book.id }, grace)).status, 200);
  const exportAs = async (input: object, actor: typeof ada) => {
    const queued = await capability("office.document.export", input, actor);
    if (queued.status !== 200) return queued.body;
    return finishedTask(async () => (await capability("workspace.task.get", { id: queued.body.id }, actor)).body);
  };
  assert.equal((await exportAs({ id: book.id, folder: null }, grace)).state, "done");
  assert.equal((await capability("drive.access.settings.update", { id: book.id, key: "take_out", value: "editor", expectedVersion: 0 }, ada)).status, 200);
  const refused = await exportAs({ id: book.id, folder: null }, grace);
  assert.equal(refused.error?.code ?? refused.code, "forbidden");
  // The same refusal reaches her assistant over MCP; Ada still exports.
  const assistant = await app("Grace's assistant", grace);
  const tool = (await mcp("tools/call", { name: "office_document_export", arguments: { id: book.id } }, assistant.headers)).body.result;
  if (tool.isError) assert.match(tool.content[0].text, /export|permission|allowed/i);
  else {
    const task = await finishedTask(async () => (await capability("workspace.task.get", { id: JSON.parse(tool.content[0].text).id }, grace)).body);
    assert.equal(task.error?.code, "forbidden");
  }
  // A viewer of a board can inspect items but cannot add even an otherwise valid shape.
  const board = (await capability("office.document.create", { kind: "board", name: "Board" }, ada)).body;
  assert.equal((await capability("drive.access.grant", { id: board.id, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada)).status, 200);
  assert.equal((await capability("office.board.read", { id: board.id }, grace)).status, 200);
  assert.equal((await capability("office.board.add", { id: board.id, items: [{ type: "sticky", text: "Private" }] }, grace)).status, 403);
  const otherFolder = (await capability("drive.folder.create", { name: "Private folder" }, grace)).body;
  const names = async () => (await capability("drive.file.list", {}, ada)).body.map((file: { name: string }) => file.name);
  const before = await names();
  const denied = await exportAs({ id: book.id, folder: otherFolder.id }, ada);
  assert.ok(["forbidden", "not_found"].includes(denied.error?.code ?? denied.code));
  assert.deepEqual(await names(), before);
  assert.equal((await exportAs({ id: book.id }, ada)).state, "done");
});

scenario("one native revision persists inline summary text and its anchor after reopening both document formats", async (context, vars) => {
  const { call, http, mcp } = await workspace(context, vars);
  for (const kind of ["doc", "smartdoc"]) {
    const { id } = await http("office.document.create", { kind, name: "Dispatch", text: "Source A\nSource B" });
    const revision = async () => (await call("POST", "/workspace-api/files/" + id + "/unit", {})).body.revision as number;
    const initial = await revision();
    const original = await http("office.doc.read", { id, summaryRevision: initial });
    const text = "Accepted paragraph 701.";
    assert.deepEqual(await mcp("office.doc.write", { id, mode: "summary", summaryRevision: initial, text }), { refused: false, output: text });
    const applied = await revision();
    assert.equal(applied, initial + 1, "body and metadata must be accepted in a single collaboration revision");
    assert.equal(await http("office.doc.read", { id }), text + "\n" + original);
    assert.equal(await http("office.doc.read", { id, summaryRevision: applied }), original);
    async function reopened(expected: string) {
      for (let i = 0; i < 100; i++) {
        const reply = await call("GET", "/workspace-api/files/" + id + "/content");
        const snapshot = reply.body;
        if (snapshot?.body?.dataStream.startsWith(expected + "\r") && snapshot.customProperties?.OpenWorkspaceSummaryFingerprint) return snapshot;
        await wait(50);
      }
      assert.fail("Drive did not receive the accepted native paragraph and its document properties");
    }
    const saved = await reopened(text);
    const anchor = saved.customProperties.OpenWorkspaceSummaryParagraph.value;
    assert.equal(saved.body.paragraphs[0].paragraphId, anchor);
    const refreshed = "New wording 904.";
    const attempts = await Promise.all([refreshed, "Second writer"].map(text => call("POST", "/workspace-api/capabilities/office.doc.write", { id, mode: "summary", summaryRevision: applied, text })));
    assert.equal(attempts.filter(reply => reply.status === 200).length, 1);
    assert.ok(attempts.some(reply => reply.status === 409 || reply.status === 412), JSON.stringify(attempts));
    const winner = attempts.find(reply => reply.status === 200)!.body;
    const changed = await reopened(winner);
    assert.equal(changed.body.paragraphs[0].paragraphId, anchor);
    assert.deepEqual(changed.customProperties.OpenWorkspaceSummaryParagraph, saved.customProperties.OpenWorkspaceSummaryParagraph);
    const next = await revision();
    assert.equal(await http("office.doc.read", { id, summaryRevision: next }), original);
    await http("office.doc.write", { id, mode: "selection", range: { start: 0, end: winner.length, revision: next }, text: "My revised opening" });
    assert.equal((await mcp("office.doc.write", { id, mode: "summary", text: refreshed, summaryRevision: await revision() })).refused, true);
    assert.equal(await http("office.doc.read", { id }), "My revised opening\n" + original);
    const beforeRemoval = await revision();
    await http("office.doc.write", { id, mode: "selection", range: { start: 0, end: "My revised opening\n".length, revision: beforeRemoval }, text: "Author-owned " });
    assert.equal((await mcp("office.doc.write", { id, mode: "summary", text: refreshed, summaryRevision: beforeRemoval })).refused, true);
    assert.equal((await mcp("office.doc.read", { id, summaryRevision: await revision() })).refused, true);
    assert.equal(await http("office.doc.read", { id }), "Author-owned " + original);

    const another = await http("office.document.create", { kind, name: "Insertion point", text: "Before this summary\n\nAfter this summary" });
    const originalFile = await call("GET", "/workspace-api/files/" + another.id + "/content");
    const beforeParagraph = originalFile.body.body.paragraphs.at(-1).paragraphId;
    const unit = await call("POST", "/workspace-api/files/" + another.id + "/unit", {});
    const insert = { id: another.id, mode: "summary", summaryRevision: unit.body.revision, text: "In the middle" };
    assert.equal((await mcp("office.doc.write", { ...insert, beforeParagraph: "missing" })).refused, true);
    await http("office.doc.write", { ...insert, beforeParagraph });
    assert.equal(await http("office.doc.read", { id: another.id }), "Before this summary\nIn the middle\nAfter this summary");
  }
});

test("a conditional cell edit preserves a formula committed after the cell was read", async (context) => {
  let collaboration!: Collaboration;
  const observer: ServerModule = {
    manifest: { id: "testcellrevision", version: "1.0.0", platform: 1, requires: [COLLABORATION] },
    start(_host, services) { collaboration = services.get(COLLABORATION); return {}; },
  };
  const { capability, person } = await accountsServer(context, {
    WORKSPACE_MODULES: "files,drive,authorization,organization,office,exchange,testcellrevision", WORKSPACE_WORKER: "embedded",
  }, [...installed, observer]);
  const owner = await person("ada", "member");
  const create = await capability("office.document.create", { name: "Quote", kind: "sheet", rows: [[3]] }, owner);
  assert.equal(create.status, 200);
  const id = create.body.id;
  const ranges = await capability("office.range.list", { id }, owner);
  assert.equal(ranges.status, 200);
  const sheetId = ranges.body.sheets[0].id;
  const submit = collaboration.submit.bind(collaboration);
  context.mock.method(collaboration, "submit", async (...args: Parameters<Collaboration["submit"]>) => {
    const [caller, file, , revision] = args;
    // A browser session commits between the tool's read and the SDK's commit.
    await submit(caller, file, [{ id: "sheet.mutation.set-range-values", params: {
      unitId: file, subUnitId: sheetId, cellValue: { 0: { 0: { f: "=4+4" } } },
    } }], revision);
    return submit(...args);
  }, { times: 1 });
  const target = { id, sheetId, cell: "A1" };
  const edit = await capability("office.sheet.cell.set", { ...target, expected: 3, value: 99 }, owner);
  assert.equal(edit.status, 409, JSON.stringify(edit.body));
  const read = await capability("office.sheet.cell.get", target, owner);
  assert.equal(read.status, 200);
  assert.deepEqual(read.body, { value: 8, input: false });
});
