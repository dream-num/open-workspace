import { memoryIdempotency } from "@open-workspace/server-core/idempotency";
import { requestEvents } from "@open-workspace/core/request";
import { memoryOutbox } from "@open-workspace/server-core/events/repository";
import type { Documents } from "@open-workspace/server-core/documents";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition, EventEnvelope } from "@open-workspace/core/event";
import type { LocalizationContext } from "@open-workspace/core/localization";
import type { CalendarException } from "@open-workspace/intl/business";
import { createTimeService, instant } from "@open-workspace/intl/time";
import { DAILY_BUDGET_SETTING, type ProfileInEffect } from "@open-workspace/copilot-contracts";
import { createRegistry } from "@open-workspace/server-core/capabilities";
import { createRequests } from "@open-workspace/server-core/requests";
import { memoryRequests } from "@open-workspace/server-core/requests/memory";
import { memoryConfig } from "@open-workspace/server-core/config/memory";
import { sealedSecrets } from "@open-workspace/server-core/config/secrets";
import { createConfiguration } from "@open-workspace/server-core/config/service";
import { createEvents, type Events, type Subscriber } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { GenerateInput, ModelService } from "@open-workspace/server-core/models";
import type { NotificationRequest } from "@open-workspace/core/notification";
import type { Notifications } from "@open-workspace/server-core/notifications";
import { createTasks, RetryLater, type TaskKind, type TaskRun } from "@open-workspace/server-core/tasks";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import type { AgentProvider, AgentRun, AgentTask } from "./agent.ts";
import type { Contexts } from "./context.ts";
import { memoryCopilot } from "./memory.ts";
import { notificationTexts } from "./notification-texts.ts";
import { createPolicy, policySettings } from "./policy.ts";
import type { Profiles } from "./profile.ts";
import { createRuns } from "./runs.ts";
import { secretaryRoutines } from "./secretary.ts";
import { meetingPreparation, meetingPrepSettings } from "./meeting-prep.ts";
import { BURST_MS, concerned, createWork, PROPOSAL, QUEUE, validateWakeChange, WAKE, WorkFailure, workSettings } from "./work.ts";
import { workCapabilities } from "./work-capabilities.ts";
import { createAgents } from "./workspace-agent.ts";

/*
 * The agent at work on its own (WA2), with a model, a registry and a provider of the test's own, on the memory store
 * and the memory queue: wakes with nothing new make no model call, wakes keep to working hours and are spread, bursts
 * are one wake, the budget holds, a model out of reach is retried and said once, a routine that keeps failing is
 * paused and resumes, the stop holds within five seconds, and proposals, activity and undo do what the person asks.
 * The same over HTTP and MCP on both databases is apps/api/src/agent-work.test.ts.
 */

const TUESDAY_10 = Date.parse("2026-11-24T10:00:00Z");
const utc = { timeZone: "UTC", uiLocale: "en-US" } as unknown as LocalizationContext;
const ada: ExecutionContext = { workspace: "acme", role: "member", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: "r1", localization: utc };
const wakeOf = (context: ExecutionContext, signal = new AbortController().signal): TaskRun => ({
  task: {} as never, context: { ...context, channel: "automation" }, signal, readCheckpoint: async () => undefined, saveCheckpoint: async () => {},
});
const item = { source: "default" as const };
const profile: ProfileInEffect = {
  version: "p1", items: { name: item, language: item, style: { value: "balanced", source: "default" }, instructions: item },
  organization: { protocol: 1, scope: "organization", version: "0", owner: "acme" }, person: { protocol: 1, scope: "person", version: "0", owner: "ada" },
};

type Effect = CapabilityDefinition["effect"];
const tools: Record<string, Effect> = {
  "calendar.event.create": "write", "calendar.event.delete": "destructive", "todos.item.create": "write", "todos.item.delete": "destructive",
  "chat.message.send": "write", "reports.report.send": "write", "drive.file.read": "none",
};
const definitionOf = (id: string, effect: Effect): CapabilityDefinition => ({
  acts: [{ act: effect === "none" ? "read" : "edit", resource: "test.fixture" }],
  id, version: 1, module: id.split(".")[0], kind: effect === "none" ? "query" : "command", description: `${id.split(".").slice(1).join(" ")}. A stand-in of the tests.`,
  input: { type: "object", properties: {} }, output: { type: "object", properties: {} }, channels: ["http", "mcp", "cli", "automation"], requires: { scopes: effect === "none" ? ["read"] : ["write"] },
  effect, execution: "inline", idempotent: false, openWorld: false,
});

interface Options { beforeModel?(input: GenerateInput): void | Promise<void>; partner?: NonNullable<Memberships["partnerForWork"]>; beforeDone?(): void; star?(): void; holidays?: { date: string; name: string }[]; exceptions?: CalendarException[]; start?: number; timeZone?: string; documents?: Pick<Documents, "metadata">; definitions?: CapabilityDefinition[]; events?: EventDefinition[]; calendar?: { timeZone: string; workingDays: number[]; hours: { start: string; end: string }[] }; triage?: boolean; triageResult?: unknown }

async function world(options: Options = {}) {
  let clock = options.start ?? TUESDAY_10;
  const now = () => clock;
  const repository = memoryCopilot();
  const configRepository = memoryConfig();
  const configuration = createConfiguration({ now, definitions: [...policySettings, ...workSettings, ...meetingPrepSettings], repository: configRepository, secrets: sealedSecrets(configRepository, Buffer.alloc(32)), deployment: { values: new Map(), unknown: [] } });
  const definitions = Object.entries(tools).map(([id, effect]) => definitionOf(id, effect));
  for (const [resource, noun, key] of [["calendar.event", "calendar.event", "event"], ["todos.todo", "todos.item", "item"]]) {
    const create = definitions.find(entry => entry.id === noun + ".create")!;
    const remove = definitions.find(entry => entry.id === noun + ".delete")!;
    create.acts = [{ act: "create", resource, undo: remove.id }];
    remove.input = { type: "object", properties: { [key]: { type: "string" } }, required: [key] };
  }
  definitions.push(...options.definitions ?? []);
  if (options.calendar) definitions.push(definitionOf("calendar.freebusy.query", "none"));
  if (options.holidays) definitions.push(definitionOf("calendar.businesscalendar.get", "none"));
  const executed: { id: string; input: unknown; agent?: string; actor: string }[] = [];
  // What the agent did as its work on its own, as its actor says: a model a tool calls is metered so (AGP-073).
  const ownWork: string[] = [];
  const holds = new Map<string, Promise<void>>();
  const policy = createPolicy(configuration, (capability) => tools[capability]);
  const taskStore = memoryTasks();
  // What the agent's rules ask first is a request of the request service (AP3), which its tasks wait for.
  let requests: ReturnType<typeof createRequests> | undefined;
  const tasks = createTasks({ repository: taskStore, now, asked: (id) => requests!.standing(id) });
  const requestEventsBus = options.documents ? createEvents({ outbox: memoryOutbox(), tasks, now }) : undefined;
  requestEventsBus?.declare("workspace", requestEvents);
  requests = createRequests({ repository: memoryRequests(), tasks, now, events: requestEventsBus });
  const registry = createRegistry({ requests, now, idempotency: options.documents ? memoryIdempotency() : undefined });
  registry.registerAgentPolicy(policy);
  registry.register(definitions.map(definition => ({
    definition,
    async run(input, context) {
      const { id } = definition;
      if (id === "calendar.freebusy.query") return { calendars: [{ person: context.actor.id, workingHours: { calendar: "c", version: 1, ...options.calendar } }] };
      if (id === "calendar.businesscalendar.get") return { rules: { ...options.calendar, holidays: options.holidays, exceptions: options.exceptions ?? [] } };
      if (id === "drive.file.update") options.star?.();
      executed.push({ id, input, actor: context.actor.id, ...(context.actor.agent ? { agent: context.actor.agent.id } : {}) });
      if (context.actor.agent?.onItsOwn) ownWork.push(id);
      await holds.get(id);
      return { id: id + ":" + executed.length };
    },
  })));

  // The model: counts each call by its use; out of reach while `down`.
  const calls: string[] = [];
  let down = false;
  const configured = new Set(["copilot.autonomous", ...(options.triage === false ? [] : ["copilot.triage"])]);
  const models = {
    async generate(input: GenerateInput) {
      await options.beforeModel?.(input);
      calls.push(input.use);
      if (down) throw new WorkspaceError("unavailable", "The organization's model connection is out of reach.");
      if (input.output) return { text: "", output: options.triageResult ?? { act: true, task: "Plan the reply." }, toolCalls: [], finish: "stop" as const, usage: {} };
      return { text: "Done.", toolCalls: [], finish: "stop" as const, usage: {} };
    },
    async available(use: string) { return configured.has(use) ? { state: "ready" as const } : { state: "not_configured" as const, reason: "No model is chosen for it." }; },
  } as unknown as ModelService;

  // The provider: one model call, then the tools the test scripts, each through the gate.
  let script: (task: AgentTask) => { capability: string; input: Record<string, unknown> }[] = () => [];
  const provider = (via: () => ModelService): AgentProvider => ({
    id: "test", supports: { streaming: true, tools: true, state: false, cancel: true, resume: false },
    start(task, given, hooks): AgentRun {
      let aborted = false;
      let abort = () => {};
      const stopped = new Promise<{ answer: string; state: "cancelled" }>((resolve) => { abort = () => { aborted = true; resolve({ answer: "", state: "cancelled" }); }; });
      const done = (async () => {
        try { await via().generate({ use: task.use, messages: [{ role: "user", content: task.prompt }] }, task.context); } catch (error) { return { answer: "", state: "failed" as const, error: (error as Error).message }; }
        for (const [index, call] of script(task).entries()) {
          if (aborted) break;
          const tool = given.find((entry) => entry.capability === call.capability)!;
          const id = `c${index}`;
          const gate = await hooks.before({ id, tool, input: call.input });
          hooks.event({ type: "tool.started", call: id, tool, input: call.input });
          const result = gate.allow ? await tool.execute(id, call.input, new AbortController().signal) : { text: gate.reason, isError: true };
          hooks.event({ type: "tool.ended", call: id, tool, isError: result.isError, text: result.text });
        }
        return { answer: "Done.", state: "done" as const };
      })();
      return { steer() {}, abort: () => abort(), done: Promise.race([done, stopped]) };
    },
  });

  const told: NotificationRequest[] = [];
  const notifications = { catalog() {}, async notify(_context: ExecutionContext, request: NotificationRequest) { told.push(request); return { told: request.recipients }; }, async withdraw() {} } as unknown as Notifications;
  const subscribers: Subscriber[] = [];
  const published: { type: string; data: Record<string, unknown> }[] = [];
  const events = {
    definitions: () => options.events ?? [],
    subscribe(subscriber: Subscriber) { subscribers.push(subscriber); },
    list: requestEventsBus?.list,
    async publish(_context: ExecutionContext, type: string, data: Record<string, unknown>) {
      if (type === "copilot.agent.acted" && data.outcome === "done") options.beforeDone?.();
      published.push({ type, data });
    },
    listen() { return () => {}; },
  } as unknown as Events;
  const agents = createAgents({ repository, configuration, policy, now });
  const kinds = new Map<string, TaskKind>();
  const work = createWork({ repository, registry, models, configuration, agents, tasks: { ...tasks, define(kind) { tasks.define(kind); kinds.set(kind.kind, kind); } }, events, notifications, requests, now, documents: options.documents,
    ...(options.partner && { memberships: { of: async () => [{ id: "acme", name: "Acme", role: "member" }], partnerForWork: options.partner } }),
    localize: async ({ user, workspace }) => {
    assert.deepEqual([workspace, user], ["acme", "ada"]);
    return { ...utc, timeZone: options.timeZone ?? "UTC" };
  } });
  const contexts = { resolve: async () => { throw new Error("not used"); }, revisionOf: async () => undefined } as unknown as Contexts;
  const profiles = { inEffect: async () => profile } as unknown as Profiles;
  const runs = createRuns({
    repository, registry, contexts, profiles, provider: provider(() => models), backgroundProvider: provider(() => work.budgeted), agents, work, requests, now,
    settings: async () => ({ maxTurns: 10, retentionDays: 548 }),
  });
  work.attach(runs);
  work.define();
  const agent = await agents.ensure(ada);
  const handTask = (text: string, id = `task-${Math.random()}`) => repository.addInbox({ workspace: "acme", person: "ada", id, at: now(), source: { kind: "person" }, text });
  /** The wakes waiting, with when each is due (a queued task's view leaves that out). */
  const waiting = async () => Promise.all((await tasks.list({ workspace: "acme", queue: QUEUE, states: ["queued", "waiting"], limit: 100 })).map(async (task) => (await taskStore.get(task.id))!));
  const choose = (key: string, value: unknown) => configuration.change(key, "user", { organization: "acme", user: "ada" }, { value, expectedVersion: 0, actor: "ada" });
  return {
    registry, repository, configuration, work, runs, agent, executed, ownWork, holds, configured, calls, told, published, subscribers, tasks, requests, handTask, waiting, choose, kinds,
    async scheduledWake() {
      const state = await repository.work(ada.workspace, ada.actor.id);
      return work.wake({ person: ada.actor.id, reason: "schedule", slot: state?.nextWake, rule: state?.wakeSchedule?.rule }, wakeOf(ada));
    },
    /** Runs what the queue has due now, a proposal's task among them. */
    async turn() { await tasks.tick(); await tasks.idle(); },
    set script(next: typeof script) { script = next; },
    set down(value: boolean) { down = value; },
    at(value: number | string) { clock = typeof value === "number" ? value : Date.parse(value); },
    get now() { return clock; },
  };
}

test("a private Chat digest waits for work, resumes a snooze once, and keeps a dismissed receipt after replay", async t => {
  const w = await world({ start: Date.parse("2026-11-24T08:57:00Z"), holidays: [], calendar: { timeZone: "UTC", workingDays: [1, 2, 3, 4, 5], hours: [{ start: "09:00", end: "17:00" }] } });
  const origin = w.now;
  const subscriber = w.subscribers.find(entry => entry.name === "copilot.agent-wakes")!;
  const event: EventEnvelope = { specversion: "1.0", id: "origin", source: "/chat", type: "chat.notification.created", subject: "ada", time: new Date(origin).toISOString(),
    datacontenttype: "application/json", data: { notification: "n", reason: "direct" }, typeversion: 1, workspace: "acme", module: "chat", actorid: "grace", actorkind: "person", requestid: "r", correlationid: "r" };
  w.registry.register([
    { definition: definitionOf("chat.notification.get", "none"), run: async () => ({ conversation: "dm", message: "m", at: origin }) },
    { definition: definitionOf("chat.message.get", "none"), run: async (_, context) => {
      assert.equal(context.actor.agent?.id, w.agent.id);
      return { id: "m", text: "Review this estimate", sender: { name: "Grace" }, assistantRelation: { kind: "direct", answered: false } };
    } },
  ]);
  const read = () => w.work.conversation.read(ada);
  await subscriber.handle(event);
  assert.deepEqual(await w.repository.inbox("acme", "ada", 10), []);
  await w.work.conversation.configureHighlights(ada, { sources: ["direct"], minutes: 1, version: 0 });
  await subscriber.handle(event);
  await subscriber.handle(event);
  await w.work.wake({ person: "ada", reason: "person" }, wakeOf(ada));
  assert.deepEqual((await read()).notices, []);
  w.at("2026-11-24T09:00:00Z");
  await t.waitFor(async () => { await w.turn(); assert.equal((await read()).notices.length, 1); });
  const id = (await read()).notices[0].id;
  const tomorrow = Date.parse("2026-11-25T09:00:00Z");
  await w.work.conversation.hideHighlight(ada, id, tomorrow - 60_000);
  w.at(tomorrow - 60_000);
  await w.turn();
  assert.deepEqual((await read()).notices, []);
  w.at(tomorrow);
  await t.waitFor(async () => { await w.turn(); assert.equal((await read()).notices[0]?.id, id); });
  assert.equal(w.told.length, 2);
  await w.work.conversation.hideHighlight(ada, id, 0);
  await subscriber.handle(event);
  await w.work.wake({ person: "ada", reason: "person" }, wakeOf(ada));
  assert.deepEqual((await read()).notices, []);
  assert.deepEqual(w.calls, []);
});

test("an older Chat highlight export finishing last preserves the output of the current revision", async () => {
  const w = await world({ documents: { metadata: async (_caller, id) => ({ id, name: id, kind: "doc", mine: true }) } });
  let message = "First wording";
  let start!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const release = new Promise<void>(resolve => { finish = resolve; });
  w.registry.register([
    { definition: definitionOf("chat.notification.get", "none"), run: async () => ({ conversation: "dm", message: "m", at: w.now }) },
    { definition: definitionOf("chat.message.get", "none"), run: async () => ({ id: "m", text: message, sender: { name: "Grace" }, assistantRelation: { kind: "direct", answered: false } }) },
    { definition: definitionOf("office.document.create", "write"), run: async input => {
      if ((input as { text: string }).text.includes("First wording")) { start(); await release; return { id: "old" }; }
      return { id: "current" };
    } },
  ]);
  const conversation = w.work.conversation;
  await conversation.configureHighlights(ada, { sources: ["direct"], minutes: 1, version: 0 });
  await w.repository.atomically(store => conversation.deliver(store, ada, w.agent, { id: "notice", at: w.now, kind: "work", highlight: { notifications: ["n"] } }, "work"));
  const card = async () => (await conversation.read(ada)).notices[0];
  const first = (await card()).highlightRevision!;
  const older = conversation.createHighlightOutput(ada, "notice", first, "doc");
  try {
    await started;
    message = "Current wording";
    const latest = (await card()).highlightRevision!;
    assert.notEqual(latest, first);
    assert.equal((await conversation.createHighlightOutput(ada, "notice", latest, "doc")).id, "current");
  } finally { finish(); }
  assert.equal((await older).id, "old");
  assert.deepEqual((await card()).highlightOutputs, [{ format: "doc", id: "current" }]);
  assert.equal((await conversation.createHighlightOutput(ada, "notice", (await card()).highlightRevision!, "doc")).id, "current");
});

test("private work delivered by agent id resolves the current employee's name", async () => {
  const { work, repository, agent, now } = await world();
  const stored = await repository.agent(ada.workspace, ada.actor.id);
  assert.ok(stored);
  assert.ok(await repository.putAgent({ ...stored, name: "Orion", version: stored.version + 1 }, stored.version));
  const entry = { id: "scheduled-update", at: now, kind: "work" as const };
  await work.conversation.deliver(repository, ada, "another-agent", entry, "work");
  assert.equal((await work.conversation.read(ada)).notices.length, 0);
  await work.conversation.deliver(repository, ada, agent.id, entry, "work");
  const thread = await work.conversation.read(ada);
  assert.deepEqual(thread.notices.map(notice => notice.id), [entry.id]);
  assert.equal((await repository.session(ada.workspace, thread.session))?.title, "Orion");
});

test("thirty wakes in a day with nothing new make no model call (WAT-11, WSA-050)", async () => {
  const world_ = await world();
  for (let wake = 0; wake < 30; wake++) {
    world_.at(TUESDAY_10 + wake * 15 * 60_000 % (6 * 60 * 60_000));
    assert.deepEqual(await world_.scheduledWake(), { calls: 0 });
  }
  assert.deepEqual(world_.calls, [], "no model was called");
  // A wake with something new calls the main model once, after the fast one sorted it.
  await world_.repository.addInbox({ workspace: "acme", person: "ada", id: "e1", at: world_.now, source: { kind: "event", name: "chat.message.created", id: "e1" }, text: "{\"text\":\"Can you send the deck?\"}" });
  await world_.work.wake({ person: "ada", reason: "event" }, wakeOf(ada));
  assert.deepEqual(world_.calls, ["copilot.triage", "copilot.autonomous"]);
  assert.deepEqual(await world_.repository.inbox("acme", "ada", 10), [], "what was dealt with is let go");
});

test("an unconfigured source reader leaves the employee's other work available", async () => {
  const event = { type: "notes.item.assigned", version: 1, resource: "notes.item", description: "A note was assigned.", data: { type: "object" as const },
    attention: { people: ["to"], read: { capability: "notes.item.get", argument: "id" } } };
  const w = await world({ events: [event] });
  w.registry.register([{ definition: definitionOf(event.attention.read.capability, "none"), availability: () => ({ state: "not_configured", reason: "The notes source is disconnected." }),
    async run() { assert.fail("Disconnected readers cannot execute"); } }]);
  const source = { kind: "event" as const, name: event.type, resource: { workspace: "acme", type: event.resource, id: "note" } };
  await w.repository.addInbox({ workspace: "acme", person: "ada", id: "old-note", at: w.now, source, text: "Previous assignment" });
  await w.handTask("Prepare my private note");
  await w.work.wake({ person: "ada", reason: "person" }, wakeOf(ada));
  assert.deepEqual(w.calls, ["copilot.autonomous"]);
  assert.deepEqual(await w.repository.inbox("acme", "ada", 10), []);
});

test("a tomorrow reminder follows the employee's local day and working hours and checks the task again on delivery (WAT-03)", async (t) => {
  const zone = "Pacific/Auckland";
  const w = await world({ start: Date.parse("2026-11-24T17:00:00Z"), timeZone: zone,
    calendar: { timeZone: zone, workingDays: [1, 2, 3, 4, 5], hours: [{ start: "09:00", end: "12:00" }] }, holidays: [],
    exceptions: [{ date: "2026-11-25", working: true, hours: [{ start: "09:00", end: "10:01" }, { start: "10:04", end: "10:05" }] }] });
  const person = { ...ada, localization: { ...utc, timeZone: zone } };
  const task = (id: string) => ({ id, title: id, owner: { id: "ada" }, state: "open", due: { date: "2026-11-26", at: undefined as string | undefined } });
  const tasks = [task("Report"), task("Moved"), task("Finished"), task("Reassigned"), task("Shared")];
  tasks[0].due = { date: "2026-11-25", at: "2026-11-25T16:00:00Z" }; // Thursday in Auckland.
  tasks[4].owner.id = "bob";
  w.registry.register([
    { definition: definitionOf("todos.item.list", "none"), run: async (_input, context) => {
      assert.equal(context.actor.agent?.id, w.agent.id);
      return { items: tasks };
    } },
    { definition: definitionOf("todos.item.get", "none"), run: async input => tasks.find(todo => todo.id === (input as { item: string }).item) },
  ]);
  const wake = () => w.work.wake({ person: "ada", reason: "person" }, wakeOf(person));
  const read = () => w.work.conversation.read(person);
  const waiting = async () => (await w.waiting()).filter(next => next.kind === "copilot.agent.dueReminder");
  await wake();
  assert.equal((await waiting()).length, 0, "a manual wake at 06:00 does not interrupt");
  w.at("2026-11-24T21:00:00Z");
  await Promise.all([wake(), wake()]);
  assert.equal((await waiting()).length, 4, "concurrent wakes enqueue each owned task once");
  tasks[1].due.date = "2026-11-27";
  tasks[2].state = "done";
  tasks[3].owner.id = "bob";
  w.at("2026-11-24T21:02:00Z");
  await t.waitFor(async () => {
    await w.turn();
    assert.deepEqual((await waiting()).map(job => job.runAfter), Array(4).fill(Date.parse("2026-11-24T21:04:00Z")));
  });
  assert.deepEqual((await read()).notices, [], "a queued reminder waits through the calendar exception's break");
  w.at("2026-11-24T21:04:00Z");
  await t.waitFor(async () => {
    await w.turn();
    assert.equal((await waiting()).length, 0);
  });
  const thread = await read();
  assert.deepEqual(thread.notices.map(entry => entry.todo), [{ id: "Report", title: "Report" }]);
  assert.equal(thread.invitation, undefined, "a private reminder does not ring");
  assert.deepEqual(w.told.map(entry => [entry.recipients, entry.link, entry.title]), [[["ada"], "/#/chat/agent", { id: "copilot.notify.conversation.due" }]]);
  await w.runs.removeSession(thread.session, person);
  w.at(w.now + 1000);
  await wake();
  await w.turn();
  assert.deepEqual((await read()).notices, [], "clearing the chat and retrying never restores an old reminder");
  tasks.push(task("While paused"));
  await wake();
  await w.choose("copilot.agentProactive", false);
  await w.turn();
  assert.deepEqual((await read()).notices, [], "the delivery honors a change to the proactive rule");
  assert.equal(w.told.length, 1);
  assert.deepEqual(w.calls, []);
});

for (const [entry, start] of [
  ["scheduled wake", "2026-11-27T18:00:00Z"], ["scheduled wake", "2026-11-28T10:03:00Z"],
  ["startup sweep", "2026-11-28T10:03:00Z"], ["startup sweep", "2026-11-28T10:04:30Z"],
] as const) test(`a ${entry} at ${start} discovers tomorrow's to-do on an exceptional working Saturday`, async t => {
  const w = await world({ start: Date.parse(start), holidays: [],
    calendar: { timeZone: "UTC", workingDays: [1, 2, 3, 4, 5], hours: [{ start: "09:00", end: "17:00" }] },
    exceptions: [{ date: "2026-11-28", working: true, hours: [{ start: "10:04", end: "10:05" }] }] });
  const todo = { id: "report", title: "Report", owner: { id: "ada" }, state: "open", due: { date: "2026-11-29" } };
  w.registry.register([
    { definition: definitionOf("todos.item.list", "none"), run: async () => ({ items: [todo] }) },
    { definition: definitionOf("todos.item.get", "none"), run: async () => todo },
  ]);
  const opening = Date.parse("2026-11-28T10:04:00Z");
  if (entry === "startup sweep") assert.equal(await w.work.sweep(), 1);
  else await w.work.wake({ person: "ada", reason: "schedule" }, wakeOf(ada));
  const planned = (await w.waiting()).find(job => job.kind === WAKE)?.runAfter;
  assert.ok(planned !== undefined && planned >= Math.max(opening, w.now) && planned < opening + 60_000, `next wake at ${planned && new Date(planned).toISOString()}`);
  w.at(planned);
  await t.waitFor(async () => {
    await w.turn();
    assert.deepEqual((await w.work.conversation.read(ada)).notices.map(entry => entry.todo), [{ id: todo.id, title: todo.title }]);
  });
  assert.equal(w.told.length, 1);
});

test("the ten-minute default inherits saved minutes, replans live and leaves obsolete wakes idle", async () => {
  const w = await world();
  const place = { organization: "acme" };
  const rule = "copilot.agentWakeSchedule";
  assert.equal((await w.work.status(ada)).wakeSchedule, "FREQ=MINUTELY;INTERVAL=10");
  const first = await w.work.plan(ada);
  assert.ok(first && first > w.now && first <= w.now + 10 * 60_000);
  await w.tasks.enqueue(WAKE, { person: "ada", reason: "schedule" }, ada, { runAfter: first, priority: "batch", idempotencyKey: "pre-upgrade-task" });
  await w.configuration.change("copilot.agentWakeMinutes", "organization", place, { actor: "admin", expectedVersion: 0, value: 90 });
  assert.equal((await w.work.status(ada)).wakeSchedule, "FREQ=MINUTELY;INTERVAL=90");
  const saved = await w.configuration.change(rule, "organization", place, { actor: "admin", expectedVersion: 0, value: "FREQ=WEEKLY;INTERVAL=2" });
  const subscriber = w.subscribers.find(entry => entry.name === "copilot.scheduled-checks")!;
  const changed = { type: "copilot.policy.changed", workspace: "acme", actorid: "admin", data: { scope: "organization", rules: [rule] } } as EventEnvelope;
  await subscriber.handle(changed);
  const expected = (await w.work.status(ada)).nextWake!;
  assert.equal(new Date(expected).toISOString().slice(0, 10), "2026-12-08");
  await subscriber.handle(changed);
  assert.equal((await w.waiting()).filter(job => job.runAfter === expected).length, 1);
  w.at(first);
  await w.turn();
  assert.ok((await w.tasks.list({ workspace: "acme", queue: QUEUE, states: ["done"], limit: 100 })).filter(task => task.kind === WAKE).length >= 2);
  assert.equal((await w.work.status(ada)).lastWake, undefined);
  assert.deepEqual(w.calls, []);
  await assert.rejects(w.configuration.change(rule, "organization", place, { actor: "admin", expectedVersion: saved.version, value: "FREQ=MINUTELY;INTERVAL=0" }), /positive|one minute/i);
  const oneMin = await w.configuration.change(rule, "organization", place, { actor: "admin", expectedVersion: saved.version, value: "FREQ=MINUTELY;INTERVAL=1" });
  assert.equal((await w.work.status(ada)).wakeSchedule, "FREQ=MINUTELY");
  await assert.rejects(w.configuration.change(rule, "organization", place, { actor: "admin", expectedVersion: oneMin.version, value: "FREQ=DAILY;COUNT=1" }), /only FREQ/);
  await w.configuration.change(rule, "organization", place, { actor: "admin", expectedVersion: oneMin.version });
  assert.equal((await w.work.status(ada)).wakeSchedule, "FREQ=MINUTELY;INTERVAL=90");
});

test("Part K.7: 1-minute wakes, narrowing enforcement, spend preview, and zero model calls when idle", async () => {
  const w = await world();
  const place = { organization: "acme" };
  const admin: ExecutionContext = { ...ada, role: "admin" };
  // Default remains 10 minutes.
  assert.equal((await w.work.status(ada)).wakeSchedule, "FREQ=MINUTELY;INTERVAL=10");
  // Preview spend and queue load before saving 1-minute wake cadence.
  const preview = await w.work.previewWake(admin, { scope: "organization", wakeMinutes: 1, concurrency: 8 });
  assert.equal(preview.wakeMinutes, 1);
  assert.equal(preview.idleWakeModelCalls, 0);
  assert.ok(preview.totalWakesPerMonth > 0);
  assert.ok(preview.estimatedMonthlySpendUsd >= 0);
  assert.equal(preview.currentConcurrency, 8);
  // 1-minute wake is accepted and an idle wake with nothing new makes 0 model calls.
  w.configuration.onChange("copilot", async (scope, at, changes, reader) => {
    await validateWakeChange(scope, at, changes, reader);
  });
  // Person cannot pick more frequent than org default (10 min) via minutes OR schedule unless allowed above.
  await assert.rejects(
    w.configuration.change("copilot.agentWakeMinutes", "user", { organization: "acme", user: "ada" }, { actor: "ada", expectedVersion: 0, value: 2 }),
    /less frequent/,
  );
  await assert.rejects(
    w.configuration.change("copilot.agentWakeSchedule", "user", { organization: "acme", user: "ada" }, { actor: "ada", expectedVersion: 0, value: "FREQ=MINUTELY;INTERVAL=2" }),
    /less frequent/,
  );
  // Department and group also cannot pick more frequent via minutes OR schedule until org explicitly lowers copilot.agentWakeMinMinutes.
  await assert.rejects(
    w.configuration.change("copilot.agentWakeMinutes", "department", { organization: "acme", department: "ops" }, { actor: "admin", expectedVersion: 0, value: 1 }),
    /less frequent/,
  );
  await assert.rejects(
    w.configuration.change("copilot.agentWakeSchedule", "group", { organization: "acme", group: "grp-1" }, { actor: "admin", expectedVersion: 0, value: "FREQ=MINUTELY;INTERVAL=1" }),
    /less frequent/,
  );
  // Delegated OAuth app without administer is refused non-person wake preview (Finding 4).
  const delegatedAdminNoPriv: ExecutionContext = {
    ...admin,
    delegation: { grant: "g1", client: "c1", name: "App" },
  };
  await assert.rejects(
    w.work.previewWake(delegatedAdminNoPriv, { scope: "organization", wakeMinutes: 1 }),
    /not granted permission/,
  );
  // Person CAN pick less frequent (30 min).
  await w.configuration.change("copilot.agentWakeMinutes", "user", { organization: "acme", user: "ada" }, { actor: "ada", expectedVersion: 0, value: 30 });
  assert.equal((await w.work.status(ada)).wakeSchedule, "FREQ=MINUTELY;INTERVAL=30");
  // Reset personal override and verify org setting 1 minute works with 0 model calls on idle wake.
  await w.configuration.change("copilot.agentWakeMinutes", "user", { organization: "acme", user: "ada" }, { actor: "ada", expectedVersion: 1 });
  await w.configuration.change("copilot.agentWakeMinutes", "organization", place, { actor: "admin", expectedVersion: 0, value: 1 });
  assert.equal((await w.work.status(ada)).wakeSchedule, "FREQ=MINUTELY;INTERVAL=1");
  const idleResult = await w.work.wake({ person: "ada", reason: "schedule" }, wakeOf(ada));
  assert.deepEqual(idleResult, { calls: 0 });
  assert.deepEqual(w.calls, []);
});

test("Part K.7 cross-layer precedence: user/dept agentWakeMinutes beats org agentWakeSchedule and personal wakeSettings/setPersonalWake works", async () => {
  const w = await world();
  const place = { organization: "acme" };
  w.configuration.onChange("copilot", async (scope, at, changes, reader) => {
    await validateWakeChange(scope, at, changes, reader);
  });
  // Org sets legacy agentWakeSchedule = 15 minutes.
  await w.configuration.change("copilot.agentWakeSchedule", "organization", place, { actor: "admin", expectedVersion: 0, value: "FREQ=MINUTELY;INTERVAL=15" });
  assert.equal((await w.work.status(ada)).wakeSchedule, "FREQ=MINUTELY;INTERVAL=15");

  // User sets agentWakeMinutes = 45 via setPersonalWake -> MUST beat org-level agentWakeSchedule!
  const before = await w.work.wakeSettings(ada);
  assert.equal(before.effectiveMinutes, 15);
  assert.equal(before.source, "organization");
  const updated = await w.work.setPersonalWake(ada, { wakeMinutes: 45, expectedVersion: before.ownVersion });
  assert.equal(updated.effectiveMinutes, 45);
  assert.equal(updated.effectiveSchedule, "FREQ=MINUTELY;INTERVAL=45");
  assert.equal(updated.source, "user");
  assert.equal(updated.ownMinutes, 45);
  assert.equal((await w.work.status(ada)).wakeSchedule, "FREQ=MINUTELY;INTERVAL=45");

  // Person cannot pick faster than org parent (15 min) while floor is default.
  await assert.rejects(
    w.work.setPersonalWake(ada, { wakeMinutes: 5, expectedVersion: updated.ownVersion }),
    /less frequent/,
  );

  // Clearing personal override reverts cleanly to org's 15-minute schedule.
  const reset = await w.work.setPersonalWake(ada, { wakeMinutes: null, expectedVersion: updated.ownVersion });
  assert.equal(reset.effectiveMinutes, 15);
  assert.equal(reset.ownMinutes, undefined);
  assert.equal(reset.source, "organization");

  // Same-scope newer agentWakeMinutes beats earlier org agentWakeSchedule.
  w.at(w.now + 5_000);
  await w.configuration.change("copilot.agentWakeMinutes", "organization", place, { actor: "admin", expectedVersion: 0, value: 25 });
  assert.equal((await w.work.status(ada)).wakeSchedule, "FREQ=MINUTELY;INTERVAL=25");
});

test("monthly checks keep the 31st across a short month and stay in local working hours across DST", async () => {
  const w = await world({ start: Date.parse("2026-01-31T18:00:00Z"), calendar: { timeZone: "America/New_York", workingDays: [1, 2, 3, 4, 5], hours: [{ start: "09:00", end: "17:00" }] } });
  await w.configuration.change("copilot.agentWakeSchedule", "organization", { organization: "acme" }, { actor: "admin", expectedVersion: 0, value: "FREQ=MONTHLY" });
  const first = await w.work.plan(ada);
  assert.equal(new Date(first!).toISOString().slice(0, 13), "2026-02-02T14");
  const march = await w.work.plan(ada, first!);
  assert.equal(new Date(march!).toISOString().slice(0, 13), "2026-03-31T13");
  const may = await w.work.plan(ada, march!);
  assert.equal(new Date(may!).toISOString().slice(0, 13), "2026-06-01T13");
});

test("wakes keep to working hours, asked of the calendar when it is there, and are spread over the hour (WSA-014, WSA-057)", async () => {
  const plain = await world();
  plain.at("2026-11-24T20:00:00Z");
  await plain.handTask("Look at the inbox.");
  assert.deepEqual(await plain.work.wake({ person: "ada", reason: "schedule" }, wakeOf(ada)), { skipped: "Outside its person's working hours." });
  assert.deepEqual(plain.calls, [], "nothing is done outside working hours");
  const [next] = await plain.waiting();
  assert.ok(next.runAfter! >= Date.parse("2026-11-25T09:00:00Z") && next.runAfter! < Date.parse("2026-11-25T10:00:00Z"), new Date(next.runAfter!).toISOString());
  // A person's own hours from the calendar, in their zone: Tokyo's 09:00 is midnight in UTC.
  const tokyo = await world({ calendar: { timeZone: "Asia/Tokyo", workingDays: [1, 2, 3, 4, 5], hours: [{ start: "09:00", end: "18:00" }] } });
  tokyo.at("2026-11-24T20:00:00Z");
  await tokyo.work.wake({ person: "ada", reason: "schedule" }, wakeOf(ada));
  const [planned] = await tokyo.waiting();
  assert.ok(planned.runAfter! >= Date.parse("2026-11-25T00:00:00Z") && planned.runAfter! < Date.parse("2026-11-25T01:00:00Z"), new Date(planned.runAfter!).toISOString());
  const status = await tokyo.work.status(ada);
  assert.deepEqual([status.hours.source, status.hours.timeZone, status.state], ["calendar", "Asia/Tokyo", "outsideHours"]);

  // Many agents planned at once wake at minutes of their own, not on the hour.
  const spread = await world();
  await spread.configuration.change("copilot.agentWakeMinutes", "organization", { organization: "acme" }, { actor: "admin", expectedVersion: 0, value: 60 });
  const minutes = new Set<number>();
  for (let person = 0; person < 40; person++) {
    const at = await spread.work.plan({ ...ada, actor: { id: `p${person}`, name: `P${person}`, kind: "person" } }, TUESDAY_10, true);
    assert.ok(at! > TUESDAY_10 && at! <= TUESDAY_10 + 60 * 60_000);
    minutes.add(new Date(at!).getUTCMinutes());
  }
  assert.ok(minutes.size >= 20, `40 agents wake at ${minutes.size} different minutes`);
});

test("a weekly Flow triggered during Friday's break delivers one report when work resumes", async t => {
  const documents: Pick<Documents, "metadata"> = { metadata: async (_caller, id) => ({ id, kind: id === "weekly-flow" ? "flow" : "doc", name: id, mine: true }) };
  const w = await world({ documents, start: Date.parse("2026-11-27T15:00:00Z"), holidays: [],
    calendar: { timeZone: "UTC", workingDays: [1, 2, 3, 4, 5], hours: [{ start: "09:00", end: "17:00" }] },
    exceptions: [{ date: "2026-11-27", working: true, hours: [{ start: "09:00", end: "14:45" }, { start: "15:15", end: "17:00" }] }] });
  const time = createTimeService({ clock: { now: () => instant(w.now) } });
  let documentsMade = 0;
  w.registry.register([
    { definition: definitionOf("automation.flow.get", "none"), run: async () => ({ enabled: true, enabledBy: { id: "ada" }, activeRevision: 1 }) },
    { definition: definitionOf("office.document.create", "write"), run: async () => { documentsMade++; return { id: "weekly-report" }; } },
    ...secretaryRoutines({ registry: w.registry, repository: w.repository, work: w.work, tasks: w.tasks, documents, time }),
  ]);
  const trigger = () => w.registry.execute("copilot.routine.weekly", {}, { ...ada, channel: "automation", flowStep: { file: "weekly-flow" } });
  assert.deepEqual(await trigger(), { scheduled: true });
  await trigger();
  await w.turn();
  const opening = Date.parse("2026-11-27T15:15:00Z");
  assert.deepEqual((await w.waiting()).filter(job => job.kind === "copilot.routine.prepare").map(job => job.runAfter), [opening]);
  assert.equal(documentsMade, 0);
  w.at(opening);
  await t.waitFor(async () => {
    await w.turn();
    assert.deepEqual((await w.work.conversation.read(ada)).notices.map(note => note.report?.id), ["weekly-report"]);
  });
  assert.equal(documentsMade, 1);
  w.at("2026-11-27T18:00:00Z");
  assert.deepEqual(await trigger(), { scheduled: false });
});

test("WAT-07 prepares a meeting once, thirty minutes before it, only for an opted-in attendee", async t => {
  const documents: Pick<Documents, "metadata"> = { metadata: async (caller, id) => caller.user === "ada" && id === "brief" ? { id, kind: "smartdoc", name: "Meeting preparation", mine: true } : undefined };
  const w = await world({ documents, start: Date.parse("2026-12-03T09:00:00Z") });
  const time = createTimeService({ clock: { now: () => instant(w.now) } });
  const slot = { event: "meeting", recurrenceId: "Thursday", start: "2026-12-03T10:00:00.000Z" };
  const original = { id: "meeting", title: "Acme", createdBy: "bob", attendees: [{ id: "ada" }], attachments: [] };
  let files = 0;
  w.registry.register([
    { definition: definitionOf("calendar.event.list", "none"), run: async () => ({ occurrences: [{ ...slot, time: { kind: "instant" } }] }) },
    { definition: definitionOf("calendar.event.get", "none"), run: async () => original },
    { definition: definitionOf("office.document.create", "write"), run: async (input, context) => {
      assert.equal(context.actor.id, "ada"); assert.equal(input.kind, "smartdoc"); files++; return { id: "brief" };
    } },
    ...meetingPreparation({ registry: w.registry, repository: w.repository, work: w.work, configuration: w.configuration, tasks: w.tasks, time, documents }),
  ]);
  const call = (id: string, input = {}, context = ada) => w.registry.execute("copilot.meetingprep." + id, input, context);
  assert.deepEqual(await call("settings"), { enabled: false, allowed: true, version: 0, lightweight: false, formatVersion: 0 });
  await call("configure", { enabled: true, expectedVersion: 0 });
  await w.work.wake({ person: "ada", reason: "schedule" }, wakeOf(ada));
  const jobs = (await w.waiting()).filter(task => task.kind === "copilot.meeting.prepare");
  assert.deepEqual(jobs.map(task => task.runAfter), [Date.parse("2026-12-03T09:30:00Z")]);
  assert.doesNotMatch(JSON.stringify(jobs[0].input), /Acme/);
  await w.turn(); assert.equal(files, 0);
  w.at("2026-12-03T09:30:00Z");
  await t.waitFor(async () => { await w.turn(); assert.deepEqual(await call("get", slot), { file: "brief" }); });
  assert.equal(files, 1);
  assert.deepEqual(await call("get", slot, { ...ada, actor: { id: "bob", kind: "person", name: "Bob" } }), {});
  original.attendees = [];
  assert.deepEqual(await call("get", slot), {}, "removing the invite also removes the event's private link");
  await w.configuration.change("copilot.allowMeetingPreparation", "organization", { organization: "acme" }, { value: false, expectedVersion: 0, actor: "admin" });
  await assert.rejects(call("configure", { enabled: true, expectedVersion: 1 }), /administrator/);
  assert.deepEqual(await call("configure", { enabled: false, expectedVersion: 1 }), { enabled: false, allowed: false, version: 2, lightweight: false, formatVersion: 0 });
});

test("a burst of events on one source is taken in one wake, and nobody's agent wakes for what it did itself (WSA-057)", async () => {
  const world_ = await world();
  const subscriber = world_.subscribers.find(each => each.name === "copilot.agent-wakes")!;
  const event = (id: string, change: Partial<EventEnvelope> = {}): EventEnvelope => ({
    specversion: "1.0", id, source: "/workspaces/acme/modules/meet", type: "meet.meeting.ended", subject: "m1", time: new Date(world_.now).toISOString(), datacontenttype: "application/json",
    data: { attendees: ["ada", "bob"] }, typeversion: 1, workspace: "acme", module: "meet", actorid: "grace", actorkind: "person", requestid: id, correlationid: id, ...change,
  });
  assert.deepEqual(concerned(event("x")), ["ada", "bob"]);
  const custom = event("plugin", { data: { reviewer: { id: "ada" }, members: ["observer"], watchers: ["ada", "bob"] } });
  assert.deepEqual(concerned(custom, ["reviewer", "watchers"]), ["ada", "bob"]);
  assert.deepEqual(concerned(event("x", { actorid: "ada" })), ["bob"], "a person's own act does not wake their agent");
  assert.deepEqual(concerned(event("x", { correlationid: "copilot.run:r1" })), [], "nor does what an agent did");
  const ready = event("minutes", { module: "minutes", type: "minutes.summary.ready", actorid: "ada", subject: "summary-1", resourcetype: "minutes.summary", data: { summary: "summary-1", revision: 2, recording: "recording-1" } });
  assert.deepEqual(concerned(ready), ["ada"]);
  assert.deepEqual(concerned({ ...ready, correlationid: "copilot.run:already-handled" }), []);
  assert.deepEqual(concerned({ ...ready, actorkind: "service" }), []);
  assert.deepEqual(concerned({ ...ready, subject: "different" }), []);
  for (let index = 0; index < 12; index++) await subscriber.handle(event(`e${index}`));
  await subscriber.handle(event("e0"));
  assert.equal((await world_.repository.inbox("acme", "ada", 50)).length, 12, "each event once");
  const wakes = await world_.waiting();
  assert.equal(wakes.length, 1, "twelve events in a minute are one wake");
  assert.equal(wakes[0].runAfter, (Math.floor(world_.now / BURST_MS) + 1) * BURST_MS, "taken at the end of the burst's window");
  assert.equal((await world_.repository.inbox("acme", "bob", 50)).length, 0, "bob has no agent yet");
  let allowed = true;
  world_.registry.register([{ definition: definitionOf("minutes.summary.get", "none"), run: async (_input, context) => {
    assert.equal(context.actor.id, "ada");
    if (!allowed) throw new WorkspaceError("forbidden", "Access removed.");
    return { state: "ready", structuredResult: [{ kind: "decision", text: "Use the northern entrance." }] };
  } }]);
  await subscriber.handle(ready);
  await subscriber.handle(ready);
  const privateItems = (await world_.repository.inbox("acme", "ada", 50)).filter(item => item.id === "minutes");
  assert.equal(privateItems.length, 1);
  const prompts: string[] = [];
  world_.script = task => { prompts.push(task.prompt); return []; };
  await world_.work.wake({ person: "ada", reason: "event" }, wakeOf(ada));
  assert.ok(prompts.every(prompt => !prompt.includes("summary-1")), "delivering existing minutes makes no further model call for their content");
  const read = () => world_.work.conversation.read(ada);
  assert.deepEqual((await read()).notices.flatMap(notice => notice.minutes ?? []), [{ recording: "recording-1", points: ["Use the northern entrance."] }]);
  allowed = false;
  assert.ok(!(await read()).notices.some(notice => notice.minutes));
  assert.ok(!(await world_.work.conversation.read({ ...ada, actor: { kind: "person", id: "bob", name: "Bob" } })).notices.length);
});

test("no agent spends past its daily budget; it says so and goes on tomorrow (WSA-015, WAT-18)", async () => {
  const world_ = await world({ triage: false });
  await world_.configuration.change(DAILY_BUDGET_SETTING, "organization", { organization: "acme" }, { value: 3, expectedVersion: 0, actor: "admin" });
  for (let index = 0; index < 5; index++) await world_.handTask(`Task ${index}`, `t${index}`);
  const answer = await world_.work.wake({ person: "ada", reason: "person" }, wakeOf(ada));
  assert.match(String((answer as { skipped?: string }).skipped), /budget of 3 model calls/);
  assert.equal(world_.calls.filter((use) => use === "copilot.autonomous").length, 3, "three calls and not one more");
  assert.deepEqual((await world_.repository.inbox("acme", "ada", 10)).map((entry) => entry.id), ["t3", "t4"], "what was not done waits; what was done is not done twice");
  const status = await world_.work.status(ada);
  assert.deepEqual([status.state, status.budget.used, status.budget.limit], ["outOfBudget", 3, 3]);
  assert.deepEqual(status.failures.map(failure => [failure.kind, failure.budgetPeriod, failure.count]), [["budget", "day", 1]]);
  const daily = await world_.repository.failure("acme", "ada", `budget:${status.budget.day}`);
  assert.ok(daily);
  const { budgetPeriod: _period, ...legacy } = daily;
  await world_.repository.putFailure(legacy);
  assert.equal((await world_.work.status(ada)).failures[0].budgetPeriod, "day");
  assert.ok(world_.told.some(notice => notice.title.id === "copilot.notify.failure.budget"));
  // The next day it goes on with what waited.
  world_.at(TUESDAY_10 + 24 * 60 * 60_000);
  await world_.work.wake({ person: "ada", reason: "person" }, wakeOf(ada));
  assert.equal(world_.calls.length, 5);
  assert.deepEqual(await world_.repository.inbox("acme", "ada", 10), []);
});

test("a monthly refusal keeps the original work for its next scheduled wake without spending a daily call (AGP-073)", async t => {
  let monthlyLimitReached = true;
  const w = await world({ triage: false, beforeModel(input) {
    if (monthlyLimitReached && input.use === "copilot.autonomous")
      throw new WorkspaceError("rate_limited", "The monthly limit is spent.", { detail: { state: "budget", providerContacted: false } });
  } });
  await w.configuration.change(DAILY_BUDGET_SETTING, "organization", { organization: "acme" }, { value: 1, expectedVersion: 0, actor: "admin" });
  const scheduled = await w.work.plan(ada);
  assert.ok(scheduled);
  await w.work.wakeNow(ada, "Prepare the report.");
  await w.turn();
  const pending = await w.repository.inbox("acme", "ada", 10);
  assert.equal(pending.length, 1);
  assert.equal((await w.work.status(ada)).budget.used, 0);
  assert.deepEqual(w.calls, []);
  w.at(scheduled);
  await w.turn();
  const waiting = await w.work.status(ada);
  assert.deepEqual(waiting.failures.map(failure => [failure.kind, failure.budgetPeriod, failure.count]), [["budget", "month", 2]]);
  assert.match(waiting.reason, /monthly limit/);
  assert.deepEqual(w.published.filter(event => event.type === "copilot.agent.failed").map(event => [event.data.kind, event.data.budgetPeriod]), [["budget", "month"]]);
  assert.deepEqual(await w.repository.inbox("acme", "ada", 10), pending);
  assert.ok(waiting.nextWake && waiting.nextWake > scheduled);

  const conversation = await w.runs.start({ prompt: "Can we talk?" }, ada);
  await t.waitFor(async () => assert.equal((await w.runs.read(conversation.id, ada)).state, "done"));
  assert.equal((await w.work.status(ada)).budget.used, 0);
  monthlyLimitReached = false;
  w.at(waiting.nextWake);
  await w.turn();
  assert.deepEqual(w.calls, ["copilot.chat", "copilot.autonomous"]);
  assert.deepEqual(await w.repository.inbox("acme", "ada", 10), []);
  const resumed = await w.work.status(ada);
  assert.equal(resumed.budget.used, 1);
  assert.deepEqual(resumed.failures, []);
  assert.deepEqual((await w.work.conversation.read(ada)).notices.map(notice => notice.kind), ["work"]);
});

test("a monthly refusal notifies once per UTC month, across local midnight and a change of limit", async () => {
  let blocked = true;
  const w = await world({ start: Date.parse("2026-11-30T14:59Z"), timeZone: "Asia/Tokyo", beforeModel() {
    if (blocked) throw new WorkspaceError("rate_limited", "Monthly limit.", { detail: { state: "budget", providerContacted: false } });
  } });
  const person = { ...ada, localization: { ...utc, timeZone: "Asia/Tokyo" } };
  const wake = () => w.work.wake({ person: "ada", reason: "person" }, wakeOf(person));
  const notices = () => w.told.filter(notice => notice.title.id === "copilot.notify.failure.monthlyBudget");
  await w.handTask("Prepare the slides.");
  await wake();
  w.at("2026-11-30T15:01Z");
  await wake();
  assert.equal(notices().length, 1, "December started for this person, while the UTC budget still belongs to November");
  assert.match(notificationTexts["en-US"][notices()[0].title.id], /monthly AI budget/);
  assert.match(notificationTexts["zh-CN"][notices()[0].title.id], /本月 AI 预算/);
  w.at("2026-12-01T00:01Z");
  await wake();
  assert.equal(notices().length, 2);
  assert.equal(new Set(notices().map(notice => notice.key)).size, 2);
  blocked = false;
  await wake();
  assert.deepEqual((await w.work.status(person)).failures, []);
  blocked = true;
  await w.handTask("Prepare another set.");
  await wake();
  assert.equal(notices().length, 2, "the employee already received December's notice");
});

test("a late refusal refunds only its original local day and a provider already contacted keeps its daily call", async t => {
  let release: (() => void) | undefined;
  let attempts = 0;
  const w = await world({ start: Date.parse("2026-11-24T14:59Z"), beforeModel: async () => {
    if (++attempts === 1) {
      await new Promise<void>(resolve => { release = resolve; });
      throw new WorkspaceError("rate_limited", "Stopped before dispatch.", { detail: { state: "budget", providerContacted: false } });
    }
    if (attempts === 3) throw new WorkspaceError("rate_limited", "Fallback refused after the first provider.", { detail: { state: "budget", providerContacted: true } });
  } });
  const person = { ...ada, localization: { ...utc, timeZone: "Asia/Tokyo" } };
  const generate = () => w.work.budgeted.generate({ use: "copilot.autonomous", messages: [{ role: "user", content: "Check my report." }] }, person);
  const previous = generate();
  await t.waitFor(() => assert.ok(release));
  w.at("2026-11-24T15:01Z");
  await generate();
  release!();
  await assert.rejects(previous, /Stopped before dispatch/);
  assert.equal((await w.work.status(person)).budget.used, 1, "yesterday's refusal cannot refund today's actual call");
  await assert.rejects(generate(), /Fallback refused/);
  assert.equal((await w.work.status(person)).budget.used, 2);
});

test("a model connection that is down is retried with backoff, said once, and nothing is lost when it returns (WAT-21)", async () => {
  const world_ = await world({ triage: false });
  await world_.handTask("Prepare the Acme brief.", "t1");
  world_.down = true;
  for (let attempt = 1; attempt <= 4; attempt++) {
    await assert.rejects(world_.work.wake({ person: "ada", reason: "person" }, wakeOf(ada)), (error) => error instanceof RetryLater && error.unavailable);
  }
  const [failure] = (await world_.work.status(ada)).failures;
  assert.deepEqual([failure.kind, failure.count, failure.code], ["modelUnavailable", 4, "unavailable"]);
  assert.equal(world_.told.filter((request) => request.title.id === "copilot.notify.failure.modelUnavailable").length, 1, "one notice, not one per wake");
  assert.equal(world_.published.filter((event) => event.type === "copilot.agent.failed").length, 1);
  assert.deepEqual((await world_.repository.inbox("acme", "ada", 10)).map((entry) => entry.id), ["t1"], "the task still waits");
  world_.down = false;
  await world_.work.wake({ person: "ada", reason: "person" }, wakeOf(ada));
  assert.deepEqual(await world_.repository.inbox("acme", "ada", 10), []);
  assert.deepEqual((await world_.work.status(ada)).failures, [], "resolved once the connection is back");
});

test("a routine that loses access says so once with a button, is paused after five failures, and resumes when access is back (WAT-20, WSA-017)", async () => {
  const world_ = await world();
  let readable = false;
  let runs = 0;
  world_.work.routine({
    id: "weeklyReport", due: () => true,
    async run() {
      runs++;
      if (!readable) throw new WorkFailure("noAccess", "forbidden", "Mochi can no longer read Sales 2026; ask for access.", { subject: "Sales 2026", action: { kind: "requestAccess", resource: { workspace: "acme", type: "drive.file", id: "sales" } } });
    },
    probe: async () => readable,
  });
  for (let week = 0; week < 5; week++) await world_.scheduledWake();
  const [failure] = (await world_.work.status(ada)).failures;
  assert.deepEqual([failure.kind, failure.subject, failure.count, failure.paused, failure.routine, failure.action?.kind], ["noAccess", "Sales 2026", 5, true, "weeklyReport", "requestAccess"]);
  assert.equal(world_.told.length, 1, "one notification for the cause");
  assert.deepEqual(world_.told[0].title, { id: "copilot.notify.failure.noAccess", params: { agent: world_.agent.name, subject: "Sales 2026" } });
  await world_.scheduledWake();
  assert.equal(runs, 5, "a paused routine does not run");
  readable = true;
  await world_.scheduledWake();
  assert.deepEqual((await world_.work.status(ada)).failures, [], "access given back resumes it");
  await world_.scheduledWake();
  assert.equal(runs, 6);
});

test("what the agent may not do directly is a request its person decides, and its task runs the act once on approval; an agent never decides it (WAT-12, WSA-012, WSA-066, AP3)", async () => {
  const world_ = await world({ triage: false });
  // Under For me, speaking for Ada in Chat is proposed; her own to-do is done.
  world_.script = () => [{ capability: "chat.message.send", input: { space: "team", text: "The deck is ready." } }, { capability: "todos.item.create", input: { title: "Send the deck" } }];
  await world_.handTask("Tell the team the deck is ready.");
  await world_.work.wake({ person: "ada", reason: "person" }, wakeOf(ada));
  assert.deepEqual(world_.executed.map((call) => [call.id, call.agent]), [["todos.item.create", world_.agent.id]], "only what affects Ada alone was done, by her agent");
  const signedIn: ExecutionContext = { ...ada, channel: "page" };
  const [asked] = await world_.requests.list(signedIn, { role: "decider" });
  assert.deepEqual([asked.kind, asked.capability, asked.app, asked.rule?.key, asked.mayDecide], ["confirmation", "chat.message.send", { client: `agent:${world_.agent.id}`, name: `${world_.agent.name} · Ada's agent` }, "copilot.agentAutonomy", true]);
  assert.equal((await world_.work.status(ada)).waiting, 1);
  const activity = await world_.work.activities(ada, {});
  assert.deepEqual(activity.map((entry) => [entry.capability, entry.outcome, entry.confirmation ?? null]).sort(), [["chat.message.send", "proposed", asked.id], ["todos.item.create", "done", null]]);
  // Its task waits for the decision.
  await world_.turn();
  const [task] = await world_.tasks.list({ workspace: "acme", queue: QUEUE, states: ["waiting"], limit: 10 }).then((found) => found.filter((entry) => entry.kind === PROPOSAL));
  assert.equal(task?.waitingFor, `A decision on request ${asked.id}.`);

  // The agent, an app and another person do not decide it; its person does, and the act runs once as her agent.
  const asAgent = { ...signedIn, actor: { ...ada.actor, agent: { id: world_.agent.id, name: "Mochi · Ada's agent" } } };
  await assert.rejects(world_.requests.decide(asAgent, asked.id, "approve"), (error: WorkspaceError) => error.code === "forbidden");
  await assert.rejects(world_.requests.decide({ ...signedIn, delegation: { client: "assistant", name: "Assistant", grant: "g1" } }, asked.id, "approve"), (error: WorkspaceError) => error.code === "forbidden" || error.code === "not_found");
  await assert.rejects(world_.requests.decide({ ...signedIn, actor: { id: "bob", name: "Bob", kind: "person" } }, asked.id, "approve"), (error: WorkspaceError) => error.code === "not_found");
  await world_.requests.decide(signedIn, asked.id, "approve");
  await world_.requests.decide(signedIn, asked.id, "approve");
  await world_.turn();
  await world_.turn();
  assert.deepEqual(world_.executed.filter((call) => call.id === "chat.message.send"), [{ id: "chat.message.send", input: { space: "team", text: "The deck is ready." }, actor: "ada", agent: world_.agent.id }], "approved twice, it ran once");
  assert.equal((await world_.tasks.get(task.id))?.state, "done");
  assert.equal(world_.ownWork.at(-1), "chat.message.send", "the approved act is named as the agent's work on its own");
  assert.ok((await world_.work.activities(ada, {})).some((entry) => entry.capability === "chat.message.send" && entry.outcome === "done" && entry.confirmation === asked.id));

  // Declined, its task fails with the reason, and nothing is sent.
  await world_.handTask("Tell the team again.");
  await world_.work.wake({ person: "ada", reason: "person" }, wakeOf(ada));
  const [again] = await world_.requests.list(signedIn, { role: "decider" });
  await world_.requests.decide(signedIn, again.id, "decline", "Not now");
  await world_.turn();
  const declined = (await world_.tasks.list({ workspace: "acme", queue: QUEUE, states: ["failed"], limit: 10 })).find((entry) => entry.kind === PROPOSAL);
  assert.equal(declined?.error?.message, `Request ${again.id} was declined: Not now`);

  // A rule that forbids it by the time it is approved refuses the act, with the rule.
  const later = await world_.work.propose(ada, { capability: "chat.message.send", input: { space: "team", text: "Later." }, effect: "write", why: "Speaking in Chat asks first.", source: { kind: "schedule" } });
  await world_.choose("copilot.agentSpeaksChat", "forbidden");
  await world_.requests.decide(signedIn, later.request, "approve");
  await world_.turn();
  await world_.turn();
  assert.equal((await world_.tasks.get(later.task!))?.state, "failed");
  assert.equal(world_.executed.filter((call) => call.id === "chat.message.send").length, 1);
  // One nobody decides within its life lapses, and its task fails saying so.
  const old = await world_.work.propose(ada, { capability: "reports.report.send", input: { to: "team" }, effect: "write", why: "Reports go out on Fridays.", source: { kind: "schedule" } });
  world_.at(world_.now + 8 * 24 * 60 * 60_000);
  await world_.requests.sweep();
  await world_.turn();
  assert.match((await world_.tasks.get(old.task!))?.error?.message ?? "", /lapsed/);
});

test("what the agent made is noted with where it lives, for its person's activity and for what it made (WAT-13, WSA-013)", async () => {
  const world_ = await world({ triage: false });
  // With For me and others, a block in Ada's calendar is done directly.
  await world_.choose("copilot.agentAutonomy", "forMeAndOthers");
  world_.script = () => [{ capability: "calendar.event.create", input: { title: "Focus", time: {} } }, { capability: "todos.item.create", input: { title: "Read the brief" } }];
  await world_.handTask("Plan time for the brief.");
  await world_.work.wake({ person: "ada", reason: "person" }, wakeOf(ada));
  const made = (await world_.work.activities(ada, {})).filter((entry) => entry.outcome === "done");
  assert.deepEqual(made.map((entry) => [entry.capability, entry.resource?.id]).sort(), [["calendar.event.create", "calendar.event.create:1"], ["todos.item.create", "todos.item.create:2"]]);
  assert.equal((await world_.work.status(ada)).outputs.length, 2, "both are outputs, opened where they live");
  // Undoing is done in My agents, by the undo each capability declares: nothing here undoes. Told of it, what the
  // agent made of that resource is no longer listed as made.
  assert.equal("undo" in world_.work, false);
  assert.ok(made.every((entry) => !("undo" in entry) && !("request" in entry)));
  await world_.work.undone("acme", "ada", "calendar.event.create:1", world_.now);
  await world_.work.undone("acme", "bob", "todos.item.create:2", world_.now);
  assert.deepEqual((await world_.work.status(ada)).outputs.map((entry) => entry.capability), ["todos.item.create"]);
});

test("what a copy made is named by its returned id, and only when the copy is the act that was done", async () => {
  const copy = definitionOf("drive.file.copy", "write");
  const remove = definitionOf("drive.file.trash", "write");
  copy.input = { type: "object", properties: { id: { type: "string" }, duplicate: { type: "boolean" } } };
  copy.acts = [{ act: "copy", resource: "drive.file", undo: remove.id }];
  remove.input = { type: "object", properties: { id: { type: "string" } }, required: ["id"] };
  const { work } = await world({ definitions: [copy, remove] });
  const entry = { capability: copy.id, effect: copy.effect, outcome: "done", source: { kind: "person" }, input: { id: "original" } } as const;
  assert.equal((await work.record(ada, entry))?.resource, undefined);
  const copied = await work.record(ada, { ...entry, output: { id: "copy" }, request: "r-1" });
  assert.deepEqual([copied?.resource, copied?.request], [{ workspace: "acme", type: "drive.file", id: "copy" }, "r-1"]);
  copy.acts = [
    { act: "read", resource: "drive.file" },
    { act: "copy", resource: "drive.file", when: "duplicate", undo: remove.id },
  ];
  const conditional = await work.record(ada, { ...entry, input: { ...entry.input, duplicate: true }, output: { id: "copy" } });
  assert.equal(conditional?.resource?.id, "copy");
  assert.equal((await work.record(ada, { ...entry, output: { id: "copy" } }))?.resource, undefined);
});

test("a stop ends the agent's run within five seconds and nothing more is sent; it holds until resumed (WAT-10, WSA-032)", async () => {
  const world_ = await world({ triage: false });
  let release = () => {};
  world_.holds.set("reports.report.send", new Promise<void>((resolve) => { release = resolve; }));
  world_.script = () => [{ capability: "reports.report.send", input: { to: "grace", part: 1 } }, { capability: "reports.report.send", input: { to: "grace", part: 2 } }];
  await world_.choose("copilot.agentAutonomy", "forMeAndOthers");
  await world_.handTask("Send the weekly report.");
  const waking = world_.work.wake({ person: "ada", reason: "person" }, wakeOf(ada));
  while (!world_.executed.length) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal((await world_.work.status(ada)).state, "working");
  const started = Date.now();
  await world_.work.stop(ada);
  await waking;
  assert.ok(Date.now() - started < 5000, `stopped in ${Date.now() - started} ms`);
  release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(world_.executed.map((call) => call.input), [{ to: "grace", part: 1 }], "the second part is never sent");
  const status = await world_.work.status(ada);
  assert.deepEqual([status.state, status.current], ["stopped", []]);
  // While stopped it wakes for nothing, and the gate refuses any call its work would still make.
  await world_.handTask("Send it again.");
  assert.match(String((await world_.work.wake({ person: "ada", reason: "person" }, wakeOf(ada)) as { skipped: string }).skipped), /Stopped by its person/);
  assert.equal(await world_.work.halted("acme", "ada", world_.now, true), "Its person stopped the agent: it makes no more calls.");
  assert.equal(await world_.work.halted("acme", "ada", world_.now + 1, false), undefined, "a conversation started after the stop is its person asking again");
  assert.ok(world_.published.some((event) => event.type === "copilot.agent.stopped"));
  // An administrator's stop of another person needs the role; resuming plans the next wake.
  await assert.rejects(world_.work.stop({ ...ada, actor: { id: "bob", name: "Bob", kind: "person" } }, { person: "ada" }), /owners and administrators/);
  await world_.work.resume(ada);
  assert.equal((await world_.work.status(ada)).stoppedAt, undefined);
  assert.equal((await world_.tasks.list({ workspace: "acme", queue: QUEUE, states: ["queued"], limit: 10 })).filter((task) => task.kind === WAKE).length, 1);
});

test("the conversation and the background run at once, and neither holds the other (WAT-02, WSA-003)", async () => {
  const world_ = await world({ triage: false });
  let release = () => {};
  world_.holds.set("todos.item.create", new Promise<void>((resolve) => { release = resolve; }));
  world_.script = (task) => task.use === "copilot.autonomous" ? [{ capability: "todos.item.create", input: { title: "Draft the brief" } }] : [{ capability: "calendar.event.create", input: { title: "Moved", time: {} } }];
  await world_.choose("copilot.agentAutonomy", "forMeAndOthers");
  await world_.handTask("Prepare the Acme brief.");
  const background = world_.work.wake({ person: "ada", reason: "person" }, wakeOf(ada));
  while (!world_.executed.length) await new Promise((resolve) => setTimeout(resolve, 5));
  const [current] = (await world_.work.status(ada)).current;
  assert.equal(current.prompt, "Prepare the Acme brief.");
  // Meanwhile Ada asks in Copilot: her conversation runs and acts while the background work waits on its call.
  const asked = await world_.runs.start({ prompt: "Move my 15:00 block." }, ada);
  for (let tries = 0; tries < 200 && (await world_.runs.read(asked.id, ada)).state === "running"; tries++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal((await world_.runs.read(asked.id, ada)).state, "done");
  release();
  await background;
  assert.deepEqual(world_.executed.map((call) => call.id).sort(), ["calendar.event.create", "todos.item.create"]);
  assert.deepEqual((await world_.runs.read(current.run, ada)).state, "done", "the background run is the person's to read");
  assert.deepEqual((await world_.runs.sessions(ada, 10)).length, 1, "the agent's own work is not among the conversations");
});

for (const interrupt of ["before checkpoint", "after checkpoint"] as const) test(`a first-hour worker interrupted ${interrupt} recovers the original request after the deadline`, async () => {
  let mine = true;
  const w = await world({ definitions: [definitionOf("drive.file.update", "write")], documents: {
    metadata: async (_caller, id) => ({ id, kind: "upload", name: "Report.txt", mine }),
  } });
  await w.choose("copilot.agentProactive", true);
  const run = w.kinds.get("copilot.upload.propose")!.run;
  const input = { id: "file", event: "upload", happened: w.now };
  const task = { ...wakeOf(ada), task: { ...wakeOf(ada).task, id: "first-hour-task", createdAt: w.now, attempts: 1 } };
  let checkpoint: unknown;
  await assert.rejects(run(input, { ...task, saveCheckpoint: async value => {
    if (interrupt === "after checkpoint") checkpoint = value;
    throw new Error("Interrupted test worker");
  } }), /Interrupted test worker/);
  const [asked] = await w.requests.list(ada, { role: "decider" });
  assert.equal(asked.capability, "drive.file.update");
  assert.deepEqual(await w.repository.activities("acme", "ada", { limit: 10 }), []);
  w.at(w.now + 60 * 60_000);
  mine = interrupt === "after checkpoint";
  const retry = { ...task, checkpoint, task: { ...task.task, attempts: 2 } };
  await run(input, retry);
  await run(input, retry);
  const history = await w.repository.activities("acme", "ada", { limit: 10 });
  assert.deepEqual(history.map(entry => entry.confirmation), [asked.id]);
  assert.equal((await w.requests.standing(asked.id))?.state, mine ? "waiting" : "cancelled");
  assert.equal((await w.repository.work("acme", "ada"))?.firstHourRequest, asked.id);
  assert.equal(w.executed.length, 0);
  assert.equal(w.calls.length, 0);
});

function uploaded(id: string, time: number): EventEnvelope {
  return { specversion: "1.0", id: `saved-${id}`, source: "/workspaces/acme/modules/files", type: "files.file.saved", subject: id,
    time: new Date(time).toISOString(), datacontenttype: "application/json", data: { id, kind: "upload", personalUpload: true },
    typeversion: 1, workspace: "acme", module: "files", actorid: "ada", actorkind: "person", requestid: id, correlationid: id };
}
const uploadOptions: Options = {
  definitions: [definitionOf("drive.file.update", "write")],
  documents: { metadata: async (_caller, id) => ({ id, kind: "upload", name: "Report.txt", mine: true }) },
};

test("first-hour admission uses the person's local morning and an off-hours file does not claim the only proposal", async () => {
  const w = await world({ ...uploadOptions, start: Date.parse("2026-12-01T08:50:00+09:00"), timeZone: "Asia/Tokyo" });
  await w.choose("copilot.agentProactive", true);
  const subscriber = w.subscribers.find(each => each.name === "copilot.first-hour-upload")!;
  await subscriber.handle(uploaded("early", w.now));
  assert.deepEqual(await w.waiting(), []);
  w.at(w.now + 15 * 60_000);
  await subscriber.handle(uploaded("morning", w.now));
  await w.turn();
  const [asked] = await w.requests.list(ada, { role: "decider" });
  assert.deepEqual(asked.input, { id: "morning", starred: true });
  assert.deepEqual(w.calls, []);
});

test("an invited partner reaching their shared place proposes one joint task, with consent and current access checked again", async () => {
  let accessible = true;
  const destination = { type: "drive.file" as const, id: "shared-doc" };
  const w = await world({ partner: async (workspace, invitee, event) => workspace === "acme" && invitee === "bob" && event === "accepted-arrival" && accessible ? { inviter: "ada", destination } : undefined });
  const arrival = { ...uploaded("fixture", w.now), id: "accepted-arrival", type: "organization.invitation.entered", module: "organization", subject: "bob", actorid: "bob", data: { member: "bob" } };
  const notify = w.subscribers.find(each => each.name === "copilot.invited-partner")!;
  await notify.handle(arrival);
  assert.equal((await w.waiting()).some(task => task.kind === "copilot.partner.propose"), false);
  await w.choose("copilot.agentProactive", true);
  await notify.handle(arrival);
  await notify.handle(arrival);
  const queued = (await w.waiting()).filter(task => task.kind === "copilot.partner.propose");
  assert.equal(queued.length, 1);
  const task = queued[0];
  await w.kinds.get(task.kind)!.run(task.input, { ...wakeOf(ada), task });
  const [asked] = await w.requests.list(ada, { role: "decider" });
  assert.equal(asked.capability, "todos.item.create");
  assert.deepEqual(w.executed, []);
  assert.equal((await w.repository.work("acme", "ada"))?.firstHourRequest, undefined);
  const proposal = (await w.waiting()).find(each => each.kind === PROPOSAL)!;
  assert.deepEqual((proposal.input as { input: { source: unknown; related: string[] } }).input.source, destination);
  assert.deepEqual((proposal.input as { input: { related: string[] } }).input.related, ["bob"]);
  await w.requests.decide(ada, asked.id, "approve");
  accessible = false;
  await assert.rejects(w.kinds.get(PROPOSAL)!.run(proposal.input, { ...wakeOf({ ...ada, actor: proposal.actor }), task: proposal }), /no longer open/);
  assert.deepEqual(w.executed, []);
});

test("a first-hour offer needs the person's prior opt-in, a ready model, a real upload and time remaining", async () => {
  const w = await world(uploadOptions);
  const subscriber = w.subscribers.find(each => each.name === "copilot.first-hour-upload")!;
  const before = uploaded("before", w.now);
  await subscriber.handle(before);
  assert.deepEqual(await w.waiting(), [], "the inherited setting does not opt anyone in");
  w.at(w.now + 1000);
  await w.choose("copilot.agentProactive", true);
  await subscriber.handle(before);
  const saved = uploaded("after", w.now);
  assert.equal(await subscriber.wants!({ ...saved, data: { id: "after", kind: "upload" } }), false);
  assert.equal(await subscriber.wants!({ ...saved, actorkind: "program" }), false);
  w.configured.delete("copilot.autonomous");
  await subscriber.handle(saved);
  w.configured.add("copilot.autonomous");
  w.at(w.now + 59 * 60_000 + 59_000);
  await subscriber.handle(saved);
  await w.turn();
  assert.deepEqual(await w.waiting(), []);
  assert.deepEqual(await w.requests.list(ada, { role: "decider" }), []);
  assert.deepEqual(await w.repository.activities("acme", "ada", { limit: 10 }), []);
  assert.deepEqual(w.calls, []);
});

test("an installed calendar which cannot confirm today's working time leaves the first-hour offer unclaimed", async () => {
  const w = await world({ ...uploadOptions, calendar: { timeZone: "UTC", workingDays: [2], hours: [{ start: "09:00", end: "17:00" }] } });
  await w.choose("copilot.agentProactive", true);
  const subscriber = w.subscribers.find(each => each.name === "copilot.first-hour-upload")!;
  await assert.rejects(subscriber.handle(uploaded("report", w.now)), /calendar.businesscalendar.get/);
  assert.deepEqual(await w.waiting(), []);
  assert.deepEqual(await w.requests.list(ada, { role: "decider" }), []);
});

test("a holiday in the person's business calendar suppresses the first-hour offer", async () => {
  const w = await world({ ...uploadOptions, calendar: { timeZone: "UTC", workingDays: [2], hours: [{ start: "09:00", end: "17:00" }] },
    holidays: [{ date: "2026-11-24", name: "Office closed" }] });
  await w.choose("copilot.agentProactive", true);
  await w.subscribers.find(each => each.name === "copilot.first-hour-upload")!.handle(uploaded("holiday", w.now));
  assert.deepEqual(await w.waiting(), []);
  assert.deepEqual(await w.requests.list(ada, { role: "decider" }), []);
});

test("a first-hour worker interrupted after Drive saved the star replays its receipt and records success once", async () => {
  let starred = false;
  let interrupt = true;
  const w = await world({ ...uploadOptions,
    documents: { metadata: async (_caller, id) => ({ id, kind: "upload", name: "Report.txt", mine: true, starred }) },
    star() { starred = true; },
    beforeDone() { if (interrupt) throw new Error("Interrupted before recording success"); },
  });
  await w.choose("copilot.agentProactive", true);
  const subscriber = w.subscribers.find(each => each.name === "copilot.first-hour-upload")!;
  await subscriber.handle(uploaded("mine", w.now));
  await w.turn();
  const [asked] = await w.requests.list(ada, { role: "decider" });
  const proposal = (await w.waiting()).find(entry => entry.kind === PROPOSAL)!;
  await w.requests.decide(ada, asked.id, "approve");
  const execute = w.kinds.get(PROPOSAL)!.run;
  const run = { ...wakeOf({ ...ada, actor: proposal.actor, correlationId: proposal.correlationId }), task: proposal };
  await assert.rejects(execute(proposal.input, run), /Interrupted before recording success/);
  assert.equal(starred, true);
  assert.equal(typeof (await w.requests.get(ada, asked.id)).usedAt, "number");
  interrupt = false;
  await execute(proposal.input, run);
  await execute(proposal.input, run);
  assert.deepEqual(w.executed.map(call => call.id), ["drive.file.update"]);
  assert.deepEqual((await w.repository.activities("acme", "ada", { limit: 10 })).map(entry => entry.outcome).sort(), ["done", "proposed"]);
});

test("the first-hour setup offer waits for personal opt-in and creates one document only on approval", async () => {
  const w = await world({ definitions: [definitionOf("office.document.create", "write")] });
  const subscriber = w.subscribers.find(each => each.name === "copilot.first-hour-note")!;
  const event = { ...uploaded("consent", w.now), module: "copilot", type: "copilot.policy.changed",
    data: { scope: "person", rules: ["copilot.agentProactive"], user: "ada" } };
  await subscriber.handle(event);
  assert.deepEqual(await w.waiting(), []);
  await w.choose("copilot.agentProactive", true);
  await subscriber.handle({ ...event, data: { ...event.data, user: "another-member" } });
  assert.deepEqual(await w.waiting(), []);
  await subscriber.handle(event);
  await subscriber.handle(event);
  const [timer] = await w.waiting();
  assert.equal(timer.kind, "copilot.first-hour.check");
  assert.equal(timer.runAfter, w.now + 60_000);
  w.at(timer.runAfter);
  await w.kinds.get(timer.kind)!.run(timer.input, wakeOf(ada));
  const note = (await w.waiting()).find(task => task.kind === "copilot.upload.propose")!;
  await w.kinds.get(note.kind)!.run(note.input, { ...wakeOf(ada), task: note });
  const proposal = (await w.waiting()).find(task => task.kind === PROPOSAL)!;
  const [asked] = await w.requests.list(ada, { role: "decider" });
  assert.equal(asked.capability, "office.document.create");
  assert.equal(w.executed.length, 0);
  await w.requests.decide(ada, asked.id, "approve");
  await w.kinds.get(PROPOSAL)!.run(proposal.input, { ...wakeOf({ ...ada, actor: proposal.actor, correlationId: proposal.correlationId }), task: proposal });
  assert.deepEqual(w.executed.map(each => each.id), ["office.document.create"]);
});

test("the note and an upload reserve a single first-hour task in either order", async () => {
  for (const noteFirst of [true, false]) {
    const w = await world({ ...uploadOptions, definitions: [...uploadOptions.definitions!, definitionOf("office.document.create", "write")] });
    await w.choose("copilot.agentProactive", true);
    const uploadedFile = uploaded("mine", w.now);
    const noteInput = { note: "copilot.policy.changed", event: "consent", happened: w.now };
    const offerNote = () => w.kinds.get("copilot.first-hour.check")!.run(noteInput, wakeOf(ada));
    const offerUpload = () => w.subscribers.find(each => each.name === "copilot.first-hour-upload")!.handle(uploadedFile);
    if (noteFirst) { await offerNote(); await offerUpload(); } else { await offerUpload(); await offerNote(); }
    const reserved = (await w.waiting()).filter(task => task.kind === "copilot.upload.propose");
    assert.equal(reserved.length, 1);
    assert.equal("note" in (reserved[0].input as object), noteFirst);
  }
});

test("a model withdrawn during the grace period leaves the first-hour offer unclaimed", async () => {
  const w = await world({ definitions: [definitionOf("office.document.create", "write")] });
  await w.choose("copilot.agentProactive", true);
  w.configured.delete("copilot.autonomous");
  await w.kinds.get("copilot.first-hour.check")!.run({ note: "copilot.policy.changed", event: "consent", happened: w.now }, wakeOf(ada));
  assert.deepEqual(await w.waiting(), []);
});

test("revocation between reservation and execution leaves a later opted-in upload eligible exactly once", async () => {
  const w = await world({ ...uploadOptions, definitions: [...uploadOptions.definitions!, definitionOf("office.document.create", "write")] });
  const place = { organization: "acme", user: "ada" };
  await w.choose("copilot.agentProactive", true);
  const note = { note: "copilot.policy.changed", event: "first-consent", happened: w.now };
  await w.kinds.get("copilot.first-hour.check")!.run(note, wakeOf(ada));
  await w.configuration.change("copilot.agentProactive", "user", place, { value: false, expectedVersion: 1, actor: "ada" });
  await w.turn();
  assert.equal((await w.requests.list(ada, { role: "decider" })).length, 0);

  w.at(w.now + 2_000);
  await w.configuration.change("copilot.agentProactive", "user", place, { value: true, expectedVersion: 2, actor: "ada" });
  const source = uploaded("later", w.now);
  const uploads = w.subscribers.find(each => each.name === "copilot.first-hour-upload")!;
  await Promise.all([uploads.handle(source), uploads.handle(source)]);
  const reserved = (await w.waiting()).filter(task => task.kind === "copilot.upload.propose");
  assert.equal(reserved.length, 1);
  await w.turn();
  const requests = await w.requests.list(ada, { role: "decider" });
  assert.deepEqual(requests.map(each => each.input), [{ id: "later", starred: true }]);
});

test("a private agent callback needs its employee's matching time and current opt-in; it survives refresh and is erased with the thread", async () => {
  const w = await world();
  const chat = w.work.conversation;
  const initial = await chat.read(ada);
  assert.deepEqual(initial.calling, { enabled: false, onProposal: false, version: 0 });
  assert.deepEqual((await w.runs.session(initial.session, ada)).turns, []);
  assert.equal(await w.repository.session(ada.workspace, initial.session), undefined);
  const other = { ...ada, actor: { ...ada.actor, id: "grace" } };
  await assert.rejects(w.runs.start({ session: initial.session, prompt: "Claim that conversation." }, other), /no such private conversation/);
  await assert.rejects(chat.configure({ ...ada, role: "admin", delegation: { client: "console", name: "Console", grant: "g" } }, { enabled: true, onProposal: true, expectedVersion: 0 }), /no such private conversation/);
  const canceled = w.now + 1000;
  await chat.configure(ada, { enabled: true, onProposal: false, at: canceled, expectedVersion: 0 });
  const at = canceled + 10_000;
  await chat.configure(ada, { enabled: true, onProposal: false, at, expectedVersion: 1 });
  w.at(canceled);
  await w.turn();
  assert.equal((await chat.read(ada)).notices.length, 0);
  w.at(at);
  await w.turn();
  const called = await chat.read(ada);
  const id = called.invitation!.id;
  assert.deepEqual([called.session, called.notices[0].id, called.invitation!.state], [initial.session, id, "ringing"]);
  assert.equal((await chat.read(other)).invitation, undefined);
  assert.equal((await chat.read({ ...ada, workspace: "another" })).invitation, undefined);
  await assert.rejects(chat.respond(other, id, "accept"), /no such call/);
  assert.equal((await chat.respond(ada, id, "accept")).state, "accepted");
  assert.deepEqual(await chat.respond(ada, id, "accept"), (await chat.read(ada)).invitation);
  await assert.rejects(chat.respond(ada, id, "decline"), /already changed/);
  assert.equal((await chat.respond(ada, id, "end")).state, "ended");
  await w.runs.removeSession(initial.session, ada);
  assert.deepEqual((await chat.read(ada)).notices, []);
  assert.equal((await chat.read(ada)).invitation, undefined);
  const scheduled = w.kinds.get("copilot.agent.callback")!;
  await scheduled.run({ person: "ada", version: 2, at }, wakeOf(ada));
  assert.deepEqual((await chat.read(ada)).notices, []);
  const next = at + 20_000;
  await chat.configure(ada, { enabled: false, onProposal: true, at: next, expectedVersion: 2 });
  w.at(next);
  await w.turn();
  assert.equal((await chat.read(ada)).notices.length, 1);
  assert.equal((await chat.read(ada)).invitation, undefined);
});

test("a matched proposal rule rings once for its waiting approval; accepting a call does not approve the work", async () => {
  const w = await world();
  const { conversation } = w.work;
  await conversation.configure(ada, { enabled: true, onProposal: true, expectedVersion: 0 });
  await w.work.record(ada, { capability: "todos.item.create", effect: "write", outcome: "done", source: { kind: "event", id: "an-event" }, request: "receipt" });
  assert.equal((await conversation.read(ada)).invitation, undefined);
  const proposal = await w.work.propose(ada, { capability: "todos.item.create", input: { title: "A private to-do" }, effect: "write", why: "Prepare for tomorrow.", source: { kind: "event", id: "second-event" } });
  const offered = await conversation.read(ada);
  assert.equal(offered.invitation?.state, "ringing");
  assert.equal(offered.notices.find(n => n.kind === "proposal")?.request, proposal.request);
  assert.equal((await conversation.respond(ada, offered.invitation!.id, "accept")).state, "accepted");
  w.at(w.now + 1000);
  const later = await w.work.propose(ada, { capability: "todos.item.create", input: { title: "A later to-do" }, effect: "write", why: "Prepare a different task.", source: { kind: "event", id: "later-event" } });
  const duringCall = await conversation.context(ada);
  assert.ok(duringCall.includes(proposal.request));
  assert.ok(!duringCall.includes(later.request));
  assert.equal((await w.requests.get(ada, proposal.request)).state, "waiting");
  assert.deepEqual(w.executed, []);
  await w.choose("copilot.agentProactive", false);
  assert.equal((await conversation.read(ada)).invitation?.state, "ended");
  await assert.rejects(conversation.respond(ada, offered.invitation!.id, "accept"), /already changed/);
});

test("Round 1 Findings #3, #4, #5: guest wake refusal, locked-schedule enforcement, cross-setting ancestor department locks, and dept agentWakeMinMinutes floor guard", async () => {
  const deptChains: Record<string, string[]> = {
    "dept-root": ["dept-root"],
    "dept-child": ["dept-root", "dept-child"],
  };
  const configRepository = memoryConfig();
  const configuration = createConfiguration({
    now: () => TUESDAY_10,
    definitions: [...policySettings, ...workSettings, ...meetingPrepSettings],
    repository: configRepository,
    secrets: sealedSecrets(configRepository, Buffer.alloc(32)),
    deployment: { values: new Map(), unknown: [] },
    departmentChainOf: async (_org, target) => target.department ? (deptChains[target.department] ?? [target.department]) : [],
  });
  configuration.onChange("copilot", async (scope, at, changes, reader) => {
    await validateWakeChange(scope, at, changes, reader);
  });

  const w = await world();
  const guest: ExecutionContext = { ...ada, role: "guest", actor: { id: "guest1", name: "Guest", kind: "person" } };

  // Finding #3: Guest is refused wakeSettings, setPersonalWake, and previewWake(scope="person"),
  // AND copilot.wake.{get,set} availability guards hide them from guests.
  await assert.rejects(w.work.wakeSettings(guest), /Guests/);
  await assert.rejects(w.work.setPersonalWake(guest, { wakeMinutes: 30, expectedVersion: 0 }), /Guests/);
  await assert.rejects(w.work.previewWake(guest, { scope: "person", wakeMinutes: 30 }), /Guests/);
  const caps = workCapabilities(w.work, {} as never);
  const wakeGet = caps.find((c) => c.definition.id === "copilot.wake.get")!;
  const wakeSet = caps.find((c) => c.definition.id === "copilot.wake.set")!;
  assert.equal((await wakeGet.availability?.(guest))?.state, "not_enabled");
  assert.equal((await wakeSet.availability?.(guest))?.state, "not_enabled");
  assert.equal((await wakeGet.availability?.(ada))?.state, "ready");
  assert.equal((await wakeSet.availability?.(ada))?.state, "ready");

  // Finding #3: setPersonalWake rejects edits when copilot.agentWakeSchedule is locked at organization layer!
  await w.configuration.change("copilot.agentWakeSchedule", "organization", { organization: "acme" }, {
    actor: "admin", expectedVersion: 0, value: "FREQ=MINUTELY;INTERVAL=30", lock: "Fixed by org policy",
  });
  await assert.rejects(
    w.work.setPersonalWake(ada, { wakeMinutes: 60, expectedVersion: 0 }),
    /locked/i,
  );

  // Finding #5: Org sets 60-min cadence while agentWakeMinMinutes remains default (10).
  // A department or group admin MUST NOT be allowed to write agentWakeMinMinutes = 10 or 20 to undercut org 60-min policy!
  await configuration.change("copilot.agentWakeMinutes", "organization", { organization: "acme" }, {
    actor: "admin", expectedVersion: 0, value: 60,
  });
  await assert.rejects(
    configuration.change("copilot.agentWakeMinMinutes", "department", { organization: "acme", department: "dept-root" }, {
      actor: "deptadmin", expectedVersion: 0, value: 10,
    }),
    /cannot be set below/i,
  );
  await assert.rejects(
    configuration.change("copilot.agentWakeMinMinutes", "group", { organization: "acme", group: "grp-1" }, {
      actor: "admin", expectedVersion: 0, value: 20,
    }),
    /cannot be set below/i,
  );
  // Once org explicitly opens agentWakeMinMinutes = 15, department may set >= 15 (e.g. 20) and still cannot set < 15.
  await configuration.change("copilot.agentWakeMinMinutes", "organization", { organization: "acme" }, {
    actor: "admin", expectedVersion: 0, value: 15,
  });
  await configuration.change("copilot.agentWakeMinMinutes", "department", { organization: "acme", department: "dept-root" }, {
    actor: "deptadmin", expectedVersion: 0, value: 20,
  });
  await assert.rejects(
    configuration.change("copilot.agentWakeMinMinutes", "department", { organization: "acme", department: "dept-child" }, {
      actor: "deptadmin", expectedVersion: 0, value: 15,
    }),
    /cannot be set below|cannot be lowered|floor/i,
  );
  await configuration.change("copilot.agentWakeMinutes", "department", { organization: "acme", department: "dept-root" }, {
    actor: "deptadmin", expectedVersion: 0, value: 25,
  });

  // Finding #4: Cross-setting lock symmetry & ancestor-vs-descendant department locks!
  // Child sets agentWakeSchedule = 120 BEFORE ancestor dept-root locks agentWakeMinutes = 45.
  // Once dept-root locks agentWakeMinutes = 45, resolve() MUST return dept-root's locked 45-min cadence over dept-child's
  // stored agentWakeSchedule, AND dept-child cannot write agentWakeSchedule = 90!
  await configuration.change("copilot.agentWakeSchedule", "department", { organization: "acme", department: "dept-child" }, {
    actor: "childadmin", expectedVersion: 0, value: "FREQ=MINUTELY;INTERVAL=120",
  });
  await configuration.change("copilot.agentWakeMinutes", "department", { organization: "acme", department: "dept-root" }, {
    actor: "deptadmin", expectedVersion: 1, value: 45, lock: "Root department cadence lock",
  });
  const resolvedChildFromRootMinLock = await configuration.resolve("copilot.agentWakeSchedule", {
    organization: "acme", department: "dept-child",
  });
  assert.equal(resolvedChildFromRootMinLock.value, "FREQ=MINUTELY;INTERVAL=45", "ancestor dept lock on agentWakeMinutes must beat descendant agentWakeSchedule");
  assert.equal(resolvedChildFromRootMinLock.locked?.by, "department");
  assert.equal(resolvedChildFromRootMinLock.locked?.departmentId, "dept-root");

  await assert.rejects(
    configuration.change("copilot.agentWakeSchedule", "department", { organization: "acme", department: "dept-child" }, {
      actor: "childadmin", expectedVersion: 1, value: "FREQ=MINUTELY;INTERVAL=90",
    }),
    /locked/i,
  );

  // Symmetrically: org lock on agentWakeMinutes = 60 beats dept-root's agentWakeSchedule and blocks child writes!
  await configuration.change("copilot.agentWakeMinutes", "organization", { organization: "acme" }, {
    actor: "admin", expectedVersion: 1, value: 60, lock: "Org cadence lock",
  });
  const resolvedOrgMinLock = await configuration.resolve("copilot.agentWakeSchedule", {
    organization: "acme", department: "dept-child",
  });
  assert.equal(resolvedOrgMinLock.value, "FREQ=MINUTELY;INTERVAL=60", "org lock on agentWakeMinutes must beat department overrides");
  assert.equal(resolvedOrgMinLock.locked?.by, "organization");
  await assert.rejects(
    configuration.change("copilot.agentWakeSchedule", "department", { organization: "acme", department: "dept-child" }, {
      actor: "childadmin", expectedVersion: 1, value: "FREQ=MINUTELY;INTERVAL=120",
    }),
    /locked/i,
  );
});

test("sorting a business disruption selects an event, never a model-authored task or excerpt", async () => {
  for (const separate of [false, true]) {
    const prompts: string[] = [];
    const w = await world({
      definitions: [definitionOf("knowledge.graph.context", "none")],
      triageResult: { decisions: ["review", separate ? "act" : "ignore"] },
      beforeModel(input) {
        if (input.use === "copilot.autonomous") prompts.push(JSON.stringify(input.messages));
      },
    });
    const selected: string[] = [];
    w.work.routine({ id: "businessReview", due: () => true, run: async () => {},
      async review(_context, items, quote) {
        assert.equal(items.length, 2);
        selected.push(quote);
      },
    });
    const evidence = "The loading dock has lost power. We need help now.";
    const changes = ["Operations: " + evidence, "Please prepare the minutes."];
    for (const [index, text] of changes.entries()) {
      await w.repository.addInbox({ workspace: "acme", person: "ada", id: "signal" + index, at: w.now + index, source: { kind: "event", name: "notes.item.created" }, text });
    }
    await w.work.wake({ person: "ada", reason: "event" }, wakeOf(ada));
    assert.deepEqual(selected, [evidence]);
    assert.deepEqual(w.calls, separate ? ["copilot.triage", "copilot.autonomous"] : ["copilot.triage"]);
    if (separate) {
      assert.match(prompts[0], /prepare the minutes/);
      assert.doesNotMatch(prompts[0], /loading dock/);
    }
    assert.deepEqual(await w.repository.inbox("acme", "ada", 10), []);
  }
});
