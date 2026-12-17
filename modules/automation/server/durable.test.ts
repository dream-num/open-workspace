import assert from "node:assert/strict";
import { test } from "node:test";
import { flowDslVersion, flowEvents, type FlowDocument, type FlowTasks } from "@open-workspace/automation-contracts";
import { durableEvents, durationParts, type FlowDecision } from "@open-workspace/automation-contracts/durable";
import { sheetRectangle, matchesSheet, type SheetChange } from "@open-workspace/automation-contracts/sheet-ranges";
import { sheetSubscriptions } from "./sheet-ranges.ts";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { EventDefinition } from "@open-workspace/core/event";
import { WorkspaceError } from "@open-workspace/core/errors";
import { calendarOccurrenceDue } from "@open-workspace/core/calendar-occurrence";
import { calendarOffsets } from "./calendar-offsets.ts";
import { createTimeService, epochMilliseconds, fixedClock } from "@open-workspace/intl/time";
import { createRegistry } from "@open-workspace/server-core/capabilities";
import { createEvents } from "@open-workspace/server-core/events";
import { memoryOutbox } from "@open-workspace/server-core/events/repository";
import { createTasks } from "@open-workspace/server-core/tasks";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import { exportAs, namesOf, readFlow, removeTask, variablesAt, walk, withListFilter } from "@open-workspace/automation-contracts/tree";
import { addDuration } from "./durations.ts";
import { startDurable } from "./durable.ts";
import { memoryAutomation } from "./memory.ts";
import type { AutomationRepository, RunActor } from "./repository.ts";
import { startRunner, type EngineStep } from "./runner.ts";
import { verifyFlow } from "./verify.ts";

/*
 * Durable runs (F3; EVT-04): a run keeps its steps' state and what it waits for, so that it waits for a time, an
 * event or a person's decision, takes a failure path, and survives a server that stops, without doing again a step
 * that changed something. A "server" here is what one process holds in memory, on a shared store of flows and tasks.
 */

const ada = { id: "ada", name: "Ada" };
const bob = { id: "bob", name: "Bob" };
const person = (who: { id: string; name: string }): ExecutionContext => ({ workspace: "default", role: "member", actor: { ...who, kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: "test" });

function world(beginning = "2026-03-06T14:00:00.000Z") {
  const clock = fixedClock(beginning);
  const now = () => epochMilliseconds(clock.now());
  const repository: AutomationRepository = memoryAutomation();
  const taskStore = memoryTasks();
  const outbox = memoryOutbox();
  const calls: string[] = [];
  const guard = { forbidden: false };
  const accounts = new Map<string, { id: string; workspace: string; name: string; active: boolean }>();

  /** One server: its queue's worker, its registry, its runner, on the shared stores. */
  function server() {
    const time = createTimeService({ clock });
    const tasks = createTasks({ repository: taskStore, now });
    tasks.defineQueue({ name: "automation", concurrency: 4, timeoutMs: 60_000, maxWaiting: 1000, maxWaitingPerOrganization: 1000, organizationShare: 4 });
    const events = createEvents({ outbox, tasks, now });
    events.declare("automation", [...Object.values(flowEvents), ...Object.values(durableEvents)]);
    events.declare("notes", [{ type: "notes.note.created", version: 1, description: "A note was made.", data: { type: "object", properties: { tag: { type: "string" } } } }]);
    const registry = createRegistry();
    const steps: Record<string, EngineStep> = {};
    let durable: ReturnType<typeof startDurable> | undefined;
    const runner = startRunner({
      repository, tasks, events, registry, now, time, steps, blocked: async () => [], waitDays: async () => 30,
      limits: async () => ({ runsPerDay: 6000, steps: 50, loop: 20, aiSteps: 0, pauseAfterFailedRuns: 0, pauseAfterFailingDays: 0 }),
      standing: (workspace, actor) => durable!.standing(workspace, actor),
    });
    durable = startDurable({ repository, tasks, events, runner, now, waitDays: async () => 30, serviceAccounts: { of: async (id) => accounts.get(id), people: async () => [] } });
    Object.assign(steps, durable.steps);
    const definition = (id: string, kind: "query" | "command") => ({
      acts: [{ act: kind === "query" ? "read" : "edit", resource: "test.fixture" }],
      id, version: 1, module: "notes", kind, description: `${id}, a stand-in for a step.`, input: { type: "object" }, output: { type: "object" },
      channels: ["http", "automation"], requires: { scopes: [kind === "query" ? "read" : "write"] }, effect: kind === "query" ? "none" : "write", execution: "inline", idempotent: false, openWorld: false,
    } as const);
    registry.register([
      { definition: definition("notes.note.add", "command"), run: async (input: Record<string, unknown>) => { calls.push(String(input.text)); return { count: calls.length }; } },
      { definition: definition("notes.note.guarded", "command"), run: async (input: Record<string, unknown>) => {
        calls.push(`guarded:${String(input.text)}`);
        if (guard.forbidden) throw new WorkspaceError("forbidden", "Ada can no longer edit Notes.");
        return { ok: true };
      } },
      ...durable.capabilities,
    ]);
    const work = async () => { for (let pass = 0; pass < 12; pass++) { await events.dispatch(); await tasks.tick(); await tasks.idle(); } };
    return { tasks, events, registry, runner, work, time };
  }

  let flows = 0;
  /** Starts a live run of a flow with these steps, as Ada or as whom it is given. */
  async function start(on: ReturnType<typeof server>, steps: FlowTasks, change: { metadata?: Record<string, unknown>; actor?: RunActor } = {}) {
    const flow = `flow${++flows}`;
    const actor = change.actor ?? ada;
    const document: FlowDocument = { document: { dsl: flowDslVersion, namespace: "default", name: flow, version: "1.0.0", ...(change.metadata ? { metadata: change.metadata } : {}) }, do: steps };
    await repository.putDocumentFlow({ id: flow, workspace: "default", name: flow, owner: ada, createdAt: now(), enabled: true, activeRevision: 1, enabledBy: actor });
    await repository.putRevision({ flow, workspace: "default", revision: 1, definition: document, savedAt: now(), verified: true });
    const { run } = await on.runner.start({ id: `${flow}-run`, flow, workspace: "default", revision: 1, mode: "live", state: "queued", at: now(), correlationId: `${flow}-chain`, actor, input: {} }, person(ada));
    return run.id;
  }
  const run = async (id: string) => (await repository.documentRun("default", id))!;
  const steps = async (id: string) => Object.fromEntries((await repository.steps(id)).map((step) => [step.name, step]));
  return { clock, now, repository, calls, guard, accounts, server, start, run, steps };
}

const note = (text: string) => ({ call: "notes.note.add:1@default", with: { text } });

test("FLW-030: pure assignments are kept before a call and a wait, then replayed without repeating the call", async t => {
  const at = world(), first = at.server();
  const batches = t.mock.method(at.repository, "putSteps");
  const id = await at.start(first, [
    ...Array.from({ length: 17 }, (_, i) => ({ [`copy${i}`]: { set: { index: i } } })),
    { source: { set: { text: "saved" }, export: exportAs("source") } },
    { send: note("${ $context.source.text }") },
    { marker: { set: { index: 18 } } },
    { pause: { wait: "PT1H" } },
    { final: { set: { text: "${ $context.source.text }" } } },
  ]);
  await first.work();
  assert.equal((await at.run(id)).state, "waiting");
  assert.deepEqual(at.calls, ["saved"]);
  assert.deepEqual(batches.mock.calls.map(call => call.arguments[0].length), [16, 2, 1]);
  assert.deepEqual((await at.steps(id)).marker.output, { index: 18 });
  at.clock.set("2026-03-06T15:00:00.000Z");
  await at.server().work();
  assert.equal((await at.run(id)).state, "done");
  assert.deepEqual(at.calls, ["saved"]);
  assert.deepEqual((await at.steps(id)).final.output, { text: "saved" });
  assert.equal(batches.mock.callCount(), 4);
});

test("FLW-032: an invalid expression keeps earlier assignments and a failed checkpoint prevents the next call", async t => {
  const at = world(), on = at.server();
  const id = await at.start(on, [{ first: { set: { ok: true } } }, { invalid: { set: { text: "${ ( }" } } }]);
  await on.work();
  assert.equal((await at.run(id)).state, "failed");
  assert.deepEqual((await at.steps(id)).first.output, { ok: true });
  t.mock.method(at.repository, "putSteps", async () => Promise.reject("Storage offline."), { times: 1 });
  const retry = await at.start(on, [{ first: { set: { ok: true } } }, { send: note("once") }]);
  await on.work();
  assert.deepEqual(at.calls, []);
  at.clock.set("2026-03-06T14:01:00.000Z");
  await at.server().work();
  assert.equal((await at.run(retry)).state, "done");
  assert.deepEqual(at.calls, ["once"]);
});

test("committed ranges match physical cells and columns, or defined-name IDs at the event revision", () => {
  assert.deepEqual(sheetRectangle("$B$2:D9"), { startRow: 1, endRow: 8, startColumn: 1, endColumn: 3 });
  assert.equal(sheetRectangle("D1:B9"), undefined);
  assert.equal(sheetRectangle("C:C5"), undefined);
  const change: SheetChange = { id: "book", revision: 4, sheetId: "tab", namedRangeIds: ["name-4"], ranges: [sheetRectangle("B2")!, sheetRectangle("D8")!] };
  const target = { file: "book", sheet: "tab" };
  assert.equal(matchesSheet({ ...target, address: "C:C" }, change), false, "the gap in a sparse edit is unaffected");
  assert.equal(matchesSheet({ ...target, address: "C:D" }, change), true);
  assert.equal(matchesSheet({ ...target, address: "8:10" }, change), true);
  assert.equal(matchesSheet({ ...target, address: "3:7" }, change), false);
  assert.equal(matchesSheet({ ...target, name: "name-4" }, change), true);
  assert.equal(matchesSheet({ ...target, name: "name-5" }, change), false);
});

test("a committed worksheet subscription admits one revision after activation and rechecks access before running", async () => {
  const at = world(), on = at.server();
  const type = "office.sheet.range.changed";
  const definition: FlowDocument = {
    document: { dsl: flowDslVersion, namespace: "default", name: "budget", version: "1.0.0", metadata: { sheetRange: { name: "budget-id" } } },
    schedule: { on: { one: { with: { type, subject: "book", data: { sheetId: "tab" } } } } }, do: [{ changed: note("changed") }],
  };
  let readable = true;
  on.registry.register([{ definition: {
    id: "office.range.list", module: "office", version: 1, description: "Read workbook selectors.", kind: "query", input: { type: "object" }, output: { type: "object" },
    channels: ["automation", "http"], requires: { scopes: ["read"] }, acts: [{ act: "read", resource: "drive.file" }], effect: "none", execution: "inline", openWorld: false, idempotent: true,
  }, run: async (_input, context) => {
    if (!readable || context.actor.id !== ada.id) throw new WorkspaceError("forbidden", "No access to the file.");
    return { sheets: [{ id: "tab" }], names: [{ id: "budget-id", sheet: "tab" }] };
  } }]);
  assert.deepEqual(await sheetSubscriptions(on.registry).verify(person(ada), definition), []);
  on.events.declare("office", [{ type, version: 1, description: "A committed change.", data: { type: "object" } }]);
  const changed = (revision: number) => on.events.publish({ ...person(bob), correlationId: `edit-${revision}` }, type, { id: "book", sheetId: "tab", revision, namedRangeIds: ["budget-id"], ranges: [sheetRectangle("C8")!] }, { subject: "book" });
  const stale = await changed(1);
  const enabled = await on.events.publish(person(ada), flowEvents.enabled.type, { id: "flow", revision: 1 }, { subject: "flow" });
  await at.repository.putRevision({ flow: "flow", workspace: "default", revision: 1, definition, savedAt: at.now(), verified: true });
  await at.repository.putDocumentFlow({ id: "flow", workspace: "default", name: "Budget", owner: ada, createdAt: at.now(), enabled: true, activeRevision: 1, enabledBy: ada, starterEvent: type, personalActivation: await on.events.position("default", enabled.id) });
  const runs = () => at.repository.documentRuns("default", { flow: "flow", limit: 20 });
  await on.runner.starting(stale);
  assert.equal((await runs()).length, 0);
  await on.runner.starting(await changed(2));
  await on.runner.starting(await changed(2));
  assert.equal((await runs()).length, 1, "one run was admitted before dispatch");
  await on.work();
  assert.equal((await runs())[0]?.state, "done", JSON.stringify((await runs())[0]?.error));
  assert.deepEqual(at.calls, ["changed"]);
  assert.equal((await runs()).length, 1);
  await on.runner.starting(await changed(3));
  readable = false;
  await on.work();
  await on.runner.starting(await changed(4));
  assert.deepEqual(at.calls, ["changed"]);
  assert.equal((await runs()).length, 2);
  assert.ok((await runs()).some((run) => run.error?.code === "forbidden"));
});

test("Calendar offsets follow moved occurrences across a restart, skip cancelled meetings and fire once", async () => {
  const at = world();
  const date = (clock: string) => `2026-03-06T${clock}:00.000Z`;
  const rows = [
    { calendar: "primary:ada", event: "weekly", recurrenceId: "first", recurring: true, start: date("16:00"), end: date("17:00") },
    { calendar: "primary:ada", event: "weekly", recurrenceId: "second", recurring: true, start: date("18:00"), end: date("19:00") },
  ];
  let mayRead = true;
  const setup = () => {
    const on = at.server();
    on.events.declare("calendar", [calendarOccurrenceDue, ...["created", "updated", "deleted"].map((verb): EventDefinition => ({
      type: `calendar.event.${verb}`, version: 1, description: "A calendar event changed.", data: { type: "object" },
    }))]);
    on.registry.register([{ definition: {
      id: "calendar.event.list", module: "calendar", version: 1, description: "List visible occurrences.", kind: "query", input: { type: "object" }, output: { type: "object" },
      channels: ["automation"], requires: { scopes: ["read"] }, acts: [{ act: "read", resource: "calendar.event" }], effect: "none", execution: "inline", openWorld: false, idempotent: true,
    }, run: async (input: { from: string; to: string }, context) => {
      assert.equal(context.actor.id, ada.id);
      return { occurrences: rows.filter(row => row.start < input.to && row.end > input.from).map(row => ({ ...row, hidden: !mayRead })) };
    } }]);
    calendarOffsets({ ...on, repository: at.repository, now: at.now, blocked: async () => [], runsPerDay: async () => 100 });
    return on;
  };
  const first = setup();
  for (const [name, anchor, minutes] of [["before", "start", -15], ["after", "end", 10]] as const) {
    const definition: FlowDocument = { document: { dsl: flowDslVersion, namespace: "default", name, version: "1.0.0", metadata: { calendarOffset: { calendar: "primary:ada", anchor, minutes } } },
      schedule: { on: { one: { with: { type: calendarOccurrenceDue.type } } } }, do: [{ record: note(name) }] };
    const enabled = await first.events.publish(person(ada), flowEvents.enabled.type, { id: name, revision: 1 }, { subject: name });
    await at.repository.putRevision({ workspace: "default", flow: name, revision: 1, definition, savedAt: at.now(), verified: true });
    await at.repository.putDocumentFlow({ id: name, workspace: "default", name, owner: ada, enabledBy: ada, enabled: true, activeRevision: 1, createdAt: at.now(),
      starterEvent: calendarOccurrenceDue.type, personalActivation: await first.events.position("default", enabled.id) });
  }
  await first.work();
  const second = setup();
  rows[0].start = date("16:30");
  for (const verb of ["updated", "updated"]) await second.events.publish(person(bob), `calendar.event.${verb}`, { calendar: "primary:ada", event: "weekly" });
  await second.work();
  at.clock.set(date("15:45")); await second.work();
  assert.deepEqual(at.calls, []);
  at.clock.set(date("16:15")); await second.work();
  assert.deepEqual(at.calls, ["before"]);
  at.clock.set(date("17:10")); await second.work();
  assert.deepEqual(at.calls, ["before", "after"]);
  rows.pop();
  await second.events.publish(person(ada), "calendar.event.deleted", { calendar: "primary:ada", event: "weekly" });
  at.clock.set(date("19:10")); await second.work();
  assert.deepEqual(at.calls, ["before", "after"]);
  rows.push({ calendar: "primary:ada", event: "new", recurrenceId: "last", recurring: false, start: date("21:00"), end: date("22:00") });
  await second.events.publish(person(ada), "calendar.event.created", { calendar: "primary:ada", event: "new" });
  await second.work();
  mayRead = false;
  at.clock.set(date("20:45")); await second.work();
  assert.deepEqual(at.calls, ["before", "after"], "a private busy slot does not fire when details were revoked after scheduling");
});

test("a duration's days are natural days in the flow's zone, the rest exact time (GLB-032)", () => {
  const time = createTimeService({ clock: fixedClock("2026-03-07T14:00:00.000Z") });
  assert.deepEqual(durationParts("P1DT2H30M"), { days: 1, ms: 9_000_000 });
  assert.deepEqual(durationParts({ hours: 1, minutes: 30 }), { days: 0, ms: 5_400_000 });
  assert.equal(durationParts("P1M"), undefined, "a month is no fixed length");
  // Nine in New York on Saturday, a day later across the change of the clocks: nine on Sunday, 23 hours later.
  const from = Date.parse("2026-03-07T14:00:00.000Z");
  assert.equal(new Date(addDuration(time, from, { days: 1, ms: 0 }, "America/New_York")).toISOString(), "2026-03-08T13:00:00.000Z");
  assert.equal(new Date(addDuration(time, from, { days: 0, ms: 86_400_000 }, "America/New_York")).toISOString(), "2026-03-08T14:00:00.000Z");
});

test("EVT-04: a run waits a day at nine in New York, survives a restart while it waits, and goes on at nine the next day", async () => {
  const at = world("2026-03-07T14:00:00.000Z");
  const first = at.server();
  const id = await at.start(first, [{ before: note("before") }, { pause: { wait: "P1D" } }, { after: note("after") }], { metadata: { schedule: { timeZone: "America/New_York" } } });
  await first.work();
  assert.equal((await at.run(id)).state, "waiting");
  assert.deepEqual((await at.steps(id)).pause.awaiting, { for: "time", until: Date.parse("2026-03-08T13:00:00.000Z"), reason: "Waiting until 2026-03-08T13:00:00.000Z." });
  assert.deepEqual(at.calls, ["before"]);
  // The server stops; another starts on the same store. An hour short of the time, nothing goes on.
  const second = at.server();
  at.clock.set("2026-03-08T12:00:00.000Z");
  await second.work();
  assert.equal((await at.run(id)).state, "waiting");
  at.clock.set("2026-03-08T13:00:00.000Z");
  await second.work();
  assert.equal((await at.run(id)).state, "done");
  assert.deepEqual(at.calls, ["before", "after"], "the step that changed something before the wait is not done again");
});

test("a visual list filter runs through set and gives a later loop only matching items", async () => {
  const at = world();
  const on = at.server();
  const filter = withListFilter({ set: {}, export: exportAs("matched") }, { list: "${ $context.source.tasks }", when: "${ .owner == \"Bob\" }" });
  const id = await at.start(on, [
    { source: { set: { tasks: [{ owner: "Bob", text: "report" }, { owner: "Ada", text: "budget" }] }, export: exportAs("source") } },
    { matched: filter },
    { send: { for: { each: "item", in: "${ $context.matched.items }" }, do: [{ record: note("${ $item.text }") }] } },
  ]);
  await on.work();
  assert.equal((await at.run(id)).state, "done");
  assert.deepEqual(at.calls, ["report"]);
});

test("a date from an earlier step survives a restart and wakes the run once", async () => {
  const at = world();
  const first = at.server();
  const date = "2026-03-10T08:25:00Z";
  const id = await at.start(first, [
    { before: note("before") },
    { deadline: { set: { at: date }, export: { as: "${ $context + { deadline: . } }" } } },
    { pause: { call: "automation.time.until:1@default", with: { at: "${ $context.deadline.at }" } } },
    { after: note("after") },
  ]);
  await first.work();
  assert.equal((await at.steps(id)).pause.awaiting?.until, Date.parse(date));
  const second = at.server();
  at.clock.set("2026-03-10T08:24:59.999Z");
  await second.work();
  assert.equal((await at.run(id)).state, "waiting");
  at.clock.set(date);
  await second.work();
  assert.equal((await at.run(id)).state, "done");
  assert.deepEqual((await at.steps(id)).pause.output, { until: Date.parse(date) });
  assert.deepEqual(at.calls, ["before", "after"]);
});

test("past dates continue immediately and invalid or over-limit dates fail before the next step", async () => {
  const at = world();
  const on = at.server();
  for (const [date, state] of [["2026-03-05T10:00:00Z", "done"], ["2026-02-31T10:00:00Z", "failed"], ["2026-05-01T10:00:00Z", "failed"]]) {
    const id = await at.start(on, [{ pause: { call: "automation.time.until:1@default", with: { at: date } } }, { after: note(date) }]);
    await on.work();
    assert.equal((await at.run(id)).state, state, date);
  }
  assert.deepEqual(at.calls, ["2026-03-05T10:00:00Z"]);
});

test("EVT-04: a run waits for an event its filter takes, and only one that came after it began to wait", async () => {
  const at = world();
  const on = at.server();
  await on.events.publish(person(bob), "notes.note.created", { tag: "invoice" }, { subject: "n0" });
  await on.work();
  const id = await at.start(on, [{ waitFor: { listen: { to: { one: { with: { type: "notes.note.created", data: { tag: "invoice" } } } } }, export: { as: "${ $context + { waitFor: . } }" } } },
    { after: { call: "notes.note.add:1@default", with: { text: "${ $context.waitFor[0].subject }" } } }]);
  await on.work();
  assert.equal((await at.run(id)).state, "waiting");
  assert.equal((await at.steps(id)).waitFor.awaiting?.event, "notes.note.created");
  at.clock.advance(1000);
  await on.events.publish(person(bob), "notes.note.created", { tag: "other" }, { subject: "n1" });
  await on.work();
  assert.equal((await at.run(id)).state, "waiting", "an event the filter does not take changes nothing");
  await on.events.publish(person(bob), "notes.note.created", { tag: "invoice" }, { subject: "n2" });
  await on.work();
  assert.equal((await at.run(id)).state, "done");
  assert.deepEqual(at.calls, ["n2"]);
});

test("EVT-04: a listen whose time runs out fails with the timeout error, which a catch takes", async () => {
  const at = world();
  const on = at.server();
  const id = await at.start(on, [{ guard: {
    try: [{ waitFor: { listen: { to: { one: { with: { type: "notes.note.created" } } } }, timeout: { after: "PT1H" } } }],
    catch: { errors: { with: { type: "https://serverlessworkflow.io/spec/1.0.0/errors/timeout" } }, as: "problem", do: [{ late: { call: "notes.note.add:1@default", with: { text: "${ $problem.status }" } } }] },
  } }]);
  await on.work();
  assert.equal((await at.run(id)).state, "waiting");
  at.clock.advance(3_600_000);
  await on.work();
  const run = await at.run(id);
  assert.equal(run.state, "done");
  assert.deepEqual(at.calls, ["408"]);
  const kept = await at.steps(id);
  assert.equal(kept.waitFor.state, "failed");
  assert.equal(kept.guard.path, "catch");
});

test("EVT-04: a failure a catch takes is recorded, and a run read again takes the same path without calling the failed step again", async () => {
  const at = world();
  const on = at.server();
  at.guard.forbidden = true;
  const id = await at.start(on, [
    { guard: { try: [{ first: note("first") }, { edit: { call: "notes.note.guarded:1@default", with: { text: "row" } } }], catch: { errors: { with: { status: 403 } }, do: [{ pause: { wait: "PT1H" } }, { tell: { call: "notes.note.add:1@default", with: { text: "${ $error.title }" } } }] } } },
    { end: note("end") },
  ]);
  await on.work();
  assert.equal((await at.run(id)).state, "waiting", "the catch's own steps wait");
  assert.deepEqual(at.calls, ["first", "guarded:row"]);
  assert.equal((await at.steps(id)).guard.caught?.key, "/do/0/guard/try/1/edit");
  // Access came back meanwhile: the run read again still takes the catch, as it did, and calls nothing of the try again.
  at.guard.forbidden = false;
  at.clock.advance(3_600_000);
  await on.work();
  assert.equal((await at.run(id)).state, "done");
  assert.deepEqual(at.calls, ["first", "guarded:row", "Ada can no longer edit Notes.", "end"]);
});

test("a failure no catch takes fails the run; resumed after it was fixed, the run goes on from the step that failed", async () => {
  const at = world();
  const on = at.server();
  at.guard.forbidden = true;
  const id = await at.start(on, [{ guard: { try: [{ edit: { call: "notes.note.guarded:1@default", with: { text: "row" } } }], catch: { errors: { with: { status: 404 } } } } }, { end: note("end") }]);
  await on.work();
  assert.equal((await at.run(id)).state, "failed");
  assert.equal((await at.run(id)).error?.code, "forbidden");
  at.guard.forbidden = false;
  await on.runner.resume(await at.run(id), [], person(ada));
  await on.work();
  assert.equal((await at.run(id)).state, "done");
  assert.deepEqual(at.calls, ["guarded:row", "guarded:row", "end"]);
});

test("a reviewer's older pending decision is reachable beyond other people's first 500 waits", async () => {
  const at = world();
  const on = at.server();
  const run = await at.start(on, [{ review: { call: "automation.decision.ask:1@default", with: { message: "Review the budget?", approvers: ["bob"] } } }]);
  await on.work();
  const [mine] = await at.repository.waits("default", { run, kind: "decision", limit: 1 });
  assert.ok(mine);
  for (let i = 0; i < 501; i++) {
    await at.repository.addWait({ ...mine, run: `another-run-${i}`, id: `another-wait-${i}`, approvers: [{ id: "other" }], createdAt: mine.createdAt + 1 });
  }
  const decisions = await on.registry.execute("automation.decision.list", { limit: 1 }, person(bob)) as FlowDecision[];
  assert.deepEqual(decisions.map(decision => decision.id), [mine.id]);
});

test("EVT-04: Ask for approval waits for one of the people it names; the first answer decides and the run branches on it", async () => {
  const at = world();
  const on = at.server();
  const ask = (approvers?: string[]) => ({ approve: { call: "automation.decision.ask:1@default", with: { message: "Pay the invoice?", ...(approvers ? { approvers } : {}) }, export: { as: "${ $context + { approve: . } }" } } });
  const then = { pay: { call: "notes.note.add:1@default", if: "${ $context.approve.approved }", with: { text: "${ \"paid after \" + $context.approve.decision }" } } };
  const id = await at.start(on, [ask(["bob", "hedy"]), then]);
  await on.work();
  assert.equal((await at.run(id)).state, "waiting");
  const awaiting = (await at.steps(id)).approve.awaiting!;
  assert.equal(awaiting.for, "decision");
  assert.deepEqual(awaiting.approvers?.map((entry) => entry.id), ["bob", "hedy"]);
  const list = (who: { id: string; name: string }) => on.registry.execute("automation.decision.list", {}, person(who)) as Promise<FlowDecision[]>;
  assert.deepEqual((await list(bob)).map((decision) => [decision.message, decision.state, decision.asker.id]), [["Pay the invoice?", "pending", "ada"]]);
  assert.deepEqual(await list(ada), [], "Ada asks; she is not among those who answer");
  await assert.rejects(on.registry.execute("automation.decision.answer", { id: awaiting.decision, approved: true }, person(ada)), /no such decision/);
  const answered = await on.registry.execute("automation.decision.answer", { id: awaiting.decision, approved: true, note: "Checked." }, person(bob)) as FlowDecision;
  assert.deepEqual([answered.state, answered.answeredBy?.id, answered.note], ["approved", "bob", "Checked."]);
  await assert.rejects(on.registry.execute("automation.decision.answer", { id: awaiting.decision, approved: false }, person({ id: "hedy", name: "Hedy" })), /answered already/);
  await on.work();
  assert.equal((await at.run(id)).state, "done");
  assert.deepEqual(at.calls, ["paid after approved"]);
  assert.deepEqual((await at.steps(id)).approve.output, { decision: "approved", approved: true, by: bob, note: "Checked.", at: at.now() });

  // Declined, the path is not taken; left unanswered, the decision expires after its time.
  const declined = await at.start(on, [ask(["bob"]), then]);
  await on.work();
  await on.registry.execute("automation.decision.answer", { id: (await at.steps(declined)).approve.awaiting!.decision, approved: false }, person(bob));
  await on.work();
  assert.equal((await at.run(declined)).state, "done");
  assert.equal((await at.steps(declined)).pay.state, "skipped");
  const unanswered = await at.start(on, [ask(), then]);
  await on.work();
  assert.deepEqual((await at.steps(unanswered)).approve.awaiting?.approvers, [ada], "left out, whom the run runs as decides");
  at.clock.advance(30 * 24 * 3_600_000);
  await on.work();
  assert.equal((await at.run(unanswered)).state, "done");
  assert.equal(((await at.steps(unanswered)).approve.output as { decision: string }).decision, "expired");
  assert.deepEqual(at.calls, ["paid after approved"]);
});

test("a cancelled run asks nobody any more, and its decision cannot be answered", async () => {
  const at = world();
  const on = at.server();
  const id = await at.start(on, [{ approve: { call: "automation.decision.ask:1@default", with: { message: "Go?", approvers: ["bob"] } } }]);
  await on.work();
  await on.runner.end(await at.run(id), "cancelled");
  assert.deepEqual(await on.registry.execute("automation.decision.list", {}, person(bob)), []);
  await assert.rejects(on.registry.execute("automation.decision.answer", { id: (await at.steps(id)).approve.awaiting!.decision, approved: true }, person(bob)), /no longer waits/);
});

test("an organization's flow runs as its service account, and stops with the reason once the account is turned off", async () => {
  const at = world();
  const on = at.server();
  const robot: RunActor = { id: "sa1", name: "Invoices robot", kind: "service" };
  at.accounts.set("sa1", { id: "sa1", workspace: "default", name: "Invoices robot", active: true });
  const id = await at.start(on, [{ one: note("one") }, { pause: { wait: "PT1H" } }, { two: note("two") }], { actor: robot });
  await on.work();
  assert.equal((await at.run(id)).state, "waiting");
  at.accounts.set("sa1", { id: "sa1", workspace: "default", name: "Invoices robot", active: false });
  at.clock.advance(3_600_000);
  await on.work();
  const stopped = await at.run(id);
  assert.equal(stopped.state, "failed");
  assert.equal(stopped.error?.code, "unauthenticated");
  assert.match(stopped.error?.message ?? "", /Invoices robot .* is turned off/);
  // Turned on again, the run is resumed and goes on from where it stopped, as the account.
  at.accounts.set("sa1", { id: "sa1", workspace: "default", name: "Invoices robot", active: true });
  await on.runner.resume(stopped, [], person(ada));
  await on.work();
  assert.equal((await at.run(id)).state, "done");
  assert.deepEqual(at.calls, ["one", "two"]);
});

test("the flowchart reads waits, listens and failure paths, and the steps of a catch read the error", () => {
  const definition: FlowDocument = { document: { dsl: flowDslVersion, namespace: "default", name: "f", version: "1.0.0" }, do: [
    { pause: { wait: "PT1H" } },
    { reply: { listen: { to: { one: { with: { type: "notes.note.created" } } } }, export: { as: "${ $context + { reply: . } }" } } },
    { guard: { try: [{ first: note("a") }], catch: { as: "problem", do: [{ second: { call: "notes.note.add:1@default", with: { text: "${ $problem.title }" } } }] } } },
  ] };
  const nodes = readFlow(definition);
  assert.deepEqual(nodes.map((node) => node.kind), ["wait", "listen", "try"]);
  assert.deepEqual([...walk(nodes)].map((node) => node.pointer), ["/do/0/pause", "/do/1/reply", "/do/2/guard", "/do/2/guard/try/0/first", "/do/2/guard/catch/do/0/second"]);
  const inCatch = variablesAt(definition, { sequence: "/do/2/guard/catch/do", index: 0 }, () => undefined);
  assert.ok(inCatch.some((variable) => variable.reference.variable === "problem" && variable.reference.path[0] === "title"));
  assert.ok(inCatch.some((variable) => variable.reference.variable === "context" && variable.reference.path[0] === "reply"));
  assert.ok(!variablesAt(definition, { sequence: "/do/2/guard/try", index: 0 }, () => undefined).some((variable) => variable.reference.variable === "problem"));
  assert.deepEqual(readFlow(removeTask(definition, "/do/2/guard/try/0/first")).map((node) => node.kind === "try" ? node.body.length : -1), [-1, -1, 0]);
  assert.equal(namesOf(definition).has("second"), true);
});

test("the checks before turning on take waits, listens and failure paths, and say what is wrong with them", async () => {
  const registry = createRegistry();
  registry.register([{ definition: { acts: [{ act: "edit", resource: "test.fixture" }], id: "notes.note.add", version: 1, module: "notes", kind: "command", description: "Adds a note.", input: { type: "object" }, output: { type: "object" },
    channels: ["http", "automation"], requires: { scopes: ["write"] }, effect: "write", execution: "inline", idempotent: false, openWorld: false }, run: async () => ({}) }]);
  const events = (): EventDefinition[] => [{ type: "notes.note.created", version: 1, description: "A note was made.", data: { type: "object" } }];
  const check = async (steps: FlowTasks, schedule?: FlowDocument["schedule"]) => (await verifyFlow({ document: { dsl: flowDslVersion, namespace: "default", name: "f", version: "1.0.0", metadata: { schedule: { timeZone: "UTC" } } }, ...(schedule ? { schedule } : {}), do: steps },
    person(ada), { registry, events, limits: { steps: 50, loop: 20, aiSteps: 0 }, waitDays: 30, time: createTimeService() })).findings.filter((finding) => finding.severity === "error").map((finding) => `${finding.code} ${finding.pointer ?? ""}`);
  assert.deepEqual(await check([{ pause: { wait: "PT1H" } }, { reply: { listen: { to: { one: { with: { type: "notes.note.created" } } } }, timeout: { after: "P2D" } } },
    { guard: { try: [{ first: note("a") }], catch: { do: [{ second: { call: "notes.note.add:1@default", with: { text: "${ $error.title }" } } }] } } }]), []);
  assert.deepEqual(await check([{ pause: { wait: "P31D" } }]), ["wait_too_long /do/0/pause/wait"]);
  assert.deepEqual(await check([{ pause: { wait: "P1M" } }]), ["duration_invalid /do/0/pause/wait"]);
  assert.deepEqual(await check([{ reply: { listen: { to: { one: { with: { type: "notes.note.gone" } } } } } }]), ["listen_unknown /do/0/reply/listen/to/one/with/type"]);
  assert.deepEqual(await check([{ guard: { try: [{ first: note("a") }], catch: { retry: { limit: { attempt: { count: 3 } } }, do: [] } } as never }]), ["catch_retry /do/0/guard/catch/retry"]);
  assert.deepEqual(await check([{ first: note("a") }], { every: "PT15M" }), []);
  assert.deepEqual(await check([{ first: note("a") }], { every: "PT30S" }), ["schedule_duration /schedule/every"]);
  assert.deepEqual(await check([{ first: note("a") }], { after: "P1D" }), []);
});

test("a future event target is checked at runtime while a missing literal or a denied operation still fails preflight", async () => {
  const registry = createRegistry();
  const target = { type: "string" };
  let denied = false;
  let fields: string[] | undefined;
  registry.register([{ definition: { id: "notes.note.edit", version: 1, module: "notes", kind: "command", description: "Correct one note.",
    input: { type: "object", properties: { id: target }, required: ["id"] }, output: { type: "object" },
    acts: [{ act: "edit", resource: "test.fixture", target: "id" }], channels: ["http", "automation"], requires: { scopes: ["write"] },
    effect: "write", execution: "inline", idempotent: true, openWorld: false },
    check: async input => {
      if (denied) throw new WorkspaceError("forbidden", "Editing notes is disabled.");
      if ((input as { id: string }).id !== "mine") throw new WorkspaceError("not_found", "The note is unavailable.", { detail: fields && { fields } });
      return [];
    }, run: async () => ({}) }]);
  const check = async (id: string) => (await verifyFlow({
    document: { dsl: flowDslVersion, namespace: "default", name: "event-note", version: "1.0.0" },
    schedule: { on: { one: { with: { type: "notes.note.created" } } } }, do: [{ correct: { call: "notes.note.edit:1@default", with: { id } } }],
  }, person(ada), { registry, events: () => [{ type: "notes.note.created", version: 1, description: "A note exists.",
    data: { type: "object", properties: { id: target } } }], limits: { steps: 5, loop: 5, aiSteps: 0 }, waitDays: 1 })).findings;
  const future = await check("${ $workflow.input[0].data.id }");
  assert.deepEqual(future.filter(finding => finding.severity === "error"), []);
  assert.ok(future.some(finding => finding.code === "runtime_target" && finding.severity === "warning"));
  for (const literal of ["missing", '${ "missing" }']) {
    assert.ok((await check(literal)).some(finding => finding.code === "step_not_found" && finding.severity === "error"));
  }
  assert.deepEqual((await check("mine")).filter(finding => finding.severity === "error"), []);
  fields = ["id"];
  assert.ok((await check("${ $workflow.input[0].data.id }")).some(finding => finding.code === "runtime_target"));
  for (const ambiguous of [[], ["aDifferentField"], ["id", "aDifferentField"]]) {
    fields = ambiguous;
    assert.ok((await check("${ $workflow.input[0].data.id }")).some(finding => finding.code === "step_not_found"));
  }
  denied = true;
  assert.ok((await check("${ $workflow.input[0].data.id }")).some(finding => finding.code === "step_forbidden" && finding.severity === "error"));
});

test("scheduled steps use the planned local day on late delivery across both daylight saving changes", async () => {
  const at = world("2026-11-04T00:00:00.000Z");
  const server = at.server();
  const flow = { id: "dates", workspace: "default", name: "Dates", owner: ada, enabledBy: ada, activeRevision: 1, enabled: true, createdAt: 0 };
  const definition: FlowDocument = {
    document: { dsl: flowDslVersion, namespace: "default", name: "dates", version: "1.0.0" },
    schedule: { cron: "0 9 * * *" },
    do: [
      { first: note("${ $workflow.input.schedule.yesterday.end }") },
      { start: note("${ $workflow.input.schedule.today.start }") },
      { end: note("${ $workflow.input.schedule.today.end }") },
      { next: note("${ $workflow.input.schedule.tomorrow.start }") },
    ],
  };
  const checked = await verifyFlow(definition, person(ada), { registry: server.registry, events: () => [], limits: { steps: 50, loop: 20, aiSteps: 0 }, waitDays: 30, time: server.time });
  assert.deepEqual(checked.findings.filter(finding => finding.severity === "error"), []);
  await at.repository.putDocumentFlow(flow);
  await at.repository.putRevision({ flow: flow.id, workspace: "default", revision: 1, definition, savedAt: 0, verified: true });
  for (const [day, hour, start, end] of [
    ["2026-03-08", "13", "2026-03-08T05:00:00.000Z", "2026-03-09T04:00:00.000Z"],
    ["2026-11-01", "14", "2026-11-01T04:00:00.000Z", "2026-11-02T05:00:00.000Z"],
  ]) {
    const planned = { occurrence: day + "T09:00:00", at: day + "T" + hour + ":00:00.000Z", timeZone: "America/New_York" };
    assert.equal(await server.runner.scheduled(at.repository, flow, planned, 6000), "started");
    await server.work();
    assert.deepEqual(at.calls.splice(0), [start, start, end, end]);
  }
});

for (const scoped of [false, true]) test((scoped ? "Scoped" : "Ordinary") + " external observations need live grants at admission and dispatch", async () => {
  const at = world(), on = at.server();
  const type = "automation.externalRef.observed";
  const definition: FlowDocument = {
    document: { dsl: flowDslVersion, namespace: "default", name: "review", version: "1.0.0" },
    schedule: { on: { one: { with: { type } } } }, do: [{ changed: note("review") }],
  };
  let readable = false;
  const reference = { id: "ref", connectionId: "erp", decisionId: "decision", recordType: "dispatch", recordId: "order", lastSeenStatus: "Held" };
  if (scoped) {
    const outside = { connectionId: reference.connectionId, recordType: reference.recordType };
    const term = { id: "org.Dispatch", lifecycle: [type], states: ["Held", "Released"], outside };
    definition.document.metadata = { businessScope: { kind: "observation", type: term.id, state: "Held" } };
    definition.schedule = { on: { one: { with: { type, data: { ...outside, lastSeenStatus: "Held" } } } } };
    on.registry.register([{ definition: {
      id: "knowledge.ontology.describe", module: "knowledge", version: 1, description: "Read the vocabulary.", kind: "query",
      input: { type: "object" }, output: { type: "object" }, channels: ["automation"], requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "knowledge.ontology" }], effect: "none", execution: "inline", openWorld: false, idempotent: true,
    }, run: async () => ({ types: [term] }) }]);
  }
  on.registry.register([{ definition: {
    id: "automation.externalRef.get", module: "automation", version: 1, description: "Read an outside record.", kind: "query",
    input: { type: "object" }, output: { type: "object" }, channels: ["automation"], requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "automation.connection" }], effect: "none", execution: "inline", openWorld: false, idempotent: true,
  }, run: async (input, context) => {
    assert.equal(context.actor.id, ada.id);
    assert.deepEqual(input, { id: reference.id });
    if (!readable) throw new WorkspaceError("not_found", "The record is no longer available.");
    return reference;
  } }]);
  on.events.declare("automation", [{ type, version: 1, description: "An outside observation.", data: { type: "object" } }]);
  let sequence = 0;
  const observe = (decisionId = reference.decisionId) => on.events.publish({ ...person(bob), correlationId: `update-${++sequence}` }, type, { ...reference, decisionId }, { subject: reference.id });
  const stale = await observe();
  const enabled = await on.events.publish(person(ada), flowEvents.enabled.type, { id: "flow", revision: 1 }, { subject: "flow" });
  await at.repository.putRevision({ flow: "flow", workspace: "default", revision: 1, definition, savedAt: at.now(), verified: true });
  await at.repository.putDocumentFlow({ id: "flow", workspace: "default", name: "Review", owner: ada, createdAt: at.now(), enabled: true,
    activeRevision: 1, enabledBy: ada, starterEvent: type, personalActivation: await on.events.position("default", enabled.id) });
  const runs = () => at.repository.documentRuns("default", { flow: "flow", limit: 20 });
  await on.runner.starting(await observe());
  readable = true;
  await on.runner.starting(stale);
  await on.runner.starting(await observe("unrelated"));
  assert.equal((await runs()).length, 0);
  await on.runner.starting(await observe());
  assert.equal((await runs()).length, 1);
  readable = false;
  await on.work();
  assert.equal((await runs())[0].state, "failed");
  assert.deepEqual(at.calls, []);
  readable = true;
  if (scoped) {
    await on.runner.starting(await observe());
    reference.lastSeenStatus = "Released";
    await on.work();
    assert.deepEqual(at.calls, [], "a superseded observation cannot authorize a write");
    reference.lastSeenStatus = "Held";
  }
  await on.runner.starting(await observe());
  await on.work();
  assert.deepEqual(at.calls, ["review"]);
});

test("a resumed flow rechecks the current business risk before a write and rejects a missing guard", async () => {
  const at = world(), on = at.server();
  let active = true;
  on.registry.register([{ definition: {
    id: "knowledge.graph.context", module: "knowledge", version: 1, description: "Read risks.", kind: "query",
    input: { type: "object" }, output: { type: "object" }, channels: ["automation"], requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "knowledge.entity" }], effect: "none", execution: "inline", openWorld: false, idempotent: true,
  }, run: async () => ({ entities: [{ id: "bay" }], risks: [{ entity: active ? "bay" : "another" }] }) }]);
  const metadata = { businessScope: { kind: "lookup", entity: "bay", risk: true } };
  const review = { review: { call: "knowledge.graph.context:1@default", with: { entity: "bay" }, export: exportAs("review") } };
  const record = { record: { ...note("pending"), if: '${ $context.review.risks | contains([{"entity":"bay"}]) }' } };
  const stale = await at.start(on, [review, { pause: { wait: "PT1H" } }, record], { metadata });
  const unsafe = await at.start(on, [review, { record: note("unguarded") }], { metadata });
  await on.work();
  assert.equal((await at.run(unsafe)).state, "failed");
  assert.equal((await at.run(stale)).state, "waiting");
  active = false;
  at.clock.advance(3_600_000);
  await on.work();
  assert.equal((await at.run(stale)).state, "failed");
  assert.deepEqual(at.calls, []);
  active = true;
  const current = await at.start(on, [review, record], { metadata });
  await on.work();
  assert.equal((await at.run(current)).state, "done");
  assert.deepEqual(at.calls, ["pending"]);
});
