import assert from "node:assert/strict";
import { test } from "node:test";
import type { CapabilityDefinition, CatalogEntry } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventEnvelope } from "@open-workspace/core/event";
import type { LocalizationContext } from "@open-workspace/core/localization";
import type { ProfileInEffect } from "@open-workspace/copilot-contracts";
import type { FlowJudgmentRequest } from "@open-workspace/server-core/agents";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { memoryConfig } from "@open-workspace/server-core/config/memory";
import { sealedSecrets } from "@open-workspace/server-core/config/secrets";
import { createConfiguration } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import type { GenerateInput, ModelService } from "@open-workspace/server-core/models";
import { createTasks } from "@open-workspace/server-core/tasks";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import type { AgentProvider, AgentRun, AgentTask, AgentTool } from "./agent.ts";
import { eventEvidence, reviewDecisions } from "./business-review.ts";
import type { Contexts } from "./context.ts";
import { approvalSetting, createFlowAgents, noteRepeat, repeatedWeekly } from "./flows.ts";
import { memoryCopilot } from "./memory.ts";
import { createPolicy, policySettings } from "./policy.ts";
import type { Profiles } from "./profile.ts";
import { ANSWER_TOOL, createRuns } from "./runs.ts";
import { createWork, workSettings } from "./work.ts";
import { createAgents } from "./workspace-agent.ts";

/*
 * The Workspace Agent and flows (WA4): deciding when a flow runs (WAT-14), a flow's step (WAT-15), proposing a flow
 * for work its person repeats (WAT-16), and approvals answered by its person's rule; with a model, a registry and a
 * provider of the test's own, on the memory store. The engine's side is modules/automation/server/judgment.test.ts;
 * the same through the server's ways in, on both databases, is apps/api/src/agent-flows.test.ts.
 */

const TUESDAY_10 = Date.parse("2026-11-24T10:00:00Z");
const utc = { timeZone: "UTC", uiLocale: "en-US", formatLocale: "en-US" } as unknown as LocalizationContext;
const ada: ExecutionContext = { workspace: "acme", role: "member", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read", "write"], channel: "automation", requestId: "r1", localization: utc };
const item = { source: "default" as const };
const profile: ProfileInEffect = {
  version: "p1", items: { name: item, language: item, style: { value: "balanced", source: "default" }, instructions: item },
  organization: { protocol: 1, scope: "organization", version: "0", owner: "acme" }, person: { protocol: 1, scope: "person", version: "0", owner: "ada" },
};

type Effect = CapabilityDefinition["effect"];
const tools: Record<string, Effect> = {
  "chat.message.send": "write", "chat.message.get": "none", "office.range.read": "none", "drive.file.read": "none", "drive.folder.create": "write",
  "automation.flow.run": "write", "automation.flow.create": "write", "automation.decision.answer": "write",
};
const definitionOf = (id: string, effect: Effect): CapabilityDefinition => ({
  acts: [{ act: effect === "none" ? "read" : "edit", resource: "test.fixture" }],
  id, version: 1, module: id.split(".")[0], kind: effect === "none" ? "query" : "command", description: `${id.split(".").slice(1).join(" ")}. A stand-in of the tests.`,
  input: { type: "object", properties: {} }, output: { type: "object", properties: {} }, channels: ["http", "mcp", "cli", "automation"], requires: { scopes: effect === "none" ? ["read"] : ["write"] },
  effect, execution: "inline", idempotent: false, openWorld: false,
});

async function world(review?: object, items: { id: string; title: string; state: string; owner: { id: string } }[] = []) {
  let clock = TUESDAY_10;
  const now = () => clock;
  const repository = memoryCopilot();
  const configRepository = memoryConfig();
  const configuration = createConfiguration({ definitions: [...policySettings, ...workSettings, approvalSetting], repository: configRepository, secrets: sealedSecrets(configRepository, Buffer.alloc(32)), deployment: { values: new Map(), unknown: [] } });
  const definitions = Object.entries(tools).map(([id, effect]) => definitionOf(id, effect));
  if (review) definitions.push(definitionOf("knowledge.graph.context", "none"), definitionOf("automation.template.list", "none"));
  const executed: { id: string; input: Record<string, unknown>; agent?: string; actor: string }[] = [];
  /** What a stand-in message reads, by its id. */
  const messages = new Map<string, string>();
  const policy = createPolicy(configuration, (capability) => tools[capability]);
  /** What the agent asked its person, as the request service keeps it (AP3): its proposals. */
  const asked: { id: string; capability: string; input: Record<string, unknown>; agent?: string; message?: string; state: "waiting" | "approved" }[] = [];
  const registry = {
    agentDecision: policy.decide,
    async ask(id: string, input: Record<string, unknown>, context: ExecutionContext) {
      const found = asked.find((entry) => entry.capability === id && JSON.stringify(entry.input) === JSON.stringify(input) && entry.state === "waiting");
      if (found) return { id: found.id, state: found.state, link: `/#/requests/${found.id}` };
      const made = { id: `q${asked.length + 1}`, capability: id, input, ...(context.actor.agent ? { agent: context.actor.agent.id } : {}), state: "waiting" as const };
      asked.push(made);
      return { id: made.id, state: made.state, link: `/#/requests/${made.id}` };
    },
    definitions: () => definitions,
    catalog: async () => definitions.map((entry): CatalogEntry => ({ ...entry, availability: { state: "ready" } })),
    async execute(id: string, input: Record<string, unknown>, context: ExecutionContext) {
      executed.push({ id, input, actor: context.actor.id, ...(context.actor.agent ? { agent: context.actor.agent.id } : {}) });
      if (id === "knowledge.graph.context") return {
        entities: items.map(item => ({ id: "entity-" + item.id, resource: { workspace: "acme", type: "todos.item", id: item.id } })),
        sample: { truncated: false },
      };
      if (id === "todos.item.get") return items.find(item => item.id === input.item);
      if (id === "automation.template.list") return { templates: [review] };
      if (id === "chat.message.get") return { id: input.message, text: messages.get(input.message as string) ?? "" };
      if (id === "office.range.read") return { state: "found", headers: ["Week", "Signups"], rows: [["47", 120]] };
      return { id: `${id}:${executed.length}` };
    },
    register() {},
  } as unknown as CapabilityRegistry;
  const calls: string[] = [];
  const models = {
    async generate(input: GenerateInput) { calls.push(input.use); return { text: "Done.", toolCalls: [], finish: "stop" as const, usage: {} }; },
    async available() { return { state: "ready" as const }; },
  } as unknown as ModelService;

  // The provider: one model call, then the calls the test scripts, each through the gate, from the tools it was given.
  let script: (task: AgentTask, given: AgentTool[]) => { capability: string; input: Record<string, unknown> }[] = () => [];
  const offered: string[][] = [];
  const provider = (via: () => ModelService): AgentProvider => ({
    id: "test", supports: { streaming: true, tools: true, state: false, cancel: true, resume: false },
    start(task, given, hooks): AgentRun {
      offered.push(given.map((tool) => tool.capability));
      const done = (async () => {
        await via().generate({ use: task.use, messages: [{ role: "user", content: task.prompt }] }, task.context);
        for (const [index, call] of script(task, given).entries()) {
          const tool = given.find((entry) => entry.capability === call.capability);
          if (!tool) continue;
          const id = `c${index}`;
          const gate = await hooks.before({ id, tool, input: call.input });
          hooks.event({ type: "tool.started", call: id, tool, input: call.input });
          const result = gate.allow ? await tool.execute(id, call.input, new AbortController().signal) : { text: gate.reason, isError: true };
          hooks.event({ type: "tool.ended", call: id, tool, isError: result.isError, text: result.text });
        }
        return { answer: "Done.", state: "done" as const };
      })();
      return { steer() {}, abort() {}, done };
    },
  });
  const events = { definitions: () => [], subscribe() {}, async publish() {}, listen() { return () => {}; } } as unknown as Events;
  const tasks = createTasks({ repository: memoryTasks(), now });
  const agents = createAgents({ repository, configuration, policy, now });
  // The request service as Copilot reads it: what waits for the person, each as its agent asked it.
  const requests = {
    async list() {
      return asked.filter((entry) => entry.state === "waiting").map((entry) => ({
        id: entry.id, kind: "confirmation", state: entry.state, capability: entry.capability, app: { client: `agent:${entry.agent}`, name: "Mochi" },
        ...(typeof entry.input.id === "string" ? { resource: { type: "automation.flow", id: entry.input.id } } : {}),
      }));
    },
    async cancel() { return undefined; },
    async standing(id: string) { return { state: asked.find((entry) => entry.id === id)?.state ?? "cancelled" }; },
  } as unknown as NonNullable<Parameters<typeof createWork>[0]["requests"]>;
  const work = createWork({ repository, registry, models, configuration, agents, tasks, events, requests, now });
  const contexts = { resolve: async () => { throw new Error("not used"); }, revisionOf: async () => undefined } as unknown as Contexts;
  const profiles = { inEffect: async () => profile } as unknown as Profiles;
  const runs = createRuns({
    repository, registry, contexts, profiles, provider: provider(() => models), backgroundProvider: provider(() => work.budgeted), agents, work, now,
    settings: async () => ({ maxTurns: 10, retentionDays: 548 }),
  });
  work.attach(runs);
  work.define();
  const flows = createFlowAgents({ repository, registry, configuration, policy, agents, work, runs, events, now });
  const agent = await agents.ensure(ada);
  const choose = async (key: string, value: unknown) => {
    const stored = await configuration.stored(key, "user", { organization: "acme", user: "ada" });
    await configuration.change(key, "user", { organization: "acme", user: "ada" }, { value, expectedVersion: stored.version, actor: "ada" });
  };
  return {
    repository, configuration, work, flows, agent, executed, calls, offered, messages, choose, asked, tasks,
    set script(next: typeof script) { script = next; },
    at(value: number | string) { clock = typeof value === "number" ? value : Date.parse(value); },
    get now() { return clock; },
  };
}

const request = (change: Partial<FlowJudgmentRequest> = {}): FlowJudgmentRequest => ({
  flow: { id: "contract-flow", name: "Send the signed contract to finance", revision: 3 }, condition: "When the customer has signed and legal has approved.",
  steps: ["chat.message.send"], changes: [{ id: "e1", type: "chat.message.created", time: new Date(TUESDAY_10).toISOString(), data: "{\"conversation\":\"c1\",\"thread\":\"t1\"}" }],
  input: [{ id: "e1", type: "chat.message.created" }], until: TUESDAY_10 + 24 * 3_600_000, ...change,
});
const answer = (value: Record<string, unknown>) => [{ capability: ANSWER_TOOL, input: value }];

test("a graph review is proposed once as the person’s agent, never run or enabled", async () => {
  assert.equal(await (await world()).flows.graphReview.due(ada, TUESDAY_10), false);
  const definition = { do: [] };
  const { flows, asked, agent, executed } = await world({ id: "business-review", name: "Review", description: "Watched state", definition });
  assert.equal(await flows.graphReview.due(ada, TUESDAY_10), true);
  await flows.graphReview.run(ada, TUESDAY_10, AbortSignal.timeout(5000));
  assert.equal(await flows.graphReview.due(ada, TUESDAY_10 + 2 * 86_400_000), false);
  assert.deepEqual(executed.map(call => [call.id, call.agent]), [["automation.template.list", agent.id]]);
  assert.deepEqual(asked.map(call => [call.capability, call.input, call.state]), [["automation.flow.create", { definition }, "waiting"]]);
});

test("WAT-14: the agent decides with tools that only read, and under For me a run that speaks for its person waits as a proposal, with reasons and sources", async () => {
  const at = await world();
  at.script = () => [{ capability: "chat.message.get", input: { conversation: "c1", message: "m1" } }, ...answer({ holds: true, reasons: "The customer signed and legal approved in the thread.", sources: [{ type: "chat.conversation", id: "c1" }] })];
  const judged = await at.flows.judge(request(), ada);
  assert.deepEqual(at.offered[0].sort(), ["chat.message.get", "drive.file.read", "give_answer", "office.range.read"], "it reads, and changes nothing while it decides");
  assert.equal(judged.decision, "proposed");
  assert.deepEqual(judged.sources, [{ workspace: "acme", type: "chat.conversation", id: "c1" }]);
  assert.equal(judged.agent?.name, `${at.agent.name} · Ada's agent`);
  const [proposal] = at.asked;
  assert.deepEqual([proposal.id, proposal.capability, proposal.input.id, proposal.input.mode, proposal.agent], [judged.proposal, "automation.flow.run", "contract-flow", "live", at.agent.id]);
  const [entry] = await at.work.activities(ada, {});
  assert.deepEqual([entry.outcome, entry.capability, entry.sources?.[0].id, entry.confirmation], ["proposed", "automation.flow.run", "c1", proposal.id]);
  assert.match(entry.reason ?? "", /legal approved/);
  assert.ok(!at.executed.some((call) => call.id === "automation.flow.run"), "nothing ran before Ada's yes");

  // Asked again while the proposal waits, the answer is the proposal: no model is called.
  const before = at.calls.length;
  assert.deepEqual([(await at.flows.judge(request(), ada)).decision, at.calls.length], ["proposed", before]);
});

test("WAT-14: under For me and others the run starts on the agent's yes, a later time inside the window is kept, and a no is in the activity list", async () => {
  const at = await world();
  await at.choose("copilot.agentAutonomy", "forMeAndOthers");
  at.script = () => answer({ holds: true, reasons: "Both hold.", sources: [{ type: "drive.file", id: "contract" }] });
  const run = await at.flows.judge(request(), ada);
  assert.deepEqual([run.decision, run.reasons], ["run", "Both hold."]);
  at.at(TUESDAY_10 + 1000);
  at.script = () => answer({ holds: true, start: new Date(TUESDAY_10 + 3 * 3_600_000).toISOString(), reasons: "Grace is in meetings until 13:00." });
  const later = await at.flows.judge(request(), ada);
  assert.deepEqual([later.decision, later.at], ["at", TUESDAY_10 + 3 * 3_600_000]);
  at.script = () => answer({ holds: true, start: new Date(TUESDAY_10 + 48 * 3_600_000).toISOString(), reasons: "Friday is better." });
  at.at(TUESDAY_10 + 2000);
  assert.equal((await at.flows.judge(request(), ada)).at, TUESDAY_10 + 24 * 3_600_000, "never after the window");
  at.at(TUESDAY_10 + 3000);
  at.script = () => answer({ holds: false, reasons: "Legal has not approved yet." });
  assert.deepEqual((await at.flows.judge(request(), ada)).decision, "no");
  const outcomes = (await at.work.activities(ada, {})).map((entry) => [entry.outcome, entry.reason?.slice(0, 8)]);
  assert.deepEqual(outcomes, [["decided", "Not yet:"], ["decided", "At 2026-"], ["decided", "At 2026-"], ["done", "Both hol"]]);
});

test("WAT-14: a step the agent's rules forbid refuses the run with no model call, and a person whose agent cannot work is told why", async () => {
  const at = await world();
  await at.choose("copilot.agentAppChat", "read");
  const refused = await at.flows.judge(request(), ada);
  assert.equal(refused.decision, "refused");
  assert.match(refused.reasons, /copilot\.agentAppChat/);
  assert.deepEqual(at.calls, [], "rules first: no model");
  await at.choose("copilot.agentProactive", false);
  await assert.rejects(at.flows.judge(request(), ada), (error: unknown) => error instanceof WorkspaceError && error.code === "not_enabled");
  at.script = () => [];
  await at.choose("copilot.agentProactive", true);
  await at.choose("copilot.agentAppChat", "change");
  await assert.rejects(at.flows.judge(request(), ada), /without saying whether the condition holds/, "an agent that gives no answer decides nothing");
});

test("WAT-15: a flow's step gives the next step a title and three points, and the agent could use only the tools the step named", async () => {
  const at = await world();
  const output = { type: "object", required: ["title", "points"], properties: { title: { type: "string" }, points: { type: "array", items: { type: "string" }, minItems: 3, maxItems: 3 } } };
  at.script = (task) => {
    assert.match(task.prompt, /Draft the weekly summary/);
    assert.match(task.prompt, /<data>[\s\S]*thread-1[\s\S]*<\/data>/, "what the flow gives is data");
    return [
      { capability: "office.range.read", input: { id: "sheet" } },
      { capability: "drive.folder.create", input: { name: "Not named by the step" } },
      ...answer({ title: "Week 47", points: ["120 signups", "Two threads closed", "Launch on Monday"] }),
    ];
  };
  const result = await at.flows.step({ task: "Draft the weekly summary from this sheet and these threads, as a title and three points.", tools: ["office.range.read", "chat.message.get"], output, data: { sheet: "sheet", threads: ["thread-1"] } }, ada);
  assert.deepEqual(result.answer, { title: "Week 47", points: ["120 signups", "Two threads closed", "Launch on Monday"] });
  assert.deepEqual(at.offered[0].sort(), ["chat.message.get", "give_answer", "office.range.read"], "the tools the step named and the answer, nothing else");
  assert.deepEqual(result.called, ["office.range.read"]);
  assert.ok(!at.executed.some((call) => call.id === "drive.folder.create"), "what the step did not name was never called");
  assert.ok(at.executed.filter((call) => call.id === "office.range.read").every((call) => call.agent === at.agent.id), "it read as Ada's agent");

  await assert.rejects(at.flows.step({ task: "x", tools: ["mail.message.send"], output }, ada), (error: unknown) => error instanceof WorkspaceError && error.code === "invalid_input");
  await assert.rejects(at.flows.step({ task: "x", tools: [], output: { type: "string" } }, ada), /JSON Schema of an object/);
  at.script = () => [];
  await assert.rejects(at.flows.step({ task: "x", tools: [], output }, ada), (error: unknown) => error instanceof WorkspaceError && error.code === "precondition_failed");
  await assert.rejects(at.flows.step({ task: "x", tools: [], output }, { ...ada, actor: { id: "sa", name: "Invoices", kind: "service" } }), /organization's flow has none/);
});

test("WAT-16: work repeated on the same weekday three weeks running is noted, and only that", () => {
  const fridays = ["2026-11-06T16:00:00Z", "2026-11-13T16:02:00Z", "2026-11-20T15:58:00Z"].map(Date.parse);
  let repeats = noteRepeat([], { key: "k", type: "chat.message.created", at: fridays[0], timeZone: "Europe/Berlin" }).repeats;
  repeats = noteRepeat(repeats, { key: "k", type: "chat.message.created", at: fridays[0] + 3_600_000, timeZone: "Europe/Berlin" }).repeats;
  repeats = noteRepeat(repeats, { key: "k", type: "chat.message.created", at: fridays[1], timeZone: "Europe/Berlin" }).repeats;
  assert.equal(repeatedWeekly(repeats[0].seen), false, "twice on a day is once; two Fridays are not three");
  const { work } = noteRepeat(repeats, { key: "k", type: "chat.message.created", at: fridays[2], timeZone: "Europe/Berlin" });
  assert.deepEqual(work.seen.map((seen) => [seen.date, seen.weekDay]), [["2026-11-06", 5], ["2026-11-13", 5], ["2026-11-20", 5]]);
  assert.equal(repeatedWeekly(work.seen), true);
  assert.equal(repeatedWeekly([work.seen[0], work.seen[2], { ...work.seen[2], at: 0, date: "2026-11-27" }]), false, "a week left out is not running");
  const old = noteRepeat([{ key: "gone", type: "x", seen: [{ at: fridays[0] - 40 * 86_400_000, date: "2026-09-27", weekDay: 7, minute: 0 }], timeZone: "UTC" }], { key: "k", type: "x", at: fridays[0], timeZone: "UTC" });
  assert.deepEqual(old.repeats.map((entry) => entry.key), ["k"], "what was not seen for five weeks is let go");
});

test("WAT-16: Ada posts the same numbers to a space three Fridays running; Mochi proposes a flow that does it, and nothing runs until she turns it on", async () => {
  const at = await world();
  at.messages.set("m1", "Signups this week: 120").set("m2", "Signups this week: 120").set("m3", "Signups this week:  120");
  const post = (id: string, time: string): EventEnvelope => ({
    specversion: "1.0", id: `e-${id}`, source: "/workspaces/acme/modules/chat", type: "chat.message.created", subject: "space-1", time, datacontenttype: "application/json",
    data: { conversation: "space-1", message: id, sender: "ada", thread: id }, typeversion: 1, workspace: "acme", module: "chat", resourcetype: "chat.conversation",
    actorid: "ada", actorkind: "person", requestid: `q-${id}`, correlationid: `q-${id}`,
  });
  await at.flows.repeated(post("m1", "2026-11-06T16:00:00Z"));
  await at.flows.repeated(post("m2", "2026-11-13T16:02:00Z"));
  assert.equal(at.asked.length, 0, "two Fridays are not yet a habit");
  await at.flows.repeated(post("m3", "2026-11-20T16:01:00Z"));
  const [proposal] = at.asked;
  assert.equal(proposal.capability, "automation.flow.create");
  const definition = proposal.input.definition as { schedule: { cron: string }; do: Record<string, { call: string; with: Record<string, unknown> }>[]; document: { metadata: { schedule: { timeZone: string } } } };
  assert.equal(definition.schedule.cron, "1 16 * * 5", "every Friday at the time she posted");
  assert.equal(definition.document.metadata.schedule.timeZone, "UTC");
  assert.deepEqual(definition.do[0].postMessage, { call: "chat.message.send:1@default", with: { conversation: "space-1", text: "Signups this week:  120" } }, "what she posted last; spaces do not make it other work");
  assert.match((await at.work.activities(ada, {})).find((entry) => entry.confirmation === proposal.id)?.reason ?? "", /nothing runs until you check it and turn it on/);
  assert.ok(!at.executed.some((call) => call.id.startsWith("automation.")), "nothing was made or run");
  assert.ok(at.executed.filter((call) => call.id === "chat.message.get").every((call) => call.agent === at.agent.id), "her posts were read as her agent");
  // A fourth Friday proposes nothing again; her own agent's posts are not hers.
  await at.flows.repeated(post("m1", "2026-11-27T16:00:00Z"));
  assert.equal(at.asked.length, 1);
  // Approved, its task saves the flow as she read it: automation.flow.create makes it off.
  proposal.state = "approved";
  await at.tasks.tick();
  await at.tasks.idle();
  assert.deepEqual(at.executed.filter((call) => call.id.startsWith("automation.")).map((call) => [call.id, call.agent]), [["automation.flow.create", at.agent.id]]);
});

test("WSA-029: an approval addressed to Ada is approved by her agent where her rule names the flow, marked as the agent's", async () => {
  const at = await world();
  const asked = (flow: string, approvers = ["ada"]): EventEnvelope => ({
    specversion: "1.0", id: `e-${flow}`, source: "/workspaces/acme/modules/automation", type: "automation.decision.requested", subject: "d1", time: new Date(TUESDAY_10).toISOString(),
    datacontenttype: "application/json", data: { id: `d-${flow}`, run: "r1", flow, approvers, until: TUESDAY_10 + 86_400_000 }, typeversion: 1, workspace: "acme", module: "automation",
    actorid: "grace", actorkind: "person", requestid: "q", correlationid: "c",
  });
  await at.flows.approvals(asked("expenses"));
  assert.equal(at.executed.length, 0, "no rule, no answer: Ada answers herself");
  const set = at.flows.capabilities.find((capability) => capability.definition.id === "copilot.approvals.set")!;
  const get = at.flows.capabilities.find((capability) => capability.definition.id === "copilot.approvals.get")!;
  const rule = await get.run({}, ada) as { flows: string[]; version: number };
  assert.deepEqual(await set.run({ flows: ["expenses"], expectedVersion: rule.version }, ada), { flows: ["expenses"], version: rule.version + 1 });
  await assert.rejects(Promise.resolve().then(() => set.run({ flows: ["*"], expectedVersion: rule.version + 1 }, { ...ada, actor: { ...ada.actor, agent: { id: at.agent.id, name: "Mochi" } } })), /does not/);
  await at.flows.approvals(asked("payroll"));
  assert.equal(at.executed.length, 0, "a flow her rule does not name waits for her");
  await at.flows.approvals(asked("expenses"));
  assert.deepEqual(at.executed.map((call) => [call.id, call.input.id, call.input.approved, call.agent]), [["automation.decision.answer", "d-expenses", true, at.agent.id]]);
  assert.match(at.executed[0].input.note as string, /Approved by .* · ada's agent, by ada's rule/);
  const [entry] = await at.work.activities(ada, {});
  assert.deepEqual([entry.capability, entry.outcome], ["automation.decision.answer", "done"]);
  const personal = asked("expenses");
  await at.flows.approvals({ ...personal, data: { ...(personal.data as object), requirePerson: true } });
  assert.equal(at.executed.length, 1, "a standing rule leaves a personal review for Ada");
  // Under Suggest, the agent proposes the answer instead of giving it.
  await at.choose("copilot.agentAutonomy", "suggest");
  await at.flows.approvals(asked("expenses"));
  const [proposal] = at.asked;
  assert.deepEqual([proposal.capability, proposal.input.approved], ["automation.decision.answer", true]);
  assert.equal(at.executed.length, 1);
});

test("a quoted blocker can only propose a manual inspection of one current task belonging to the person", async () => {
  const quote = "The handoff is blocked";
  const current = { id: "a", title: quote + " until the owner responds", state: "open", owner: ada.actor };
  const change = { workspace: "acme", person: "ada", id: "signal", at: TUESDAY_10, source: { kind: "event" as const }, text: quote };
  async function inspect(items: Parameters<typeof world>[1], excerpt = quote, text = quote) {
    const { flows, asked } = await world({}, items);
    const signal = AbortSignal.timeout(5000);
    await flows.graphReview.run(ada, TUESDAY_10, signal);
    await flows.graphReview.review!(ada, [{ ...change, text }], excerpt, signal);
    return asked;
  }
  const proposals = await inspect([current]);
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].capability, "automation.flow.create");
  const definition = proposals[0].input.definition as Record<string, unknown>;
  assert.deepEqual(definition.do, [{ review: { call: "knowledge.graph.context:1@default", with: { entity: "entity-a" } } }]);
  assert.equal(definition.schedule, undefined);
  assert.ok(!JSON.stringify(proposals).includes(quote));
  const title = { ...current, title: quote };
  for (const end of [".", "\u3002"]) {
    assert.equal((await inspect([title], quote + end, quote + end)).length, 1);
    assert.deepEqual(await inspect([title], quote + end), [], "the quote must occur verbatim in the original event");
    assert.deepEqual(await inspect([current], quote + end, quote + end), [], "a title with additional words differs");
  }
  assert.deepEqual(await inspect([current], "until the owner responds"), []);
  assert.deepEqual(await inspect([{ ...current, state: "done" }]), []);
  assert.deepEqual(await inspect([{ ...current, owner: { id: "other" } }]), []);
  assert.deepEqual(await inspect([current, { ...current, id: "b" }]), []);
});

test("review evidence retains qualifications and only a complete classification selects a change", () => {
  assert.equal(eventEvidence("Warehouse: power restored, no support needed."), "power restored, no support needed.");
  assert.equal(eventEvidence('{"title":"Status","description":"The queue has cleared."}'), "The queue has cleared.");
  assert.equal(eventEvidence('{"description":"Incomplete'), "");
  assert.equal(reviewDecisions({ decisions: ["review"] }, 2), undefined);
  assert.equal(reviewDecisions({ decisions: ["review", "publish"] }, 2), undefined);
  assert.equal(reviewDecisions({ act: true, blocker: "Invented" }, 1), undefined);
});
