import assert from "node:assert/strict";
import { test } from "node:test";
import { flowDslVersion, flowEvents, type FlowDocument } from "@open-workspace/automation-contracts";
import { agentStarterOf, judgmentEvents, watchedFilters } from "@open-workspace/automation-contracts/judgment";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { EventDefinition } from "@open-workspace/core/event";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { FlowAgents, FlowJudgment, FlowJudgmentRequest } from "@open-workspace/server-core/agents";
import { createRegistry } from "@open-workspace/server-core/capabilities";
import { createEvents } from "@open-workspace/server-core/events";
import { memoryOutbox } from "@open-workspace/server-core/events/repository";
import { createTasks } from "@open-workspace/server-core/tasks";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import { BURST_MS, startJudgments, stepsOf, untilOf } from "./judgment.ts";
import { memoryAutomation } from "./memory.ts";
import { startRunner } from "./runner.ts";
import { agentStarterFindings } from "./verify.ts";

/*
 * The agent starter (WA4; WSA-027; WAT-14 as far as the engine holds it): the owner's agent is asked only when
 * something the flow watches changed, once for a burst, with what changed; its answer starts the run as the owner,
 * plans it for the time it chose, or leaves it; nobody to decide is said, and a model out of reach leaves the changes
 * waiting. The agent here is a stand-in for Copilot's `FLOW_AGENTS`; modules/copilot/server/flows.test.ts is the agent.
 */

const ada = { id: "ada", name: "Ada" };
const person = (): ExecutionContext => ({ workspace: "default", role: "member", actor: { ...ada, kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: "test" });
const changed: EventDefinition[] = [
  { type: "files.file.saved", version: 1, resource: "drive.file", description: "A file's content was saved.", data: { type: "object", properties: { id: { type: "string" } } } },
  { type: "chat.message.created", version: 1, resource: "chat.conversation", description: "A message was posted.", data: { type: "object", properties: { conversation: { type: "string" }, thread: { type: "string" } } } },
];

const contract: FlowDocument = {
  document: {
    dsl: flowDslVersion, namespace: "default", name: "send-to-finance", version: "1.0.0", title: "Send the signed contract to finance",
    metadata: { agentStarter: { condition: "When the customer has signed and legal has approved.", window: { hours: 24 } } },
  },
  schedule: { on: { any: [{ with: { type: "files.file.saved", subject: "contract" } }, { with: { type: "chat.message.created", data: { thread: "t-contract" } } }] } },
  do: [{ tell: { set: { told: true } } }],
};

function world() {
  let clock = Date.parse("2026-11-24T09:00:00.000Z");
  const now = () => clock;
  const repository = memoryAutomation();
  const tasks = createTasks({ repository: memoryTasks(), now });
  tasks.defineQueue({ name: "automation", concurrency: 4, timeoutMs: 60_000, maxWaiting: 1000, maxWaitingPerOrganization: 1000, organizationShare: 4 });
  const events = createEvents({ outbox: memoryOutbox(), tasks, now });
  events.declare("automation", [...Object.values(flowEvents), ...Object.values(judgmentEvents)]);
  events.declare("files", [changed[0]]);
  events.declare("chat", [changed[1]]);
  const registry = createRegistry();
  const limits = { runsPerDay: 6000, steps: 50, loop: 20, aiSteps: 0, pauseAfterFailedRuns: 0, pauseAfterFailingDays: 0 };
  const runner = startRunner({ repository, tasks, events, registry, now, blocked: async () => [], limits: async () => limits });
  /** The stand-in agent: what it was asked, and what it answers next. */
  const asked: FlowJudgmentRequest[] = [];
  const answers: (FlowJudgment | WorkspaceError)[] = [];
  let installed = true;
  const agent: FlowAgents = {
    async judge(request) {
      asked.push(request);
      const next = answers.shift() ?? { decision: "no", reasons: "Legal has not approved yet.", sources: [] };
      if (next instanceof WorkspaceError) throw next;
      return next;
    },
  };
  const judgments = startJudgments({ repository, tasks, events, runner, now, agents: () => installed ? agent : undefined, blocked: async () => [], runsPerDay: async () => 6000 });
  const work = async () => { for (let pass = 0; pass < 12; pass++) { await events.dispatch(); await tasks.tick(); await tasks.idle(); } };

  async function turnOn(definition = contract) {
    await repository.putDocumentFlow({ id: "contract-flow", workspace: "default", name: "Send the signed contract to finance", owner: ada, createdAt: now(), enabled: true, activeRevision: 1, enabledBy: ada });
    await repository.putRevision({ flow: "contract-flow", workspace: "default", revision: 1, definition, savedAt: now(), verified: true });
    await repository.atomically((store) => judgments.arm(store, definition, "default", "contract-flow", 1));
  }
  /** Someone changes something: an event, then the burst ends and the work is done. */
  const change = async (type: string, data: Record<string, unknown>, subject?: string, settle = true) => {
    clock += 1000;
    await events.publish({ ...person(), actor: { id: "grace", name: "Grace", kind: "person" }, requestId: `r${clock}` }, type, data, subject ? { subject } : {});
    await work();
    if (settle) { clock += BURST_MS; await work(); }
  };
  const runs = async () => (await repository.documentRuns("default", { flow: "contract-flow", limit: 50 })).reverse();
  const watch = async () => (await repository.agentWatch("default", "contract-flow"))!;
  return {
    repository, events, judgments, turnOn, change, runs, watch, work, asked, answers, tick: (ms: number) => { clock += ms; },
    uninstall: () => { installed = false; }, now,
  };
}

test("the parts of an agent starter: its condition and window, the events it watches, the steps a run takes, the window's end", () => {
  assert.deepEqual(agentStarterOf(contract), { condition: "When the customer has signed and legal has approved.", window: { hours: 24 } });
  assert.deepEqual(watchedFilters(contract).map((filter) => filter.type), ["files.file.saved", "chat.message.created"]);
  assert.deepEqual(stepsOf({ ...contract, do: [{ a: { call: "chat.message.send:1@default", with: {} } }, { b: { do: [{ c: { call: "drive.file.share:2@default", with: {} } }] } }] }), ["chat.message.send", "drive.file.share"]);
  const first = Date.parse("2026-11-24T09:00:00.000Z");
  assert.equal(untilOf({ condition: "x", window: { hours: 2 } }, first), first + 2 * 3_600_000);
  assert.equal(untilOf({ condition: "x", window: { hours: 48, until: "2026-11-24T17:00:00+00:00" } }, first), Date.parse("2026-11-24T17:00:00Z"), "the earlier of the two ends");
  assert.equal(untilOf({ condition: "x" }, first), undefined);
});

test("the checks before turning on: a condition, a window of hours or a time, and watched events of this workspace", async () => {
  const codes = (definition: FlowDocument) => agentStarterFindings(definition, changed, new Set()).map((finding) => finding.code);
  assert.deepEqual(codes(contract), []);
  const metadata = (starter: unknown): FlowDocument => ({ ...contract, document: { ...contract.document, metadata: { agentStarter: starter } } });
  assert.deepEqual(codes(metadata({ condition: " " })), ["agent_condition"]);
  assert.deepEqual(codes(metadata({ condition: "x", window: { hours: 0 } })), ["agent_window"]);
  assert.deepEqual(codes(metadata({ condition: "x", window: { until: "Friday" } })), ["agent_window"]);
  assert.deepEqual(codes({ ...contract, schedule: undefined }), ["agent_watch"]);
  assert.deepEqual(codes({ ...contract, schedule: { on: { any: [{ with: { type: "mail.message.received" } }] } } }), ["starter_unknown"]);
  assert.deepEqual(codes({ ...contract, schedule: { cron: "0 9 * * 1" } }), ["agent_schedule"]);
  assert.deepEqual(agentStarterFindings(contract, changed, new Set(["chat"])).map((finding) => finding.code), ["starter_blocked"]);
  const at = world();
  assert.deepEqual(await at.judgments.verify(person(), contract), []);
  assert.deepEqual((await at.judgments.verify({ ...person(), actor: { id: "sa", name: "Invoices", kind: "service" } }, contract)).map((finding) => finding.code), ["agent_service"]);
  at.uninstall();
  assert.deepEqual((await at.judgments.verify(person(), contract)).map((finding) => finding.code), ["agent_unavailable"]);
});

test("WAT-14: the agent is asked only when what the flow watches changes, once for a burst, and its yes starts the run as the owner", async () => {
  const at = world();
  await at.turnOn();
  await at.change("files.file.saved", { id: "budget" }, "budget");
  await at.change("chat.message.created", { conversation: "c1", thread: "t-other" });
  assert.equal(at.asked.length, 0, "nothing it watches changed: no question, no cost");

  // The customer signs: the contract is saved and a message is posted to its thread within one burst.
  await at.change("files.file.saved", { id: "contract" }, "contract", false);
  await at.change("chat.message.created", { conversation: "c1", thread: "t-contract" });
  assert.equal(at.asked.length, 1, "one question for the burst");
  assert.deepEqual(at.asked[0].changes.map((change) => change.type), ["files.file.saved", "chat.message.created"]);
  assert.equal(at.asked[0].condition, "When the customer has signed and legal has approved.");
  assert.equal(at.asked[0].until, at.asked[0].changes.length && Date.parse(at.asked[0].changes[0].time) + 24 * 3_600_000, "the window runs from the first change");
  assert.equal((await at.runs()).length, 0, "legal has not approved: no run");
  assert.deepEqual((await at.watch()).pending, [], "what was asked about is let go");

  // Legal approves in the thread: the agent says yes, and the flow runs as Ada with what changed as its input.
  const sources = [{ workspace: "default", type: "chat.conversation", id: "c1" }, { workspace: "default", type: "drive.file", id: "contract" }];
  at.answers.push({ decision: "run", reasons: "The customer signed and legal approved in the thread.", sources, agent: { id: "agent-ada", name: "Mochi · Ada's agent" } });
  await at.change("chat.message.created", { conversation: "c1", thread: "t-contract" });
  assert.equal(at.asked.length, 2);
  assert.deepEqual(at.asked[1].previous?.decision, "no", "the agent is told what it decided last time");
  const runs = await at.runs();
  assert.equal(runs.length, 1);
  assert.deepEqual([runs[0].state, runs[0].actor, runs[0].event?.startsWith("judgment:")], ["done", ada, true]);
  assert.equal((runs[0].input as { type: string }[])[0].type, "chat.message.created");
  const judged = (await at.watch()).judgments;
  assert.deepEqual(judged.map((entry) => [entry.decision, entry.changes]), [["run", 1], ["no", 2]]);
  assert.deepEqual([judged[0].run, judged[0].sources, judged[0].agent?.name], [runs[0].id, sources, "Mochi · Ada's agent"]);
  const told = await at.events.list({ workspace: "default", type: judgmentEvents.judged.type, limit: 10 });
  assert.deepEqual(told.map((event) => (event.data as { decision: string }).decision).sort(), ["no", "run"]);
});

test("WAT-14: a run the agent's rules ask its person about waits as a proposal; nothing runs", async () => {
  const at = world();
  await at.turnOn();
  at.answers.push({ decision: "proposed", proposal: "p1", reasons: "Both hold; sending to finance asks Ada first.", sources: [] });
  await at.change("files.file.saved", { id: "contract" }, "contract");
  assert.equal((await at.runs()).length, 0);
  assert.deepEqual((await at.watch()).judgments.map((entry) => [entry.decision, entry.proposal]), [["proposed", "p1"]]);
});

test("WSA-027: a time inside the window the agent chose starts the run then, and a later judgment replaces it", async () => {
  const at = world();
  await at.turnOn();
  at.answers.push({ decision: "at", at: at.now() + 2 * 3_600_000 + 6000, reasons: "Grace is in meetings until 11.", sources: [] });
  await at.change("files.file.saved", { id: "contract" }, "contract");
  assert.equal((await at.runs()).length, 0);
  assert.ok((await at.watch()).planned);
  at.tick(3_600_000); await at.work();
  assert.equal((await at.runs()).length, 0, "not before the time");
  at.tick(3_600_000); await at.work();
  const runs = await at.runs();
  assert.equal(runs.length, 1, "at the time it chose");
  assert.equal((await at.watch()).planned, undefined);
  assert.equal((await at.watch()).judgments[0].run, runs[0].id);

  // Planned again, then the agent decides no: the planned run no longer stands.
  at.answers.push({ decision: "at", at: at.now() + 3_600_000, reasons: "Later.", sources: [] }, { decision: "no", reasons: "The customer withdrew.", sources: [] });
  await at.change("files.file.saved", { id: "contract" }, "contract");
  await at.change("files.file.saved", { id: "contract" }, "contract");
  at.tick(2 * 3_600_000); await at.work();
  assert.equal((await at.runs()).length, 1);
});

test("WSA-017: a model out of reach leaves the changes waiting and asks again; nobody to decide is said once, with why", async () => {
  const at = world();
  await at.turnOn();
  at.answers.push(new WorkspaceError("unavailable", "The model is out of reach."));
  await at.change("files.file.saved", { id: "contract" }, "contract");
  assert.equal(at.asked.length, 1);
  assert.equal((await at.watch()).pending.length, 1, "nothing is lost");
  at.answers.push({ decision: "run", reasons: "Both hold.", sources: [] });
  at.tick(31_000); await at.work();
  assert.equal(at.asked.length, 2, "asked again");
  assert.equal((await at.runs()).length, 1);

  at.answers.push(new WorkspaceError("not_enabled", "Proactive mode is off (copilot.agentProactive, set by user)."));
  await at.change("files.file.saved", { id: "contract" }, "contract");
  assert.deepEqual([(await at.watch()).judgments[0].decision, (await at.watch()).judgments[0].reasons], ["skipped", "Proactive mode is off (copilot.agentProactive, set by user)."]);
  assert.equal((await at.watch()).pending.length, 0);
  assert.equal((await at.runs()).length, 1);
});

test("a flow turned off counts no watched change and lets a planned run go; its judgments stay readable", async () => {
  const at = world();
  await at.turnOn();
  at.answers.push({ decision: "at", at: at.now() + 3_600_000, reasons: "Later.", sources: [] });
  await at.change("files.file.saved", { id: "contract" }, "contract");
  await at.repository.atomically((store) => at.judgments.disarm(store, "default", "contract-flow"));
  await at.change("files.file.saved", { id: "contract" }, "contract");
  at.tick(2 * 3_600_000); await at.work();
  assert.equal(at.asked.length, 1);
  assert.equal((await at.runs()).length, 0);
  assert.deepEqual([(await at.watch()).armed, (await at.watch()).judgments.length], [false, 1]);
});
