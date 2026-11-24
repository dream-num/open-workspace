import assert from "node:assert/strict";
import { test } from "node:test";
import { flowDslVersion, type FlowView } from "@open-workspace/automation-server/flows";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Time and business calendars for programs, through HTTP and MCP against the composed server on both databases
 * (G4; GLB-012, GLB-027 to GLB-033; GAT-13, GAT-15 to GAT-18). The same capabilities are what the command line
 * calls (tests/cli.spec.ts); when the flows on a schedule actually run is in schedules.test.ts, with a clock that
 * can be moved.
 */

const MODULES = "files,drive,organization,authorization,admin,localization,calendar,automation";
const NEW_YORK = "America/New_York";
const rules = {
  timeZone: "Asia/Shanghai", workingDays: [1, 2, 3, 4, 5], hours: [{ start: "09:00", end: "12:00" }, { start: "13:00", end: "18:00" }],
  holidays: [1, 2, 3, 4, 5, 6, 7].map((day) => ({ date: `2026-10-0${day}`, name: "National Day" })), holidaySource: { provider: "State Council notice", version: "2026" },
  exceptions: [{ date: "2026-09-27", working: true, reason: "Worked in exchange for 5 October" }],
};

for (const engine of ["sqlite", "postgres"] as const) {
  const start = async (t: Parameters<typeof accountsServer>[0]) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const app = await accountsServer(t, { WORKSPACE_MODULES: MODULES, WORKSPACE_TESTING: "1", ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }) });
    if (pg) t.after(() => pg.stop());
    const hedy = await app.person("hedy", "owner");
    const grace = await app.person("grace", "member");
    const program = await app.app("Scheduler", grace);
    const http = async <T = Record<string, unknown>>(id: string, input: object, who: Headers = grace): Promise<T> => {
      const answer = await app.capability(id, input, who);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    /** A capability as an MCP tool, called by the program signed in for Grace: its answer, or its refusal. */
    const tool = async (id: string, input: object) => {
      const { body } = await app.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, program.headers);
      assert.ok(body.result, JSON.stringify(body));
      return { refused: Boolean(body.result.isError), text: body.result.content[0].text as string, body: body.result.isError ? body.result.structuredContent : JSON.parse(body.result.content[0].text) };
    };
    const mcp = async <T = Record<string, unknown>>(id: string, input: object): Promise<T> => {
      const answer = await tool(id, input);
      assert.ok(!answer.refused, `${id}: ${answer.text}`);
      return answer.body as T;
    };
    return { app, hedy, grace, program, http, tool, mcp };
  };

  test(`${engine}: GAT-13: instants, dates and local times keep their types and values through HTTP and MCP, and no display text is read back`, async (t) => {
    const { app, hedy, grace, http, tool, mcp } = await start(t);
    // A local time to an instant, an instant to a local time, a date to its day: each kind in its own field, each answer typed.
    const exact = { local: "2026-11-20T09:00", timeZone: "Asia/Tokyo" };
    const viaHttp = await http("calendar.time.resolve", exact);
    assert.deepEqual({ ...viaHttp, explanation: undefined, tzdb: undefined },
      { timeZone: "Asia/Tokyo", kind: "exact", local: "2026-11-20T09:00:00", instant: "2026-11-20T00:00:00.000Z", offsetSeconds: 32_400, explanation: undefined, tzdb: undefined });
    assert.match(String(viaHttp.tzdb), /^\d{4}[a-z]+$/);
    assert.deepEqual(await mcp("calendar.time.resolve", exact), viaHttp);
    // What came out goes back in as it is, and gives back what went in: through HTTP one way and MCP the other.
    const back = await mcp("calendar.time.resolve", { instant: viaHttp.instant, timeZone: "Asia/Tokyo" });
    assert.deepEqual([back.kind, back.local, back.instant], ["local", viaHttp.local, viaHttp.instant]);
    assert.deepEqual(await http("calendar.time.resolve", { local: back.local, timeZone: "Asia/Tokyo" }), viaHttp);
    // A date is a day, not a midnight: its bounds are asked for in a zone, and differ by zone.
    const day = await http("calendar.time.resolve", { date: "2026-03-08", timeZone: NEW_YORK });
    assert.deepEqual([day.kind, day.date, day.start, day.end], ["day", "2026-03-08", "2026-03-08T05:00:00.000Z", "2026-03-09T04:00:00.000Z"]);
    assert.deepEqual([(await mcp("calendar.time.resolve", { date: "2026-03-08", timeZone: "Asia/Tokyo" })).start], ["2026-03-07T15:00:00.000Z"]);
    // Left out, the zone is the caller's own, as their settings resolve it; never the server's.
    const mine = (await http<{ context: { timeZone: string } }>("localization.preferences.get", {})).context.timeZone;
    assert.equal((await http("calendar.time.resolve", { instant: "2026-11-20T03:00:00.000Z" })).timeZone, mine);
    const zones = await http<{ tzdb: string; authoritative: boolean; zones: string[] }>("calendar.timezone.list", {});
    assert.ok(zones.authoritative && zones.zones.includes("UTC") && zones.zones.includes(NEW_YORK) && zones.tzdb === viaHttp.tzdb);

    // One kind is not taken for another, and what a person is shown is not an input: each is refused, over both ways in.
    for (const wrong of [{ instant: "2026-11-20T03:00:00" }, { instant: "2026-11-20" }, { local: "2026-11-20T09:00:00Z" }, { local: "2026-11-20T09:00+09:00" }, { date: "2026-11-20T00:00" },
      { date: "Nov 20, 2026" }, { date: "11/20/2026" }, { local: "Nov 20, 2026, 9:00 AM" }, { date: "2026-02-30" }, { local: "2026-11-20T24:00" },
      { local: "2026-11-20T09:00", instant: "2026-11-20T00:00:00Z" }, {}, { date: "2026-11-20", timeZone: "Tokyo" }]) {
      const refusedHttp = await app.capability("calendar.time.resolve", { timeZone: "Asia/Tokyo", ...wrong }, grace);
      assert.deepEqual([refusedHttp.status, refusedHttp.body.code], [400, "invalid_input"], JSON.stringify(wrong));
      const refusedMcp = await tool("calendar.time.resolve", { timeZone: "Asia/Tokyo", ...wrong });
      assert.ok(refusedMcp.refused, JSON.stringify(wrong));
    }

    // Dates and clock times in a business calendar: saved over HTTP, read over MCP, saved again from what MCP gave.
    const saved = await http<{ version: number; rules: typeof rules; savedAt: string }>("calendar.businesscalendar.save", { id: "company", name: "Company", rules, expectedVersion: 0 }, hedy);
    assert.equal(saved.version, 1);
    assert.deepEqual(saved.rules.hours, [{ start: "09:00:00", end: "12:00:00" }, { start: "13:00:00", end: "18:00:00" }]);
    assert.deepEqual(saved.rules.holidays[0], { date: "2026-10-01", name: "National Day" });
    assert.match(saved.savedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    const read = await mcp<typeof saved>("calendar.businesscalendar.get", { id: "company" });
    assert.deepEqual(read, saved);
    const again = await http<typeof saved>("calendar.businesscalendar.save", { id: "company", rules: read.rules, expectedVersion: 1 }, hedy);
    assert.deepEqual([again.version, again.rules], [2, saved.rules]);
    // A date worked out in working days is a date, with the version of the calendar it was worked out by.
    const due = { start: "2026-09-25", workingDays: 5, due: "2026-10-08", calendar: { id: "company", version: 2 } };
    assert.deepEqual(await mcp("calendar.workingday.add", { calendar: "company", start: "2026-09-25", days: 5 }), due);
    assert.deepEqual(await http("calendar.workingday.add", { calendar: "company", start: due.start, days: due.workingDays, version: due.calendar.version }), due);
  });

  test(`${engine}: GAT-15: a local time the clocks skip or show twice is explained with its choices, and the choice made is what is answered`, async (t) => {
    const { app, grace, http, mcp, tool } = await start(t);
    const skipped = await http("calendar.time.resolve", { local: "2026-03-08T02:30", timeZone: NEW_YORK });
    assert.deepEqual({ ...skipped, tzdb: undefined, explanation: undefined }, {
      timeZone: NEW_YORK, kind: "skipped", local: "2026-03-08T02:30:00", transition: "2026-03-08T07:00:00.000Z",
      shiftedForward: { local: "2026-03-08T03:30:00", instant: "2026-03-08T07:30:00.000Z" }, tzdb: undefined, explanation: undefined,
    });
    assert.match(String(skipped.explanation), /does not exist in America\/New_York/);
    assert.deepEqual(await mcp("calendar.time.resolve", { local: "2026-03-08T02:30", timeZone: NEW_YORK }), skipped);
    const forward = await mcp("calendar.time.resolve", { local: "2026-03-08T02:30", timeZone: NEW_YORK, dst: { skipped: "shiftForward", repeated: "earlier" } });
    assert.deepEqual([forward.kind, forward.applied, forward.instant, forward.offsetSeconds], ["skipped", "shiftForward", "2026-03-08T07:30:00.000Z", -14_400]);
    const skip = await http("calendar.time.resolve", { local: "2026-03-08T02:30", timeZone: NEW_YORK, dst: { skipped: "skip", repeated: "earlier" } });
    assert.deepEqual([skip.applied, skip.instant], ["skip", undefined]);
    const repeated = await mcp("calendar.time.resolve", { local: "2026-11-01T01:30", timeZone: NEW_YORK });
    assert.deepEqual([repeated.kind, repeated.earlier, repeated.later, repeated.instant], ["repeated", { instant: "2026-11-01T05:30:00.000Z", offsetSeconds: -14_400 }, { instant: "2026-11-01T06:30:00.000Z", offsetSeconds: -18_000 }, undefined]);
    const later = await http("calendar.time.resolve", { local: "2026-11-01T01:30", timeZone: NEW_YORK, dst: { skipped: "skip", repeated: "later" } });
    assert.deepEqual([later.applied, later.instant], ["later", "2026-11-01T06:30:00.000Z"]);
    // Asked to refuse, it refuses with the reason and the choices, the same over both ways in.
    const refused = await app.capability("calendar.time.resolve", { local: "2026-11-01T01:30", timeZone: NEW_YORK, dst: { skipped: "reject", repeated: "reject" } }, grace);
    assert.deepEqual([refused.status, refused.body.code, refused.body.detail.choices], [400, "invalid_input", ["earlier", "later"]]);
    const refusedTool = await tool("calendar.time.resolve", { local: "2026-11-01T01:30", timeZone: NEW_YORK, dst: { skipped: "reject", repeated: "reject" } });
    assert.deepEqual([refusedTool.refused, refusedTool.body.detail.choices], [true, ["earlier", "later"]]);

    // A schedule's default is said before anything is turned on: skip a skipped time, the earlier of two (GLB-030).
    const preview = await http<{ dst: object; defaults: string[]; occurrences: object[] }>("automation.schedule.preview", { cron: "30 2 * * *", timeZone: NEW_YORK, after: "2026-03-07T12:00:00.000Z", count: 2 });
    assert.deepEqual([preview.dst, preview.defaults], [{ skipped: "skip", repeated: "earlier" }, ["dst"]]);
    assert.deepEqual(preview.occurrences, [
      { occurrence: "2026-03-08T02:30:00", applied: "skip" }, { occurrence: "2026-03-09T02:30:00", at: "2026-03-09T06:30:00.000Z", applied: "exact" },
      { occurrence: "2026-03-10T02:30:00", at: "2026-03-10T06:30:00.000Z", applied: "exact" },
    ]);
    assert.deepEqual(await mcp("automation.schedule.preview", { cron: "30 2 * * *", timeZone: NEW_YORK, after: "2026-03-07T12:00:00.000Z", count: 2 }), preview);
  });

  test(`${engine}: GAT-16: a flow on a schedule is checked, turned on with its zone and policy fixed, and shown with its next occurrence`, async (t) => {
    const { app, grace, http, mcp } = await start(t);
    const definition = (cron: string, settings?: object) => ({
      document: { dsl: flowDslVersion, namespace: "default", name: "report", version: "1.0.0", ...(settings ? { metadata: { schedule: settings } } : {}) },
      schedule: { cron }, do: [{ zones: { call: "calendar.timezone.list:1@default", with: {} } }],
    });
    const findings = async (flow: FlowView) => (await http<{ findings: { code: string; severity: string; pointer?: string }[] }>("automation.flow.verify", { id: flow.id, revision: flow.draftRevision })).findings
      .filter((finding) => finding.severity === "error").map((finding) => [finding.code, finding.pointer]);
    // What is wrong with a schedule is found before it is turned on, each at its place.
    const wrong = await http<FlowView>("automation.flow.create", { definition: definition("0 9 * *", { timeZone: "New York", dst: { skipped: "reject", repeated: "earlier" }, expired: "sometimes", calendar: { id: "company" }, every: "day" }) });
    assert.deepEqual((await findings(wrong)).sort(), [
      ["schedule_calendar", "/document/metadata/schedule/calendar"], ["schedule_cron", "/schedule/cron"], ["schedule_dst", "/document/metadata/schedule/dst"],
      ["schedule_expired", "/document/metadata/schedule/expired"], ["schedule_settings", "/document/metadata/schedule/every"], ["schedule_zone", "/document/metadata/schedule/timeZone"],
    ]);
    assert.equal((await app.capability("automation.flow.turnon", { id: wrong.id, revision: wrong.draftRevision }, grace)).status, 412);

    const flow = await http<FlowView>("automation.flow.create", { definition: definition("0 9 * * 1-5", { timeZone: NEW_YORK }), name: "Weekday report" });
    assert.deepEqual(await findings(flow), []);
    assert.equal(flow.schedule, undefined);
    const on = await http<FlowView>("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision });
    const schedule = on.schedule!;
    assert.deepEqual({ ...schedule, next: undefined, tzdb: undefined }, {
      cron: "0 9 * * 1-5", timeZone: NEW_YORK, dst: { skipped: "skip", repeated: "earlier" }, expired: "cancel", defaults: ["dst", "expired"], revision: flow.draftRevision, next: undefined, tzdb: undefined,
    });
    // Its next occurrence is nine o'clock on a weekday in New York, whenever this runs, and the instant is that local time there.
    assert.match(schedule.next!.occurrence, /^\d{4}-\d{2}-\d{2}T09:00:00$/);
    const there = await http("calendar.time.resolve", { instant: schedule.next!.at, timeZone: NEW_YORK });
    assert.equal(there.local, schedule.next!.occurrence);
    assert.ok(Date.parse(schedule.next!.at) > Date.now());
    // Programs see the same, among the flows on a schedule.
    const listed = await mcp<FlowView[]>("automation.flow.list", { format: "document", starter: "schedule" });
    assert.deepEqual(listed.map((entry) => entry.id).sort(), [wrong.id, flow.id].sort());
    assert.deepEqual(listed.filter((entry) => entry.enabled).map((entry) => [entry.id, entry.schedule]), [[flow.id, schedule]]);
    assert.deepEqual(await http<FlowView[]>("automation.flow.list", { format: "document", starter: "event" }), []);
    // The task that waits for it is the flow owner's, in the automation queue, not before its time.
    const [waiting] = (await app.database.work.tasks.list({ workspace: "default", queue: "automation", limit: 50 })).filter((task) => task.kind === "automation.schedule.fire");
    assert.deepEqual([waiting.state, waiting.runAfter, waiting.actor.id], ["queued", Date.parse(schedule.next!.at), "grace"]);

    // Without a zone in the document, the zone of whoever turns it on is taken and said to be a default.
    const own = await http<FlowView>("automation.flow.create", { definition: definition("30 7 * * *") });
    const mine = (await http<{ context: { timeZone: string } }>("localization.preferences.get", {})).context.timeZone;
    const ownOn = await http<FlowView>("automation.flow.turnon", { id: own.id, revision: own.draftRevision });
    assert.deepEqual([ownOn.schedule?.timeZone, ownOn.schedule?.defaults], [mine, ["timeZone", "dst", "expired"]]);
    // Turned off, it keeps what it ran by and waits for nothing.
    const off = await http<FlowView>("automation.flow.turnoff", { id: flow.id });
    assert.deepEqual([off.enabled, off.schedule?.timeZone, off.schedule?.next], [false, NEW_YORK, undefined]);
    assert.equal((await app.database.work.tasks.get(waiting.id))?.state, "cancelled");
    // Every so often is a length of time, not a time of the day (F3): its zone is fixed too, here the caller's, and it is shown as ISO 8601.
    const every = await http<FlowView>("automation.flow.create", { definition: { ...definition("0 9 * * *"), schedule: { every: { hours: 1 } } } });
    assert.deepEqual(await findings(every), []);
    const everyOn = await http<FlowView>("automation.flow.turnon", { id: every.id, revision: every.draftRevision });
    assert.deepEqual([everyOn.schedule?.every, everyOn.schedule?.cron, everyOn.schedule?.timeZone], ["PT1H", undefined, mine]);
  });

  test(`${engine}: GAT-17: a business calendar changes by versions; the change lists the days and deadlines it moves, and only administrators make it`, async (t) => {
    const { app, hedy, grace, http, mcp, tool } = await start(t);
    await http("calendar.businesscalendar.save", { id: "company", name: "Company", rules, expectedVersion: 0 }, hedy);
    const first = await mcp("calendar.workingday.add", { calendar: "company", start: "2026-09-25", days: 1 });
    assert.deepEqual(first, { start: "2026-09-25", workingDays: 1, due: "2026-09-27", calendar: { id: "company", version: 1 } });
    // Before the change is made, what it would move is asked for with the rules not saved yet.
    const next = { ...rules, exceptions: [{ date: "2026-09-26", working: true, reason: "Worked in exchange for 5 October" }] };
    const deadlines = [{ start: "2026-09-25", workingDays: 1 }, { start: "2026-09-25", workingDays: 5 }];
    const would = await http<{ days: { date: string; was: { working: boolean }; now: { working: boolean } }[]; deadlines: object[]; now?: object }>(
      "calendar.businesscalendar.compare", { id: "company", version: 1, rules: next, from: "2026-09-01", until: "2026-11-01", deadlines });
    assert.deepEqual(would.days.map(({ date, was, now }) => [date, was.working, now.working]), [["2026-09-26", false, true], ["2026-09-27", true, false]]);
    assert.deepEqual(would.deadlines, [
      { start: "2026-09-25", workingDays: 1, was: "2026-09-27", now: "2026-09-26", changed: true }, { start: "2026-09-25", workingDays: 5, was: "2026-10-08", now: "2026-10-08", changed: false },
    ]);
    assert.equal(would.now, undefined);
    // A member cannot make it, over either way in; over MCP administration is not offered at all until the organization opens it.
    const denied = await app.capability("calendar.businesscalendar.save", { id: "company", rules: next, expectedVersion: 1 }, grace);
    assert.deepEqual([denied.status, denied.body.code], [403, "forbidden"]);
    // The list comes in pages; every page is read.
    const lister = (await app.app("Lister", hedy)).headers;
    const tools: string[] = [];
    let cursor: string | undefined;
    do {
      const page = (await app.mcp("tools/list", cursor ? { cursor } : {}, lister)).body.result as { tools: { name: string }[]; nextCursor?: string };
      tools.push(...page.tools.map((entry) => entry.name));
      cursor = page.nextCursor;
    } while (cursor);
    assert.ok(tools.includes("calendar_businesscalendar_get") && tools.includes("calendar_workingday_add") && tools.includes("calendar_time_resolve") && tools.includes("calendar_workinghours_save"));
    assert.ok(!tools.includes("calendar_businesscalendar_save"));
    // Made from a version that is no longer the newest, it is refused; made from the newest, it is version 2 and published.
    const stale = await app.capability("calendar.businesscalendar.save", { id: "company", rules: next, expectedVersion: 0 }, hedy);
    assert.deepEqual([stale.status, stale.body.code], [409, "conflict"]);
    const second = await http<{ version: number; note: string }>("calendar.businesscalendar.save", { id: "company", rules: next, expectedVersion: 1, note: "The Sunday is given back" }, hedy);
    assert.deepEqual([second.version, second.note], [2, "The Sunday is given back"]);
    const published = await app.database.work.outbox.list({ workspace: "default", type: "calendar.businesscalendar.updated", limit: 10 });
    assert.deepEqual(published.map((event) => event.data).reverse(), [{ id: "company", version: 1, owner: "organization" }, { id: "company", version: 2, previousVersion: 1, owner: "organization" }]);

    // Nothing that was worked out is rewritten: version 1 answers as it did, by its number, for good; the newest answers anew.
    assert.deepEqual(await http("calendar.workingday.add", { calendar: "company", version: 1, start: "2026-09-25", days: 1 }), first);
    assert.deepEqual(await mcp("calendar.workingday.add", { calendar: "company", start: "2026-09-25", days: 1 }), { ...first, due: "2026-09-26", calendar: { id: "company", version: 2 } });
    const old = await mcp<{ version: number; latestVersion: number; rules: typeof rules }>("calendar.businesscalendar.get", { id: "company", version: 1 });
    assert.deepEqual([old.version, old.latestVersion, old.rules.exceptions.map(({ date }) => date)], [1, 2, ["2026-09-27"]]);
    // The two versions compared give what the preview gave.
    const between = await mcp<typeof would>("calendar.businesscalendar.compare", { id: "company", version: 1, with: 2, from: "2026-09-01", until: "2026-11-01", deadlines });
    assert.deepEqual([between.days, between.deadlines, between.now], [would.days, would.deadlines, { id: "company", version: 2 }]);

    // A person's own working hours are theirs to save, also from a program; nobody else sees them listed.
    const hours = await mcp<{ id: string; owner: object; appliesTo: string[] }>("calendar.workinghours.save", { rules: { ...rules, holidays: [], exceptions: [], hours: [{ start: "10:00", end: "16:00" }] }, expectedVersion: 0 });
    assert.deepEqual([hours.id, hours.owner, hours.appliesTo], ["person:grace", { kind: "person", id: "grace" }, ["availability"]]);
    assert.deepEqual((await mcp<{ id: string }[]>("calendar.businesscalendar.list", {})).map((entry) => entry.id), ["company", "person:grace"]);
    assert.deepEqual((await http<{ id: string; appliesTo: string[] }[]>("calendar.businesscalendar.list", {}, hedy)).map((entry) => [entry.id, entry.appliesTo]), [["company", ["schedules", "deadlines"]]]);
    assert.equal((await app.capability("calendar.businesscalendar.get", { id: "person:grace" }, hedy)).status, 404);
    assert.equal((await app.capability("calendar.businesscalendar.save", { id: "person:grace", rules, expectedVersion: 1 }, hedy)).status, 400);
    assert.ok((await tool("calendar.workingday.add", { calendar: "nowhere", start: "2026-09-25", days: 1 })).refused);
    // Rules that make no sense are refused whole.
    assert.equal((await app.capability("calendar.businesscalendar.save", { id: "plant", name: "Plant", rules: { ...rules, timeZone: "China" }, expectedVersion: 0 }, hedy)).status, 400);
    assert.equal((await app.capability("calendar.businesscalendar.save", { id: "plant", name: "Plant", rules: { ...rules, hours: [{ start: "18:00", end: "09:00" }] }, expectedVersion: 0 }, hedy)).status, 400);
    assert.equal((await app.capability("calendar.businesscalendar.get", { id: "plant" }, hedy)).status, 404);
  });
}
