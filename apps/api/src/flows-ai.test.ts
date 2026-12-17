import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, type TestContext } from "node:test";
import { checkIfTask, exportAs, flowDslVersion, insertTask, type FlowDocument, type FlowFunction, type FlowRunView, type FlowView } from "@open-workspace/automation-server/flows";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { readConfig } from "@open-workspace/server-core/config";
import { copilotScenario as scenario } from "./copilot-testing.ts";
import { compose } from "./server.ts";

/*
 * Flows from words, and AI steps (F2): FAT-02, FAT-07, FAT-09, FAT-13 and FAT-15 against the composed server, through
 * HTTP and MCP, on SQLite and on PostgreSQL. The model is the stand-in of tests/support, a process of its own that is
 * told what to answer: no real provider is called and no key is used. The mail, the sheet, the chat and the to-dos are
 * the stand-ins of the automation module's test fixture.
 */

const KEY = "stub-key-for-tests";
const root = fileURLToPath(new URL("../../../", import.meta.url));
let stub: { port: number; url: string; stop(): void };
before(async () => {
  const child = spawn(process.execPath, [join(root, "tests/support/model-stub.mjs")], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = await new Promise<string[]>((resolve) => createInterface({ input: child.stdout! }).once("line", (text) => resolve([text])));
  const { port } = JSON.parse(line) as { port: number };
  stub = { port, url: `http://127.0.0.1:${port}/v1`, stop: () => child.kill() };
});
after(() => stub.stop());
beforeEach(() => fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" }));
/** What the stand-in answers next, in order: each a JSON value as a model would write it, or a call of tools. */
const script = (responses: object[]) => fetch(`http://127.0.0.1:${stub.port}/stub/script`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ model: "gpt-4.1", responses: responses.map((response) => "toolCalls" in response || "say" in response ? ("say" in response ? { text: (response as { say: string }).say } : response) : { text: JSON.stringify(response) }) }),
});
interface Asked { path: string; tools: string[]; messages: { role: string; content: unknown }[] }
const asked = async () => ((await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json()) as Asked[]).filter((request) => request.path === "/v1/chat/completions");
const textOf = (content: unknown) => typeof content === "string" ? content : JSON.stringify(content);

const until = async (what: string, done: () => Promise<boolean>) => {
  for (let tries = 0; tries < 600; tries++) { if (await done()) return; await new Promise((resolve) => setTimeout(resolve, 50)); }
  assert.fail(`Waited too long for ${what}.`);
};

async function server(context: TestContext, database: Record<string, string>, modules?: string) {
  const data = mkdtempSync(join(tmpdir(), "workspace-flows-ai-"));
  const config = readConfig({ ...database, WORKSPACE_DATA: data, WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process", WORKSPACE_TESTING: "1", WORKSPACE_WORKER_INTERVAL: "50", ...(modules ? { WORKSPACE_MODULES: modules } : {}) });
  const composed = await compose(config);
  context.after(async () => { await composed.close(); removeTestDirectory(data); });
  const host = `127.0.0.1:${config.port}`;
  const call = async (id: string, input: object = {}) => {
    const response = await composed.app.inject({ method: "POST", url: `/workspace-api/capabilities/${id}`, payload: input });
    return { status: response.statusCode, body: response.json() };
  };
  const ok = async <T,>(id: string, input: object = {}): Promise<T> => {
    const answer = await call(id, input);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const callTool = async (name: string, input: object) => (await composed.app.inject({
    method: "POST", url: "/workspace-api/mcp?toolsets=all", headers: { accept: "application/json, text/event-stream", host },
    payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: input } },
  })).json() as { result?: { isError?: boolean; content: { text: string }[]; structuredContent?: { cursor?: string } }; error?: { message: string } };
  /** A tool's answer over MCP, read to its end where it was cut for its length. */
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
  const tools = async () => {
    const names: string[] = [];
    let cursor: string | undefined;
    do {
      const page = ((await composed.app.inject({
        method: "POST", url: "/workspace-api/mcp?toolsets=all", headers: { accept: "application/json, text/event-stream", host }, payload: { jsonrpc: "2.0", id: 1, method: "tools/list", params: cursor ? { cursor } : {} },
      })).json() as { result: { tools: { name: string }[]; nextCursor?: string } }).result;
      names.push(...page.tools.map((tool) => tool.name));
      cursor = page.nextCursor;
    } while (cursor);
    return names;
  };
  const run = (id: string) => ok<FlowRunView>("automation.run.get", { id });
  /** The stand-in as the organization's chat model, as an administrator connects it in Admin › Apps › AI models. */
  const connect = async () => {
    const made = await ok<{ id: string }>("models.connection.create", { preset: "openai-compatible", name: "Stand-in", address: stub.url, key: KEY });
    assert.equal((await ok<{ ok: boolean }>("models.connection.test", { id: made.id })).ok, true);
    await ok("models.default.set", { kind: "chat", model: { connection: made.id, model: "gpt-4.1" } });
    // Quick set-up also excludes features that require a private connection or another missing service.
    const { features } = await ok<{ features: { id: string; setupIssue?: string; uses: { proposal?: object }[] }[] }>("models.feature.list");
    await ok("models.setup.confirm", { features: features.filter((feature) => !feature.setupIssue && feature.uses.every((use) => use.proposal)).map((feature) => feature.id) });
  };
  const functions = async () => {
    const listed = await ok<FlowFunction[]>("automation.function.list");
    return { listed, fn: (id: string) => listed.find((entry) => entry.id === id)!.name };
  };
  const finished = async (id: string) => { await until(`run ${id} to end`, async () => ["done", "failed", "cancelled"].includes((await run(id)).state)); return run(id); };
  return { composed, call, ok, mcp, tools, run, connect, functions, finished };
}

const head = { dsl: flowDslVersion, namespace: "default", name: "flow", version: "1.0.0" } as const;
const byName = (view: FlowRunView) => Object.fromEntries(view.steps.map((step) => [step.name, step]));
type Findings = { findings: { severity: string; code: string; message: string; pointer?: string }[] };
const DESCRIPTION = "when a mail with an invoice arrives, extract the amount and due date, add a row to the Invoices sheet, and tell me in Chat if it is over 1,000";

scenario("a model cannot turn a result or an excluded file into a document step (FAT-02)", async (context, database) => {
  const { call, connect, mcp, ok } = await server(context, database);
  await connect();
  const plan = {
    name: "Summary", starter: { kind: "manual", values: [{ name: "notes", type: "string" }] },
    steps: [
      { kind: "step", name: "summarize", function: "automation.ai.summarize", input: { text: "${ $workflow.input.notes }" } },
      { kind: "step", name: "save", function: "automation.ai.document", input: { name: "Summary", instructions: "Format", material: "${ $context.summarize.summary }" } },
    ],
  };
  await script([plan, plan, plan, plan, plan, plan]);
  const denied = await call("automation.flow.draft", { description: "手动运行，输入一段交接记录，请 AI 总结，只返回摘要，不要创建任何文件。" });
  assert.equal(denied.status, 412);
  assert.equal(denied.body.detail.draftNeeds, "effects");
  const excluded = await mcp("automation_flow_draft", { description: "Manually summarize the notes I enter. Do not create any files." });
  assert.equal(excluded.error, true);
  const allowed = await ok<{ definition: FlowDocument }>("automation.flow.draft", { description: "Manually summarize the notes I enter and save a document using automation.ai.document" });
  assert.equal(allowed.definition.do.length, 2);
  assert.deepEqual(await ok("automation.flow.list", { format: "document" }), []);
});

scenario("step suggestions share flow drafting availability and never become a runnable flow function", async (context, database) => {
  const { ok, call, tools, connect, mcp } = await server(context, database);
  const input = { starter: "manual", goal: "Pick one of two paths" };
  assert.ok(!(await tools()).includes("automation_step_suggest"));
  assert.equal((await call("automation.step.suggest", input)).body.code, "not_enabled");
  await connect();
  assert.ok((await tools()).includes("automation_step_suggest"));
  assert.ok(!(await ok<{ id: string }[]>("automation.function.list")).some(entry => entry.id === "automation.step.suggest"));
  assert.equal((await call("automation.step.suggest", { ...input, goal: " " })).status, 400);
  assert.equal((await call("automation.step.suggest", { ...input, previous: ["a", "b", "c", "d"] })).status, 400);
  const result = { suggestions: [{ id: "checkIf", reason: "Choose the path by condition." }] };
  await script([result, result]);
  assert.deepEqual(await ok("automation.step.suggest", input), result);
  assert.deepEqual((await mcp("automation_step_suggest", input)).body, result);
  assert.deepEqual(await ok("automation.flow.list", { format: "document" }), []);
  assert.deepEqual(await ok("automation.run.list", { format: "document" }), []);
});

scenario("Ada describes a flow in words and a flowchart is proposed: the mail starter, Extract, Add row, a Check if with two paths and a Chat message on one; nothing is saved and nothing runs (FAT-02)", async (context, database) => {
  const { ok, call, mcp, tools, connect } = await server(context, database);
  // Until an administrator turns it on with a model, describing a flow is not offered, to people or to programs, and says why.
  const before = await ok<{ drafting: { state: string; reason?: string }; templates: { id: string; definition?: object; missing?: string[] }[] }>("automation.template.list");
  assert.equal(before.drafting.state, "not_enabled");
  assert.match(before.drafting.reason!, /Flows from words is turned off for your organization/);
  assert.ok(!(await tools()).includes("automation_flow_draft"));
  assert.equal((await call("automation.flow.draft", { description: DESCRIPTION })).body.code, "not_enabled");
  await connect();
  assert.ok((await tools()).includes("automation_flow_draft"));

  const table = await ok<{ id: string }>("flowsfixture.table.create", { name: "Invoices", columns: ["From", "Amount", "Due"] });
  const plan = (addRow: object) => ({
    name: "Invoices over 1,000",
    starter: { kind: "event", event: "flowsfixture.mail.received" },
    steps: [
      { kind: "step", name: "extract", function: "automation.ai.extract", input: { text: "${ $workflow.input[0].data.text }", fields: { amount: { type: "number", description: "The invoice's total" }, due: { type: "date", description: "The day it is due" } } } },
      { kind: "step", name: "addRow", function: "flowsfixture.table.row.add", input: addRow },
      { kind: "checkIf", when: "${ $context.extract.values.amount > 1000 }", yes: { label: "Over 1,000", steps: [{ kind: "step", name: "tell", function: "flowsfixture.chat.message.send", input: { space: "finance", text: "An invoice over 1,000 arrived." } }] }, otherwise: { label: "Otherwise", steps: [] } },
    ],
  });
  // The model does not know which sheet is meant, and leaves it for Ada.
  await script([plan({ row: { Amount: "${ $context.extract.values.amount }", Due: "${ $context.extract.values.due }" } })]);
  const proposal = await ok<{ name: string; definition: FlowDocument } & Findings>("automation.flow.draft", { description: DESCRIPTION });
  assert.equal(proposal.name, "Invoices over 1,000");
  assert.deepEqual(proposal.definition.schedule, { on: { one: { with: { type: "flowsfixture.mail.received" } } } });
  const steps = proposal.definition.do.map((entry) => Object.entries(entry)[0]) as [string, { call?: string; do?: Record<string, { switch?: object[]; do?: object[]; metadata?: { label: string } }>[] }][];
  assert.deepEqual(steps.map(([name, task]) => [name, task.call ?? "check if"]), [["extract", "automation.ai.extract:1@default"], ["addRow", "flowsfixture.table.row.add:1@default"], ["checkIf", "check if"]]);
  const [condition, yes, no] = steps[2][1].do!.map((entry) => Object.entries(entry)[0]);
  assert.deepEqual(condition[1].switch, [{ checkIfYes: { when: "${ $context.extract.values.amount > 1000 }", then: "checkIfYes" } }, { checkIfNo: { then: "checkIfNo" } }]);
  assert.deepEqual([yes[1].metadata?.label, Object.keys(yes[1].do![0]), no[1].metadata?.label, no[1].do], ["Over 1,000", ["tell"], "Otherwise", []]);
  // The checks of every flow say what is still to fill in, on its card, and what the Chat step does.
  assert.deepEqual(proposal.findings.filter((finding) => finding.severity === "error").map((finding) => [finding.code, finding.pointer]), [["input_missing", "/do/1/addRow/with/table"]]);
  assert.ok(proposal.findings.some((finding) => finding.code === "acts_outside" && finding.pointer === "/do/2/checkIf/do/1/checkIfYes/do/0/tell"));
  assert.ok(proposal.findings.some((finding) => finding.code === "ai_decides"), "a step that reaches outside on an AI step's answer is marked");

  // Nothing was saved and nothing ran: no flow, no run, no row, no message, no mail read.
  assert.deepEqual(await ok("automation.flow.list", { format: "document" }), []);
  assert.deepEqual(await ok("automation.run.list", { format: "document" }), []);
  assert.deepEqual((await ok<{ rows: unknown[] }>("flowsfixture.table.read", { table: table.id })).rows, []);
  assert.deepEqual(await ok("flowsfixture.chat.message.list", { space: "finance" }), []);
  // The model was given the person's catalog as data and nothing to act with.
  const [request] = await asked();
  assert.deepEqual(request.tools, []);
  const system = textOf(request.messages[0].content);
  assert.match(system, /"id":"flowsfixture\.table\.row\.add"/);
  assert.ok(!system.includes("\"id\":\"automation.flow.turnon\"") && !system.includes("\"id\":\"automation.flow.delete\""), "what is not a step of flows is not offered to the model");

  // An agent drafts over MCP as well, with the sheet named this time; the draft is still only a proposal.
  await script([plan({ table: table.id, row: { Amount: "${ $context.extract.values.amount }", Due: "${ $context.extract.values.due }" } })]);
  const drafted = (await mcp("automation_flow_draft", { description: DESCRIPTION })).body as { definition: FlowDocument } & Findings;
  assert.deepEqual(drafted.findings.filter((finding) => finding.severity === "error"), []);
  assert.deepEqual(await ok("automation.flow.list", { format: "document" }), []);
  // Ada confirms by saving it: the flow is hers, off, and it is she who turns it on.
  const saved = await ok<FlowView>("automation.flow.create", { definition: drafted.definition, name: "Invoices over 1,000" });
  assert.deepEqual([saved.enabled, saved.name], [false, "Invoices over 1,000"]);
  assert.deepEqual(await ok("automation.run.list", { format: "document" }), []);

  // A plan that names what Ada may not use in a flow is not built, however often the model insists.
  const forbidden = { name: "Turn everything on", starter: { kind: "manual" }, steps: [{ kind: "step", name: "turnOn", function: "automation.flow.turnon", input: { id: saved.id, revision: saved.draftRevision } }] };
  await script([forbidden, forbidden]);
  const refused = await call("automation.flow.draft", { description: "turn all my flows on" });
  assert.equal(refused.status, 412);
  assert.match(refused.body.message, /No flow could be drafted from this description\. automation\.flow\.turnon is not a function of the list/);
  assert.equal((await ok<FlowView>("automation.flow.get", { id: saved.id })).enabled, false);
});

scenario("a Decide step answers yes or no with its reason, which show in the run, and the path taken follows it (FAT-07)", async (context, database) => {
  const { ok, mcp, connect, functions, finished } = await server(context, database);
  await connect();
  const { listed, fn } = await functions();
  // The steps that ask a model are steps of flows, listed with the others, and not tools of their own.
  assert.deepEqual(listed.filter((entry) => entry.id.startsWith("automation.ai.")).map((entry) => [entry.id.split(".")[2], entry.availability.state]).sort(),
    [["ask", "ready"], ["classify", "ready"], ["decide", "ready"], ["document", "ready"], ["extract", "ready"], ["research", "ready"], ["summarize", "ready"], ["write", "ready"]]);
  assert.equal((await ok<{ id: string }[]>("automation.function.list")).some((entry) => entry.id === "automation.flow.draft"), false);

  let flow: FlowDocument = {
    document: { ...head, title: "Complaints" },
    schedule: { on: { one: { with: { type: "flowsfixture.mail.received" } } } },
    do: [
      { read: { call: fn("flowsfixture.mail.read"), with: { id: "${ $workflow.input[0].data.id }" }, export: exportAs("read") } },
      { decide: { call: fn("automation.ai.decide"), with: { question: "Is this mail a complaint?", material: "${ $context.read.text }" }, export: exportAs("decide") } },
    ],
  };
  const block = checkIfTask(flow, { yes: "A complaint", no: "Otherwise" }, "${ $context.decide.decision == true }");
  flow = insertTask(flow, "/do", 2, block.name, block.task).document;
  flow = insertTask(flow, "/do/2/checkIf/do/1/checkIfYes/do", 0, "tell", { call: fn("flowsfixture.chat.message.send"), with: { space: "support", text: "${ \"A complaint from \\($context.read.from): \\($context.decide.reason)\" }" }, export: exportAs("tell") }).document;
  const made = await ok<FlowView>("automation.flow.create", { definition: flow });
  const { findings } = await ok<Findings>("automation.flow.verify", { id: made.id, revision: made.draftRevision });
  assert.deepEqual(findings.filter((finding) => finding.severity === "error"), []);
  assert.match(findings.find((finding) => finding.code === "ai_decides")!.message, /decided by the AI step decide/);
  await ok("automation.flow.turnon", { id: made.id, revision: made.draftRevision });
  const runs = () => ok<{ id: string; state: string }[]>("automation.run.list", { format: "document", flow: made.id });

  await script([{ decision: true, reason: "The sender is angry and asks for a refund." }]);
  await ok("flowsfixture.mail.deliver", { from: "eve@example.com", subject: "Order 7", text: "This is the third time it arrived broken. I want my money back." });
  await until("the first run", async () => (await runs()).length === 1);
  const first = await finished((await runs())[0].id);
  assert.equal(first.state, "done", JSON.stringify(first.error));
  const steps = byName(first);
  assert.deepEqual(steps.decide.outputValue, { decision: true, reason: "The sender is angry and asks for a refund." });
  assert.deepEqual(steps.decide.inputValue, { question: "Is this mail a complaint?", material: "This is the third time it arrived broken. I want my money back." });
  assert.equal(steps.checkIfCondition.path, "checkIfYes");
  assert.deepEqual((await ok<{ text: string }[]>("flowsfixture.chat.message.list", { space: "support" })).map((message) => message.text), ["A complaint from eve@example.com: The sender is angry and asks for a refund."]);
  // An agent that follows the run over MCP reads the same answer and reason.
  const viaMcp = (await mcp("automation_run_get", { id: first.id })).body as FlowRunView;
  assert.deepEqual(byName(viaMcp).decide.outputValue, steps.decide.outputValue);
  // What the mail said went to the model as marked data, apart from the author's question, and with no tools.
  const [request] = await asked();
  assert.deepEqual(request.tools, []);
  const user = textOf(request.messages.find((message) => message.role === "user")!.content);
  assert.match(user, /<instruction>[\s\S]*The question: Is this mail a complaint\?\n<\/instruction>\n\n<material>\nThis is the third time/);

  await script([{ decision: false, reason: "It is a thank-you note." }]);
  await ok("flowsfixture.mail.deliver", { from: "bob@example.com", subject: "Thanks", text: "Thank you, it works." });
  await until("the second run", async () => (await runs()).length === 2);
  const second = await finished((await runs())[0].id);
  assert.deepEqual([second.state, byName(second).decide.outputValue, byName(second).checkIfCondition.path, byName(second).tell], ["done", { decision: false, reason: "It is a thank-you note." }, "checkIfNo", undefined]);
  assert.equal((await ok<unknown[]>("flowsfixture.chat.message.list", { space: "support" })).length, 1, "the other path sent nothing");
});

scenario("an Ask step answers as records and a loop makes a to-do for each; an answer that does not fit the fields fails the step with the reason (FAT-13)", async (context, database) => {
  const { ok, connect, functions, finished } = await server(context, database);
  await connect();
  const { fn } = await functions();
  const fields = { owner: { type: "string", description: "Who does it" }, due: { type: "date", description: "The day it is due" }, what: { type: "string" } };
  const loop = (todo: Record<string, unknown>): FlowDocument => ({
    document: { ...head, title: "Action items" },
    input: { schema: { format: "json", document: { type: "object", required: ["mail"], properties: { mail: { type: "string" } } } } },
    do: [
      { ask: { call: fn("automation.ai.ask"), with: { prompt: "List the action items in this mail, each with an owner and a due date", material: "${ $workflow.input.mail }", answer: "records", fields }, export: exportAs("ask") } },
      { forEach: { for: { each: "item", in: "${ $context.ask.items }", at: "index" }, do: [{ todo: { call: fn("flowsfixture.todo.create"), with: todo, export: exportAs("todo") } }] } },
    ],
  });
  // The item's fields are variables of their types: text does not go where a number is asked.
  const wrong = await ok<FlowView>("automation.flow.create", { definition: loop({ title: "${ $item.what }", priority: "${ $item.owner }" }) });
  const mismatch = (await ok<Findings>("automation.flow.verify", { id: wrong.id, revision: wrong.draftRevision })).findings.filter((finding) => finding.severity === "error");
  assert.deepEqual(mismatch.map((finding) => [finding.code, finding.pointer, finding.message]), [["type_mismatch", "/do/1/forEach/do/0/todo/with/priority", "priority needs a whole number, and the variable gives text."]]);

  const made = await ok<FlowView>("automation.flow.create", { definition: loop({ title: "${ $item.what }", owner: "${ $item.owner }", due: "${ $item.due }" }) });
  assert.deepEqual((await ok<Findings>("automation.flow.verify", { id: made.id, revision: made.draftRevision })).findings.filter((finding) => finding.severity === "error"), []);
  await ok("automation.flow.turnon", { id: made.id, revision: made.draftRevision });
  const mail = "Bob sends the report by 1 December. Eve books the room.";

  await script([{ items: [{ owner: "Bob", due: "2026-12-01", what: "Send the report" }, { owner: "Eve", due: null, what: "Book the room" }] }]);
  const good = await finished((await ok<{ run: string }>("automation.flow.run", { id: made.id, mode: "live", input: { mail } })).run);
  assert.equal(good.state, "done", JSON.stringify(good.error));
  assert.deepEqual(good.steps.filter((step) => step.name === "todo").map((step) => [step.iteration, step.state]), [[[0], "done"], [[1], "done"]]);
  assert.deepEqual((await ok<{ title: string; owner: string | null; due: string | null }[]>("flowsfixture.todo.list")).map((todo) => [todo.title, todo.owner, todo.due]), [["Send the report", "Bob", "2026-12-01"], ["Book the room", "Eve", null]]);

  // A due date that is no day does not fit the field: the step fails with the reason, and the loop is not reached.
  await script([{ items: [{ owner: "Bob", due: "next Friday", what: "Send the report" }] }]);
  const bad = await finished((await ok<{ run: string }>("automation.flow.run", { id: made.id, mode: "live", input: { mail } })).run);
  assert.equal(bad.state, "failed");
  const ask = byName(bad).ask;
  assert.deepEqual([ask.state, ask.error?.code, ask.attempt], ["failed", "invalid_input", 1]);
  assert.match(ask.error!.message, /^The model's answer does not fit what Ask declares: answer\/items\/0\/due must match format "date"\.$/);
  assert.equal(byName(bad).todo, undefined);
  assert.equal((await ok<unknown[]>("flowsfixture.todo.list")).length, 2, "nothing was made from an answer that did not fit");
});

scenario("a step writes a brief as a new document in the owner's Drive and hands on its link; research keeps to the workspace's knowledge and says so; turned off, it is not offered (FAT-15)", async (context, database) => {
  const { ok, call, connect, functions, finished } = await server(context, database);
  await connect();
  const { fn } = await functions();
  const brief: FlowDocument = {
    document: { ...head, title: "Brief" },
    input: { schema: { format: "json", document: { type: "object", required: ["topic"], properties: { topic: { type: "string" } } } } },
    do: [
      { writeBrief: { call: fn("automation.ai.document"), with: { name: "${ \"Brief: \\($workflow.input.topic)\" }", instructions: "Write a one-page brief on the topic in the material.", material: "${ $workflow.input.topic }" }, export: exportAs("writeBrief") } },
      { tell: { call: fn("flowsfixture.chat.message.send"), with: { space: "team", text: "${ $context.writeBrief.link }" }, export: exportAs("tell") } },
    ],
  };
  const made = await ok<FlowView>("automation.flow.create", { definition: brief });
  assert.deepEqual((await ok<Findings>("automation.flow.verify", { id: made.id, revision: made.draftRevision })).findings.filter((finding) => finding.severity === "error"), []);
  // A test run makes no file without Ada's say: the step waits for her.
  const test = await ok<{ run: string }>("automation.flow.run", { id: made.id, mode: "test", revision: made.draftRevision, input: { topic: "Q4" } });
  await until("the test run to wait", async () => (await ok<FlowRunView>("automation.run.get", { id: test.run })).state === "waiting");
  assert.equal(byName(await ok<FlowRunView>("automation.run.get", { id: test.run })).writeBrief.confirm, true);
  assert.equal((await asked()).length, 0, "the model was not asked before she confirmed");
  await ok("automation.run.cancel", { id: test.run });

  await ok("automation.flow.turnon", { id: made.id, revision: made.draftRevision });
  await script([{ text: "# Q4 in brief\nRevenue grew and costs held.\nNext: plan the launch." }]);
  const done = await finished((await ok<{ run: string }>("automation.flow.run", { id: made.id, mode: "live", input: { topic: "Q4" } })).run);
  assert.equal(done.state, "done", JSON.stringify([done.error, byName(done).writeBrief?.error]));
  const file = byName(done).writeBrief.outputValue as { id: string; name: string; kind: string; link: string };
  assert.deepEqual([file.name, file.kind, file.link.endsWith(`/#/file/${file.id}`)], ["Brief: Q4", "doc", true]);
  const files = await ok<{ id: string; kind: string; name: string }[]>("drive.file.list", {});
  assert.ok(files.some((entry) => entry.id === file.id && entry.kind === "doc" && entry.name === "Brief: Q4"), "the document is a file of Ada's Drive");
  assert.match(JSON.stringify(await ok("office.doc.read", { id: file.id })), /Revenue grew and costs held\./);
  assert.deepEqual((await ok<{ text: string }[]>("flowsfixture.chat.message.list", { space: "team" })).map((message) => message.text), [file.link], "the link is handed on");

  // Research: the organization keeps it from the web (the default), and the report says so.
  const research: FlowDocument = {
    document: { ...head, name: "research", title: "Research" },
    input: { schema: { format: "json", document: { type: "object", required: ["question"], properties: { question: { type: "string" } } } } },
    do: [{ research: { call: fn("automation.ai.research"), with: { question: "${ $workflow.input.question }", name: "Travel budget report" }, export: exportAs("research") } }],
  };
  const looking = await ok<FlowView>("automation.flow.create", { definition: research });
  await ok("automation.flow.turnon", { id: looking.id, revision: looking.draftRevision });
  const researched = await finished((await ok<{ run: string }>("automation.flow.run", { id: looking.id, mode: "live", input: { question: "What is the travel budget for 2027?" } })).run);
  assert.equal(researched.state, "done", JSON.stringify([researched.error, byName(researched).research?.error]));
  const report = byName(researched).research.outputValue as { id: string; name: string; link: string; web: boolean; sources: unknown[] };
  assert.deepEqual([report.name, report.web, report.link.endsWith(`/#/file/${report.id}`)], ["Travel budget report", false, true]);
  const text = JSON.stringify(await ok("office.doc.read", { id: report.id }));
  assert.match(text, /From the workspace's knowledge as Local user may read it: \d+ passages?\./);
  assert.match(text, /The web was not searched: the organization keeps research in flows to the workspace's knowledge\./);

  // An administrator turns research in flows off: the step is no longer ready for the picker, a flow that has it
  // fails its checks and stays as it is, and the template that needs it says what is missing.
  const uses = (await ok<{ uses: { id: string; version: number; label: string }[] }>("models.use.list")).uses.filter((use) => use.id.startsWith("automation."));
  assert.deepEqual(uses.map((use) => use.id).sort(), ["automation.document", "automation.draft", "automation.research", "automation.step"]);
  await ok("models.use.update", { use: "automation.research", expectedVersion: uses.find((use) => use.id === "automation.research")!.version, enabled: false });
  const after = (await ok<FlowFunction[]>("automation.function.list")).find((entry) => entry.id === "automation.ai.research")!;
  assert.equal(after.availability.state, "not_enabled");
  const checked = await ok<Findings>("automation.flow.verify", { id: looking.id, revision: looking.draftRevision });
  assert.deepEqual(checked.findings.filter((finding) => finding.severity === "error").map((finding) => [finding.code, finding.pointer]), [["function_not_enabled", "/do/0/research/call"]]);
  const templates = (await ok<{ templates: { id: string; definition?: object; missing?: string[] }[] }>("automation.template.list")).templates;
  assert.deepEqual(templates.map((template) => template.id), ["summarize", "brief", "research", "new-file", "reviewed-announcement", "addressed-announcement", "meeting-minutes", "meeting-notes-doc", "meeting-action-tasks", "org-database-sync", "org-api-sync", "watch-sources-weekly", "meeting-preparation", "meeting-followup-calendar", "meeting-followup-mail", "meeting-report-delivery", "personal-weekly-report", "personal-mail-followups"]);
  assert.deepEqual(templates.slice(0, 3).map((template) => Boolean(template.definition)), [true, true, false]);
  // Chat has no message server here, so the template that posts in a conversation says that, rather than being offered.
  assert.ok(templates[3].definition || templates[3].missing!.length === 1, JSON.stringify(templates[3]));
  assert.match(templates.find((template) => template.id === "research")!.missing![0], /Research in flows is turned off for your organization/);
  const refused = await finished((await ok<{ run: string }>("automation.flow.run", { id: looking.id, mode: "live", input: { question: "Again?" } })).run);
  assert.deepEqual([refused.state, byName(refused).research.error?.code], ["failed", "not_enabled"]);
  // A template is a flow like any other once it is saved: off, and passing its checks.
  const summarize = templates.find((template) => template.id === "summarize")!;
  const fromTemplate = await ok<FlowView>("automation.flow.create", { definition: summarize.definition!, name: "Summaries" });
  assert.equal(fromTemplate.enabled, false);
  assert.deepEqual((await ok<Findings>("automation.flow.verify", { id: fromTemplate.id, revision: fromTemplate.draftRevision })).findings.filter((finding) => finding.severity === "error"), []);
  assert.equal((await call("automation.flow.draft", { description: "" })).status, 400);
});

scenario("in Copilot, Ada names a flow with a manual starter: Copilot finds it, asks for the value it needs, and runs it as her (FAT-09)", async (context, database) => {
  const { ok, connect, functions, finished } = await server(context, database, "files,drive,office,admin,organization,authorization,models,automation,flowsfixture,copilot");
  await connect();
  const { fn } = await functions();
  const digest: FlowDocument = {
    document: { ...head, name: "digest", title: "Weekly digest" },
    input: { schema: { format: "json", document: { type: "object", required: ["topic"], properties: { topic: { type: "string", description: "What the digest is about." } } } } },
    do: [{ post: { call: fn("flowsfixture.chat.message.send"), with: { space: "team", text: "${ \"Digest: \\($workflow.input.topic)\" }" }, export: exportAs("post") } }],
  };
  const made = await ok<FlowView>("automation.flow.create", { definition: digest });
  await ok("automation.flow.turnon", { id: made.id, revision: made.draftRevision });
  const context1 = { schemaVersion: 1, contextId: "c1", workspaceId: "default", moduleId: "automation", surfaceId: "#/flows", resources: [], capturedAt: Date.now(), providerId: "workspace.general" };
  const ended = async (id: string) => {
    let view: { state: string; answer: string; session: string; steps: { capability: string; outcome: string }[] } | undefined;
    await until(`Copilot's run ${id}`, async () => { view = (await ok<{ run: typeof view }>("copilot.run.read", { id })).run; return ["done", "failed", "cancelled"].includes(view!.state); });
    return view!;
  };

  // Ada types @ and the flow's name. Copilot looks the flow up among those a person runs, and asks for its value.
  await script([{ toolCalls: [{ name: "automation_flow_list", arguments: { format: "document", starter: "manual" } }] }, { say: "Weekly digest needs a topic. What should it be about?" }]);
  const first = await ended((await ok<{ id: string }>("copilot.run.start", { prompt: "@Weekly digest", context: context1 })).id);
  assert.deepEqual([first.state, first.answer], ["done", "Weekly digest needs a topic. What should it be about?"]);
  assert.deepEqual(first.steps.map((step) => [step.capability, step.outcome]), [["automation.flow.list", "done"]]);
  const requests = await asked();
  assert.ok(["automation_flow_list", "automation_flow_run", "automation_flow_get"].every((tool) => requests[0].tools.includes(tool)), "flows are tools of Copilot as they are of any agent");
  assert.ok(!requests[0].tools.includes("automation_flow_turnon"), "turning a flow on is not");
  // What Copilot read names the flow, and the value it asks for with its description.
  const listed = textOf(requests[1].messages.find((message) => message.role === "tool")!.content);
  assert.ok(listed.includes(made.id) && listed.includes("What the digest is about."));
  assert.deepEqual(await ok("automation.run.list", { format: "document", flow: made.id }), [], "nothing ran before she gave the value");

  // She answers, and Copilot runs the flow with it, as her.
  await script([{ toolCalls: [{ name: "automation_flow_run", arguments: { id: made.id, mode: "live", input: { topic: "Budget" } } }] }, { say: "Weekly digest is running." }]);
  const second = await ended((await ok<{ id: string }>("copilot.run.start", { prompt: "Budget", session: first.session, context: context1 })).id);
  assert.deepEqual([second.state, second.steps.map((step) => [step.capability, step.outcome])], ["done", [["automation.flow.run", "done"]]]);
  const [started] = await ok<{ id: string; actor?: { id: string } }[]>("automation.run.list", { format: "document", flow: made.id });
  assert.equal(started.actor?.id, "local-user");
  assert.equal((await finished(started.id)).state, "done");
  assert.deepEqual((await ok<{ text: string; by: string }[]>("flowsfixture.chat.message.list", { space: "team" })).map((message) => [message.text, message.by]), [["Digest: Budget", "local-user"]]);

  // Without the value the flow asks for, it does not run, and says what it needs.
  await script([{ toolCalls: [{ name: "automation_flow_run", arguments: { id: made.id, mode: "live", input: {} } }] }, { say: "It needs a topic." }]);
  const third = await ended((await ok<{ id: string }>("copilot.run.start", { prompt: "@Weekly digest now", context: context1 })).id);
  assert.deepEqual(third.steps.map((step) => [step.capability, step.outcome]), [["automation.flow.run", "failed"]]);
  assert.equal((await ok<unknown[]>("automation.run.list", { format: "document", flow: made.id })).length, 1);
});
