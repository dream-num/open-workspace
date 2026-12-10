import assert from "node:assert/strict";
import { test } from "node:test";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Sites bound to sheets, on the server (S2; docs/design/sites.md, sections 5 to 7), with the supplement's own cast:
 * Ada makes Equipment Borrowing, whose list is bound to her Equipment Catalog and whose form to her Borrowing Requests.
 * Everything is asked as whoever is looking: over HTTP, over MCP for a person's program, and through the route the
 * page's bridge uses, on both databases. The refusals are tested beside what works (SAT-08, SAT-10, SAT-11, SAT-15,
 * SAT-16, SAT-17, SAT-18 step 3).
 */

const ORIGIN = "http://sites.localhost:4998";
const onOrigin = { host: "sites.localhost:4998" };
type Answer = { status: number; body: any };

async function server(context: Parameters<typeof accountsServer>[0], database: "sqlite" | "postgres") {
  const pg = database === "postgres" ? await startTestPostgres() : undefined;
  let made: Awaited<ReturnType<typeof accountsServer>>;
  try {
    made = await accountsServer(context, {
      // The spreadsheets are worked on by the worker, as a deployment's are.
      WORKSPACE_MODULES: "files,drive,authorization,organization,admin,sites,office,exchange", WORKSPACE_SITES_ORIGIN: ORIGIN,
      WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
      ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    });
  } catch (error) {
    await pg?.stop();
    throw error;
  }
  if (pg) context.after(() => pg.stop());
  const { capability, call } = made;
  const ok = async (id: string, input: object, who: Headers) => {
    const answer = await capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body;
  };
  const tool = async (name: string, input: object, headers: Headers) => {
    const answer = await made.mcp("tools/call", { name, arguments: input }, headers);
    const result = answer.body.result as { isError?: boolean; content: { text: string }[] };
    return { error: Boolean(result.isError), body: result.isError ? result.content[0].text : JSON.parse(result.content[0].text) };
  };
  /** The frame the workspace's page opens for someone, and what the page in it asks through the bridge. */
  const frame = async (input: object, who: Headers) => {
    const opened = await call("POST", "/workspace-api/sites/frame", input, who);
    const ticket = opened.status === 200 ? new URL(opened.body.url).pathname.split("/")[2] : "";
    const site = opened.body.info?.site as string;
    const ask = (action: string, asked?: object, as: Headers = who): Promise<Answer> => call("POST", "/workspace-api/sites/frame-data", { site, ticket, action, ...(asked ? { input: asked } : {}) }, as);
    const page = async (path = "") => (await made.server.app.inject({ method: "GET", url: `${new URL(opened.body.url).pathname}${path}`, headers: onOrigin })).body;
    return { ...opened, ticket, ask, page };
  };

  const ada = await made.person("ada", "member");
  const grace = await made.person("grace", "member");
  const eve = await made.person("eve", "member");
  const alan = await made.person("alan", "member");
  const hedy = await made.person("hedy", "admin");
  const share = (id: string, user: string, role: string) => ok("drive.access.grant", { id, subject: { kind: "user", id: user }, role }, ada);
  const unshare = (id: string, user: string) => ok("drive.access.revoke", { id, subject: { kind: "user", id: user } }, ada);

  // Ada's two workbooks. The catalog holds more than the list shows: a serial number in the range, a price beside it.
  const catalog = (await ok("office.document.create", { kind: "sheet", name: "Equipment Catalog", rows: [
    ["Device Name", "Availability", "Serial", null, "Purchase price"], ["Laptop", "Free", "L-1", null, 1200], ["Camera", "Out", "C-7", null, 800], ["Tripod", "Free", "T-3", null, 90],
  ] }, ada)).id as string;
  const requests = (await ok("office.document.create", { kind: "sheet", name: "Borrowing Requests", rows: [["Device", "Days", "Purpose", "Submitted by", "Submitted at"]] }, ada)).id as string;
  const site = (await ok("sites.project.create", { name: "Equipment Borrowing", files: [{ path: "index.html", content: "<h1>Borrow equipment</h1><div data-workspace-list=\"equipment\"></div><form data-workspace-form=\"requests\"></form>" }] }, ada)).id as string;
  const listBinding = {
    name: "equipment", source: catalog, target: { range: "A1:C4", as: "Devices" }, allow: { download: true },
    fields: [{ header: "Device Name" }, { header: "Availability" }],
  };
  const formBinding = {
    name: "requests", source: requests, target: { range: "A1:E1", as: "Requests" }, operations: ["list", "append"],
    fields: [{ header: "Device", required: true }, { header: "Days", type: "number" }, { header: "Purpose" }, { header: "Submitted by", filledBy: "submitter" }, { header: "Submitted at", filledBy: "time", visible: false }],
  };
  /** Everything the Requests sheet holds, as Ada reads it in the workbook. */
  const requestRows = async () => (await ok("office.sheet.read", { id: requests }, ada)).values.slice(1) as unknown[][];
  return { ...made, ok, tool, frame, share, unshare, ada, grace, eve, alan, hedy, catalog, requests, site, listBinding, formBinding, requestRows };
}

for (const database of ["sqlite", "postgres"] as const) {
test(`${database}: approved Site cells save literal input, recalculate outputs and follow the visitor's access`, async (context) => {
  const { ada, grace, site, ok, app, tool, share, unshare, frame, capability } = await server(context, database);
  const { id: source } = await ok("office.document.create", { kind: "sheet", name: "Quote", rows: [["Quantity", "Total"], [3, "=A2*5"]] }, ada);
  const sheet = (await ok("office.range.list", { id: source }, ada)).sheets[0].id;
  const assistant = await app("Builder", ada);
  const ref = (address: string) => [source, sheet, address].map(encodeURIComponent).join(":");
  const inputTag = `<input type="number" data-univer-cell-model="${ref("A2")}">`;
  const outputTag = `<output data-univer-cell-text="${ref("B2")}"></output>`;
  const unsupported = `<input type="file" data-univer-cell-model="${ref("C2")}"><select multiple data-univer-cell-model="${ref("D2")}"></select>`;
  const readonly = `<input readonly data-univer-cell-model="${ref("B2")}">`;
  const put = [{ path: "index.html", content: inputTag + outputTag + readonly + unsupported }];
  const draft = await tool("sites_draft_update", { site, baseVersion: 1, put }, assistant.headers);
  assert.equal(draft.error, false, String(draft.body));
  assert.deepEqual(draft.body.cellProposals, { pending: 2, skipped: 0 });
  const proposals = await ok("sites.proposal.list", { site, state: "open" }, ada);
  assert.equal(proposals.length, 2);
  assert.equal((await ok("sites.project.get", { site }, ada)).pendingBindings, 2);
  const output = proposals.find((p: { content: { direction: string } }) => p.content.direction === "read");
  const duplicate = await tool("sites_proposal_create", { site, kind: "binding", content: output.content }, assistant.headers);
  assert.equal(duplicate.body.id, output.id);
  assert.deepEqual((await ok("sites.binding.list", { site }, ada)).bindings, []);
  for (const proposal of proposals) await ok("sites.proposal.accept", { proposal: proposal.id }, ada);
  await ok("sites.release.publish", { site }, ada);
  await ok("sites.access.grant", { site, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada);
  await share(source, "grace", "viewer");
  const visitor = await frame({ site }, grace);
  const input = { binding: [source, sheet, "A2"].map(encodeURIComponent).join(":") };
  assert.equal((await visitor.ask("binding.cell.read", input)).body.writable, false);
  assert.equal((await visitor.ask("binding.cell.write", { ...input, expected: 3, value: 4 })).status, 403);
  assert.equal((await visitor.ask("binding.cell.read", { binding: [source, sheet, "C2"].join(":") })).status, 404);
  const edit = (expected: unknown, value: unknown) => capability("sites.binding.cell.write", { site, ...input, expected, value }, ada);
  assert.equal((await edit(3, 4)).status, 200);
  assert.equal((await edit(3, 8)).status, 400);
  assert.equal((await visitor.ask("binding.cell.read", { binding: ref("B2") })).body.value, 20);
  await ok("office.sheet.write", { id: source, cell: "A2", rows: [[7]] }, ada);
  assert.equal((await visitor.ask("binding.cell.read", { binding: ref("B2") })).body.value, 35);
  const direct = { id: source, sheetId: sheet, cell: "A2" };
  assert.equal((await tool("office_sheet_cell_get", direct, assistant.headers)).body.value, 7);
  assert.equal((await tool("office_sheet_cell_set", { ...direct, expected: 7, value: 6 }, assistant.headers)).error, false);
  assert.equal((await tool("sites_binding_cell_read", { site, binding: ref("B2") }, assistant.headers)).body.value, 30);
  assert.equal((await tool("sites_binding_cell_write", { site, ...input, expected: 6, value: "=2+2" }, assistant.headers)).error, false);
  assert.equal((await visitor.ask("binding.cell.read", input)).body.value, "=2+2");
  assert.equal((await edit("=2+2", true)).status, 200);
  assert.equal((await edit(true, null)).status, 200);
  await ok("office.sheet.reshape", { id: source, change: "rename_sheet", name: "Revised quote" }, ada);
  assert.equal((await edit(null, 8)).status, 200);
  await ok("office.sheet.write", { id: source, cell: "A2", rows: [["=1+1"]] }, ada);
  assert.equal((await ok("sites.binding.cell.read", { site, ...input }, ada)).writable, false);
  assert.equal((await edit(2, 12)).status, 400);
  assert.equal((await visitor.ask("binding.cell.read", input)).body.value, 2);
  await unshare(source, "grace");
  const revoked = (await visitor.ask("binding.cell.read", input)).body;
  assert.equal(revoked.readable, false);
  assert.equal(revoked.value, null);
});

test(`${database}: a proposed live list uses the source headers when the agent leaves out fields`, async (context) => {
  const { ok, tool, capability, app, ada, catalog, site } = await server(context, database);
  const agent = await app("Builder", ada);
  const content = { name: "equipment", source: catalog, target: { range: "A1:B3" } };
  const propose = (binding: object) => tool("sites_proposal_create", { site, kind: "binding", content: binding }, agent.headers);
  const guessed = await propose({ ...content, fields: [{ header: "Device" }] });
  assert.equal(guessed.error, false);
  const refusal = await capability("sites.proposal.accept", { proposal: guessed.body.id }, ada);
  assert.equal(refusal.status, 400);
  assert.match(refusal.body.message, /no column headed "Device"/);
  const proposal = await propose(content);
  assert.equal(proposal.error, false);
  assert.deepEqual((await ok("sites.binding.list", { site }, ada)).bindings, []);
  await ok("sites.proposal.accept", { proposal: proposal.body.id }, ada);
  const [binding] = (await ok("sites.binding.list", { site }, ada)).bindings;
  assert.deepEqual(binding.fields.map((field: { header: string }) => field.header), ["Device Name", "Availability"]);
  assert.deepEqual(binding.operations, ["list"]);
});

test(`${database}: a list shows a sheet's bound fields to whoever may read the sheet, and nothing more to anyone (SAT-08, SAT-10, SAT-15)`, async (context) => {
  const { capability, ok, tool, app, frame, share, ada, grace, eve, alan, catalog, site, listBinding } = await server(context, database);

  // Binding is for someone who edits the Site and may read the workbook (SITE-06). A range picked by its addresses is kept as a named range.
  const bound = await ok("sites.binding.create", { site, baseVersion: 1, binding: listBinding }, ada);
  assert.equal(bound.version, 2);
  assert.deepEqual([bound.binding.name, bound.binding.direction, bound.binding.operations, bound.binding.allow], ["equipment", "read", ["list"], { download: true }]);
  assert.deepEqual(bound.binding.fields.map((field: { header: string; visible: boolean; writable: boolean }) => [field.header, field.visible, field.writable]), [["Device Name", true, false], ["Availability", true, false]]);
  const ranges = await ok("office.range.list", { id: catalog }, ada);
  assert.deepEqual(ranges.names, [{ id: bound.binding.target.name.id, name: "Devices", sheet: bound.binding.sheet.id, range: "A1:C4" }]);
  assert.equal(JSON.stringify(bound.binding).includes("A1:C4"), false, "a binding keeps ids, never an address");
  assert.equal((await capability("sites.binding.create", { site, baseVersion: 1, binding: { ...listBinding, name: "late" } }, ada)).status, 409, "a change names the draft version it was made from");
  for (const [wrong, pattern] of [
    [{ ...listBinding, name: "Equipment List" }, /lower-case/], [{ ...listBinding, name: "equipment" }, /already/], [{ ...listBinding, name: "other", target: { name: "no-such-name" }, sheet: bound.binding.sheet.id }, /no such named range/],
    [{ ...listBinding, name: "other", fields: [{ header: "Stock" }] }, /no column headed "Stock"/], [{ ...listBinding, name: "other", target: { range: "A1:C4", name: "x" } }, /one of name/],
  ] as const) {
    const refused = await capability("sites.binding.create", { site, baseVersion: 2, binding: wrong }, ada);
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.match(refused.body.message, pattern);
  }
  const published = await ok("sites.release.publish", { site }, ada);
  assert.equal(published.repair, undefined);
  for (const who of ["grace", "eve", "alan"]) await ok("sites.access.grant", { site, subject: { kind: "user", id: who }, role: "viewer" }, ada);
  await share(catalog, "eve", "viewer");

  // Eve reads the catalog herself, so the list shows her its two fields (SAT-15 step 1): over HTTP, over MCP and through the page's bridge.
  const expected = [{ "Device Name": "Laptop", Availability: "Free" }, { "Device Name": "Camera", Availability: "Out" }, { "Device Name": "Tripod", Availability: "Free" }];
  const { format, ...read } = await ok("sites.binding.query", { site, binding: "equipment" }, eve);
  // The values come with the workbook's own settings they were read by (G8), the same for every reader.
  assert.equal(format.dateSystem, "1900");
  assert.deepEqual(read, { binding: bound.binding.id, fields: [{ header: "Device Name", type: "text" }, { header: "Availability", type: "text" }], records: expected, total: 3, page: 1, pageSize: 50 });
  const program = await app("Claude", eve);
  const viaMcp = await tool("sites_binding_query", { site, binding: "equipment", pageSize: 2, sort: { field: "Device Name" }, filters: [{ field: "Availability", operator: "equals", value: "free" }] }, program.headers);
  assert.equal(viaMcp.error, false, String(viaMcp.body));
  assert.deepEqual([viaMcp.body.records, viaMcp.body.total], [[expected[0], expected[2]], 2]);
  const eveFrame = await frame({ site }, eve);
  assert.equal(eveFrame.status, 200, JSON.stringify(eveFrame.body));
  const listed = await eveFrame.ask("binding.list");
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.deepEqual(listed.body.map((view: { name: string; access: { read: boolean; append: boolean; download: boolean } }) => [view.name, view.access.read, view.access.append, view.access.download]), [["equipment", true, false, true]]);
  assert.equal(JSON.stringify(listed.body).includes(catalog), false, "a visitor is not told where the data is kept");
  assert.deepEqual((await eveFrame.ask("binding.query", { binding: "equipment", fields: ["Availability"], sort: { field: "Availability", direction: "descending" }, pageSize: 1 })).body.records, [{ Availability: "Out" }]);
  // The page itself holds none of the data, in the draft or in the release (SITE-07): it is asked for, as the visitor.
  assert.equal(/Laptop|Camera|L-1/.test(await eveFrame.page()), false);
  assert.equal(published.release.mode, "live");

  // A request reaches a binding's fields and nothing else (SAT-08, SAT-15 step 3): no other field, no file, sheet or range of its own.
  for (const outside of [{ fields: ["Serial"] }, { fields: ["Device Name", "Purchase price"] }, { sort: { field: "Serial" } }, { filters: [{ field: "Serial", operator: "contains", value: "L" }] }]) {
    const refused = await capability("sites.binding.query", { site, binding: "equipment", ...outside }, eve);
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.match(refused.body.message, /is not a field this binding shows/);
    assert.equal((await eveFrame.ask("binding.query", { binding: "equipment", ...outside })).status, 403);
  }
  for (const widened of [{ range: "A1:E4" }, { source: catalog }, { sheet: "Sheet1" }, { target: { range: "A1:Z99" } }, { table: "t" }]) {
    assert.equal((await capability("sites.binding.query", { site, binding: "equipment", ...widened }, eve)).status, 400, JSON.stringify(widened));
    assert.equal((await eveFrame.ask("binding.query", { binding: "equipment", ...widened })).status, 400, JSON.stringify(widened));
    assert.equal((await capability("sites.binding.export", { site, binding: "equipment", ...widened }, eve)).status, 400, JSON.stringify(widened));
  }
  assert.equal((await tool("sites_binding_query", { site, binding: "equipment", range: "A1:E4" }, program.headers)).error, true);
  assert.equal((await capability("sites.binding.query", { site, binding: "nothing" }, eve)).status, 404);
  // The Site and the version are the frame's own: what a page sends for them changes nothing, and a draft version is not a visitor's to name.
  assert.deepEqual((await eveFrame.ask("binding.query", { binding: "equipment", site: "another", version: 1 })).body.records, expected);
  assert.equal((await capability("sites.binding.query", { site, binding: "equipment", version: 2 }, eve)).status, 403);
  // The frame answers the person it was opened for, signed in, and nobody else.
  assert.equal((await eveFrame.ask("binding.query", { binding: "equipment" }, grace)).status, 403);
  assert.equal((await eveFrame.ask("binding.query", { binding: "equipment" }, {})).status, 401);

  // Alan and Grace see the Site and not the sheet: the page opens, the list says so, and no data comes (SAT-15 step 3).
  for (const who of [alan, grace]) {
    const theirs = await frame({ site }, who);
    assert.equal(theirs.status, 200);
    assert.match(await theirs.page(), /Borrow equipment/);
    const view = (await theirs.ask("binding.list")).body[0];
    assert.deepEqual([view.access.read, view.access.download], [false, false]);
    assert.match(view.access.reasons.read, /has not been shared with you/);
    for (const refused of [await theirs.ask("binding.query", { binding: "equipment" }), await capability("sites.binding.query", { site, binding: "equipment" }, who), await capability("sites.binding.export", { site, binding: "equipment" }, who)]) {
      assert.equal(refused.status, 403, JSON.stringify(refused.body));
      assert.equal(/Laptop|Camera|Tripod/.test(JSON.stringify(refused.body)), false);
    }
    assert.deepEqual((await theirs.ask("binding.check", { binding: "equipment" })).body.read, false);
  }
  // Sharing the Site, or making it, gives nothing on the sheet: Grace edits the draft and still reads no data, and cannot bind what she cannot read (SAT-08).
  await share(site, "grace", "editor");
  const page = await ok("sites.draft.update", { site, baseVersion: 2, put: [{ path: "index.html", content: "<h1>Borrow equipment today</h1><div data-workspace-list=\"equipment\"></div>" }] }, grace);
  assert.equal(page.version, 3, "the page can be changed");
  assert.equal((await capability("sites.binding.query", { site, binding: "equipment", version: 3 }, grace)).status, 403);
  const graceBinds = await capability("sites.binding.create", { site, baseVersion: 3, binding: { ...listBinding, name: "mine", target: { name: bound.binding.target.name.id }, sheet: bound.binding.sheet.id, fields: undefined } }, grace);
  assert.equal(graceBinds.status, 403, JSON.stringify(graceBinds.body));
  assert.match(graceBinds.body.message, /needs permission to read/);
  const widen = await capability("sites.binding.update", { site, baseVersion: 3, binding: "equipment", change: { fields: [{ header: "Device Name" }, { header: "Availability" }, { header: "Serial" }] } }, grace);
  assert.equal(widen.status, 403, "the binding is not widened by someone who may not read the sheet");
  assert.equal((await capability("sites.draft.update", { site, baseVersion: 3, settings: { bindings: [] } }, grace)).status, 400, "the draft's own settings carry no bindings");
  // Reading the sheet lets her bind for reading, not for writing: a binding that adds records needs to edit the sheet.
  await share(catalog, "grace", "viewer");
  const writing = await capability("sites.binding.update", { site, baseVersion: 3, binding: "equipment", change: { operations: ["list", "append"] } }, grace);
  assert.equal(writing.status, 403, JSON.stringify(writing.body));
  assert.match(writing.body.message, /you can only view it/);
  assert.equal((await ok("sites.binding.list", { site }, grace)).bindings[0].fields.length, 2);
  assert.equal((await capability("sites.binding.list", { site }, eve)).status, 403, "where the data is kept is for the Site's editors and publishers");
  // Agents propose bindings and people accept them, with their own access to the sheet (SAT-14 step 3).
  const agent = await app("Builder", ada);
  assert.equal((await tool("sites_binding_create", { site, baseVersion: 3, binding: listBinding }, agent.headers)).error, true);
  const proposed = await tool("sites_proposal_create", { site, kind: "binding", content: { ...listBinding, name: "serials", target: { name: bound.binding.target.name.id }, sheet: bound.binding.sheet.id, fields: [{ header: "Serial" }] } }, agent.headers);
  assert.equal(proposed.error, false, String(proposed.body));
  assert.equal((await ok("sites.binding.list", { site }, ada)).bindings.length, 1, "nothing is bound before a person accepts");
  await ok("drive.access.revoke", { id: catalog, subject: { kind: "user", id: "grace" } }, ada);
  assert.equal((await capability("sites.proposal.accept", { proposal: proposed.body.id }, grace)).status, 403, "someone who cannot read the sheet cannot accept its binding");
  const accepted = await ok("sites.proposal.accept", { proposal: proposed.body.id }, ada);
  assert.deepEqual([accepted.state, accepted.version], ["accepted", 4]);
  assert.deepEqual((await ok("sites.binding.list", { site }, ada)).bindings.map((binding: { name: string }) => binding.name), ["equipment", "serials"]);
  assert.equal((await capability("sites.binding.query", { site, binding: "serials" }, eve)).status, 404, "a binding of the draft is not the published Site's until it is released");
  await ok("sites.binding.remove", { site, baseVersion: 4, binding: "serials" }, ada);

  // The sheet is edited and the binding follows (SAT-15 steps 1, 2 and 4): a column before Availability, a value, two rows above, another name for the worksheet.
  await ok("office.sheet.reshape", { id: catalog, change: "insert_columns", at: "B" }, ada);
  assert.deepEqual((await ok("sites.binding.query", { site, binding: "equipment" }, eve)).records, expected);
  await ok("office.sheet.write", { id: catalog, cell: "C2", rows: [["Reserved"]] }, ada);
  await ok("office.sheet.reshape", { id: catalog, change: "insert_rows", at: 1, count: 2 }, ada);
  await ok("office.sheet.reshape", { id: catalog, change: "rename_sheet", name: "Devices 2026" }, ada);
  const moved = [{ ...expected[0], Availability: "Reserved" }, expected[1], expected[2]];
  assert.deepEqual((await eveFrame.ask("binding.query", { binding: "equipment" })).body.records, moved);
  assert.deepEqual((await ok("sites.binding.validate", { site }, ada)).bindings, [{ binding: bound.binding.id, name: "equipment", state: "ready" }]);

  // Viewing and downloading are checked apart (SAT-10). Eve may take a copy by default; the download holds the two fields and nothing else of the workbook.
  const file = await ok("sites.binding.export", { site, binding: "equipment" }, eve);
  assert.deepEqual([file.filename, file.type, file.scope, file.records, file.fields], ["equipment.csv", "text/csv", "all", 3, ["Device Name", "Availability"]]);
  assert.equal(file.content, "Device Name,Availability\r\nLaptop,Reserved\r\nCamera,Out\r\nTripod,Free\r\n");
  const filtered = await eveFrame.ask("binding.export", { binding: "equipment", filters: [{ field: "Availability", operator: "equals", value: "Out" }] });
  assert.deepEqual([filtered.body.scope, filtered.body.records, filtered.body.content], ["filtered", 1, "Device Name,Availability\r\nCamera,Out\r\n"]);
  // Ada lets only editors take copies of the catalog: Eve still sees the list, and every way to the download is refused.
  await ok("drive.access.settings.update", { id: catalog, key: "take_out", value: "editor", expectedVersion: 0 }, ada);
  assert.deepEqual((await ok("sites.binding.query", { site, binding: "equipment" }, eve)).records, moved);
  const noCopy = await capability("sites.binding.export", { site, binding: "equipment" }, eve);
  assert.equal(noCopy.status, 403, JSON.stringify(noCopy.body));
  assert.match(noCopy.body.message, /does not allow copies/);
  assert.equal((await eveFrame.ask("binding.export", { binding: "equipment" })).status, 403);
  assert.equal((await tool("sites_binding_export", { site, binding: "equipment" }, program.headers)).error, true);
  assert.deepEqual((await eveFrame.ask("binding.list")).body[0].access.download, false);
  assert.equal((await ok("sites.binding.export", { site, binding: "equipment" }, ada)).records, 3, "the owner may take a copy");
  // A binding that offers no download offers none to anyone, the workbook's owner included.
  await ok("sites.binding.update", { site, baseVersion: 5, binding: "equipment", change: { allow: { download: false } } }, ada);
  await ok("sites.release.publish", { site }, ada);
  const closed = await capability("sites.binding.export", { site, binding: "equipment" }, ada);
  assert.equal(closed.status, 403);
  assert.match(closed.body.message, /not offered/);
  // The frame opened before that release shows a page that is no longer served: it is told to reload.
  assert.equal((await eveFrame.ask("binding.query", { binding: "equipment" })).status, 409);

  // The named range is deleted (SAT-15 step 4): the preview names the binding to repair, publishing says so first, and visitors get no old values.
  await ok("office.range.remove", { id: catalog, name: bound.binding.target.name.id }, ada);
  const states = (await ok("sites.binding.validate", { site }, ada)).bindings;
  assert.deepEqual([states[0].name, states[0].state, states[0].problem], ["equipment", "repair", "name"]);
  const preview = await ok("sites.preview.create", { site }, ada);
  assert.deepEqual(preview.repair.map((state: { name: string; problem: string }) => [state.name, state.problem]), [["equipment", "name"]]);
  const draft = await ok("sites.draft.update", { site, baseVersion: 6, put: [{ path: "about.html", content: "<p>About</p>" }] }, ada);
  const held = await capability("sites.release.publish", { site, version: draft.version }, ada);
  assert.equal(held.status, 412, JSON.stringify(held.body));
  assert.match(held.body.message, /equipment/);
  assert.deepEqual(held.body.detail.repair, [{ binding: bound.binding.id, name: "equipment", problem: "name" }]);
  const confirmed = await ok("sites.release.publish", { site, version: draft.version, confirmRepair: true }, ada);
  assert.deepEqual(confirmed.repair.map((state: { name: string }) => state.name), ["equipment"]);
  const after = await frame({ site }, eve);
  const unavailable = await after.ask("binding.query", { binding: "equipment" });
  assert.equal(unavailable.status, 412, JSON.stringify(unavailable.body));
  assert.match(unavailable.body.message, /unavailable/);
  assert.equal(/Laptop|Camera|Tripod/.test(JSON.stringify(unavailable.body)), false, "no old values");
  assert.equal((await capability("sites.binding.export", { site, binding: "equipment" }, ada)).status, 403);
  // Repaired by binding it again, to a named range made anew.
  const repaired = await ok("sites.binding.update", { site, baseVersion: draft.version, binding: "equipment", change: { target: { range: "A3:D6", sheet: "Devices 2026" } } }, ada);
  assert.deepEqual((await ok("sites.binding.validate", { site }, ada)).bindings.map((state: { state: string }) => state.state), ["ready"]);
  assert.deepEqual((await ok("sites.binding.query", { site, binding: "equipment", version: repaired.version }, ada)).records, moved);
});

test(`${database}: a form adds one record as the visitor who may edit the sheet, and access taken away ends reading and writing (SAT-11, SAT-16, SAT-17, SAT-18 step 3)`, async (context) => {
  const { capability, ok, tool, app, frame, share, unshare, ada, grace, eve, alan, hedy, catalog, requests, site, listBinding, formBinding, requestRows } = await server(context, database);
  await ok("sites.binding.create", { site, baseVersion: 1, binding: listBinding }, ada);
  const bound = await ok("sites.binding.create", { site, baseVersion: 2, binding: formBinding }, ada);
  assert.deepEqual([bound.binding.direction, bound.binding.operations], ["readwrite", ["list", "append"]]);
  assert.deepEqual(bound.binding.fields.map((field: { header: string; writable: boolean; filledBy?: string }) => [field.header, field.writable, field.filledBy ?? null]),
    [["Device", true, null], ["Days", true, null], ["Purpose", true, null], ["Submitted by", false, "submitter"], ["Submitted at", false, "time"]]);
  const first = await ok("sites.release.publish", { site }, ada);
  for (const who of ["grace", "eve", "alan"]) await ok("sites.access.grant", { site, subject: { kind: "user", id: who }, role: "viewer" }, ada);
  // SAT-18 step 3: both colleagues read the catalog; only Eve may edit Borrowing Requests, which Grace may view.
  await share(catalog, "grace", "viewer");
  await share(catalog, "eve", "viewer");
  await share(requests, "grace", "viewer");
  await share(requests, "eve", "editor");
  for (const who of [grace, eve]) assert.equal((await ok("sites.binding.query", { site, binding: "equipment" }, who)).total, 3);

  // Eve submits through the page (SAT-16 step 1): the answer comes once the workbook has the record, with who and when written by the server.
  const eveFrame = await frame({ site }, eve);
  const views = (await eveFrame.ask("binding.list")).body as { name: string; access: { append: boolean } }[];
  assert.deepEqual(views.map((view) => [view.name, view.access.append]), [["equipment", false], ["requests", true]]);
  const before = Date.now();
  const submission = "5f0c2a7e-1b34-4d6f-9a11-0c9d8e7f6a5b";
  const sent = await eveFrame.ask("binding.append", { binding: "requests", values: { Device: "Camera", Days: "3", Purpose: "=A1&\"x\"" }, submission });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.deepEqual(sent.body, { binding: bound.binding.id, submission, state: "saved", record: { Device: "Camera", Days: 3, Purpose: "=A1&\"x\"", "Submitted by": "eve <eve@example.com>" } });
  let rows = await requestRows();
  assert.equal(rows.length, 1, "exactly one row");
  assert.deepEqual(rows[0].slice(0, 4), ["Camera", 3, "=A1&\"x\"", "eve <eve@example.com>"]);
  const at = Date.parse(String(rows[0][4]));
  assert.ok(at >= before - 1000 && at <= Date.now() + 1000, "the time is the server's");
  assert.equal((await ok("office.sheet.read", { id: requests }, ada)).formulas, undefined, "what a form sent is text in the sheet, never a formula");
  // The change is Eve's own in the workbook, by the tool that made it.
  const changes = (await ok("admin.audit.list", { capability: "office.range.append" }, hedy)) as { actor: { id: string }; outcome: string }[];
  assert.deepEqual(changes.map((record) => [record.actor.id, record.outcome]), [["eve", "done"]]);
  // Sent again, the same submission answers with the same record and adds nothing (SAT-16 step 2), from the page and from a retry of the capability.
  assert.deepEqual((await eveFrame.ask("binding.append", { binding: "requests", values: { Device: "Camera", Days: "3", Purpose: "=A1&\"x\"" }, submission })).body, sent.body);
  assert.deepEqual(await ok("sites.binding.mutate", { site, binding: "requests", operation: "append", values: { Device: "Camera", Days: "3", Purpose: "=A1&\"x\"" }, submission }, eve), sent.body);
  assert.equal((await requestRows()).length, 1);
  const reused = await capability("sites.binding.mutate", { site, binding: "requests", operation: "append", values: { Device: "Tripod" }, submission }, eve);
  assert.equal(reused.status, 409, "one submission id is one record");

  // What is refused (SAT-16 step 3), each leaving the sheet as it was: a missing required field, a field outside the binding, a field the server fills, a wrong type, and anything of the sheet's own.
  const attempt = (values: object, who: Headers = eve, more: object = {}) => capability("sites.binding.mutate", { site, binding: "requests", operation: "append", values, submission: crypto.randomUUID(), ...more }, who);
  const missing = await attempt({ Days: 2 });
  assert.deepEqual([missing.status, missing.body.message], [400, "Device is required."]);
  const outside = await attempt({ Device: "Laptop", Approved: true });
  assert.equal(outside.status, 403, JSON.stringify(outside.body));
  assert.match(outside.body.message, /Approved is not a field of this binding/);
  for (const [filled, pattern] of [["Submitted by", /who submitted/], ["Submitted at", /the time of the submission/]] as const) {
    const forged = await attempt({ Device: "Laptop", [filled]: "ada <ada@example.com>" });
    assert.equal(forged.status, 403, JSON.stringify(forged.body));
    assert.match(forged.body.message, pattern);
    assert.equal((await eveFrame.ask("binding.append", { binding: "requests", values: { Device: "Laptop", [filled]: "x" }, submission: crypto.randomUUID() })).status, 403);
  }
  assert.equal((await attempt({ Device: "Laptop", Days: "many" })).status, 400);
  assert.equal((await attempt({ Device: "Laptop" }, eve, { range: "A1:Z9" })).status, 400);
  assert.equal((await attempt({ Device: "Laptop" }, eve, { submission: "short" })).status, 400);
  assert.equal((await attempt({ Device: "Laptop" }, eve, { binding: "equipment" })).status, 403, "a list's binding takes no records");
  // Grace may view Borrowing Requests and not edit it: she is told why she cannot submit (SAT-18 step 3). Alan, who has nothing on it, learns nothing of it.
  const graceFrame = await frame({ site }, grace);
  const graceView = (await graceFrame.ask("binding.list")).body.find((view: { name: string }) => view.name === "requests");
  assert.deepEqual([graceView.access.read, graceView.access.append], [true, false]);
  for (const refused of [await attempt({ Device: "Laptop" }, grace), await graceFrame.ask("binding.append", { binding: "requests", values: { Device: "Laptop" }, submission: crypto.randomUUID() })]) {
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.match(refused.body.message, /needs permission to edit the sheet/);
  }
  const alanRefused = await attempt({ Device: "Laptop" }, alan);
  assert.equal(alanRefused.status, 403);
  assert.match(alanRefused.body.message, /has not been shared with you/);
  assert.equal((await capability("sites.binding.query", { site, binding: "requests" }, alan)).status, 403);
  assert.equal((await requestRows()).length, 1, "nothing refused added a row");

  // Eve's program submits for her over MCP, once however often it retries; the list through the binding shows the visible fields and not the hidden time.
  const program = await app("Claude", eve);
  const order = { site, binding: "requests", operation: "append", values: { Device: "Tripod", Days: 1 }, submission: "retry-from-a-program-1" };
  const viaMcp = await tool("sites_binding_mutate", order, program.headers);
  assert.equal(viaMcp.error, false, String(viaMcp.body));
  assert.deepEqual((await tool("sites_binding_mutate", order, program.headers)).body, viaMcp.body);
  rows = await requestRows();
  assert.deepEqual(rows.map((row) => row.slice(0, 4)), [["Camera", 3, "=A1&\"x\"", "eve <eve@example.com>"], ["Tripod", 1, null, "eve <eve@example.com>"]]);
  const through = await ok("sites.binding.query", { site, binding: "requests", sort: { field: "Days" } }, grace);
  assert.deepEqual(through.records, [{ Device: "Tripod", Days: 1, Purpose: null, "Submitted by": "eve <eve@example.com>" }, { Device: "Camera", Days: 3, Purpose: "=A1&\"x\"", "Submitted by": "eve <eve@example.com>" }]);
  assert.equal((await capability("sites.binding.query", { site, binding: "requests", fields: ["Submitted at"] }, grace)).status, 403);

  // SAT-17: a second release, Eve's access to both workbooks taken away, the first release restored. Eve also edits the draft, so she has a preview open.
  await share(site, "eve", "editor");
  const draft = await ok("sites.draft.update", { site, baseVersion: 3, put: [{ path: "index.html", content: "<h1>Second release</h1><div data-workspace-list=\"equipment\"></div><form data-workspace-form=\"requests\"></form>" }] }, ada);
  await ok("sites.release.publish", { site, version: draft.version }, ada);
  const open = await frame({ site }, eve);
  const previewed = await frame({ site, version: draft.version }, eve);
  assert.equal(previewed.status, 200, JSON.stringify(previewed.body));
  assert.equal((await open.ask("binding.query", { binding: "equipment" })).status, 200);
  assert.equal((await previewed.ask("binding.query", { binding: "equipment" })).status, 200);
  assert.deepEqual((await open.ask("binding.check", { binding: "requests" })).body, { read: true, append: true, download: false, reasons: { download: "Downloads are not offered for this data." } });
  await unshare(catalog, "eve");
  await unshare(requests, "eve");
  // At the next request, on the page left open and on the preview: no reading, no writing, no download; the open page's own check says so within its few seconds.
  for (const view of [open, previewed]) {
    for (const refused of [await view.ask("binding.query", { binding: "equipment" }), await view.ask("binding.query", { binding: "requests" }), await view.ask("binding.export", { binding: "equipment" }),
      await view.ask("binding.append", { binding: "requests", values: { Device: "Laptop" }, submission: crypto.randomUUID() })]) {
      assert.equal(refused.status, 403, JSON.stringify(refused.body));
      assert.equal(/Camera|Tripod|Laptop/.test(JSON.stringify(refused.body)), false);
    }
    const check = (await view.ask("binding.check", { binding: "requests" })).body;
    assert.deepEqual([check.read, check.append, check.download], [false, false, false]);
  }
  // A submission that was answered before is not answered again to someone who may no longer edit the sheet.
  assert.equal((await capability("sites.binding.mutate", { site, binding: "requests", operation: "append", values: { Device: "Camera", Days: "3", Purpose: "=A1&\"x\"" }, submission }, eve)).status, 403);
  assert.equal((await tool("sites_binding_mutate", order, program.headers)).error, true);
  const restored = await ok("sites.release.restore", { site, release: first.release.id }, ada);
  assert.deepEqual([restored.release.number, restored.release.restoredFrom], [3, first.release.id]);
  const again = await frame({ site }, eve);
  assert.match(await again.page(), /Borrow equipment/, "the address serves the restored page");
  assert.equal(again.body.info.version, 3);
  // Rolling the code back gives no access back and takes no record away (SAT-11, SAT-17 step 3).
  assert.equal((await again.ask("binding.query", { binding: "equipment" })).status, 403);
  assert.equal((await again.ask("binding.append", { binding: "requests", values: { Device: "Laptop" }, submission: crypto.randomUUID() })).status, 403);
  assert.equal((await capability("sites.binding.export", { site, binding: "equipment" }, eve)).status, 403);
  assert.equal((await open.ask("binding.query", { binding: "equipment" })).status, 409, "the page opened on the release before is told to reload");
  assert.equal((await requestRows()).length, 2, "the records submitted stay in the workbook");
  assert.equal((await ok("sites.binding.query", { site, binding: "requests" }, grace)).total, 2);
  const audit = async (id: string) => ((await ok("admin.audit.list", { capability: id }, hedy)) as { actor: { id: string }; outcome: string }[]).filter((record) => record.outcome === "done").map((record) => record.actor.id);
  assert.deepEqual([await audit("sites.release.publish"), await audit("sites.release.restore")], [["ada", "ada"], ["ada"]]);
  // Access given back is the visitor's again at the next request, with no new release.
  await share(requests, "eve", "editor");
  const back = await again.ask("binding.append", { binding: "requests", values: { Device: "Laptop" }, submission: crypto.randomUUID() });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.equal((await requestRows()).length, 3);
});
}

test("without spreadsheets, a Site keeps its pages and a binding says it is unavailable (SAT-06, SITE-03)", async (context) => {
  const { capability, person } = await accountsServer(context, { WORKSPACE_MODULES: "files,drive,authorization,organization,admin,sites", WORKSPACE_SITES_ORIGIN: ORIGIN });
  const ada = await person("ada", "member");
  const book = (await capability("drive.folder.create", { name: "Not a spreadsheet" }, ada)).body.id as string;
  const site = (await capability("sites.project.create", { name: "Plain" }, ada)).body.id as string;
  assert.equal((await capability("sites.release.publish", { site }, ada)).status, 200, "a Site without bindings needs no spreadsheet");
  assert.deepEqual((await capability("sites.binding.describe", { site }, ada)).body, []);
  const refused = await capability("sites.binding.create", { site, baseVersion: 1, binding: { name: "equipment", source: book, sheet: "s", target: { name: "n" } } }, ada);
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.match(refused.body.message, /is not a spreadsheet/);
});
