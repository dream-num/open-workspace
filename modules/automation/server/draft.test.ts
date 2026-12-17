import assert from "node:assert/strict";
import { test } from "node:test";
import type { FlowDocument } from "@open-workspace/automation-contracts";
import { aiSteps, aiUses, type FlowPlan } from "@open-workspace/automation-contracts/ai";
import { calendarOffsetOf } from "@open-workspace/automation-contracts/calendar";
import { calendarOccurrenceDue } from "@open-workspace/core/calendar-occurrence";
import { piecesOf, resolve } from "@open-workspace/automation-contracts/expression";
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

function drafts(answers: unknown[], more: { allowed?: boolean; blocked?: string[]; entries?: CatalogEntry[]; events?: EventDefinition[]; calendars?: object[]; graph?: () => unknown; proactive?: boolean; lookup?(id: string): unknown } = {}) {
  const asked: GenerateInput[] = [];
  const verified: FlowDocument[] = [];
  const models = {
    async generate(input: GenerateInput) { asked.push(input); return { text: "", output: answers.shift(), toolCalls: [], finish: "stop" as const, usage: {} }; },
    available: async () => ({ state: "ready" as const }),
  } as unknown as ModelService;
  const registry = {
    catalog: async (context: ExecutionContext) => { assert.equal(context.channel, "automation"); return more.entries ?? entries; },
    execute: async (id: string, _input: object, context: ExecutionContext) => {
      assert.equal(context.actor.id, ada.actor.id);
      if (id === "knowledge.graph.context" && more.graph) return more.graph();
      if (more.lookup) return more.lookup(id);
      assert.equal(id, "calendar.calendar.list");
      return more.calendars ?? [];
    },
  } as unknown as CapabilityRegistry;
  const made = startDrafts({
    proactive: async () => Boolean(more.graph) || more.proactive === true,
    models, registry, events: () => more.events ?? events, blocked: async () => more.blocked ?? ["secret"], allowed: async () => more.allowed ?? true, limits: async () => ({ steps: 500 }),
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
  await draft("When mail arrives, extract invoices, add a row to sheets and tell me in Chat", ada);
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
  ] }, { name: "Locate", starter: { kind: "manual" }, steps: [
    { kind: "step", name: "locate", function: "rare.telescope.locate" },
  ] }], { entries: [...large, ...entries] });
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
  assert.deepEqual(approve.with, { requirePerson: true, message: '${ "请审批：\\($context.step.text)" }' });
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

test("a manual review keeps the incoming event and never fills a deferred chat destination on a branch", async () => {
  const plan = structuredClone(invoices);
  const branch = plan.steps[2];
  assert.ok(branch.kind === "checkIf");
  const tell = branch.yes.steps[0];
  assert.ok(tell.kind === "step");
  tell.input = { conversation: "${ $workflow.input[0].data.id }", text: "Invoice: ${ $workflow.input[0].data.id }" };
  const { draft, asked } = drafts([{ ...plan, starter: { kind: "manual" } }, plan]);
  const { definition } = await draft("When an email arrives, request manual approval and notify a space chosen later", ada);
  assert.equal(asked.length, 2);
  assert.equal(definition.schedule?.on?.one?.with?.type, "mail.message.received");
  const call = [...walk(readFlow(definition))].find(step => step.name === "tell");
  assert.ok(call?.kind === "call" && "with" in call.task);
  assert.deepEqual(call.task.with, { text: '${ "Invoice: \\($workflow.input[0].data.id)" }' });
});

test("numeric manual values become text when used directly as an approval message", async () => {
  const { draft } = drafts([{ name: "Cost", starter: { kind: "manual", values: [{ name: "amount", type: "number" }] }, steps: [
    { kind: "step", name: "review", function: "automation.decision.ask", input: { message: "${ $workflow.input.amount }" } },
  ] }], { entries: [entry("automation.decision.ask")] });
  const { definition } = await draft("手动输入金额并让我审批", ada);
  const review = definition.do[0].review;
  assert.ok("with" in review);
  assert.deepEqual(review.with, { message: "${ $workflow.input.amount | tostring }" });
});

test("a required manual input stays in Ask material without becoming an instruction", async () => {
  const { draft } = drafts([{ name: "Questions", starter: { kind: "manual", values: [{ name: "topic", type: "string" }] }, steps: [
    { kind: "step", name: "prepare", function: aiSteps.ask.id, input: { prompt: "Ask about ${ $workflow.input.topic }.", material: "${ $workflow.input.topic }" } },
  ] }], { entries: [entry(aiSteps.ask.id)] });
  const { definition } = await draft("Start manually, ask about a required text input topic", ada);
  assert.deepEqual(definition.input?.schema?.document?.required, ["topic"]);
  const prepare = definition.do[0].prepare;
  assert.ok("with" in prepare);
  assert.deepEqual(prepare.with, { prompt: "Ask about the supplied material.", material: "${ $workflow.input.topic }" });
});

test("a scheduled calendar lookup uses live bounds and keeps explicit time zones and date ranges", async () => {
  const ask = async (description: string, timeZone: string) => {
    const { draft } = drafts([{ name: "Agenda", starter: { kind: "schedule", cron: "0 9 * * *", timeZone }, steps: [
      { kind: "step", name: "events", function: "calendar.event.list", input: { from: "a", to: "b" } },
    ] }], { entries: [entry("calendar.event.list")] });
    const { definition } = await draft(description, ada);
    const list = definition.do[0].events;
    assert.ok("with" in list);
    return [definition.document.metadata?.schedule, list.with];
  };
  assert.deepEqual(await ask("每天上午九点列出今天的日程", "UTC"), [undefined,
    { from: "${ $workflow.input.schedule.today.start }", to: "${ $workflow.input.schedule.today.end }" }]);
  assert.deepEqual(await ask("Daily at nine UTC list tomorrow's events", "UTC"), [{ timeZone: "UTC" },
    { from: "${ $workflow.input.schedule.tomorrow.start }", to: "${ $workflow.input.schedule.tomorrow.end }" }]);
  assert.deepEqual(await ask("Daily at nine list events from yesterday to tomorrow", "UTC"), [undefined, { from: "a", to: "b" }]);
});

test("meeting drafts resolve the caller's readable primary calendar and preserve the signed deadline", async () => {
  const shared = { id: "other", name: "primary", primary: true, owner: { id: "other" }, access: "read" };
  const own = { ...shared, id: "own", owner: ada.actor };
  const propose = async (description: string, calendars: object[]) => {
    const { draft } = drafts([{ name: "Meeting", starter: { kind: "event", event: calendarOccurrenceDue.type, calendarOffset: { calendar: "primary" } },
      steps: [{ kind: "step", name: "details", function: "calendar.event.get" }] }],
    { events: [calendarOccurrenceDue], entries: [entry("calendar.event.get")], calendars });
    return (await draft(description, ada)).definition;
  };
  const before = await propose("在主日历每场会议开始前15分钟，读取日程", [shared, own]);
  assert.deepEqual(calendarOffsetOf(before), { calendar: "own", anchor: "start", minutes: -15 });
  assert.equal(before.schedule?.on?.one?.with.subject, undefined);
  const after = await propose("2 hours after every meeting ends on my primary calendar, read the event", [own]);
  assert.deepEqual(calendarOffsetOf(after), { calendar: "own", anchor: "end", minutes: 120 });
  const unavailable = await propose("在主日历每场会议开始前15分钟，读取日程", [shared, { ...own, access: "freeBusy" }]);
  assert.equal(calendarOffsetOf(unavailable), undefined);
});

test("a nested approval reads the incoming message's own subject unless the thread was requested", async () => {
  const propose = async (subject: string, message = "${ $context.thread.subject }") => {
    const { draft } = drafts([{ name: "Approve", starter: { kind: "event", event: "mail.message.arrived" }, steps: [
      { kind: "forEach", in: "${ $workflow.input[0].data.messages }", steps: [
        { kind: "step", name: "thread", function: "mail.thread.get", input: { message: "${ $item }" } },
        { kind: "checkIf", when: "${ true }", yes: { steps: [
          { kind: "step", name: "review", function: "automation.decision.ask", input: { message } },
        ] }, otherwise: { steps: [] } },
      ] },
    ] }], { events: [{ ...events[0], type: "mail.message.arrived" }], entries: [entry("mail.thread.get"), entry("automation.decision.ask")] });
    const { definition } = await draft("When mail arrives, approve its " + subject, ada);
    const review = [...walk(readFlow(definition))].find(step => step.name === "review");
    assert.ok(review?.kind === "call" && "with" in review.task);
    const thread = { subject: "Old", messages: [{ id: "a", subject: "Old" }, { id: "b", subject: "New" }] };
    return resolve(review.task.with, { input: null, variables: { item: "b", context: { thread } } });
  };
  assert.deepEqual(await propose("subject"), { message: "New" });
  assert.deepEqual(await propose("thread subject"), { message: "Old" });
  assert.deepEqual(await propose("subject", '${ "Approve: " + $context.thread.subject }'), { message: "Approve: New" });
  assert.deepEqual(await propose("subject", '${ "Approve: \\($context.thread.subject)" }'), { message: "Approve: New" });
  assert.deepEqual(await propose("subject", '${ "Use $context.thread.subject" }'), { message: "Use $context.thread.subject" });
});

test("one unambiguous daily or weekly wall time wins over invented minutes and seconds", async () => {
  const cronFor = async (description: string) => {
    const { draft } = drafts([{ name: "Agenda", starter: { kind: "schedule", cron: "0 30 14 * * 5" },
      steps: [{ kind: "step", name: "list", function: "calendar.calendar.list" }] }], { entries: [entry("calendar.calendar.list")] });
    return (await draft(description, ada)).definition.schedule?.cron;
  };
  assert.equal(await cronFor("每周五下午2点，列出日历"), "0 14 * * 5");
  assert.equal(await cronFor("每周日上午8点05分，列出日历"), "5 8 * * 0");
  assert.equal(await cronFor("每个工作日早上9点，列出日历"), "0 9 * * 1-5");
  assert.equal(await cronFor("每天上午8点和下午2点，列出日历"), "0 30 14 * * 5", "never turn multiple times into a single deadline");
});

test("a repeated approval evaluates the item title, and a quoted condition tests the current input", async () => {
  const { draft } = drafts([{ name: "Review", starter: { kind: "manual", values: [{ name: "topic" }] }, steps: [
    { kind: "checkIf", when: "${ $workflow.input.topic | contains('report') }", yes: { steps: [
      { kind: "forEach", in: "${ [] }", steps: [{ kind: "step", name: "review", function: "automation.decision.ask",
        input: { message: "Approve ${ $item.title }?" } }] },
    ] }, otherwise: { steps: [] } },
  ] }], { entries: [entry("automation.decision.ask")] });
  const { definition } = await draft("Manually review each title for reports", ada);
  const [branch, loop, review] = walk(readFlow(definition));
  assert.ok(branch.kind === "branch" && loop.kind === "loop" && review.kind === "call" && "with" in review.task);
  const scope = { input: null, variables: { workflow: { input: { topic: "Daily report" } }, item: { title: "A" } } };
  assert.equal(resolve(branch.paths[0].when, scope), true);
  assert.deepEqual(resolve(review.task.with, scope), { message: "Approve A?" });
});

test("plural incoming emails cannot silently become a notification trigger", async () => {
  const plan = { name: "New mail", steps: [{ kind: "step", name: "read", function: "mail.thread.get" }] };
  const { draft, asked } = drafts(["notifications.notification.read", "mail.message.arrived"].map(event => ({
    ...plan, starter: { kind: "event", event },
  })), { entries: [entry("mail.thread.get")], events: ["notifications.notification.read", "mail.message.arrived"].map(type => ({ ...events[0], type })) });
  const { definition } = await draft("When new emails arrive, read them", ada);
  assert.equal(asked.length, 2);
  assert.equal(definition.schedule?.on?.one?.with.type, "mail.message.arrived");
});

test("a standalone extraction preserves quoted text without inventing a parameter", async () => {
  const plan = { name: "Dates", starter: { kind: "manual", values: [{ name: "text", type: "string" }] }, steps: [
    { kind: "step", name: "extract", function: aiSteps.extract.id, input: { text: "${ $workflow.input.text }", fields: { due: { type: "string" } } } },
  ] };
  const { draft } = drafts([structuredClone(plan), structuredClone(plan)]);
  const fixed = await draft("手动启动，从“周三交付”中提取时间", ada);
  assert.equal(fixed.definition.input, undefined);
  const extract = fixed.definition.do[0].extract;
  assert.ok("with" in extract);
  assert.deepEqual(extract.with, { text: "周三交付", fields: { due: { type: "string" } } });
  const variable = await draft("Start manually and extract a date from the input text", ada);
  assert.ok(variable.definition.input);
});

test("separate resource verbs survive competing actions and reject a substituted write inside a branch", async () => {
  const entries = [
    ...Array.from({ length: 100 }, (_, index) => entry(`warehouse.bin${index}.create`)),
    entry("warehouse.parcel.create"), entry("warehouse.label.create"), entry("fleet.truck.get", { effect: "none" }),
  ];
  const plan = (id: string) => ({
    name: "Dispatch", starter: { kind: "manual" }, steps: [
      { kind: "step", name: "truck", function: "fleet.truck.get" },
      { kind: "checkIf", when: "true", yes: { steps: [{ kind: "step", name: "parcel", function: id }] }, otherwise: { steps: [] } },
    ],
  });
  const { draft, asked, verified } = drafts([plan("warehouse.label.create"), plan("warehouse.parcel.create")], { entries });
  await draft("Manually get a fleet truck, then create a warehouse parcel", ada);
  assert.equal(verified.length, 1);
  assert.match(String(asked[0].messages[0].content), /"id":"fleet.truck.get"/);
  assert.match(String(asked[0].messages[0].content), /"id":"warehouse.parcel.create"/);
  assert.match(String(asked[1].messages[1].content), /Use warehouse.parcel.create/);
});

test("read-only plans reject nested effects and ignore commands quoted as data", async () => {
  const plan = { name: "Lookup", starter: { kind: "manual" }, steps: [
    { kind: "forEach", in: "[]", steps: [{ kind: "step", name: "post", function: "journal.note.create" }] },
  ] };
  const entries = [entry("journal.note.create"), entry("journal.note.list", { effect: "none" })];
  const { draft, asked, verified } = drafts([plan, plan], { entries });
  await assert.rejects(draft('Read-only lookup of "create a journal note"', ada), /side effects/);
  assert.doesNotMatch(String(asked[0].messages[0].content), /journal.note.create/);
  assert.equal(verified.length, 0);
});

test("event paths bind to the declared envelope and array roots do not grow a wrapper", async () => {
  const entries = [entry("lab.batch.scan", { effect: "none", output: { type: "array", items: {
    type: "object", properties: { code: { type: "string" } }, additionalProperties: false,
  } } }), entry("lab.result.get", { effect: "none" })];
  const labEvents = [{ ...events[0], type: "lab.batch.ready" }];
  const plan = (list: string) => ({ name: "Lab", starter: { kind: "event", event: "lab.batch.ready" }, steps: [
    { kind: "step", name: "scan", function: "lab.batch.scan", input: { text: "${ $workflow.input.id }" } },
    { kind: "forEach", in: list, steps: [{ kind: "step", name: "read", function: "lab.result.get", input: { text: "${ $item.code }" } }] },
  ] });
  const { draft, asked } = drafts([plan("$context.scan.rows"), plan("$context.scan")], { entries, events: labEvents });
  const { definition } = await draft("Whenever a lab batch is ready, scan it and get each result", ada);
  assert.match(String(asked[1].messages[1].content), /Loop over the array itself/);
  const scan = definition.do[0].scan;
  assert.ok("with" in scan);
  assert.deepEqual(scan.with, { text: "${ $workflow.input[0].data.id }" });
});

test("several mandatory inputs compose into a single evaluated value without executable fragments", async () => {
  const plan = (text: string) => ({
    name: "Lookup", starter: { kind: "manual", values: [{ name: "first" }, { name: "last" }] },
    steps: [{ kind: "step", name: "lookup", function: "directory.member.get", input: { text } }],
  });
  const { draft, asked } = drafts([plan("Member ${ $workflow.input.first | tostring }"), plan("${ $workflow.input.last }, ${ $workflow.input.first }")],
    { entries: [entry("directory.member.get", { effect: "none" })] });
  const { definition } = await draft("Manually look up a directory member by first and last name, both required", ada);
  assert.equal(asked.length, 2);
  assert.deepEqual(definition.input?.schema?.document?.required, ["first", "last"]);
  const lookup = definition.do[0].lookup;
  assert.ok("with" in lookup);
  assert.deepEqual(resolve(lookup.with, { input: null, variables: { workflow: { input: { first: "Ada", last: "A" } } } }), { text: "A, Ada" });
});

test("an excluded operation cannot reappear inside an otherwise valid plan", async () => {
  const entries = [entry("archive.record.get", { effect: "none" }), entry("archive.record.delete", { effect: "destructive" })];
  const plan = { name: "Review", starter: { kind: "manual" }, steps: [
    { kind: "step", name: "read", function: "archive.record.get" },
    { kind: "step", name: "remove", function: "archive.record.delete" },
  ] };
  const { draft, verified } = drafts([plan, plan], { entries });
  await assert.rejects(draft("Get an archive record. Never delete it.", ada), /explicitly excludes/);
  assert.equal(verified.length, 0);
});

test("an observed creation is never a required action, even with the trigger after the action", async () => {
  const entries = [entry("lab.sample.create"), entry("depot.package.create")];
  const triggers = [{ ...events[0], type: "lab.sample.created" }];
  const response = { name: "Ship", starter: { kind: "event", event: "lab.sample.created" },
    steps: [{ kind: "step", name: "ship", function: "depot.package.create" }] };
  for (const goal of ["Create a depot package, whenever staff create a lab sample", "Once staff create a lab sample, create a depot package"]) {
    const { draft, asked } = drafts([structuredClone(response)], { entries, events: triggers });
    await draft(goal, ada);
    assert.match(String(asked[0].messages[0].content), /Required creation actions: depot.package.create\./);
  }
});

test("resource names resolve once as the caller, duplicate names never pick a destination", async () => {
  const entries = [entry("contacts.contact.list", { effect: "none", input: { type: "object", properties: { labelId: { type: "string" } } } }), entry("contacts.label.list", { effect: "none" })];
  const plan = { name: "Read", starter: { kind: "manual" }, steps: ["east", "west"].map(name =>
    ({ kind: "step", name, function: "contacts.contact.list", input: { labelId: "Staff" } })) };
  for (const count of [1, 2]) {
    let reads = 0;
    const { draft, asked } = drafts([structuredClone(plan), structuredClone(plan)], { entries, lookup(id) {
      assert.equal(id, "contacts.label.list");
      reads++;
      return { labels: Array.from({ length: count }, (_, index) => ({ name: "Staff", id: `private-${index}` })) };
    } });
    const result = draft("Manually list contacts labelled Staff", ada);
    if (count === 1) {
      const first = (await result).definition.do[0].east;
      assert.ok("with" in first);
      assert.equal(first.with?.labelId, "private-0");
    } else await assert.rejects(result, /accessible resource/);
    assert.equal(reads, 1);
    assert.doesNotMatch(JSON.stringify(asked), /private-0/);
  }
});

test("the planner separates a variable from AI instructions and repairs only unambiguous schema inputs", async () => {
  const plan = { name: "Edit", starter: { kind: "manual", values: [{ name: "notes" }] }, steps: [
    { kind: "step", name: "edit", function: aiSteps.write.id, input: { instructions: "Polish ${ $workflow.input.notes }", text: "${ $workflow.input.notes }" } },
  ] };
  const { draft, asked } = drafts([plan], { entries: [entry(aiSteps.write.id, { input: aiSteps.write.input })] });
  const first = (await draft("Manually edit my notes", ada)).definition.do[0].edit;
  assert.ok("with" in first);
  assert.deepEqual(first.with, { instructions: "Polish the supplied material", material: "${ $workflow.input.notes }" });
  assert.equal(asked.length, 1);
});

test("a published type can rank a ready read locally, with no graph text or records in the prompt", async () => {
  const entries = [...Array.from({ length: 40 }, (_, i) => entry(`sample.index${i}.list`)),
    entry("knowledge.ontology.describe", { effect: "none" }),
    entry("lab.sample.get", { effect: "none", acts: [{ act: "read", resource: "lab.sample" }] })];
  for (const enabled of [true, false]) {
    let reads = 0;
    const { draft, asked } = drafts([{ name: "Read", starter: { kind: "manual" }, steps: [{ kind: "step", name: "read", function: "lab.sample.get" }] }], { entries, proactive: enabled, lookup(id) {
      assert.equal(id, "knowledge.ontology.describe");
      reads++;
      return { types: [{ id: "org.specimen", resources: ["lab.sample"], description: "never-include-this" }], relations: [] };
    } });
    await draft("list org.specimen", ada);
    assert.equal(reads, Number(enabled));
    assert.equal(JSON.stringify(asked).includes("lab.sample.get"), enabled);
    assert.doesNotMatch(JSON.stringify(asked), /never-include-this/);
  }
});

test("a proactive review checks the same entity and reason again before adding a reminder", async () => {
  const risk = { entity: "subject", reason: "watchState" };
  const { discover, asked } = drafts([], {
    entries: [entry("knowledge.graph.context", { effect: "none" }), entry("todos.item.create")],
    graph: () => ({ risks: [risk] }),
  });
  const result = await discover({ ...ada, actor: { ...ada.actor, agent: { id: "agent", name: "Ada's agent", onItsOwn: true } } });
  const review = result.templates.find(template => template.id === "business-review");
  assert.ok(review?.definition);
  const [read, branch] = walk(readFlow(review.definition));
  assert.ok(read.kind === "call" && "with" in read.task && branch.kind === "branch");
  assert.deepEqual(read.task.with, { entity: risk.entity });
  const needed = (risks: object[]) => resolve(branch.paths[0].when, { input: null, variables: { context: { review: { risks } } } });
  assert.equal(needed([{ ...risk, type: "Order" }]), true);
  assert.equal(needed([{ ...risk, entity: "neighbor" }]), false);
  assert.equal(needed([{ ...risk, reason: "overdue" }]), false);
  assert.equal(needed([]), false);
  assert.deepEqual(asked, []);
});

const observed = "automation.externalRef.observed";
const shipment = {
  id: "org.Dispatch", aliases: ["shipment"], states: ["Held", "Released"], lifecycle: [observed],
  outside: { connectionId: "approved-source", recordType: "dispatch" },
};
const note = { kind: "step", name: "note", function: "notes.note.create", input: { text: "Inspect" } };

function shipmentDraft(steps: object[], terms = [shipment], truncated = false) {
  const plan = { name: "Gate", starter: steps.length === 1 ? { kind: "event", event: observed } : { kind: "manual" }, steps };
  return drafts([plan, plan], {
    entries: [entry("knowledge.graph.context", { effect: "none" }), entry("knowledge.ontology.describe", { effect: "none" }), entry("notes.note.create")],
    events: [{ ...events[0], type: observed }],
    graph: () => ({ types: terms.map(term => term.id), entities: [{ id: "opaque", name: "Bay", type: shipment.id }], sample: { truncated }, events: [observed], reads: [], actions: [] }),
    lookup: () => ({ types: terms }),
  });
}

test("drafts bind one accessible mapping and declared state without exposing identifiers to the model", async () => {
  const request = 'When an outside shipment is updated, if status is "Held", create a note';
  const { draft, verified, asked } = shipmentDraft([note]);
  await draft(request, ada);
  assert.deepEqual(verified[0].schedule?.on?.one?.with.data, { ...shipment.outside, lastSeenStatus: "Held" });
  assert.deepEqual(verified[0].document.metadata?.businessScope, { kind: "observation", type: shipment.id, state: "Held" });
  assert.doesNotMatch(JSON.stringify(asked), /approved-source|opaque/);
  assert.equal(workflowSchemaError(verified[0]), undefined);
  await assert.rejects(shipmentDraft([note], []).draft(request, ada));
  await assert.rejects(shipmentDraft([note], [shipment, { ...shipment, id: "org.Second" }]).draft(request, ada));
  await assert.rejects(shipmentDraft([note]).draft(request.replace("Held", "Unknown"), ada));
  const combined = shipmentDraft([note]);
  await assert.rejects(combined.draft("When an outside shipment is updated, only if there are risks create a note", ada),
    { code: "precondition_failed" });
  assert.deepEqual(combined.verified, []);
});

test("a risk condition binds a unique visible target and gates writes on that same entity", async () => {
  const request = 'Manually inspect related records for shipment "Bay", only if there are risks create a note';
  const steps = [{ kind: "step", name: "review", function: "knowledge.graph.context", input: { query: "Bay" } }, note];
  const { draft, verified, asked } = shipmentDraft(steps);
  await draft(request, ada);
  const [read, write] = readFlow(verified[0]);
  assert.ok(read.kind === "call" && "with" in read.task && write.kind === "call" && write.task.if);
  assert.deepEqual(read.task.with, { entity: "opaque" });
  assert.doesNotMatch(JSON.stringify(asked), /approved-source|opaque/);
  assert.equal(workflowSchemaError(verified[0]), undefined);
  for (const entity of ["other", "opaque"]) {
    assert.equal(resolve(write.task.if, { input: null, variables: { context: { review: { risks: [{ entity, reason: "due" }] } } } }), entity === "opaque");
  }
  await assert.rejects(shipmentDraft(steps, [shipment], true).draft(request, ada));
});

test("the request constrains starter generation independently of quoted instructions and action deadlines", async () => {
  const steps = [{ kind: "step", name: "list", function: "catalog.asset.list" }];
  const entries = [entry("catalog.asset.list", { effect: "none" })];
  for (const [description, cron] of [
    ["每个月十二日中午十二点一刻列出物品", "15 12 12 * *"],
    ["每周二至周四晚上七点零三分，列出物品", "3 19 * * 2-4"],
    ["Every Saturday at 4:35 pm list assets", "35 16 * * 6"],
    ["Monthly on the 23rd at 06:10, list assets", "10 6 23 * *"],
  ]) {
    const { draft, asked } = drafts([{ name: "Inventory", starter: { kind: "schedule", cron: "1 2 * * *" }, steps }], { entries });
    assert.equal((await draft(description, ada)).definition.schedule?.cron, cron);
    assert.ok(JSON.stringify(asked[0].output).includes(cron));
  }
  const { draft, asked } = drafts([{ name: "List", starter: { kind: "manual" }, steps }], { entries });
  await draft('每次我点击运行时，列出名字是“每周四创建文件”的物品', ada);
  assert.equal(asked.length, 1);
  await assert.rejects(draft("Daily at 31:71 list assets", ada), (error: unknown) =>
    error instanceof WorkspaceError && (error.toBody().detail as { draftNeeds: string }).draftNeeds === "schedule");
  assert.equal(asked.length, 1);
});

test("typed references compile to ordinary executable conditions, list inputs and nested text", async () => {
  const entries = [entry("lab.queue.scan", { effect: "none", output: { type: "array", items: { type: "object", properties: { score: { type: "number" }, code: { type: "string" } } } } }), entry("lab.flag.add")];
  const { draft } = drafts([{ name: "Assess", starter: { kind: "manual", values: [{ name: "min", type: "number" }] }, steps: [
    { kind: "step", name: "scan", function: "lab.queue.scan" },
    { kind: "forEach", in: { $path: "step.scan" }, steps: [
      { kind: "checkIf", when: { left: { $path: "item.score" }, op: "gte", right: { $path: "input.min" } },
        yes: { steps: [{ kind: "step", name: "flag", function: "lab.flag.add", input: { payload: [{ text: { $text: ["ID ", { $path: "item.code" }] } }] } }] },
        otherwise: { steps: [] } },
    ] },
  ] }], { entries });
  const { definition } = await draft("Manually scan the lab queue and flag scores at or above the threshold", ada);
  const [, loop, branch, flag] = walk(readFlow(definition));
  assert.ok(loop.kind === "loop" && branch.kind === "branch" && flag.kind === "call" && "with" in flag.task);
  const item = { code: "X", score: 4 };
  const scope = { input: null, variables: { item, context: { scan: [item] }, workflow: { input: { min: 4 } } } };
  assert.deepEqual(resolve(loop.task.for.in, scope), [item]);
  assert.equal(resolve(branch.paths[0].when, scope), true);
  scope.variables.workflow.input.min = 5;
  assert.equal(resolve(branch.paths[0].when, scope), false);
  assert.deepEqual(resolve(flag.task.with, scope), { payload: [{ text: "ID X" }] });
  assert.equal(workflowSchemaError(definition), undefined);
});

test("typed paths repair unknown event fields and resolve a prior step by its visible name", async () => {
  const event = { ...events[0], type: "lab.packet.created" };
  const plan = (field: string) => ({ name: "Relay", starter: { kind: "event", event: event.type }, steps: [
    { kind: "step", name: "first", function: "lab.get", input: { text: { $path: field } } },
    { kind: "step", name: "next", function: "lab.forward", input: { text: { $path: "first.id" } } },
  ] });
  const { draft, asked, verified } = drafts([plan("event.missing"), plan("event.id")], {
    entries: [entry("lab.get", { effect: "none" }), entry("lab.forward")], events: [event],
  });
  const { definition } = await draft("When a packet is created look it up and forward its identifier", ada);
  assert.equal(asked.length, 2);
  assert.equal(verified.length, 1);
  const [first, next] = readFlow(definition);
  assert.ok(first.kind === "call" && "with" in first.task && next.kind === "call" && "with" in next.task);
  const scope = { input: null, variables: { workflow: { input: [{ data: { id: "request" } }] }, context: { first: { id: "result" } } } };
  assert.deepEqual(resolve(first.task.with, scope), { text: "request" });
  assert.deepEqual(resolve(next.task.with, scope), { text: "result" });
});

test("typed references reject unavailable paths and cannot interpolate code", async () => {
  for (const ref of ["step.hidden.id", "item.id", "input.unknown", "input.text | length", "event.subject", "input.__proto__"]) {
    const plan = { name: "Read", starter: { kind: "manual", values: [{ name: "text" }] }, steps: [
      { kind: "checkIf", when: "true", yes: { steps: [{ kind: "step", name: "hidden", function: "lab.get" }] }, otherwise: { steps: [] } },
      { kind: "step", name: "forward", function: "lab.get", input: { text: { $path: ref } } },
    ] };
    const { draft, verified } = drafts([plan, plan], { entries: [entry("lab.get", { effect: "none" })] });
    await assert.rejects(draft("Manually review a sample", ada), (e: unknown) =>
      e instanceof WorkspaceError && (e.toBody().detail as { draftNeeds: string }).draftNeeds === "binding");
    assert.deepEqual(verified, []);
  }
});

test("a name with no visible graph target stays a query and cannot authorize a mutation", async () => {
  const read = { kind: "step", name: "lookup", function: "knowledge.graph.context", input: { entity: "Arch", type: "guessed" } };
  const options = {
    entries: [entry(read.function, { effect: "none" }), entry(note.function)],
    graph: () => ({ entities: [], types: [], reads: [], events: [], actions: [] }),
  };
  const plan = { name: "Related", starter: { kind: "manual" }, steps: [read] };
  const { definition } = await drafts([plan], options).draft('Manually list records related to "Arch"', ada);
  const [root] = readFlow(definition);
  assert.ok(root.kind === "call" && "with" in root.task);
  assert.deepEqual(root.task.with, { query: "Arch" });
  const unsafe = drafts([{ ...plan, steps: [read, note] }], options);
  await assert.rejects(unsafe.draft('Manually list records related to "Arch" and create a note', ada), (e: unknown) =>
    e instanceof WorkspaceError && (e.toBody().detail as { draftNeeds: string }).draftNeeds === "target");
  assert.deepEqual(unsafe.verified, []);
});

test("an explicit risk condition cannot disappear when graph ranking is disabled or unavailable", async () => {
  const entries = [entry("knowledge.graph.context", { effect: "none" }), entry(note.function)];
  for (const graph of [undefined, () => { throw new Error("denied"); }]) {
    for (const goal of [
      "Manually inspect my risks. Only if there are risks create a note",
      "Manually inspect my work. If there are risks, create a note.",
      "手动检查我的工作，有风险才创建笔记",
      "手动检查我的工作，如果有风险，才创建笔记",
      "手动检查我的工作，如果有风险，创建笔记",
    ]) {
      const { draft, verified, asked } = drafts([], { entries, graph });
      await assert.rejects(draft(goal, ada), (error: unknown) =>
        error instanceof WorkspaceError && (error.toBody().detail as { draftNeeds: string }).draftNeeds === "target");
      assert.deepEqual(asked, []);
      assert.deepEqual(verified, []);
    }
  }
});

test("a personal risk review uses caller scope and checks the sample before a write", async () => {
  for (const goal of [
    "Manually inspect my risks. Only if there are risks create a note",
    "Manually inspect my risks. If there are risks, create a note.",
    "手动检查我的工作，如果有风险，才创建笔记",
    "手动检查我的工作，有风险时, 则创建笔记",
    "手动检查我的工作，有风险时，创建笔记",
  ]) {
    const read = { kind: "step", name: "review", function: "knowledge.graph.context", input: { query: "risks" } };
    const { draft } = drafts([{ name: "Review", starter: { kind: "manual" }, steps: [read, note] }], {
      entries: [entry(read.function, { effect: "none" }), entry(note.function)],
      graph: () => ({ entities: [], types: [], reads: [], events: [], actions: [] }),
    });
    const { definition } = await draft(goal, ada);
    const [root, write] = readFlow(definition);
    assert.ok(root.kind === "call" && "with" in root.task && write.kind === "call" && write.task.if);
    assert.deepEqual(root.task.with, {});
    for (const risks of [0, 1]) {
      assert.equal(resolve(write.task.if, { input: null, variables: { context: { review: { sample: { risks } } } } }), risks > 0);
    }
  }
});

test("result-only requests exclude all writers, including hidden file creation inside a branch", async () => {
  const entries = [entry(aiSteps.write.id, { effect: "none" }), entry(aiSteps.document.id)];
  const write = { kind: "step", name: "outline", function: aiSteps.write.id, input: { instructions: "Prepare a summary" } };
  const good = { name: "Review", starter: { kind: "manual" }, steps: [write] };
  const bad = { ...good, steps: [write, { kind: "checkIf", when: "true", yes: { steps: [
    { kind: "step", name: "persist", function: aiSteps.document.id },
  ] }, otherwise: { steps: [] } }] };
  for (const description of ['Manually summarize "save the update", only show the result', "手动写一段说明，仅在执行结果里显示"]) {
    const { asked, draft, verified } = drafts([structuredClone(bad), structuredClone(good)], { entries });
    const result = await draft(description, ada);
    assert.equal(asked.length, 2);
    assert.doesNotMatch(String(asked[0].messages[0].content), /"id":"automation.ai.document"/);
    assert.equal(result.definition.do.length, 1);
    assert.equal(verified.length, 1);
  }
  const { draft, verified } = drafts([bad, bad], { entries });
  await assert.rejects(draft("Manually summarize, only return the answer", ada), (error: unknown) =>
    error instanceof WorkspaceError && (error.toBody().detail as { draftNeeds: string }).draftNeeds === "effects");
  assert.deepEqual(verified, []);
});

test("generator text tags bind visible fields at depth and preserve explicitly supplied literal templates", async () => {
  const event = { ...events[0], type: "lab.packet.created" };
  const { draft, asked } = drafts([{ name: "Report", starter: { kind: "event", event: event.type }, steps: [
    { kind: "step", name: "read", function: "lab.get", input: { text: "{{event.id}}" } },
    { kind: "step", name: "record", function: "lab.record", input: {
      rows: [{ note: "Request {{ event.id }} / {{read.id}}", template: "{{literal}}" }],
    } },
  ] }], { entries: [entry("lab.get", { effect: "none" }), entry("lab.record")], events: [event] });
  const { definition } = await draft('When a lab packet is created look it up and record the label "{{literal}}"', ada);
  assert.equal(asked.length, 1);
  const [read, record] = readFlow(definition);
  assert.ok(read.kind === "call" && "with" in read.task && record.kind === "call" && "with" in record.task);
  const scope = { input: null, variables: { workflow: { input: [{ data: { id: "A" } }] }, context: { read: { id: "B" } } } };
  assert.deepEqual(resolve(read.task.with, scope), { text: "A" });
  assert.deepEqual(resolve(record.task.with, scope), { rows: [{ note: "Request A / B", template: "{{literal}}" }] });
});

test("unavailable fields, scalar traversal and invented link hosts cannot hide in nested structures", async () => {
  const entries = [entry("lab.packet.get", { effect: "none" }), entry("lab.post")];
  const plan = (text: string) => ({ name: "Check", starter: { kind: "manual" }, steps: [
    { kind: "step", name: "source", function: "lab.packet.get" },
    { kind: "step", name: "post", function: "lab.post", input: { rows: [{ text }] } },
  ] });
  for (const text of ["{{later.id}}", "{{source.id | length}}", "${ $context.later.id }",
    "${ $context.source.id.value }", "https://invented.example/doc/{{source.id}}"]) {
    const { draft, verified } = drafts([plan(text), plan(text)], { entries });
    await assert.rejects(draft("Manually get a lab packet and post its identifier", ada), (error: unknown) =>
      error instanceof WorkspaceError && (error.toBody().detail as { draftNeeds: string }).draftNeeds === "binding");
    assert.deepEqual(verified, []);
  }
});

test("a historical fact lookup keeps valid time separate from knowledge time and skips live graph ranking", async () => {
  const entries = [entry("knowledge.facts.list", { effect: "none" }), entry("knowledge.graph.context", { effect: "none" })];
  for (const [request, time] of [
    ["Manually list knowledge facts valid on 2024-02-29 as known on 2024-05-02", { asOf: "2024-02-29", knownAt: "2024-05-02" }],
    ["手动查询 2025-08-31 生效的知识库事实", { asOf: "2025-08-31" }],
    ["查询知识库中截至 2025-09-01 系统已知的事实", { knownAt: "2025-09-01" }],
  ] as const) {
    let explored = false;
    const { draft, asked } = drafts([{ name: "Policy", starter: { kind: "manual" }, steps: [
      { kind: "step", name: "audit", function: "knowledge.facts.list", input: { asOf: "2020-01-01", knownAt: "2021-01-01" } },
    ] }], { entries, graph: () => { explored = true; } });
    const { definition } = await draft(request, ada);
    const [read] = readFlow(definition);
    assert.ok(read.kind === "call" && "with" in read.task);
    assert.deepEqual(read.task.with, time);
    assert.equal(explored, false);
    assert.doesNotMatch(String(asked[0].messages[0].content), /"id":"knowledge.graph.context"/);
    assert.equal(workflowSchemaError(definition), undefined);
  }
});

test("historical evidence must reach the summary along a visible path including a loop item", async () => {
  const entries = [
    entry("knowledge.facts.list", { effect: "none", output: { type: "object", properties: { facts: { type: "array", items: { type: "object" } } } } }),
    entry(aiSteps.write.id, { effect: "none" }),
  ];
  const plan = (material: unknown) => ({ name: "Review", starter: { kind: "manual" }, steps: [
    { kind: "step", name: "read", function: "knowledge.facts.list" },
    { kind: "forEach", in: { $path: "read.facts" }, steps: [
      { kind: "step", name: "process", function: aiSteps.write.id, input: { instructions: "Summarize", material } },
      { kind: "step", name: "translate", function: aiSteps.write.id, input: { instructions: "Translate", material: { $path: "process.id" } } },
    ] },
  ] });
  const { draft, asked, verified } = drafts([plan("invented evidence"), plan({ $path: "item" })], { entries });
  const { definition } = await draft("List facts as of 2024-10-01 and translate a summary of each one", ada);
  assert.equal(asked.length, 2);
  assert.equal(verified.length, 1);
  const [, , process] = walk(readFlow(definition));
  assert.ok(process.kind === "call" && "with" in process.task);
  assert.equal(process.task.with?.material, "${ $item | tostring }");
});

test("history never falls back to current observations or authorizes a mutation", async () => {
  for (const description of [
    "List knowledge facts valid on 2023-02-29", "List facts known on 2024-04-05 and known on 2024-04-07",
    "Show external knowledge facts as of 2024-02-15", "List facts known at 2025-04-30T20:30:00Z",
    "手动查询知识库在 2024-01-15 有效的事实，再发送邮件",
  ]) {
    const { draft, asked } = drafts([]);
    await assert.rejects(draft(description, ada), (error: unknown) =>
      error instanceof WorkspaceError && (error.toBody().detail as { draftNeeds: string }).draftNeeds === "history");
    assert.deepEqual(asked, []);
  }
  const { draft, asked } = drafts([], { entries: [entry("knowledge.graph.context", { effect: "none" })] });
  await assert.rejects(draft("Show facts as of 2024-03-10", ada), (error: unknown) =>
    error instanceof WorkspaceError && (error.toBody().detail as { draftNeeds: string }).draftNeeds === "action");
  assert.deepEqual(asked, []);
});

test("a historical search phrase is not a type, exact predicate or database key", async () => {
  const entries = [entry("knowledge.facts.list", { effect: "none" })];
  const plan = (input: object) => ({ name: "Audit", starter: { kind: "manual" }, steps: [
    { kind: "step", name: "find", function: "knowledge.facts.list", input },
  ] });
  for (const [request, input, selector] of [
    ['List facts about "Depot renewal" as of 2026-05-10', { predicate: "Depot renewal", subjectType: "contract", subjectId: "depot" }, { query: "Depot renewal" }],
    ['List facts for factKey "Policy:steel" as of 2026-05-10', { factKey: "Policy:steel" }, { factKey: "Policy:steel" }],
  ] as const) {
    const { draft } = drafts([plan(input)], { entries });
    const [read] = readFlow((await draft(request, ada)).definition);
    assert.ok(read.kind === "call" && "with" in read.task);
    assert.deepEqual(read.task.with, { ...selector, asOf: "2026-05-10" });
  }
});

test("next steps use only visible catalog context and accept distinct ready candidates", async () => {
  const choice = { id: "chat.message.send", reason: "Notify the space." };
  const { suggest, asked, verified } = drafts([
    { suggestions: [choice, choice, { id: "automation.approvals.step", reason: "Reserved" }] },
    { suggestions: [{ id: "secret.vault.read", reason: "Blocked" }, { id: "automation.ai.research", reason: "Disabled" }] },
    { suggestions: [{ id: "checkIf", reason: " " }] }, { invalid: true },
  ], { entries: [...entries, entry("automation.approvals.step"), entry("demo.erase", { effect: "destructive" }),
    entry("demo.access.remove", { acts: [{ act: "manage_access", resource: "demo.item" }] })] });
  const input = { goal: "Notify a chat space", starter: "secret.vault.opened", previous: ["sheets.row.add", "secret.vault.read", "unknown"] };
  assert.deepEqual(await suggest(input, ada), { suggestions: [choice] });
  assert.equal(asked[0].use, aiUses.draft);
  assert.equal(asked[0].tools, undefined);
  const prompt = String(asked[0].messages[1].content);
  assert.doesNotMatch(prompt, /secret\.vault|approvals\.step|demo\.erase|demo\.access|ai\.research|unknown/);
  assert.deepEqual(JSON.parse(prompt).previous, [{ id: "sheets.row.add", outputs: ["id"] }]);
  for (let index = 0; index < 3; index++) assert.deepEqual(await suggest(input, ada), { suggestions: [] });
  assert.deepEqual(verified, []);
  const disabled = drafts([], { allowed: false });
  await assert.rejects(disabled.suggest(input, ada), { code: "forbidden" });
  assert.deepEqual(disabled.asked, []);
});

test("a forbidden resource effect applies to aliases in drafts and suggestions without blocking another creation", async () => {
  const entries = [
    entry("tasks.todo.create", { acts: [{ act: "create", resource: "todos.todo" }] }),
    entry("office.document.create", { acts: [{ act: "create", resource: "drive.file" }] }),
    entry(aiSteps.document.id, { acts: [{ act: "create", resource: "drive.file" }] }),
    entry("reports.compile", { acts: [{ act: "create", resource: "drive.file", unless: "id" }] }),
    entry("minutes.publish", { acts: [{ act: "create", resource: "drive.file" }, { act: "spend", resource: "models.use" }] }),
  ];
  const task = { kind: "step", name: "record", function: "tasks.todo.create" };
  const good = { name: "Follow up", starter: { kind: "manual" }, steps: [task] };
  const bad = { ...good, steps: [task, { kind: "step", name: "report", function: "reports.compile" }] };
  for (const goal of ["Manually create a todo, do not create any files", "手动创建一个待办，不要保存文件",
    "Manually create a todo. Do not create a document.", "手动创建一个待办，不要创建文档。", "手动创建待办但不要创建文档"]) {
    const { draft, suggest, verified, asked } = drafts([structuredClone(bad), structuredClone(good), {
      suggestions: [{ id: "minutes.publish", reason: "Report" }, { id: "tasks.todo.create", reason: "Follow up" }],
    }], { entries });
    const result = await draft(goal, ada);
    assert.equal(result.definition.do.length, 1);
    assert.deepEqual(verified, [result.definition]);
    const excluded = /reports\.compile|minutes\.publish|office\.document\.create|automation\.ai\.document/;
    assert.doesNotMatch(String(asked[0].messages[0].content), excluded);
    const answer = await suggest({ goal, starter: "manual" }, ada);
    assert.deepEqual(answer.suggestions.map(item => item.id), ["tasks.todo.create"]);
    assert.doesNotMatch(String(asked[2].messages[1].content), excluded);
  }
});
