/*
 * The load test of WSA-054 (WAT-18): many people's Workspace Agents woken at once by a burst of meetings that end in
 * the same minute, on one process's queue, against a simulated model connection, while people keep talking to
 * Copilot. It shows that conversations answer as fast as without the load, since they go first on the connection
 * (WSA-055); that the background work catches up within the hour; and that no agent spends past its daily budget.
 *
 * What runs is the Copilot module's own engine (modules/copilot/server/work.ts and runs.ts) on the memory stores and
 * the memory queue of the server core, with the agents' rules as settings. The model is simulated: a connection that
 * serves a few calls at once, each taking a fixed time, interactive calls before batch ones, as the models module's
 * connection queue does. The database, the HTTP layer and the real models module are not in it: their cost is the
 * same with and without agents, and the models module's queue is held by its own tests.
 *
 *   node --experimental-strip-types tests/perf/agents-load.mts
 *
 * AGENTS (1000), MEETINGS (100, each with AGENTS / MEETINGS attendees), MODEL_MS (200), CONNECTION (8 calls at once),
 * BUDGET (the daily budget in model calls, 3) and CONVERSATIONS (20 measured before and during the load) change it.
 */
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import type { CatalogEntry } from "../../platform/core/src/capability.ts";
import type { ExecutionContext } from "../../platform/core/src/context.ts";
import type { EventEnvelope } from "../../platform/core/src/event.ts";
import type { LocalizationContext } from "../../platform/core/src/localization.ts";
import { memoryConfig } from "../../platform/server-core/src/config/memory.ts";
import { sealedSecrets } from "../../platform/server-core/src/config/secrets.ts";
import { createConfiguration } from "../../platform/server-core/src/config/service.ts";
import type { Events, Subscriber } from "../../platform/server-core/src/events/bus.ts";
import type { GenerateInput, ModelService } from "../../platform/server-core/src/models.ts";
import { createTasks } from "../../platform/server-core/src/tasks/queue.ts";
import { memoryTasks } from "../../platform/server-core/src/tasks/memory.ts";
import type { AgentProvider } from "../../modules/copilot/server/agent.ts";
import { memoryCopilot } from "../../modules/copilot/server/memory.ts";
import { createPolicy, policySettings } from "../../modules/copilot/server/policy.ts";
import { createRuns } from "../../modules/copilot/server/runs.ts";
import { createWork, QUEUE, workSettings } from "../../modules/copilot/server/work.ts";
import { createAgents } from "../../modules/copilot/server/workspace-agent.ts";

const number = (name: string, fallback: number) => Number(process.env[name] ?? fallback);
const AGENTS = number("AGENTS", 1000), MEETINGS = number("MEETINGS", 100), MODEL_MS = number("MODEL_MS", 200);
const CONNECTION = number("CONNECTION", 8), BUDGET = number("BUDGET", 3), CONVERSATIONS = number("CONVERSATIONS", 20);
const HOUR = 60 * 60_000;

// The simulated connection: CONNECTION calls at once, MODEL_MS each, interactive calls taken first.
const waiting: { priority: "interactive" | "batch"; start: () => void }[] = [];
let busy = 0;
const calls = { interactive: 0, batch: 0 };
function slot(priority: "interactive" | "batch") {
  return new Promise<void>((resolve) => {
    waiting.push({ priority, start: resolve });
    pump();
  });
}
function pump() {
  while (busy < CONNECTION && waiting.length) {
    const next = waiting.findIndex((entry) => entry.priority === "interactive");
    const [taken] = waiting.splice(next >= 0 ? next : 0, 1);
    busy++;
    taken.start();
  }
}
const models = {
  async generate(input: GenerateInput) {
    const priority = input.priority ?? (input.use === "copilot.chat" ? "interactive" : "batch");
    await slot(priority);
    try {
      calls[priority]++;
      await sleep(MODEL_MS);
      if (input.output) return { text: "", output: { act: true, task: "Write the person's summary and to-dos." }, toolCalls: [], finish: "stop" as const, usage: {} };
      return { text: "Done.", toolCalls: [], finish: "stop" as const, usage: {} };
    } finally { busy--; pump(); }
  },
  async available() { return { state: "ready" as const }; },
} as unknown as ModelService;

// A clock the test moves past the burst's window; the rest of the time is real.
let offset = 0;
const now = () => Date.now() + offset;
const repository = memoryCopilot();
const configRepository = memoryConfig();
const configuration = createConfiguration({ definitions: [...policySettings, ...workSettings], repository: configRepository, secrets: sealedSecrets(configRepository, Buffer.alloc(32)), deployment: { values: new Map(), unknown: [] } });
await configuration.change("copilot.agentDailyBudget", "organization", { organization: "acme" }, { value: BUDGET, expectedVersion: 0, actor: "admin" });
// Everyone works around the clock here, so that the test runs whenever it is run: the hours are the calendar's answer.
const freeBusy = { id: "calendar.freebusy.query" };
const registry = {
  definitions: () => [freeBusy], catalog: async () => [] as CatalogEntry[], register() {},
  async execute(_id: string, _input: unknown, context: ExecutionContext) {
    return { calendars: [{ person: context.actor.id, workingHours: { calendar: "c", version: 1, timeZone: "UTC", workingDays: [1, 2, 3, 4, 5, 6, 7], hours: [{ start: "00:00", end: "23:59" }] } }] };
  },
} as never;
const policy = createPolicy(configuration, () => "write");
const subscribers: Subscriber[] = [];
const events = { subscribe(subscriber: Subscriber) { subscribers.push(subscriber); }, async publish() {}, listen() { return () => {}; } } as unknown as Events;
const tasks = createTasks({ repository: memoryTasks(), now });
const agents = createAgents({ repository, configuration, policy, now });
const work = createWork({ repository, registry, models, configuration, policy, agents, tasks, events, now });
const provider = (via: () => ModelService): AgentProvider => ({
  id: "load", supports: { streaming: true, tools: true, state: false, cancel: true, resume: false },
  start(task) {
    const done = via().generate({ use: task.use, messages: [{ role: "user", content: task.prompt }] }, task.context)
      .then(() => ({ answer: "Done.", state: "done" as const }), (error: Error) => ({ answer: "", state: "failed" as const, error: error.message }));
    return { steer() {}, abort() {}, done };
  },
});
const profile = { version: "p1", items: { name: { source: "default" }, language: { source: "default" }, style: { value: "balanced", source: "default" }, instructions: { source: "default" } }, organization: { protocol: 1, scope: "organization", version: "0", owner: "acme" }, person: { protocol: 1, scope: "person", version: "0", owner: "p" } };
const runs = createRuns({
  repository, registry, contexts: {} as never, profiles: { inEffect: async () => profile } as never, provider: provider(() => models), backgroundProvider: provider(() => work.budgeted),
  agents, policy, work, now, settings: async () => ({ maxTurns: 10, retentionDays: 548 }),
});
work.attach(runs);
work.define();

const utc = { timeZone: "UTC", uiLocale: "en-US" } as unknown as LocalizationContext;
const person = (index: number): ExecutionContext => ({ workspace: "acme", role: "member", actor: { id: `p${String(index).padStart(4, "0")}`, name: `Person ${index}`, kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: `r${index}`, localization: utc });
for (let index = 0; index < AGENTS; index++) await agents.ensure(person(index));

/** One conversation's answer, from the person's prompt to the run's end, in milliseconds. */
async function converse(index: number) {
  const started = performance.now();
  const run = await runs.start({ prompt: "What is on my calendar today?" }, person(index % AGENTS));
  for (;;) {
    const view = await runs.read(run.id, person(index % AGENTS));
    if (view.state !== "running") break;
    await sleep(5);
  }
  return performance.now() - started;
}
const p95 = (values: number[]) => [...values].sort((left, right) => left - right)[Math.max(0, Math.ceil(values.length * 0.95) - 1)];
const measure = async () => { const taken: number[] = []; for (let index = 0; index < CONVERSATIONS; index++) taken.push(await converse(index)); return taken; };

const baseline = await measure();

// The burst: every meeting ends in the same minute, each event naming its attendees.
const [subscriber] = subscribers;
const per = Math.ceil(AGENTS / MEETINGS);
for (let meeting = 0; meeting < MEETINGS; meeting++) {
  const attendees = Array.from({ length: per }, (_, index) => person(meeting * per + index).actor.id).filter((id) => Number(id.slice(1)) < AGENTS);
  const event: EventEnvelope = {
    specversion: "1.0", id: `ended-${meeting}`, source: "/workspaces/acme/modules/meet", type: "meet.meeting.ended", subject: `m${meeting}`, time: new Date(now()).toISOString(),
    datacontenttype: "application/json", data: { attendees }, typeversion: 1, workspace: "acme", module: "meet", actorid: "organizer", actorkind: "person", requestid: `e${meeting}`, correlationid: `e${meeting}`,
  };
  await subscriber.handle(event);
}
offset += 61_000;
const burstStarted = performance.now();
tasks.start(10);
const underLoad = await measure();
while ((await tasks.list({ queue: QUEUE, states: ["queued", "waiting", "running", "retrying"], limit: 1 })).length) {
  if (performance.now() - burstStarted > HOUR) break;
  await sleep(100);
}
const drained = performance.now() - burstStarted;
await tasks.stop();

let overBudget = 0;
for (let index = 0; index < AGENTS; index++) {
  const kept = await repository.work("acme", person(index).actor.id);
  if ((kept?.calls ?? 0) > BUDGET) overBudget++;
}
const result = {
  agents: AGENTS, meetings: MEETINGS, modelMs: MODEL_MS, connection: CONNECTION, budget: BUDGET,
  conversationP95Ms: { baseline: Math.round(p95(baseline)), underLoad: Math.round(p95(underLoad)) },
  backgroundCaughtUpMs: Math.round(drained), modelCalls: calls, agentsOverBudget: overBudget,
};
console.log(JSON.stringify(result, null, 2));
// Conversations answer as fast as without the load: within one model call's time of the baseline, the most a
// conversation waits for a call already running on the connection.
assert.ok(result.conversationP95Ms.underLoad <= result.conversationP95Ms.baseline + MODEL_MS + 50, "conversations slowed under the load");
assert.ok(drained < HOUR, "the background work did not catch up within the hour");
assert.equal(overBudget, 0, "an agent spent past its budget");
