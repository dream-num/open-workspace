import assert from "node:assert/strict";
import { test } from "node:test";
import type { FlowDocument } from "@open-workspace/automation-contracts";
import { aiSteps, aiUses, type FlowPlan } from "@open-workspace/automation-contracts/ai";
import { piecesOf } from "@open-workspace/automation-contracts/expression";
import { readFlow, walk } from "@open-workspace/automation-contracts/tree";
import type { CatalogEntry } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { GenerateInput, ModelService } from "@open-workspace/server-core/models";
import { buildPlan, chineseFlowTemplates, flowTemplates, startDrafts, type PlanCatalog } from "./draft.ts";
import { workflowSchemaError } from "./schema.ts";

/*
 * A flow drafted from words beside its code (F2; FLW-010): the plan a model answers with becomes a definition only
 * from what its person may use, and is a proposal that nothing saves or runs.
 */

const ada: ExecutionContext = { workspace: "default", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: "r1" };
const entry = (id: string, more: Partial<CatalogEntry> = {}): CatalogEntry => ({
  acts: [{ act: "edit", resource: "test.fixture" }], id, version: 1, module: id.split(".")[0], kind: "command", description: `Does ${id}. And more.`, input: { type: "object", properties: { text: { type: "string", description: "What to send." } }, required: ["text"] },
  output: { type: "object", properties: { id: { type: "string" } } }, channels: ["http", "automation"], requires: { scopes: ["write"] }, effect: "write", execution: "inline", idempotent: false,
  availability: { state: "ready" }, ...more,
});
const entries = [
  entry(aiSteps.extract.id), entry("sheets.row.add", { version: 2 }), entry("chat.message.send", { effect: "external" }),
  entry("mail.message.delete", { channels: ["http"] }), entry("secret.vault.read", { module: "secret" }), entry(aiSteps.research.id, { availability: { state: "not_enabled", reason: "Research in flows is turned off for your organization." } }),
];
const events = [{ type: "mail.message.received", version: 1, description: "A mail arrived. More.", data: { type: "object", properties: { id: { type: "string" } } } }, { type: "secret.vault.opened", version: 1, description: "Opened.", data: { type: "object", properties: {} } }] as EventDefinition[];
const catalog: PlanCatalog = { functions: new Map([aiSteps.extract.id, "sheets.row.add", "chat.message.send"].map((id) => [id, entries.find((each) => each.id === id)!])), events: new Map([["mail.message.received", events[0]]]), steps: 500 };

/** "When a mail with an invoice arrives, extract the amount and due date, add a row to the Invoices sheet, and tell me in Chat if it is over 1,000." */
const invoices: FlowPlan = {
  name: "Invoices over 1,000",
  starter: { kind: "event", event: "mail.message.received" },
  steps: [
    { kind: "step", name: "extract", function: aiSteps.extract.id, input: { text: "${ $workflow.input[0].data.text }", fields: { amount: { type: "number" }, due: { type: "date" } } } },
    { kind: "step", name: "add row", function: "sheets.row.add", input: { row: { Amount: "${ $context.extract.values.amount }" } } },
    { kind: "checkIf", when: "$context.extract.values.amount > 1000", yes: { label: "Over 1,000", steps: [{ kind: "step", name: "tell", function: "chat.message.send", input: { text: "An invoice over 1,000 arrived." } }] }, otherwise: { steps: [] } },
  ],
};

test("a plan becomes an Open Workflow document: the starter, the steps by their versioned functions, a Check if with two paths (FAT-02)", () => {
  const { definition, problems } = buildPlan(invoices, catalog, "default");
  assert.deepEqual(problems, []);
  assert.ok(definition);
  assert.equal(workflowSchemaError(definition), undefined, "what is built is a document of the pinned schema");
  assert.deepEqual(definition.schedule, { on: { one: { with: { type: "mail.message.received" } } } });
  assert.deepEqual([definition.document.title, definition.document.name, definition.document.namespace], ["Invoices over 1,000", "invoices-over-1-000", "default"]);
  const [extract, add, check] = readFlow(definition);
  assert.deepEqual([extract.kind, extract.name, extract.kind === "call" && extract.function], ["call", "extract", `${aiSteps.extract.id}:1@default`]);
  assert.deepEqual([add.kind, add.name, add.kind === "call" && add.function], ["call", "addRow", "sheets.row.add:2@default"]);
  assert.equal(check.kind, "branch");
  if (check.kind !== "branch") return;
  assert.deepEqual(check.paths.map((path) => [path.label, path.when, path.steps.map((step) => step.name)]), [["Over 1,000", "${ $context.extract.values.amount > 1000 }", ["tell"]], ["Otherwise", undefined, []]]);
  // Each step hands its output on by its name, as a step added in the editor does.
  assert.deepEqual((extract.task.export as { as: string }).as, "${ $context + { extract: . } }");
});

test("a plan that names a function or an event its person may not use is not built", () => {
  const withDelete: FlowPlan = { ...invoices, steps: [...invoices.steps, { kind: "step", name: "remove", function: "mail.message.delete", input: {} }] };
  assert.deepEqual(buildPlan(withDelete, catalog, "default"), { problems: ["mail.message.delete is not a function of the list: use only the ids given."] });
  const hidden: FlowPlan = { ...invoices, steps: [{ kind: "checkIf", when: "${ true }", yes: { steps: [{ kind: "forEach", in: "${ [1] }", steps: [{ kind: "step", name: "peek", function: "secret.vault.read:1@default" }] }] }, otherwise: { steps: [] } }] };
  assert.match(buildPlan(hidden, catalog, "default").problems[0], /secret\.vault\.read:1@default is not a function of the list/);
  assert.equal(buildPlan(hidden, catalog, "default").definition, undefined);
  assert.match(buildPlan({ ...invoices, starter: { kind: "event", event: "secret.vault.opened" } }, catalog, "default").problems[0], /secret\.vault\.opened is not an event of the list/);
  assert.match(buildPlan({ ...invoices, steps: [] }, catalog, "default").problems[0], /no steps/);
  assert.match(buildPlan(invoices, { ...catalog, steps: 2 }, "default").problems[0], /has 4 steps; a flow here has 2 at most/);
});

test("a manual plan asks for its values, a schedule keeps its zone, and two steps never share a name", () => {
  const manual = buildPlan({ name: " ", starter: { kind: "manual", values: [{ name: "topic", required: true }, { name: "count", type: "number", description: "How many" }, { name: "not a name" }] }, steps: [
    { kind: "step", name: "tell", function: "chat.message.send" }, { kind: "step", name: "tell", function: "chat.message.send" }, { kind: "forEach", in: "$workflow.input.list", steps: [] },
  ] }, catalog, "acme").definition!;
  assert.equal(manual.schedule, undefined);
  assert.deepEqual(manual.input?.schema?.document, { type: "object", properties: { topic: { type: "string" }, count: { type: "number", description: "How many" } }, required: ["topic"] });
  assert.deepEqual([...walk(readFlow(manual))].map((node) => node.name), ["tell", "tell2", "forEach"]);
  assert.equal(manual.document.title, "Untitled flow");
  const timed = buildPlan({ name: "Weekly", starter: { kind: "schedule", cron: "0 9 * * 1", timeZone: "Europe/Berlin" }, steps: invoices.steps.slice(2) }, catalog, "acme").definition!;
  assert.deepEqual([timed.schedule, timed.document.metadata], [{ cron: "0 9 * * 1" }, { schedule: { timeZone: "Europe/Berlin" } }]);
});

function drafts(answers: unknown[], more: { allowed?: boolean; blocked?: string[]; entries?: CatalogEntry[]; graph?: () => unknown } = {}) {
  const asked: GenerateInput[] = [];
  const verified: FlowDocument[] = [];
  const models = {
    async generate(input: GenerateInput) { asked.push(input); return { text: "", output: answers.shift(), toolCalls: [], finish: "stop" as const, usage: {} }; },
    available: async () => ({ state: "ready" as const }),
  } as unknown as ModelService;
  const registry = {
    catalog: async (context: ExecutionContext) => { assert.equal(context.channel, "automation"); return more.entries ?? entries; },
    execute: async (id: string) => { assert.equal(id, "knowledge.graph.context"); return more.graph?.(); },
  } as unknown as CapabilityRegistry;
  const made = startDrafts({
    models, registry, proactive: async () => Boolean(more.graph), events: () => events, blocked: async () => more.blocked ?? ["secret"], allowed: async () => more.allowed ?? true, limits: async () => ({ steps: 500 }),
    verify: async (_context, definition) => { verified.push(definition); return { findings: [{ severity: "error", code: "input_missing", message: "Add row needs table.", fix: "Fill in table.", pointer: "/do/1/addRow/with/table" }] }; },
  });
  return { ...made, asked, verified };
}

test("business context promotes authorized catalog entries without adding private data to model inputs", async () => {
  const catalog = [...entries, ...Array.from({ length: 16 }, (_, index) => entry("tools.action" + index)),
    entry("knowledge.graph.context", { effect: "none" }), entry("orders.detail", { effect: "none" })];
  const { draft, asked } = drafts([invoices], {
    entries: catalog,
    graph: () => ({
      types: ["org.Deal"], entities: [{ name: "Confidential record" }], risks: [{ entity: "private-id" }],
      reads: ["orders.detail", "secret.vault.read"], events: ["secret.vault.opened"], actions: [],
    }),
  });
  await draft("Record invoices and tell me in Chat", ada);
  const prompt = JSON.stringify(asked[0].messages);
  assert.match(prompt, /orders\.detail/);
  assert.doesNotMatch(prompt, /Confidential record|private-id|secret\.vault|org\.Deal/);
  const denied = drafts([invoices], { entries: catalog, graph: () => { throw new Error("denied"); } });
  await denied.draft("Record invoices and tell me in Chat", ada);
  assert.doesNotMatch(JSON.stringify(denied.asked[0].messages), /orders\.detail/);
});

test("a draft is a proposal: built from what the person may use in flows, checked as any flow, and neither saved nor run", async () => {
  const { draft, asked, verified, capabilities } = drafts([invoices]);
  const proposal = await draft("when a mail with an invoice arrives, extract the amount and due date, add a row to the Invoices sheet, and tell me in Chat if it is over 1,000", ada);
  assert.equal(proposal.name, "Invoices over 1,000");
  assert.deepEqual(proposal.findings.map((finding) => finding.pointer), ["/do/1/addRow/with/table"]);
  assert.deepEqual(verified, [proposal.definition], "the checks of every flow saw exactly what is proposed");
  const [call] = asked;
  assert.equal(call.use, aiUses.draft);
  assert.equal(call.tools, undefined, "the model drafts and is given nothing to act with");
  assert.doesNotMatch(JSON.stringify(call.output), /\$ref/, "the generation schema is non-recursive");
  const system = String(call.messages[0].content);
  const listed = JSON.parse(/<catalog>\n(.*)\n<\/catalog>/s.exec(system)![1]) as { events: { type: string }[]; functions: { id: string; does: string; input: Record<string, string>; reachesOutside?: boolean }[] };
  // Not offered to flows, kept from them by the organization, or turned off: none of these is in the list.
  assert.deepEqual(listed.functions.map((fn) => fn.id), [aiSteps.extract.id, "sheets.row.add", "chat.message.send"]);
  assert.deepEqual(listed.events.map((event) => event.type), ["mail.message.received"]);
  assert.deepEqual(listed.functions[2], { id: "chat.message.send", does: "Does chat.message.send.", input: { text: "string, required: What to send." }, output: { id: "string" }, reachesOutside: true });
  assert.match(String(call.messages[1].content), /<description>\nwhen a mail with an invoice arrives/);
  // Offered to people and programs, never as a step; it is a query: it changes nothing.
  const definition = capabilities[0].definition;
  assert.deepEqual([definition.id, definition.kind, definition.effect, definition.channels], ["automation.flow.draft", "query", "none", ["http", "mcp", "cli"]]);
});

test("manual drafts keep relevant actions in a bounded catalog, even past thousands of unrelated actions", async () => {
  const large = [
    ...Array.from({ length: 1500 }, (_, index) => entry(`demo.attachment${index}.read`)),
    entry("automation.ai.ask"), entry("automation.decision.ask"), entry("rare.telescope.locate"),
  ];
  const { draft, asked } = drafts([{ name: "Report", starter: { kind: "event", event: "manual" }, steps: [
    { kind: "step", name: "write", function: "automation.ai.ask", input: { prompt: "Write." } },
    { kind: "step", name: "approve", function: "automation.decision.ask", input: { message: "${ $context.write.text }" } },
  ] }, invoices], { entries: [...large, ...entries] });
  const result = await draft("手动启动，用 AI 提问润色简报，然后请求我本人审批", ada);
  assert.equal(result.definition.schedule, undefined);
  const system = String(asked[0].messages[0].content);
  assert.ok(system.length < 16_000, String(system.length));
  assert.match(system, /"id":"automation.ai.ask"/);
  assert.match(system, /"id":"automation.decision.ask"/);
  await draft("Locate with rare.telescope.locate", ada);
  assert.match(String(asked[1].messages[0].content), /"id":"rare.telescope.locate"/);
});

test("an explicitly named Ask step retains its skill picker for writing tasks", async () => {
  const entries = [entry(aiSteps.ask.id), entry(aiSteps.write.id)];
  const plan = { name: "Report", starter: { kind: "manual" }, steps: [
    { kind: "step", name: "prepare", function: aiSteps.write.id, input: { instructions: "Polish.", material: "Notes" } },
  ] };
  for (const named of [true, false]) {
    const { draft } = drafts([structuredClone(plan)], { entries });
    const { definition } = await draft(named ? "用 AI 提问润色简报" : "润色简报", ada);
    const { prepare } = definition.do[0];
    assert.ok("call" in prepare);
    assert.equal(prepare.call, named ? "automation.ai.ask:1@default" : "automation.ai.write:1@default");
    assert.deepEqual(prepare.with, named ? { prompt: "Polish.", material: "Notes" } : plan.steps[0].input);
  }
});

test("approval text keeps the label and binds a localized step name to the exported text", async () => {
  const { draft, asked } = drafts([{ name: "Report", starter: { kind: "manual" }, steps: [
    { kind: "step", name: "润色简报", function: "automation.ai.ask", input: { prompt: "Summarize." } },
    { kind: "step", name: "approve", function: "automation.decision.ask", input: { message: "请审批：${ $context.润色简报.text }" } },
  ] }], { entries: [entry("automation.ai.ask"), entry("automation.decision.ask")] });
  const { definition } = await draft("手动启动，用 AI 提问润色简报，然后请求我本人审批", ada);
  assert.equal(asked.length, 1);
  const { approve } = definition.do[1];
  assert.ok("with" in approve);
  assert.deepEqual(approve.with, { message: '${ "请审批：\\($context.step.text)" }' });
});

test("a draft never treats a filtered event as a manual starter or passes a literal reference to an approver", async () => {
  const entries = [entry("automation.decision.ask")];
  const plan: FlowPlan = {
    name: "Report", starter: { kind: "manual" }, steps: [
      { kind: "step", name: "review", function: "automation.decision.ask", input: { message: "Approve?" } },
    ],
  };
  for (const invalid of [
    { ...plan, starter: { kind: "event", event: "manual", where: { id: "only" } } },
    { ...plan, steps: [{ ...plan.steps[0], input: { message: "Approve: ${ $context.prepare.text }" } }] },
    { ...plan, steps: [{ ...plan.steps[0], input: { message: "Approve?", approvers: ["me"] } }] },
  ]) {
    const { draft, asked, verified } = drafts([invalid, plan], { entries });
    await draft("Start manually, ask for approval", ada);
    assert.equal(asked.length, 2);
    assert.equal(verified.length, 1);
  }
});

test("a plan that cannot be built is handed back to the model once with the reasons, and then refused", async () => {
  const bad: FlowPlan = { ...invoices, steps: [{ kind: "step", name: "remove", function: "mail.message.delete" }] };
  const retried = drafts([bad, invoices]);
  assert.equal((await retried.draft("delete my mail", ada)).name, "Invoices over 1,000");
  assert.equal(retried.asked.length, 2);
  assert.match(String(retried.asked[1].messages[1].content), /Your last plan could not be built:\n- mail\.message\.delete is not a function of the list/);
  const refused = drafts([bad, { name: "x", starter: { kind: "manual" }, steps: [{ kind: "run", script: "rm -rf /" }] }]);
  await assert.rejects(refused.draft("delete my mail", ada), (problem: unknown) => {
    assert.ok(problem instanceof WorkspaceError);
    assert.equal(problem.code, "precondition_failed");
    assert.match(problem.message, /No flow could be drafted from this description\. The plan does not fit its schema/);
    return true;
  });
  assert.equal(refused.verified.length, 0, "what could not be built was never checked, let alone kept");
  await assert.rejects(drafts([invoices], { allowed: false }).draft("anything", ada), /does not let people make flows/);
});

test("the templates are plans built for their reader: offered where every step is there, and saying what is missing where not", async () => {
  const { discover } = drafts([], { blocked: [] });
  const discovered = await discover(ada);
  const personal = discovered.templates.filter(template => template.id.startsWith("personal-"));
  const shown = { ...discovered, templates: discovered.templates.filter(template => !personal.includes(template)) };
  assert.deepEqual(personal.map(template => [template.id, template.category, Boolean(template.definition)]), [["personal-weekly-report", "files", false], ["personal-mail-followups", "files", false]]);
  assert.deepEqual(shown.drafting, { state: "ready" });
  assert.deepEqual(shown.templates.map((template) => [template.id, template.category, Boolean(template.definition)]), [["summarize", "ai", false], ["brief", "ai", false], ["research", "ai", false], ["new-file", "files", false], ["reviewed-announcement", "organization", false], ["addressed-announcement", "organization", false], ["meeting-minutes", "ai", false], ["meeting-notes-doc", "files", false], ["meeting-action-tasks", "files", false], ["org-database-sync", "organization", false], ["org-api-sync", "organization", false], ["watch-sources-weekly", "ai", false], ["meeting-preparation", "ai", false], ["meeting-followup-calendar", "files", false], ["meeting-followup-mail", "files", false], ["meeting-report-delivery", "organization", false]]);
  assert.deepEqual(shown.templates.find((template) => template.id === "research")!.missing, ["Research in flows is turned off for your organization."]);
  assert.deepEqual(shown.templates.find((template) => template.id === "brief")!.missing, [`${aiSteps.document.id} is not installed or not offered to flows here.`]);
  // Every template is a plan of the schema a drafted one is held to, and builds where its steps exist.
  const everything: PlanCatalog = { functions: new Map(["automation.announcement.review", "automation.connection.read", ...Object.values(aiSteps).map((step) => step.id), "office.document.create", "chat.message.send", "minutes.summary.generate", "office.minutes.create", "minutes.summary.notify", "calendar.event.get", "calendar.event.create", "calendar.scheduling.personal", "calendar.scheduling.reserve", "minutes.summary.get", "minutes.summary.propose", "automation.decision.ask", "automation.datanode.read", "automation.datasync.sync", "mail.mailbox.list", "mail.draft.save", "office.doc.read", "mail.message.send"].map((id) => [id, { id, version: 1 }])), events: new Map([["chat.organizationgoal.addressed", { type: "chat.organizationgoal.addressed" }], ["calendar.event.created", { type: "calendar.event.created" }], ["files.file.created", { type: "files.file.created" }], ["transcription.transcript.ready", { type: "transcription.transcript.ready" }], ["minutes.summary.ready", { type: "minutes.summary.ready" }], ["minutes.actions.available", { type: "minutes.actions.available" }]]), steps: 500 };
  for (const template of [...flowTemplates, ...chineseFlowTemplates]) {
    const functions = new Map(everything.functions);
    for (const id of ["copilot.routine.weekly", "copilot.routine.mail"]) functions.set(id, { id, version: 1 });
    const built = buildPlan(template.plan, { ...everything, functions }, "default");
    assert.deepEqual(built.problems, [], template.id);
    assert.equal(workflowSchemaError(built.definition!), undefined, template.id);
  }
});

test("localized starter inputs keep editable variable chips in the flow editor", () => {
  for (const [templates, brief, alert] of [
    [flowTemplates, "Brief: ", "A new spreadsheet was made: "],
    [chineseFlowTemplates, "简报：", "新建了一个电子表格："],
  ] as const) {
    const input = (id: string) => {
      const step = templates.find(template => template.id === id)!.plan.steps[0];
      assert.ok(step.kind === "step" && step.input);
      return step.input;
    };
    assert.deepEqual(piecesOf(input("brief").name), [brief, { variable: "workflow", path: ["input", "topic"] }]);
    assert.deepEqual(piecesOf(input("new-file").text), [alert, { variable: "workflow", path: ["input", 0, "data", "name"] }]);
  }
});
