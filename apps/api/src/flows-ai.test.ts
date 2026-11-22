import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import { checkIfTask, exportAs, flowDslVersion, insertTask, readFlow, type FlowDocument, type FlowFunction, type FlowRunView, type FlowView } from "@open-workspace/automation-server/flows";
import { readConfig } from "@open-workspace/server-core/config";
import { compose } from "./server.ts";

/*
 * Flows and models (F2): describing a flow in words, the AI steps with Decide among them, Discover's templates and
 * running a manual flow the way Copilot's @ does, over MCP. Every model call goes through the models module to the
 * stand-in provider of tests/support, which answers what each case scripts; no real provider is called.
 */

const KEY = "stub-key-for-tests";
const stubPath = fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url));
let stub: { port: number; url: string; stop(): void };
before(async () => {
  const child = spawn(process.execPath, [stubPath], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = await new Promise<string[]>((resolve) => createInterface({ input: child.stdout! }).once("line", (text) => resolve([text])));
  const { port } = JSON.parse(line) as { port: number };
  stub = { port, url: `http://127.0.0.1:${port}/v1`, stop: () => child.kill() };
});
after(() => stub.stop());
beforeEach(() => fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" }));
const answer = (content: object) => fetch(`http://127.0.0.1:${stub.port}/stub/script`, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: "gpt-4.1", responses: [{ content: JSON.stringify(content) }] }),
});

const until = async (what: string, done: () => Promise<boolean>) => {
  for (let tries = 0; tries < 300; tries++) { if (await done()) return; await new Promise((resolve) => setTimeout(resolve, 50)); }
  assert.fail(`Waited too long for ${what}.`);
};

async function server(context: TestContext, connect = true) {
  const data = mkdtempSync(join(tmpdir(), "workspace-flows-ai-"));
  const config = readConfig({ WORKSPACE_DATA: data, WORKSPACE_TESTING: "1", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process" });
  const composed = await compose(config);
  context.after(async () => { await composed.close(); rmSync(data, { recursive: true, force: true }); });
  const call = async (id: string, input: object = {}) => {
    const response = await composed.app.inject({ method: "POST", url: `/workspace-api/capabilities/${id}`, payload: input });
    return { status: response.statusCode, body: response.json() };
  };
  const ok = async <T,>(id: string, input: object = {}): Promise<T> => {
    const response = await call(id, input);
    assert.equal(response.status, 200, `${id}: ${JSON.stringify(response.body)}`);
    return response.body as T;
  };
  const mcp = async <T,>(name: string, input: object): Promise<T> => {
    const response = await composed.app.inject({
      method: "POST", url: "/workspace-api/mcp", headers: { accept: "application/json, text/event-stream", host: `127.0.0.1:${config.port}` },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: input } },
    });
    const { result } = response.json() as { result: { isError?: boolean; content: { text: string }[] } };
    assert.ok(!result.isError, `${name}: ${result.content[0].text}`);
    return JSON.parse(result.content[0].text) as T;
  };
  if (connect) {
    const connection = await ok<{ id: string }>("models.connection.create", { preset: "openai-compatible", name: "Stand-in", address: stub.url, key: KEY });
    await ok("models.connection.test", { id: connection.id });
    await ok("models.default.set", { kind: "chat", model: { connection: connection.id, model: "gpt-4.1" } });
  }
  return { call, ok, mcp };
}

const head = { dsl: flowDslVersion, namespace: "default", version: "1.0.0" } as const;

test("the AI steps are offered to flows only once a model serves them, and say why not before (FLW-013)", async (context) => {
  const { ok } = await server(context, false);
  const functions = await ok<FlowFunction[]>("automation.function.list");
  const decide = functions.find((entry) => entry.id === "automation.ai.decide")!;
  assert.equal(decide.name, "automation.ai.decide:1@default");
  assert.equal(decide.availability.state, "not_configured");
  assert.deepEqual(functions.filter((entry) => entry.id.startsWith("automation.ai.")).map((entry) => entry.id.split(".")[2]), ["ask", "extract", "summarize", "classify", "write", "decide"]);
});

test("a flow described in words is drawn as a flowchart and saved off; nothing runs (FAT-02, FLW-010)", async (context) => {
  const { ok } = await server(context);
  const definition = {
    document: { ...head, name: "invoices" },
    schedule: { on: { one: { with: { type: "flowsfixture.mail.received" } } } },
    do: [
      { extract: { call: "automation.ai.extract:1@default", with: { text: "${ $workflow.input[0].data.text }", fields: { amount: { type: "number", description: "The total" }, due: { type: "string", description: "The due date" } } } } },
      { addRow: { call: "flowsfixture.table.row.add:1@default", with: { table: "invoices", row: { Amount: "${ $context.extract.values.amount }", Due: "${ $context.extract.values.due }" } } } },
      { checkIf: { do: [
        { condition: { switch: [{ over: { when: "${ $context.extract.values.amount > 1000 }", then: "over" } }, { otherwise: { then: "otherwise" } }] } },
        { over: { do: [{ tell: { call: "flowsfixture.chat.message.send:1@default", with: { space: "me", text: "${ \"Invoice over 1,000 due \\($context.extract.values.due)\" }" } } }], then: "exit", metadata: { label: "Over 1,000" } } },
        { otherwise: { do: [], metadata: { label: "Otherwise" } } },
      ] } },
    ],
  };
  await answer({ title: "Invoices from mail", definition });
  const drafted = await ok<{ flow: FlowView; findings: { severity: string; code: string; pointer?: string }[] }>("automation.flow.draft", {
    description: "When a mail with an invoice arrives, extract the amount and due date, add a row to the Invoices sheet, and tell me in Chat if it is over 1,000",
  });
  assert.deepEqual([drafted.flow.name, drafted.flow.enabled], ["Invoices from mail", false]);
  const chart = readFlow(drafted.flow.definition);
  assert.deepEqual(chart.map((node) => `${node.kind} ${node.name}`), ["call extract", "call addRow", "branch checkIf"]);
  const branch = chart[2];
  assert.ok(branch.kind === "branch");
  if (branch.kind === "branch") assert.deepEqual(branch.paths.map((path) => [path.label, path.steps.map((step) => step.name)]), [["Over 1,000", ["tell"]], ["Otherwise", []]]);
  // Every call reads as a variable after it, and the checks name what is still to fix: the table is a stand-in.
  assert.ok(drafted.flow.definition.do.every((entry) => Object.values(entry)[0].export !== undefined || !("call" in Object.values(entry)[0])));
  assert.ok(drafted.findings.some((finding) => finding.pointer?.startsWith("/do/1/addRow")));
  assert.deepEqual(await ok("automation.run.list", { format: "document" }), [], "nothing has run");
});

test("a Decide step's answer and reason show in the run, and the path taken follows it (FAT-07); a manual flow runs from Copilot's @ over MCP (FAT-09)", async (context) => {
  const { ok, mcp } = await server(context);
  const functions = await ok<FlowFunction[]>("automation.function.list");
  const fn = (id: string) => functions.find((entry) => entry.id === id)!.name;
  let flow: FlowDocument = {
    document: { ...head, name: "complaints", title: "Is it a complaint?" },
    input: { schema: { format: "json", document: { type: "object", required: ["mail"], properties: { mail: { type: "string", description: "The mail's text." } } } } },
    do: [{ decide: { call: fn("automation.ai.decide"), with: { question: "Is this mail a complaint?", context: "${ $workflow.input.mail }" }, export: exportAs("decide") } }],
  };
  const block = checkIfTask(flow, { yes: "A complaint", no: "Otherwise" }, "${ $context.decide.answer == \"yes\" }");
  flow = insertTask(flow, "/do", 1, block.name, block.task).document;
  flow = insertTask(flow, "/do/1/checkIf/do/1/checkIfYes/do", 0, "tell", { call: fn("flowsfixture.chat.message.send"), with: { space: "support", text: "${ $context.decide.reason }" }, export: exportAs("tell") }).document;
  const made = await ok<FlowView>("automation.flow.create", { definition: flow });
  const { findings } = await ok<{ findings: { severity: string; code: string }[] }>("automation.flow.verify", { id: made.id, revision: made.draftRevision });
  assert.deepEqual(findings.map((finding) => `${finding.severity} ${finding.code}`).sort(), ["warning acts_outside", "warning ai_decides"]);
  await ok("automation.flow.turnon", { id: made.id, revision: made.draftRevision });

  // Copilot lists the flows a person runs, with the values each asks for, and runs one with them.
  const manual = await mcp<FlowView[]>("automation_flow_list", { format: "document", starter: "manual" });
  assert.deepEqual(manual.map((entry) => [entry.name, Object.keys(entry.definition.input?.schema?.document?.properties as object)]), [["Is it a complaint?", ["mail"]]]);
  const runOf = (id: string) => mcp<FlowRunView>("automation_run_get", { id });
  for (const [mail, decision, path] of [["Nothing works and I want my money back.", { answer: "yes", reason: "The sender is unhappy." }, "checkIfYes"], ["Thank you for the quick help!", { answer: "no", reason: "It thanks us." }, "checkIfNo"]] as const) {
    await answer(decision);
    const started = await mcp<{ run: string }>("automation_flow_run", { id: made.id, mode: "live", input: { mail } });
    await until("the run to end", async () => (await runOf(started.run)).state === "done");
    const steps = (await runOf(started.run)).steps;
    assert.deepEqual(steps.find((step) => step.name === "decide")!.outputValue, decision);
    assert.equal(steps.find((step) => step.name === "checkIfCondition")!.path, path);
  }
  assert.deepEqual((await ok<{ text: string }[]>("flowsfixture.chat.message.list", { space: "support" })).map((message) => message.text), ["The sender is unhappy."]);
});

test("Discover's templates are listed by goal, what this workspace lacks shown unavailable, and one makes a flow that passes its checks (FLW-010)", async (context) => {
  const { ok } = await server(context);
  const templates = await ok<{ id: string; goal: string; available: boolean; definition: FlowDocument }[]>("automation.template.list");
  assert.deepEqual(templates.map((template) => `${template.goal} ${template.id} ${template.available}`), [
    "files notes-for-new-sheets true", "reports summarize-saved-docs true", "approvals review-on-request true", "email sort-mail false",
  ]);
  assert.deepEqual((await ok<{ id: string }[]>("automation.template.list", { goal: "files" })).map((template) => template.id), ["notes-for-new-sheets"]);
  const made = await ok<FlowView>("automation.flow.create", { definition: templates[0].definition });
  const { findings } = await ok<{ findings: { severity: string }[] }>("automation.flow.verify", { id: made.id, revision: made.draftRevision });
  assert.deepEqual(findings.filter((finding) => finding.severity === "error"), []);
});
