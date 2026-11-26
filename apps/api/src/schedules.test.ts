import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  createTimeService, epochMilliseconds, fixedClock, flowDslVersion, flowEvents, intlZoneRules, withZoneChange, type FlowDocument, type FlowScheduleSettings, type ZoneRules,
} from "@open-workspace/automation-server/flows";
import { FIRE, startSchedules } from "@open-workspace/automation-server/schedule";
import { startRunner } from "@open-workspace/automation-server/runner";
import type { DocumentFlow } from "@open-workspace/automation-server/repository";
import { businessCalendarUpdated, calendarCapabilities } from "@open-workspace/calendar-server";
import type { ExecutionContext } from "@open-workspace/core/context";
import { openWorkspaceDatabase } from "@open-workspace/database/open";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { createRegistry } from "@open-workspace/server-core/capabilities";
import { createEvents } from "@open-workspace/server-core/events";
import { productLocalization } from "@open-workspace/server-core/localization";
import { createTasks } from "@open-workspace/server-core/tasks";

/*
 * Flows on a schedule, on both databases (G4; GLB-030 to GLB-034; GAT-15 to GAT-18): the automation module's planner
 * and runner on the database's own stores of flows, tasks and events, with a clock the test moves. A "process" here
 * is what one server has in memory, the queue's worker and the planner; a second one on the same database is the
 * server after a restart, or beside another.
 */

const NEW_YORK = "America/New_York";
const ada = { id: "ada", name: "Ada" };

async function world(t: TestContext, engine: "sqlite" | "postgres", start: string) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const directory = mkdtempSync(join(tmpdir(), "workspace-schedules-"));
  const database = await openWorkspaceDatabase(engine, { directory, ...(pg ? { url: await pg.database() } : {}) });
  t.after(async () => { await database.close(); await pg?.stop(); removeTestDirectory(directory); });
  const clock = fixedClock(start);
  const now = () => epochMilliseconds(clock.now());
  const repository = database.automation;
  const notes: string[] = [];

  /** What one server holds in memory, on the shared database: its queue's worker, its registry, its planner. */
  function process(rules: ZoneRules = intlZoneRules) {
    const time = createTimeService({ clock, rules });
    const tasks = createTasks({ repository: database.work.tasks, now });
    const events = createEvents({ outbox: database.work.outbox, tasks, now });
    events.declare("automation", Object.values(flowEvents));
    events.declare("calendar", [businessCalendarUpdated]);
    tasks.defineQueue({ name: "automation", concurrency: 4, timeoutMs: 60_000, maxWaiting: 1000, maxWaitingPerOrganization: 1000, organizationShare: 4 });
    const registry = createRegistry();
    registry.register([{
      definition: {
        acts: [{ act: "edit", resource: "drive.file" }], id: "notes.note.add", version: 1, module: "notes", kind: "command", description: "Adds a note with the text given, and answers how many notes there are. A stand-in for a step that changes something.",
        input: { type: "object", properties: { text: { type: "string" } } }, output: { type: "object", properties: { count: { type: "integer" } } },
        channels: ["http", "automation"], requires: { scopes: ["write"] }, effect: "write", execution: "inline", idempotent: false, openWorld: false,
      },
      run: async (input) => { notes.push(String(input.text)); return { count: notes.length }; },
    }, ...calendarCapabilities(database.calendar, events, time)]);
    const limits = async () => ({ runsPerDay: 6000, steps: 50, loop: 20, aiSteps: 0, pauseAfterFailedRuns: 0, pauseAfterFailingDays: 0 });
    const runner = startRunner({ repository, tasks, events, registry, blocked: async () => [], limits, now });
    const schedules = startSchedules({ repository, tasks, events, registry, runner, time, runsPerDay: async () => 6000 });
    /** Everything that is due now is run, and what that queued, until nothing is. */
    const work = async () => { for (let pass = 0; pass < 12; pass++) { await tasks.tick(); await tasks.idle(); } };
    return { time, tasks, events, registry, runner, schedules, work };
  }

  const person = (zone: string, role: ExecutionContext["role"] = "member"): ExecutionContext => ({
    workspace: "default", role, actor: { ...ada, kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: "test",
    localization: { ...productLocalization, timeZone: zone },
  });
  const definition = (cron: string, settings?: FlowScheduleSettings): FlowDocument => ({
    document: { dsl: flowDslVersion, namespace: "default", name: "report", version: "1.0.0", ...(settings ? { metadata: { schedule: settings } } : {}) },
    schedule: { cron }, do: [{ note: { call: "notes.note.add:1@default", with: { text: "report" } } }],
  });
  /** Turning a revision on, as the flows service does it (documents.ts): fixed as whoever turns it on, planned, and the revision before let go. */
  async function turnOn(on: ReturnType<typeof process>, id: string, revision: number, flowDefinition: FlowDocument, zone = NEW_YORK) {
    const context = person(zone);
    const before = await repository.documentFlow("default", id);
    await repository.putRevision({ flow: id, workspace: "default", revision, definition: flowDefinition, savedAt: now(), by: ada, verified: true });
    const schedule = await on.schedules.arm(flowDefinition, revision, context);
    let flow: DocumentFlow = { id, workspace: "default", name: id, owner: ada, createdAt: before?.createdAt ?? now(), enabled: true, activeRevision: revision, enabledBy: ada, ...(schedule ? { schedule } : {}) };
    await repository.atomically(async (store) => { flow = await on.schedules.wait(store, flow); });
    await on.schedules.release(before);
    return flow;
  }
  async function turnOff(on: ReturnType<typeof process>, id: string) {
    const flow = (await repository.documentFlow("default", id))!;
    await on.schedules.release(flow);
    await repository.putDocumentFlow({ ...flow, enabled: false });
  }
  const flow = async (id: string) => (await repository.documentFlow("default", id))!;
  /** A flow's runs in the order of their occurrences: the occurrence each is named by, how it went and why not. */
  const runs = async (id: string) => (await repository.documentRuns("default", { flow: id, limit: 200 }))
    .map((run) => [run.event, run.state, ...(run.reason ? [run.reason] : [])].join(" ")).sort();
  return { database, repository, clock, process, person, definition, turnOn, turnOff, flow, runs, notes };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: GAT-16: a daily run at nine in New York keeps its local time through the change of the clocks, and each planned occurrence runs once`, async (t) => {
    const at = await world(t, engine, "2026-03-06T12:00:00.000Z");
    const server = at.process();
    // The document names no zone: Ada's own is taken as it is now and kept (FLW-014, GLB-015).
    const on = await at.turnOn(server, "daily", 1, at.definition("0 9 * * *"));
    assert.deepEqual([on.schedule?.timeZone, on.schedule?.dst, on.schedule?.expired, on.schedule?.defaults], [NEW_YORK, { skipped: "skip", repeated: "earlier" }, "cancel", ["timeZone", "dst", "expired"]]);
    assert.deepEqual(on.schedule?.next, { occurrence: "2026-03-06T09:00:00", at: "2026-03-06T14:00:00.000Z" });
    assert.equal(on.schedule?.tzdb, server.time.databaseVersion());
    // Before its time nothing runs.
    at.clock.set("2026-03-06T13:59:59.000Z");
    await server.work();
    assert.deepEqual(await at.runs("daily"), []);
    at.clock.set("2026-03-06T14:00:00.000Z");
    await server.work();
    assert.deepEqual(await at.runs("daily"), ["schedule:2026-03-06T09:00:00 done"]);
    assert.deepEqual(at.notes, ["report"]);
    // Saturday at nine is still 14:00 UTC; Sunday, after the clocks went forward, nine is 13:00 UTC. A fixed period would run at ten.
    assert.deepEqual((await at.flow("daily")).schedule?.next, { occurrence: "2026-03-07T09:00:00", at: "2026-03-07T14:00:00.000Z" });
    at.clock.set("2026-03-07T14:00:00.000Z");
    await server.work();
    assert.deepEqual((await at.flow("daily")).schedule?.next, { occurrence: "2026-03-08T09:00:00", at: "2026-03-08T13:00:00.000Z" });
    at.clock.set("2026-03-08T13:00:00.000Z");
    await server.work();
    assert.deepEqual(await at.runs("daily"), ["schedule:2026-03-06T09:00:00 done", "schedule:2026-03-07T09:00:00 done", "schedule:2026-03-08T09:00:00 done"]);

    // Tried again: the same occurrence asked for a second time, by a task of its own, runs nothing.
    const again = await server.tasks.enqueue(FIRE, { flow: "daily", revision: 1, armedAt: on.schedule!.armedAt, occurrence: "2026-03-08T09:00:00", at: "2026-03-08T13:00:00.000Z" },
      server.runner.runContext({ workspace: "default", actor: ada, correlationId: "again" }), { idempotencyKey: "asked again" });
    await server.work();
    assert.deepEqual((await server.tasks.get(again.id))?.output, { skipped: "The flow no longer waits for this occurrence." });
    // And the store itself adds a run once per flow and occurrence, whoever asks.
    const kept = await at.flow("daily");
    assert.equal(await at.repository.atomically((store) => server.runner.scheduled(store, kept, { occurrence: "2026-03-08T09:00:00", at: "2026-03-08T13:00:00.000Z", timeZone: NEW_YORK }, 6000)), "duplicate");
    assert.equal((await at.runs("daily")).length, 3);
    assert.equal(at.notes.length, 3);

    // Recovered: a second server on the same database looks the schedules over and both work the queue; Monday runs once.
    const second = at.process();
    assert.deepEqual(await second.schedules.reconcile(), { rescheduled: 0, problems: [] });
    at.clock.set("2026-03-09T13:00:00.000Z");
    await Promise.all([server.work(), second.work()]);
    assert.deepEqual((await at.runs("daily")).slice(3), ["schedule:2026-03-09T09:00:00 done"]);
    // A waiting task that was cancelled under a flow that still waits for it is put back when a server starts.
    const waiting = (await at.flow("daily")).schedule!.task!;
    await server.tasks.cancel(waiting);
    at.clock.set("2026-03-10T13:00:00.000Z");
    await server.work();
    assert.equal((await at.runs("daily")).length, 4);
    await at.process().schedules.reconcile();
    await server.work();
    assert.deepEqual((await at.runs("daily")).slice(4), ["schedule:2026-03-10T09:00:00 done"]);
    assert.equal(at.notes.length, 5);
  });

  test(`${engine}: GAT-16: occurrences missed while nothing ran are cancelled or kept by the schedule's own policy, and a changed rule lets go of the old one's`, async (t) => {
    const at = await world(t, engine, "2026-03-09T12:00:00.000Z");
    const server = at.process();
    await at.turnOn(server, "cancels", 1, at.definition("0 9 * * *", { timeZone: NEW_YORK }));
    await at.turnOn(server, "keeps", 1, at.definition("0 9 * * *", { timeZone: NEW_YORK, expired: "keep" }));
    // Nothing works the queue from Monday noon until Thursday 11:00 in New York: three occurrences passed.
    at.clock.set("2026-03-12T15:00:00.000Z");
    await server.work();
    // Cancelled, explicitly: each missed occurrence is recorded as not run; the newest is not yet followed by another, and runs late.
    assert.deepEqual(await at.runs("cancels"), ["schedule:2026-03-09T09:00:00 suppressed expired", "schedule:2026-03-10T09:00:00 suppressed expired", "schedule:2026-03-11T09:00:00 suppressed expired", "schedule:2026-03-12T09:00:00 done"]);
    // Kept: each runs, late, once.
    assert.deepEqual(await at.runs("keeps"), ["schedule:2026-03-09T09:00:00 done", "schedule:2026-03-10T09:00:00 done", "schedule:2026-03-11T09:00:00 done", "schedule:2026-03-12T09:00:00 done"]);
    assert.deepEqual((await at.flow("cancels")).schedule?.next, { occurrence: "2026-03-13T09:00:00", at: "2026-03-13T13:00:00.000Z" });

    // The rule is changed: revision 2 runs at half past nine. What revision 1 waited for is let go, and does not run.
    const old = (await at.flow("cancels")).schedule!.task!;
    const changed = await at.turnOn(server, "cancels", 2, at.definition("30 9 * * *", { timeZone: NEW_YORK }));
    assert.deepEqual([changed.schedule?.revision, changed.schedule?.next], [2, { occurrence: "2026-03-13T09:30:00", at: "2026-03-13T13:30:00.000Z" }]);
    assert.equal((await server.tasks.get(old))?.state, "cancelled");
    at.clock.set("2026-03-13T13:00:00.000Z");
    await server.work();
    assert.equal((await at.runs("cancels")).length, 4);
    // Even put back in the queue, the old revision's task finds the flow waits for something else.
    await server.tasks.retry(old);
    await server.work();
    assert.deepEqual((await server.tasks.get(old))?.output, { skipped: "The flow no longer waits for this occurrence." });
    assert.equal((await at.runs("cancels")).length, 4);
    // Turned on again a moment before its time, with the same rule: the occurrence both revisions name runs once.
    at.clock.set("2026-03-13T13:29:30.000Z");
    await at.turnOn(server, "cancels", 3, at.definition("30 9 * * *", { timeZone: NEW_YORK }));
    at.clock.set("2026-03-13T13:30:00.000Z");
    await server.work();
    const all = await at.repository.documentRuns("default", { flow: "cancels", limit: 200 });
    assert.deepEqual(all.filter((run) => run.event === "schedule:2026-03-13T09:30:00").map((run) => [run.revision, run.state]), [[3, "done"]]);

    // Off is off: an occurrence that passes while the flow is off is not made up for, and turning on plans from now.
    await at.turnOff(server, "cancels");
    at.clock.set("2026-03-14T14:00:00.000Z");
    await server.work();
    assert.equal((await at.runs("cancels")).length, 5);
    const back = await at.turnOn(server, "cancels", 3, at.definition("30 9 * * *", { timeZone: NEW_YORK }));
    assert.deepEqual(back.schedule?.next, { occurrence: "2026-03-15T09:30:00", at: "2026-03-15T13:30:00.000Z" });
    at.clock.set("2026-03-15T13:30:00.000Z");
    await server.work();
    assert.deepEqual((await at.runs("cancels")).slice(5), ["schedule:2026-03-15T09:30:00 done"]);
    // The owner travels: their own zone is another now, and the schedule's is what it was.
    assert.equal((await at.flow("keeps")).schedule?.timeZone, NEW_YORK);
    assert.equal((await at.turnOn(server, "tokyo", 1, at.definition("0 9 * * *"), "Asia/Tokyo")).schedule?.timeZone, "Asia/Tokyo");
    assert.equal((await at.flow("cancels")).schedule?.timeZone, NEW_YORK);
  });

  test(`${engine}: GAT-15: a scheduled run on an hour the clocks skip or repeat follows the policy the flow keeps, and the default is said`, async (t) => {
    const at = await world(t, engine, "2026-03-07T05:00:00.000Z");
    const server = at.process();
    await at.turnOn(server, "skips", 1, at.definition("30 2 * * *", { timeZone: NEW_YORK }));
    const forward = await at.turnOn(server, "shifts", 1, at.definition("30 2 * * *", { timeZone: NEW_YORK, dst: { skipped: "shiftForward", repeated: "later" } }));
    assert.deepEqual([forward.schedule?.dst, forward.schedule?.defaults], [{ skipped: "shiftForward", repeated: "later" }, ["expired"]]);
    // What will happen can be asked before anything is turned on, with the settings that were left to their defaults.
    const preview = await server.schedules.preview({ cron: "30 2 * * *", after: "2026-03-07T05:00:00.000Z", count: 3 }, at.person(NEW_YORK));
    assert.deepEqual([preview.timeZone, preview.dst, preview.defaults], [NEW_YORK, { skipped: "skip", repeated: "earlier" }, ["timeZone", "dst"]]);
    assert.deepEqual(preview.occurrences, [
      { occurrence: "2026-03-07T02:30:00", at: "2026-03-07T07:30:00.000Z", applied: "exact" },
      { occurrence: "2026-03-08T02:30:00", applied: "skip" },
      { occurrence: "2026-03-09T02:30:00", at: "2026-03-09T06:30:00.000Z", applied: "exact" },
      { occurrence: "2026-03-10T02:30:00", at: "2026-03-10T06:30:00.000Z", applied: "exact" },
    ]);
    await assert.rejects(server.schedules.preview({ cron: "30 2 * * *", dst: { skipped: "reject", repeated: "earlier" } }, at.person(NEW_YORK)), /cannot ask anyone/);
    for (const instant of ["2026-03-07T07:30:00.000Z", "2026-03-08T07:30:00.000Z", "2026-03-09T06:30:00.000Z"]) { at.clock.set(instant); await server.work(); }
    // The default skips the night that has no 02:30; chosen explicitly, that night's run is at 03:30 on the wall, under its own name.
    assert.deepEqual(await at.runs("skips"), ["schedule:2026-03-07T02:30:00 done", "schedule:2026-03-09T02:30:00 done"]);
    assert.deepEqual(await at.runs("shifts"), ["schedule:2026-03-07T02:30:00 done", "schedule:2026-03-08T02:30:00 done", "schedule:2026-03-09T02:30:00 done"]);

    // 01:30 on the night the clocks go back: once, at the first of the two by default, at the second when the flow says later.
    at.clock.set("2026-10-31T12:00:00.000Z");
    await at.turnOn(server, "earlier", 1, at.definition("30 1 * * *", { timeZone: NEW_YORK }));
    await at.turnOn(server, "later", 1, at.definition("30 1 * * *", { timeZone: NEW_YORK, dst: { skipped: "skip", repeated: "later" } }));
    at.clock.set("2026-11-01T05:30:00.000Z");
    await server.work();
    assert.deepEqual([await at.runs("earlier"), await at.runs("later")], [["schedule:2026-11-01T01:30:00 done"], []]);
    at.clock.set("2026-11-01T06:30:00.000Z");
    await server.work();
    assert.deepEqual([await at.runs("earlier"), await at.runs("later")], [["schedule:2026-11-01T01:30:00 done"], ["schedule:2026-11-01T01:30:00 done"]]);
  });

  test(`${engine}: GAT-17: a schedule keeps to the version of the business calendar it names, whatever the calendar becomes`, async (t) => {
    const at = await world(t, engine, "2026-09-24T00:00:00.000Z");
    const server = at.process();
    const admin = at.person("Asia/Shanghai", "owner");
    const rules = {
      timeZone: "Asia/Shanghai", workingDays: [1, 2, 3, 4, 5], hours: [{ start: "09:00", end: "18:00" }],
      holidays: [1, 2, 3, 4, 5, 6, 7].map((day) => ({ date: `2026-10-0${day}`, name: "National Day" })), holidaySource: { provider: "State Council notice", version: "2026" },
      exceptions: [{ date: "2026-09-27", working: true, reason: "Worked in exchange for 5 October" }],
    };
    const save = (input: object) => server.registry.execute("calendar.businesscalendar.save", input, admin) as Promise<{ version: number }>;
    assert.equal((await save({ id: "company", name: "Company", rules, expectedVersion: 0 })).version, 1);
    const pinned = { timeZone: "Asia/Shanghai", calendar: { id: "company", version: 1 } };
    const on = await at.turnOn(server, "workdays", 1, at.definition("0 8 * * *", pinned), "Asia/Shanghai");
    assert.deepEqual(on.schedule?.calendar, { id: "company", version: 1 });
    // The company then gives the Sunday back: version 2. The schedule was planned by version 1 and says so.
    assert.equal((await save({ id: "company", rules: { ...rules, exceptions: [{ date: "2026-09-26", working: true }] }, expectedVersion: 1, note: "The Sunday is given back" })).version, 2);
    const preview = await server.schedules.preview({ cron: "0 8 * * *", ...pinned, after: "2026-09-24T12:00:00.000Z", count: 3 }, admin);
    assert.deepEqual(preview.occurrences.map(({ occurrence, applied }) => [occurrence.slice(0, 10), applied]),
      [["2026-09-25", "exact"], ["2026-09-26", "nonWorkingDay"], ["2026-09-27", "exact"], ["2026-09-28", "exact"]]);
    // Friday, then the Sunday that version 1 works, never the Saturday that only version 2 works; then through to the holiday.
    for (const day of ["2026-09-25", "2026-09-26", "2026-09-27", "2026-09-28", "2026-09-29", "2026-09-30", "2026-10-01", "2026-10-08"]) { at.clock.set(`${day}T00:00:00.000Z`); await server.work(); }
    assert.deepEqual(await at.runs("workdays"), ["2026-09-25", "2026-09-27", "2026-09-28", "2026-09-29", "2026-09-30", "2026-10-08"].map((day) => `schedule:${day}T08:00:00 done`));
    // Moving to the new version is the flow's own change: a revision that names it.
    const moved = await at.turnOn(server, "workdays", 2, at.definition("0 8 * * *", { ...pinned, calendar: { id: "company", version: 2 } }), "Asia/Shanghai");
    assert.deepEqual([moved.schedule?.calendar, moved.schedule?.next?.occurrence], [{ id: "company", version: 2 }, "2026-10-09T08:00:00"]);
    // A calendar or a version that is not there stops the flow from being turned on, with the reason.
    await assert.rejects(at.turnOn(server, "nowhere", 1, at.definition("0 8 * * *", { timeZone: "Asia/Shanghai", calendar: { id: "company", version: 9 } })), /has no version 9/);
    assert.equal(await at.repository.documentFlow("default", "nowhere"), undefined);
  });

  test(`${engine}: GAT-18: after the time zone rules change, what ran stays, the next occurrence gets its new instant once and that is published`, async (t) => {
    const at = await world(t, engine, "2026-03-09T12:00:00.000Z");
    const server = at.process();
    await at.turnOn(server, "daily", 1, at.definition("0 9 * * *", { timeZone: NEW_YORK }));
    await at.turnOn(server, "berlin", 1, at.definition("0 9 * * *", { timeZone: "Europe/Berlin" }));
    at.clock.set("2026-03-09T13:00:00.000Z");
    await server.work();
    const before = await at.repository.documentRuns("default", { flow: "daily", limit: 10 });
    assert.deepEqual(before.map((run) => [run.event, run.state, run.at]), [["schedule:2026-03-09T09:00:00", "done", epochMilliseconds("2026-03-09T13:00:00.000Z")]]);
    assert.deepEqual((await at.flow("daily")).schedule?.next, { occurrence: "2026-03-10T09:00:00", at: "2026-03-10T13:00:00.000Z" });

    // The server comes back with another release of the data, in which New York stays on standard time from now on.
    const upgraded = at.process(withZoneChange(intlZoneRules, "2027a", [{ zone: NEW_YORK, from: "2026-03-09T13:00:01Z", offsetSeconds: -18_000 }]));
    assert.deepEqual(await upgraded.schedules.reconcile(), { rescheduled: 1, problems: [] });
    const after = (await at.flow("daily")).schedule!;
    // The same local time, an hour later in UTC; the release it was worked out with is recorded.
    assert.deepEqual([after.next, after.tzdb], [{ occurrence: "2026-03-10T09:00:00", at: "2026-03-10T14:00:00.000Z" }, "2027a"]);
    const [published] = await upgraded.events.list({ workspace: "default", type: "automation.flow.rescheduled", limit: 10 });
    assert.deepEqual(published.data, {
      id: "daily", revision: 1, occurrence: "2026-03-10T09:00:00", was: "2026-03-10T13:00:00.000Z", now: "2026-03-10T14:00:00.000Z", tzdb: { was: server.time.databaseVersion(), now: "2027a" },
    });
    // Berlin's rules did not change: nothing is published for it, and its record moves to the new release.
    assert.equal((await upgraded.events.list({ workspace: "default", type: "automation.flow.rescheduled", limit: 10 })).length, 1);
    assert.equal((await at.flow("berlin")).schedule?.tzdb, "2027a");
    // What already ran is as it was.
    assert.deepEqual(await at.repository.documentRuns("default", { flow: "daily", limit: 10 }), before);
    // At the old instant nothing runs, on either server; at the new one the occurrence runs once.
    at.clock.set("2026-03-10T13:00:00.000Z");
    await Promise.all([server.work(), upgraded.work()]);
    assert.equal((await at.runs("daily")).length, 1);
    at.clock.set("2026-03-10T14:00:00.000Z");
    await upgraded.work();
    assert.deepEqual(await at.runs("daily"), ["schedule:2026-03-09T09:00:00 done", "schedule:2026-03-10T09:00:00 done"]);
    // Looking again changes nothing.
    assert.deepEqual(await upgraded.schedules.reconcile(), { rescheduled: 0, problems: [] });

    // While servers are replaced one by one, one that still has the older data may run an occurrence and plan the next
    // by its own rules. A server with the newer data checks that plan before it runs anything by it.
    at.clock.set("2026-03-11T14:00:00.000Z");
    await server.work();
    assert.deepEqual((await at.flow("daily")).schedule?.next, { occurrence: "2026-03-12T09:00:00", at: "2026-03-12T13:00:00.000Z" });
    at.clock.set("2026-03-12T13:00:00.000Z");
    await upgraded.work();
    assert.equal((await at.runs("daily")).length, 3);
    assert.deepEqual([(await at.flow("daily")).schedule?.next, (await at.flow("daily")).schedule?.tzdb], [{ occurrence: "2026-03-12T09:00:00", at: "2026-03-12T14:00:00.000Z" }, "2027a"]);
    at.clock.set("2026-03-12T14:00:00.000Z");
    await upgraded.work();
    assert.deepEqual((await at.runs("daily")).slice(2), ["schedule:2026-03-11T09:00:00 done", "schedule:2026-03-12T09:00:00 done"]);
    // And a server with the older data that starts now leaves the newer plan as it is.
    assert.deepEqual(await server.schedules.reconcile(), { rescheduled: 0, problems: [] });
    assert.deepEqual([(await at.flow("daily")).schedule?.next, (await at.flow("daily")).schedule?.tzdb], [{ occurrence: "2026-03-13T09:00:00", at: "2026-03-13T14:00:00.000Z" }, "2027a"]);

    // A server that cannot say which release its zones are, or whose zones are wrong, plans nothing and runs nothing by them.
    const unnamed = at.process({ version: "unknown", offsetSeconds: intlZoneRules.offsetSeconds, zones: intlZoneRules.zones });
    await assert.rejects(at.turnOn(unnamed, "unnamed", 1, at.definition("0 9 * * *", { timeZone: NEW_YORK })), /does not say which release/);
    assert.equal(await at.repository.documentFlow("default", "unnamed"), undefined);
    assert.deepEqual((await unnamed.schedules.reconcile()).problems, [{ flow: "*", message: "Time zones cannot be relied on in this environment, so no schedule is planned by it." }]);
    const broken = at.process({ version: "2027a", offsetSeconds: () => 0, zones: () => ["UTC"] });
    await assert.rejects(at.turnOn(broken, "broken", 1, at.definition("0 9 * * *", { timeZone: "UTC" })), /cannot be trusted/);
    assert.deepEqual((await at.flow("daily")).schedule?.next, { occurrence: "2026-03-13T09:00:00", at: "2026-03-13T14:00:00.000Z" });
    // No zone at hand is no reason to use the server's: a schedule without one, turned on by a caller without one, is refused.
    const { localization: _none, ...nobody } = at.person(NEW_YORK);
    await assert.rejects(upgraded.schedules.arm(at.definition("0 9 * * *"), 1, nobody), /names no time zone/);
  });
}
