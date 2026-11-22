import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { checkIfTask, exportAs, flowDslVersion, insertTask, type FlowDocument, type FlowFunction, type FlowRunView, type FlowView } from "@open-workspace/automation-server/flows";
import { readConfig } from "@open-workspace/server-core/config";
import { compose } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Flows kept as files (F1): made, checked, tested, turned on, run, failed, resumed and paused, through HTTP and
 * MCP alike, against the composed server. The mail, the sheet and the chat of the acceptance scenarios are the
 * stand-ins of the automation module's test fixture (modules/automation/server/fixture.ts).
 */

function settings(context: TestContext, env: Record<string, string> = {}) {
  const data = mkdtempSync(join(tmpdir(), "workspace-flows-"));
  context.after(() => rmSync(data, { recursive: true, force: true }));
  return readConfig({ WORKSPACE_DATA: data, WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process", WORKSPACE_TESTING: "1", WORKSPACE_WORKER_INTERVAL: "50", ...env });
}

const until = async (what: string, done: () => Promise<boolean>) => {
  for (let tries = 0; tries < 300; tries++) { if (await done()) return; await new Promise((resolve) => setTimeout(resolve, 50)); }
  assert.fail(`Waited too long for ${what}.`);
};

async function server(context: TestContext) {
  const config = settings(context);
  const composed = await compose(config);
  // The MCP endpoint answers only the addresses the server listens at (DNS rebinding protection).
  const host = `127.0.0.1:${config.port}`;
  context.after(() => composed.close());
  const call = async (id: string, input: object = {}) => {
    const response = await composed.app.inject({ method: "POST", url: `/workspace-api/capabilities/${id}`, payload: input });
    return { status: response.statusCode, body: response.json() };
  };
  const ok = async <T,>(id: string, input: object = {}): Promise<T> => {
    const answer = await call(id, input);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const callTool = async (name: string, input: object) => {
    const response = await composed.app.inject({
      method: "POST", url: "/workspace-api/mcp", headers: { accept: "application/json, text/event-stream", host },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: input } },
    });
    return response.json() as { result?: { isError?: boolean; content: { text: string }[]; structuredContent?: { cursor?: string } }; error?: { message: string } };
  };
  const mcp = async (name: string, input: object) => {
    const { result, error } = await callTool(name, input);
    if (!result) return { error: true, text: error?.message ?? "", body: undefined };
    let text = result.content[0].text;
    let cursor = result.structuredContent?.cursor;
    while (cursor && !result.isError) {
      const page = (await callTool("workspace_result_continue", { cursor })).result;
      assert.ok(page && !page.isError, page?.content[0].text);
      text += page.content[0].text;
      cursor = page.structuredContent?.cursor;
    }
    return { error: Boolean(result.isError), text, body: result.isError ? undefined : JSON.parse(text) };
  };
  const tools = async () => ((await composed.app.inject({
    method: "POST", url: "/workspace-api/mcp/flows", headers: { accept: "application/json, text/event-stream", host }, payload: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
  })).json() as { result: { tools: { name: string }[] } }).result.tools.map((tool) => tool.name);
  const run = (id: string) => ok<FlowRunView>("automation.run.get", { id });
  const events = async (type: string) => (await ok<{ events: { id: string; data: Record<string, unknown> }[] }>("workspace.event.list", { types: [type], limit: 200 })).events;
  return { composed, call, ok, mcp, tools, run, events };
}

const head = { dsl: flowDslVersion, namespace: "default", name: "invoices", version: "1.0.0" } as const;

/** "When a mail with an invoice arrives, add a row to Invoices, and tell me in Chat if it is over 1,000." */
function invoiceFlow(functions: FlowFunction[], table: string): FlowDocument {
  const fn = (id: string) => functions.find((entry) => entry.id === id)!.name;
  let flow: FlowDocument = {
    document: { ...head, title: "Invoices" },
    schedule: { on: { one: { with: { type: "flowsfixture.mail.received" } } } },
    do: [
      { read: { call: fn("flowsfixture.mail.read"), with: { id: "${ $workflow.input[0].data.id }" }, export: exportAs("read") } },
      { addRow: { call: fn("flowsfixture.table.row.add"), with: { table, row: { From: "${ $context.read.from }", Amount: "${ $context.read.text | tonumber }" } }, export: exportAs("addRow") } },
    ],
  };
  const block = checkIfTask(flow, { yes: "Over 1,000", no: "Otherwise" }, "${ $context.addRow.values.Amount > 1000 }");
  flow = insertTask(flow, "/do", 2, block.name, block.task).document;
  flow = insertTask(flow, "/do/2/checkIf/do/1/checkIfYes/do", 0, "tell", {
    call: fn("flowsfixture.chat.message.send"), with: { space: "finance", text: "${ \"Invoice over 1,000 from \\($context.read.from)\" }" }, export: exportAs("tell"),
  }).document;
  return flow;
}

test("an agent drafts and checks a flow over MCP, which is saved off; turning it on is a person's (FAT-10, FLW-042)", async (context) => {
  const { ok, mcp, tools } = await server(context);
  const functions = (await mcp("automation_function_list", {})).body as FlowFunction[];
  assert.ok(functions.some((entry) => entry.name === "flowsfixture.table.row.add:1@default" && entry.preview === true));
  assert.ok(!functions.some((entry) => entry.id.startsWith("automation.flow.")), "managing flows is not a step of flows");
  const table = await ok<{ id: string }>("flowsfixture.table.create", { name: "Invoices", columns: ["From", "Amount"] });
  const made = (await mcp("automation_flow_create", { definition: invoiceFlow(functions, table.id) })).body as FlowView;
  assert.equal(made.enabled, false);
  assert.equal(made.name, "Invoices");
  const checked = (await mcp("automation_flow_verify", { id: made.id, revision: made.draftRevision })).body as { findings: { severity: string; code: string; pointer?: string }[] };
  assert.deepEqual(checked.findings.filter((finding) => finding.severity === "error"), []);
  assert.deepEqual(checked.findings.map((finding) => `${finding.code} ${finding.pointer}`), ["acts_outside /do/2/checkIf/do/1/checkIfYes/do/0/tell"]);
  // The person sees it among their flows and turns it on; the agent cannot.
  const flowTools = await tools();
  assert.ok(flowTools.includes("automation_flow_create"));
  assert.ok(!flowTools.includes("automation_flow_turnon"));
  assert.match((await mcp("automation_flow_turnon", { id: made.id, revision: made.draftRevision })).text, /is not offered to MCP clients here\. Turning a flow on is a person's decision/);
  const mine = await ok<FlowView[]>("automation.flow.list", { format: "document" });
  assert.deepEqual(mine.map((flow) => [flow.name, flow.enabled]), [["Invoices", false]]);
  const on = await ok<FlowView>("automation.flow.turnon", { id: made.id, revision: made.draftRevision });
  assert.deepEqual([on.enabled, on.activeRevision, on.enabledBy?.id], [true, made.draftRevision, "local-user"]);
  // The flow is a file of Drive, of kind flow, with its revisions.
  const files = await ok<{ id: string; kind: string }[]>("drive.file.list", {});
  assert.ok(files.some((file) => file.id === made.id && file.kind === "flow"));
  const revisions = await ok<{ revision: number; active: boolean; verified: boolean }[]>("automation.flow.revision.list", { id: made.id });
  assert.deepEqual(revisions.map((entry) => [entry.active, entry.verified]), [[true, true]]);
});

test("a draft outside the pinned Open Workflow schema can be repaired, but cannot run or become active", async (context) => {
  const { ok, call, composed } = await server(context);
  const definition = { document: { ...head, version: "next release" }, do: [{ example: { set: { count: 1 } } }] };
  const draft = await ok<FlowView>("automation.flow.create", { definition });
  const target = { id: draft.id, revision: draft.draftRevision };
  const checked = await ok<{ findings: { code: string; pointer?: string }[] }>("automation.flow.verify", target);
  assert.ok(checked.findings.some((finding) => finding.code === "document_schema" && finding.pointer === "/document/version"));
  assert.notEqual((await call("automation.flow.turnon", target)).status, 200);
  assert.notEqual((await call("automation.flow.run", { ...target, mode: "test" })).status, 200);
  assert.equal((await ok<FlowView>("automation.flow.get", { id: draft.id })).enabled, false);
  const imported = await composed.app.inject({ method: "PUT", url: `/workspace-api/files/${draft.id}/content`, payload: {
    content: { ...definition, document: { ...head, dsl: "2.0.0" } }, preview: "Imported", base: draft.draftRevision,
  } });
  assert.equal(imported.statusCode, 200, imported.body);
  const importedRevision = imported.json().savedAt;
  const findings = await ok<{ findings: { pointer?: string }[] }>("automation.flow.verify", { id: draft.id, revision: importedRevision });
  assert.ok(findings.findings.some((finding) => finding.pointer === "/document/dsl"));
  const refusal = await call("automation.flow.run", { id: draft.id, revision: importedRevision, mode: "test" });
  assert.equal(refusal.status, 400);
  assert.match(JSON.stringify(refusal.body), /must be Open Workflow DSL 1.0.0/);
  const repaired = await ok<FlowView>("automation.flow.update", { id: draft.id, expectedRevision: importedRevision, definition: { ...definition, document: head } });
  assert.equal((await ok<FlowView>("automation.flow.turnon", { id: draft.id, revision: repaired.draftRevision })).enabled, true);
});

test("a removed column fails the checks on its card and the flow stays off; a test run previews and asks before sending (FAT-03, FAT-05)", async (context) => {
  const { ok, call, run, events } = await server(context);
  const functions = await ok<FlowFunction[]>("automation.function.list");
  const table = await ok<{ id: string }>("flowsfixture.table.create", { name: "Invoices", columns: ["From", "Amount"] });
  let flow = await ok<FlowView>("automation.flow.create", { definition: invoiceFlow(functions, table.id) });

  await ok("flowsfixture.table.column.remove", { table: table.id, column: "Amount" });
  const { findings } = await ok<{ findings: { severity: string; code: string; message: string; fix: string; pointer: string }[] }>("automation.flow.verify", { id: flow.id, revision: flow.draftRevision });
  const missing = findings.find((finding) => finding.code === "column_missing")!;
  assert.deepEqual([missing.severity, missing.pointer], ["error", "/do/1/addRow/with/row/Amount"]);
  assert.match(missing.message, /Invoices has no column Amount any more/);
  assert.match(missing.fix, /add Amount back/);
  const refused = await call("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision });
  assert.equal(refused.status, 412);
  assert.match(refused.body.message, /Invoices stays off: a check failed\. Invoices has no column Amount any more/);
  assert.equal((await ok<FlowView>("automation.flow.get", { id: flow.id })).enabled, false);

  // Fixed by pointing the step at a table that has the column: a new draft, saved against the one it was made from.
  const fixed = await ok<{ id: string }>("flowsfixture.table.create", { name: "Invoices 2026", columns: ["From", "Amount"] });
  const stale = flow.draftRevision;
  flow = await ok<FlowView>("automation.flow.update", { id: flow.id, expectedRevision: flow.draftRevision, definition: invoiceFlow(functions, fixed.id) });
  assert.ok(flow.draftRevision > stale);
  assert.equal((await call("automation.flow.update", { id: flow.id, expectedRevision: stale, definition: flow.definition })).status, 409, "a save over a newer draft is refused");

  // A test run on a real mail: each step shows what went in and out; Add row previews; the Chat step waits.
  await ok("flowsfixture.mail.deliver", { from: "billing@example.com", subject: "Invoice 42", text: "1200" });
  const [mail] = await events("flowsfixture.mail.received");
  const started = await ok<{ run: string }>("automation.flow.run", { id: flow.id, mode: "test", revision: flow.draftRevision, input: [mail], confirmedTasks: ["/do/1/addRow"] });
  await until("the test run to wait", async () => (await run(started.run)).state === "waiting");
  const waiting = await run(started.run);
  const byName = Object.fromEntries(waiting.steps.map((step) => [step.name, step]));
  assert.deepEqual([byName.read.state, (byName.read.outputValue as { from: string }).from], ["done", "billing@example.com"]);
  assert.deepEqual([byName.addRow.state, byName.addRow.preview, (byName.addRow.outputValue as { preview: boolean }).preview], ["done", true, true]);
  assert.deepEqual(byName.addRow.inputValue, { table: fixed.id, row: { From: "billing@example.com", Amount: 1200 } });
  assert.equal(byName.checkIfCondition.path, "checkIfYes");
  assert.deepEqual([byName.tell.state, byName.tell.confirm], ["waiting", true]);
  assert.deepEqual((await ok<{ rows: unknown[] }>("flowsfixture.table.read", { table: fixed.id })).rows, [], "the preview added nothing");
  assert.deepEqual(await ok("flowsfixture.chat.message.list", { space: "finance" }), []);

  const resume = () => call("automation.run.resume", { id: started.run, confirmedTasks: [byName.tell.pointer] });
  const attempts = await Promise.all([resume(), resume()]);
  assert.deepEqual(attempts.map((result) => result.status).sort(), [200, 409]);
  await until("the confirmed test run to end", async () => (await run(started.run)).state === "done");
  assert.deepEqual((await ok<{ text: string }[]>("flowsfixture.chat.message.list", { space: "finance" })).map((message) => message.text), ["Invoice over 1,000 from billing@example.com"]);
  assert.deepEqual((await ok<{ rows: unknown[] }>("flowsfixture.table.read", { table: fixed.id })).rows, [], "what was previewed is not done for real afterwards");
  assert.equal((await run(started.run)).steps.find((step) => step.name === "read")!.attempt, 1, "steps done are not done again");
});

test("a live run fails at the step that lost access, says how to fix it, and resumes from it; a flow that keeps failing tells once and is paused (FAT-06, FAT-11)", async (context) => {
  const { ok, run, events } = await server(context);
  const functions = await ok<FlowFunction[]>("automation.function.list");
  const table = await ok<{ id: string }>("flowsfixture.table.create", { name: "Invoices", columns: ["From", "Amount"] });
  const made = await ok<FlowView>("automation.flow.create", { definition: invoiceFlow(functions, table.id) });
  // Telling in Chat is confirmed for the live flow by turning it on: a live run acts.
  await ok("automation.flow.turnon", { id: made.id, revision: made.draftRevision });
  const runs = () => ok<{ id: string; state: string; error?: { code: string; message: string; hint?: string } }[]>("automation.run.list", { format: "document", flow: made.id });

  await ok("flowsfixture.mail.deliver", { from: "a@example.com", subject: "Invoice", text: "500" });
  await until("the first run", async () => (await runs()).some((entry) => entry.state === "done"));
  assert.equal((await ok<{ rows: unknown[] }>("flowsfixture.table.read", { table: table.id })).rows.length, 1);

  await ok("flowsfixture.table.access.set", { table: table.id, person: "local-user", edit: false });
  await ok("flowsfixture.mail.deliver", { from: "b@example.com", subject: "Invoice", text: "700" });
  await until("the run to fail", async () => (await runs()).some((entry) => entry.state === "failed"));
  const failed = (await runs()).find((entry) => entry.state === "failed")!;
  assert.deepEqual(failed.error?.code, "forbidden");
  const detail = await run(failed.id);
  const addRow = detail.steps.find((step) => step.name === "addRow")!;
  assert.deepEqual([addRow.state, addRow.error?.message], ["failed", "Local user can no longer edit Invoices."]);
  assert.match(addRow.error!.hint!, /^Ask for access for Local user, then resume the run from this step\./);
  assert.equal((await events("automation.flow.failing")).length, 1, "the owner is told once");

  await ok("flowsfixture.table.access.set", { table: table.id, person: "local-user", edit: true });
  await ok("automation.run.resume", { id: failed.id });
  await until("the resumed run to end", async () => (await run(failed.id)).state === "done");
  const resumed = await run(failed.id);
  assert.deepEqual(resumed.steps.filter((step) => step.name !== "checkIfCondition").map((step) => [step.name, step.state, step.attempt]), [["read", "done", 1], ["addRow", "done", 2]]);
  assert.equal((await ok<{ rows: unknown[] }>("flowsfixture.table.read", { table: table.id })).rows.length, 2);
  assert.equal((await ok<FlowView>("automation.flow.get", { id: made.id })).failing, undefined, "a run that succeeds ends the failing");

  // FAT-11: twenty failures in an hour; the organization pauses a flow after twenty in a row.
  await ok("admin.setting.change", { key: "automation.pauseAfterFailedRuns", value: 20, expectedVersion: 0 });
  await ok("flowsfixture.table.access.set", { table: table.id, person: "local-user", edit: false });
  for (let mail = 0; mail < 20; mail++) await ok("flowsfixture.mail.deliver", { from: `c${mail}@example.com`, subject: "Invoice", text: "1" });
  await until("the flow to be paused", async () => Boolean((await ok<FlowView>("automation.flow.get", { id: made.id })).paused));
  const paused = await ok<FlowView>("automation.flow.get", { id: made.id });
  assert.equal(paused.enabled, false);
  assert.match(paused.paused!.reason, /^Paused after 20 failed runs in a row\. The last failed because: Local user can no longer edit Invoices\./);
  assert.equal((await events("automation.flow.failing")).length, 2, "told once for this failing, as once for the one before");
  assert.equal((await events("automation.flow.paused")).length, 1);
  await ok("flowsfixture.mail.deliver", { from: "late@example.com", subject: "Invoice", text: "1" });
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal((await runs()).filter((entry) => entry.state === "failed").length, 20, "a paused flow starts no runs");
});

test("Check if, branches and loops: the path taken follows the condition, and a loop runs its body once per item (FLW-013)", async (context) => {
  const { ok, run } = await server(context);
  const functions = await ok<FlowFunction[]>("automation.function.list");
  const fn = (id: string) => functions.find((entry) => entry.id === id)!.name;
  const table = await ok<{ id: string }>("flowsfixture.table.create", { name: "Lines", columns: ["Item", "Price"] });
  const definition: FlowDocument = {
    document: { ...head, name: "lines", title: "Lines" },
    input: { schema: { format: "json", document: { type: "object", required: ["lines"], properties: { lines: { type: "array", items: { type: "object" } } } } } },
    do: [
      { each: { for: { each: "line", in: "${ $workflow.input.lines }", at: "index" }, do: [
        { add: { call: fn("flowsfixture.table.row.add"), with: { table: table.id, row: { Item: "${ $line.item }", Price: "${ $line.price }" } }, export: exportAs("add") } },
      ] } },
      { total: { set: { sum: "${ $workflow.input.lines | map(.price) | add }" }, export: exportAs("total") } },
    ],
  };
  const made = await ok<FlowView>("automation.flow.create", { definition });
  const { findings } = await ok<{ findings: { severity: string }[] }>("automation.flow.verify", { id: made.id, revision: made.draftRevision });
  assert.deepEqual(findings.filter((finding) => finding.severity === "error"), []);
  await ok("automation.flow.turnon", { id: made.id, revision: made.draftRevision });
  // A manual flow asks for its values, and is refused without them.
  const refused = await (async () => { try { return await ok("automation.flow.run", { id: made.id, mode: "live", input: {} }); } catch (error) { return error as Error; } })();
  assert.match(String(refused), /needs other values/);
  const started = await ok<{ run: string }>("automation.flow.run", { id: made.id, mode: "live", input: { lines: [{ item: "Pens", price: 2 }, { item: "Ink", price: 30 }] } });
  await until("the loop to run", async () => (await run(started.run)).state === "done");
  const detail = await run(started.run);
  assert.deepEqual(detail.steps.filter((step) => step.name === "add").map((step) => [step.iteration, step.state]), [[[0], "done"], [[1], "done"]]);
  assert.deepEqual(detail.steps.find((step) => step.name === "total")!.outputValue, { sum: 32 });
  assert.deepEqual((await ok<{ rows: unknown[] }>("flowsfixture.table.read", { table: table.id })).rows, [{ Item: "Pens", Price: 2 }, { Item: "Ink", Price: 30 }]);
});

test("a 50-step flow with three branches is checked within a second (FAT-12, FLW-050)", async (context) => {
  const { ok } = await server(context);
  const functions = await ok<FlowFunction[]>("automation.function.list");
  const fn = functions.find((entry) => entry.id === "flowsfixture.chat.message.list")!.name;
  let flow: FlowDocument = { document: { ...head, name: "long", title: "Long" }, do: [] };
  const step = (index: number) => ({ call: fn, with: { space: `space-${index}` }, export: exportAs(`list${index}`) });
  let count = 0;
  for (let index = 0; index < 41; index++) flow = insertTask(flow, "/do", index, `list${count}`, step(count++)).document;
  for (let branch = 0; branch < 3; branch++) {
    const block = checkIfTask(flow, { yes: "Yes", no: "No" }, `\${ ($context.list${branch}.length) > ${branch} }`);
    flow = insertTask(flow, "/do", flow.do.length, block.name, block.task).document;
    const path = `/do/${flow.do.length - 1}/${block.name}/do/1/${block.name}Yes/do`;
    flow = insertTask(flow, path, 0, `list${count}`, step(count++)).document;
    flow = insertTask(flow, path, 1, `list${count}`, step(count++)).document;
  }
  const made = await ok<FlowView>("automation.flow.create", { definition: flow });
  const started = performance.now();
  const { findings } = await ok<{ findings: { severity: string }[] }>("automation.flow.verify", { id: made.id, revision: made.draftRevision });
  const took = performance.now() - started;
  assert.deepEqual(findings.filter((finding) => finding.severity === "error"), []);
  assert.ok(took < 1000, `checked in ${Math.round(took)} ms`);
});

test("a flow shared with Bob is copied by him and runs as him, reaching nothing of Ada's he cannot (FAT-08, FLW-040)", async (context) => {
  const { capability, person } = await accountsServer(context, { WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50" });
  const ada = await person("ada", "member");
  const bob = await person("bob", "member");
  const ok = async <T,>(id: string, input: object, who: Headers): Promise<T> => {
    const answer = await capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const notes = await ok<{ id: string }>("office.document.create", { kind: "doc", name: "Ada's notes", text: "Private" }, ada);
  const functions = await ok<FlowFunction[]>("automation.function.list", {}, ada);
  const read = functions.find((entry) => entry.id === "office.doc.read")!.name;
  const flow = await ok<FlowView>("automation.flow.create", {
    definition: { document: { ...head, name: "notes", title: "Read my notes" }, do: [{ readNotes: { call: read, with: { id: notes.id }, export: exportAs("readNotes") } }] },
  }, ada);
  await ok("drive.access.grant", { id: flow.id, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada);

  // Bob sees it shared with him, reads it and cannot change it, turn it on or run it as Ada.
  const shared = await ok<FlowView[]>("automation.flow.list", { format: "document" }, bob);
  assert.deepEqual(shared.map((entry) => [entry.name, entry.shared, entry.canEdit]), [["Read my notes", true, false]]);
  assert.equal((await capability("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision }, bob)).status, 403);
  await ok("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision }, ada);
  const asAda = await capability("automation.flow.run", { id: flow.id, mode: "live" }, bob);
  assert.deepEqual([asAda.status, asAda.body.message], [403, "Read my notes runs as ada, so only they can run it. Make a copy to run it as yourself."]);

  // His copy is his: it runs as Bob, and Ada's notes are not his to read.
  const copy = await ok<FlowView>("automation.flow.create", { definition: shared[0].definition, name: "Copy of Read my notes" }, bob);
  assert.equal(copy.owner.id, "bob");
  await ok("automation.flow.turnon", { id: copy.id, revision: copy.draftRevision }, bob);
  const started = await ok<{ run: string }>("automation.flow.run", { id: copy.id, mode: "live" }, bob);
  let detail: FlowRunView | undefined;
  await until("Bob's run to end", async () => { detail = await ok<FlowRunView>("automation.run.get", { id: started.run }, bob); return detail.state === "failed" || detail.state === "done"; });
  assert.deepEqual([detail!.state, detail!.actor?.id, detail!.steps[0].error?.code], ["failed", "bob", "not_found"]);
  // Ada does not see Bob's run of his copy, and Bob does not see what Ada's runs read.
  assert.equal((await capability("automation.run.get", { id: started.run }, ada)).status, 404);
  const adas = await ok<{ run: string }>("automation.flow.run", { id: flow.id, mode: "live" }, ada);
  await until("Ada's run to end", async () => (await ok<FlowRunView>("automation.run.get", { id: adas.run }, ada)).state === "done");
  const seenByBob = await ok<FlowRunView>("automation.run.get", { id: adas.run }, bob);
  assert.equal(seenByBob.steps[0].state, "done");
  assert.equal(seenByBob.steps[0].outputValue, undefined, "what Ada's run read stays hers");
  assert.ok(seenByBob.steps[0].output?.type === "automation.step");
  await ok("automation.flow.delete", { id: copy.id }, bob);
  await until("the deleted flow to disappear from My flows", async () => !(await ok<FlowView[]>("automation.flow.list", { format: "document" }, bob)).some((entry) => entry.id === copy.id));
  const ownHistory = (filters: object) => ok<FlowRunView[]>("automation.run.list", { format: "document", ...filters }, bob);
  assert.ok((await ownHistory({ flow: copy.id })).some((entry) => entry.id === started.run));
  assert.deepEqual(await ownHistory({ after: Date.now() }), []);
});

test("a test run obeys the current module policy, pinned capability version and per-run step limit", async (context) => {
  const { ok, run } = await server(context);
  async function testRun(tasks: FlowDocument["do"]) {
    const flow = await ok<FlowView>("automation.flow.create", { definition: { document: head, do: tasks } });
    const started = await ok<{ run: string }>("automation.flow.run", { id: flow.id, mode: "test", revision: flow.draftRevision });
    await until("the flow to finish", async () => ["done", "failed"].includes((await run(started.run)).state));
    return run(started.run);
  }

  await ok("admin.setting.change", { key: "automation.blockedModules", value: ["flowsfixture"], expectedVersion: 0 });
  const current = [{ list: { call: "flowsfixture.chat.message.list:1@default", with: { space: "finance" } } }];
  assert.equal((await testRun(current)).error?.code, "forbidden");
  await ok("admin.setting.change", { key: "automation.blockedModules", value: [], expectedVersion: 1 });
  assert.equal((await testRun([{ list: { ...current[0].list, call: "flowsfixture.chat.message.list:2@default" } }])).error?.code, "not_found");
  assert.equal((await testRun(current)).state, "done");

  await ok("admin.setting.change", { key: "automation.stepsPerRun", value: 4, expectedVersion: 0 });
  const loop = await testRun([{ outer: { for: { in: "${ [1, 2] }" }, do: [
    { inner: { for: { in: "${ [1, 2] }" }, do: [{ keep: { set: { value: 1 } } }] } },
  ] } }]);
  assert.equal(loop.error?.code, "precondition_failed");
  assert.ok(loop.steps.length <= 4);
});
