import assert from "node:assert/strict";
import { test } from "node:test";
import type { AccessReviewByPersonResult, AccessReviewGrant } from "@open-workspace/core/access-review";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { CALENDAR_REPOSITORY, type CalendarRepository } from "@open-workspace/calendar-server/repository";
import { installed } from "./modules.ts";
import { accountsServer, kindGrant, type Headers } from "./testing.ts";

/*
 * Calendars and events on the workspace's own store, through HTTP and MCP against the composed server on both
 * databases (L1; COM-07, AUTH-13, GLB-029 to GLB-033; AT-36, GAT-14 to GAT-17). The page calls the same capabilities
 * (tests/calendar.spec.ts), and the command line and flows reach them by the catalog.
 */

const MODULES = "files,drive,organization,authorization,admin,localization,calendar";
const NEW_YORK = "America/New_York", TOKYO = "Asia/Tokyo";

interface Occurrence { id: string; event: string; calendar: string; recurrenceId: string; time: { kind: string; start: string; end: string }; start: string; end: string; title: string; changed?: boolean; applied?: string; invited?: boolean; hidden?: boolean }
interface EventView { id: string; calendar: string; uid: string; version: number; title: string; time: Record<string, unknown>; defaults?: string[]; exdates?: string[]; overrides?: { recurrenceId: string }[]; recurrence?: string; canEdit: boolean; invited?: boolean; hidden?: boolean; attachments: object[]; description?: string; location?: string }

for (const engine of ["sqlite", "postgres"] as const) {
  const start = async (t: Parameters<typeof accountsServer>[0], observe?: (repository: CalendarRepository) => void) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const app = await accountsServer(t, { WORKSPACE_MODULES: MODULES, WORKSPACE_TESTING: "1", ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }) },
      observe && installed.map(module => module.manifest.id !== "calendar" ? module : { ...module, start(context, services) {
        observe(services.get(CALENDAR_REPOSITORY));
        return module.start(context, services);
      } }));
    if (pg) t.after(() => pg.stop());
    const hedy = await app.person("hedy", "owner");
    const grace = await app.person("grace", "member");
    const ada = await app.person("ada", "member");
    const program = await app.app("Planner", grace);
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
      let answer = await tool(id, input);
      // What cannot be undone is asked about first when an app does it (AGP-031): Grace confirms, and the same call runs.
      if (answer.refused && await app.confirm(answer.body, grace)) answer = await tool(id, input);
      assert.ok(!answer.refused, `${id}: ${answer.text}`);
      return answer.body as T;
    };
    const list = async (input: object, who: Headers = grace) => (await http<{ occurrences: Occurrence[] }>("calendar.event.list", input, who)).occurrences;
    const published = async (type: string) => (await app.database.work.outbox.list({ workspace: "default", type, limit: 50 })).map((event) => event.data as Record<string, unknown>).reverse();
    return { app, hedy, grace, ada, program, http, tool, mcp, list, published };
  };

  test(`${engine}: the organizer publishes, updates and withdraws a versioned appointment schedule over HTTP and MCP`, async (t) => {
    const { app, hedy, grace, ada, http, mcp, published } = await start(t);
    const calendar = "primary:grace";
    const settings = { title: "Office hours", timeZone: NEW_YORK, durationMinutes: 30, minimumLeadMinutes: 240,
      advanceDays: 14, bufferMinutes: 10, dailyLimit: 2, reminderMinutes: [1440, 10, 0],
      descriptionLines: [{ runs: [{ text: "Bring a draft", bold: true }] }],
      questions: [{ id: "topic", type: "text", label: "Topic", required: true }],
      adjustments: [{ date: "2027-05-01", periods: [] }], windows: [{ weekday: 1, startMinute: 540, endMinute: 660 }] };
    const created = await mcp<{ id: string; version: number; publicId?: string }>("calendar.appointment.create", { calendar, settings });
    assert.equal(created.publicId, undefined);
    assert.deepEqual({ ...created }, { ...settings, id: created.id, calendar, version: 1, description: "Bring a draft" });
    assert.equal(created.version, 1);
    const target = { calendar, id: created.id };
    assert.deepEqual(await http("calendar.appointment.list", { calendar }), [created]);
    assert.deepEqual(await mcp("calendar.appointment.get", target), created);
    await http("calendar.access.share", { calendar, subject: { kind: "user", id: "ada" }, level: "manage" });
    assert.equal((await app.capability("calendar.appointment.publish", { ...target, expectedVersion: 1 }, ada)).status, 403);
    const draft = await http<{ version: number }>("calendar.appointment.update", { ...target, expectedVersion: 1, settings: { ...settings, title: "Public office hours" } });
    const live = await mcp<{ publicId: string; version: number }>("calendar.appointment.publish", { ...target, expectedVersion: draft.version });
    assert.match(live.publicId, /^[0-9a-f-]{36}$/);
    const review = () => http<{ publications: { id: string; action: string }[] }>(
      "authorization.review.byPerson", { userId: "ada" }, hedy);
    const publishedAccess = await review();
    assert.ok(publishedAccess.publications.some(link => link.id === created.id && link.action === "book"));
    assert.ok(!JSON.stringify(publishedAccess).includes(live.publicId));
    const open = await http<{ id: string }>("calendar.calendar.create", {
      name: "Shared calendar", timeZone: NEW_YORK, kind: "team", organization: "read",
    }, hedy);
    const calendarAccess = (userId: string) => http<AccessReviewByPersonResult>("authorization.review.byPerson", {
      userId, resourceType: "calendar.calendar",
    }, hedy).then(result => result.entries.find(entry => entry.resource.id === open.id));
    const ownerAccess = await calendarAccess("hedy");
    assert.equal(ownerAccess?.owner, true);
    assert.ok(ownerAccess?.sources.some(source => source.via === "owner"));
    const sharedAccess = await calendarAccess("ada");
    assert.equal(sharedAccess?.role, "viewer");
    assert.ok(sharedAccess?.sources.some(source => source.via === "organization"));
    const rows = await http<AccessReviewGrant[]>("authorization.review.resource", { type: "calendar.calendar", id: open.id }, hedy);
    assert.ok(rows.some(row => row.kind === "owner" && row.people?.some(person => person.userId === "hedy" && person.owner)));
    assert.ok(rows.some(row => row.kind === "organization" && row.people?.some(person => person.userId === "ada" && person.role === "viewer")));
    const other = await http<{ id: string }>("calendar.calendar.create", { name: "Unrelated calendar", timeZone: NEW_YORK });
    const grant = kindGrant("calendar.calendar", "read", "write_draft");
    const editor = await app.app("Schedule editor", grace, { items: [{ ...grant, resource: { ...grant.resource, id: calendar } }] });
    const edit = { ...target, expectedVersion: live.version, settings: { ...settings, description: "Bring your questions" } };
    assert.equal((await app.capability("calendar.appointment.update", edit, editor.headers)).status, 403);
    assert.equal((await app.capability("calendar.appointment.get", { ...target, calendar: other.id }, editor.headers)).status, 403);
    assert.deepEqual(await http("calendar.appointment.get", target), live);
    const updated = await mcp<{ version: number; publicId: string }>("calendar.appointment.update", edit);
    assert.equal(updated.publicId, live.publicId);
    assert.equal((await app.capability("calendar.appointment.withdraw", { ...target, expectedVersion: live.version }, grace)).status, 409);
    const withdrawn = await http<{ version: number; publicId?: string }>("calendar.appointment.withdraw", { ...target, expectedVersion: updated.version });
    assert.equal(withdrawn.publicId, undefined);
    assert.ok(!(await review()).publications.some(link => link.id === created.id));
    const again = await http<{ publicId: string }>("calendar.appointment.publish", { ...target, expectedVersion: withdrawn.version });
    assert.notEqual(again.publicId, live.publicId);
    assert.deepEqual(await published("calendar.appointment.changed"), ["create", "update", "publish", "update", "withdraw", "publish"]
      .map((action, index) => ({ action, id: created.id, version: index + 1 })));
  });

  test(`${engine}: timed events repeat by the hour or minute while all-day series use whole days`, async t => {
    const { app, grace, http, mcp } = await start(t);
    const time = { kind: "zoned", timeZone: "UTC", start: "2028-01-12T09:00", end: "2028-01-12T09:05" };
    const hourly = await mcp<EventView>("calendar.event.create", { title: "Every other hour", time, recurrence: "FREQ=HOURLY;INTERVAL=2;COUNT=3" });
    const minutely = await http<EventView>("calendar.event.create", { title: "Quarter-hourly", time, recurrence: "FREQ=MINUTELY;INTERVAL=15;COUNT=3" });
    const { occurrences } = await http<{ occurrences: Occurrence[] }>("calendar.event.list", { from: "2028-01-12T00:00:00Z", to: "2028-01-13T00:00:00Z" });
    const starts = (event: EventView) => occurrences.filter(o => o.event === event.id).map(o => o.start.slice(11, 16));
    assert.deepEqual(starts(hourly), ["09:00", "11:00", "13:00"]);
    assert.deepEqual(starts(minutely), ["09:00", "09:15", "09:30"]);
    const day = { kind: "allDay", start: "2028-01-12", end: "2028-01-13" };
    for (const recurrence of ["FREQ=MINUTELY", "FREQ=HOURLY"]) {
      assert.equal((await app.capability("calendar.event.create", { time: day, recurrence }, grace)).status, 400);
    }
    assert.equal((await app.capability("calendar.event.update", { event: hourly.id, expectedVersion: hourly.version, time: day }, grace)).status, 400);
    const { event } = await mcp<{ event: EventView }>("calendar.event.update", { event: hourly.id, expectedVersion: hourly.version, time: day, recurrence: "FREQ=DAILY;INTERVAL=2" });
    assert.equal(event.time.kind, "allDay");
    const ics = ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:date-only-hourly", "DTSTART;VALUE=DATE:20280115", "DTEND;VALUE=DATE:20280116",
      "RRULE:FREQ=HOURLY;INTERVAL=2", "END:VEVENT", "END:VCALENDAR"].join("\r\n");
    const imported = await http<{ created: string[]; differences: { code: string }[] }>("calendar.event.import", { ics });
    assert.ok(imported.differences.some(change => change.code === "recurrence_not_expanded"));
    assert.equal((await http<EventView>("calendar.event.get", { event: imported.created[0] })).recurrence, "FREQ=HOURLY;INTERVAL=2");
    const range = await http<{ occurrences: Occurrence[] }>("calendar.event.list", { from: "2028-01-15T00:00:00Z", to: "2028-01-18T00:00:00Z" });
    assert.equal(range.occurrences.filter(o => o.event === imported.created[0]).length, 1);
  });

  test(`${engine}: approval to edit a draft cannot cover a future published revision`, async t => {
    let release!: () => void, reached!: () => void, hold = false;
    const read = new Promise<void>(resolve => { reached = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    const { app, grace, http } = await start(t, repository => {
      const find = repository.appointmentSchedule.bind(repository);
      t.mock.method(repository, "appointmentSchedule", async (...args: Parameters<typeof find>) => {
        const schedule = await find(...args);
        if (hold) { hold = false; reached(); await released; }
        return schedule;
      });
    });
    const calendar = "primary:grace", settings = { title: "Office hours", timeZone: "UTC", durationMinutes: 30,
      minimumLeadMinutes: 0, advanceDays: 7, bufferMinutes: 0, windows: [{ weekday: 5, startMinute: 540, endMinute: 660 }] };
    const { id } = await http<{ id: string }>("calendar.appointment.create", { calendar, settings });
    const grant = kindGrant("calendar.calendar", "write_draft");
    const draftEditor = await app.app("Private draft editor", grace, { items: [{ ...grant, resource: { ...grant.resource, id: calendar } }] });
    const authorizedDraft = await app.capability("calendar.appointment.update", { calendar, id, expectedVersion: 1, settings }, draftEditor.headers);
    assert.equal(authorizedDraft.status, 200, JSON.stringify(authorizedDraft.body));
    hold = true;
    const update = app.capability("calendar.appointment.update", { calendar, id, expectedVersion: 3, settings: { ...settings, title: "Changed by app" } }, draftEditor.headers);
    try {
      await read;
      await http("calendar.appointment.publish", { calendar, id, expectedVersion: 2 });
    } finally { release(); }
    const result = await update;
    assert.deepEqual([result.status, result.body.code], [409, "conflict"]);
    const live = await http<{ version: number; title: string }>("calendar.appointment.get", { calendar, id });
    assert.deepEqual([live.version, live.title], [3, "Office hours"]);
  });

  test(`${engine}: unsigned booking pages disclose only published details and free slots, then disappear on withdrawal or owner removal`, async (t) => {
    const { app, grace, ada, http } = await start(t);
    const target = Date.now() + 3 * 86400_000;
    const day = (offset: number) => new Date(target + offset * 86400_000).toISOString().slice(0, 10);
    const date = day(0);
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay() || 7;
    const calendar = "primary:grace", settings = { title: "Talk to us", description: "A short conversation", timeZone: "UTC", durationMinutes: 30,
      minimumLeadMinutes: 0, advanceDays: 10, bufferMinutes: 0, windows: [{ weekday, startMinute: 540, endMinute: 630 }] };
    const { id } = await http<{ id: string }>("calendar.appointment.create", { calendar, settings });
    const live = await http<{ publicId: string; version: number }>("calendar.appointment.publish", { calendar, id, expectedVersion: 1 });
    await http("calendar.event.create", { calendar, title: "Private name and conversation", visibility: "private", busy: true,
      time: { kind: "instant", start: `${date}T09:30:00Z`, end: `${date}T10:00:00Z` } });
    const get = (key: string, zone = TOKYO) => app.call("GET", `/workspace-api/bookings/${key}?date=${date}&timeZone=${encodeURIComponent(zone)}`);
    const page = await get(live.publicId);
    assert.equal(page.status, 200, JSON.stringify(page.body));
    assert.equal(page.headers["cache-control"], "no-store");
    assert.deepEqual(page.body, { version: live.version, title: settings.title, description: settings.description, timeZone: "UTC", viewerTimeZone: TOKYO, date, durationMinutes: 30,
      slots: [{ start: `${date}T09:00:00.000Z`, end: `${date}T09:30:00.000Z` }, { start: `${date}T10:00:00.000Z`, end: `${date}T10:30:00.000Z` }] });
    const grid = (start: string, anchor: string) => app.call("GET",
      `/workspace-api/bookings/${live.publicId}?date=${anchor}&timeZone=${encodeURIComponent(TOKYO)}&gridStart=${start}`);
    const anchor = day(-6);
    // A month starting on Saturday can leave its final rolling week one day beyond the 42 picker cells.
    const edge = await grid(day(-42), anchor);
    assert.equal(edge.status, 200);
    assert.deepEqual(edge.body.following.at(-1), { date, slots: page.body.slots });
    assert.deepEqual(edge.body.availableDates, []);
    assert.equal((await grid(day(-43), anchor)).status, 400);
    assert.equal((await grid(day(1), date)).status, 400);
    const week = await grid(anchor, anchor);
    assert.equal(week.body.availableDates[0], date);
    assert.equal(week.body.following.length, 6);
    assert.ok(!JSON.stringify(week.body).includes("Private name"));
    const read = kindGrant("calendar.bookingpage", "read");
    const reader = await app.app("Read a published booking page", ada, { scope: "read", items: [{ ...read, resource: { ...read.resource, id: live.publicId } }] });
    const wanted = { publicId: live.publicId, date, timeZone: TOKYO };
    assert.deepEqual(await http("calendar.appointment.available", wanted, reader.headers), page.body);
    assert.deepEqual(await http("calendar.appointment.available", { ...wanted, gridStart: anchor, date: anchor }, reader.headers), week.body);
    const result = await app.mcp("tools/call", { name: "calendar_appointment_available", arguments: wanted }, reader.headers);
    assert.deepEqual(JSON.parse(result.body.result.content[0].text), page.body);
    assert.equal((await app.capability("calendar.appointment.list", { calendar }, reader.headers)).status, 403);
    await app.organization("other-booking-org", "Other calendar organization");
    const otherVisitor = await app.person("another-visitor", "member", "other-booking-org");
    const outside = await app.app("Check a published page", otherVisitor, { scope: "read", items: [read] }, "other-booking-org");
    assert.equal((await app.capability("calendar.appointment.available", wanted, outside.headers)).status, 404);
    assert.equal((await get(live.publicId, "Not/AZone")).status, 400);
    assert.equal((await get(id)).status, 404);
    await http("calendar.appointment.withdraw", { calendar, id, expectedVersion: live.version });
    const deleted = await get(live.publicId);
    assert.equal(deleted.status, 404);
    const again = await http<{ publicId: string }>("calendar.appointment.publish", { calendar, id, expectedVersion: live.version + 1 });
    assert.equal((await get(again.publicId)).status, 200);
    assert.equal((await app.capability("calendar.appointment.available", { ...wanted, publicId: again.publicId }, reader.headers)).status, 403);
    await app.database.organization.putMember("default", "grace", "guest", "active", "test", Date.now());
    assert.deepEqual((await get(again.publicId)).body, deleted.body);
    assert.equal((await app.capability("calendar.appointment.list", { calendar }, grace)).status, 403);
  });

  test(`${engine}: a person's calendar and its events are made, read, changed and deleted the same through HTTP and MCP, each change a declared event`, async (t) => {
    const { app, grace, hedy, http, mcp, list, published } = await start(t);
    // Everyone has their own calendar, before anything is in it; it is kept once something is.
    const [own] = await http<{ id: string; primary: boolean; access: string; version: number; owner: { id: string; name: string } }[]>("calendar.calendar.list", {});
    assert.deepEqual([own.id, own.primary, own.access, own.version, own.owner], ["primary:grace", true, "manage", 0, { id: "grace", name: "grace" }]);
    assert.deepEqual(await mcp("calendar.calendar.list", {}), await http("calendar.calendar.list", {}));

    const made = await mcp<EventView>("calendar.event.create", { title: "Standup", time: { kind: "zoned", start: "2026-11-20T09:00", end: "2026-11-20T09:30", timeZone: NEW_YORK } });
    assert.deepEqual([made.calendar, made.version, made.title, made.time, made.defaults, made.canEdit], [
      "primary:grace", 1, "Standup", { kind: "zoned", start: "2026-11-20T09:00:00", end: "2026-11-20T09:30:00", timeZone: NEW_YORK, dst: { skipped: "shiftForward", repeated: "earlier" } }, ["dst"], true,
    ]);
    assert.deepEqual(await http("calendar.event.get", { event: made.id }), made);
    const [occurrence] = await list({ from: "2026-11-20T00:00:00.000Z", to: "2026-11-21T00:00:00.000Z", timeZone: TOKYO });
    assert.deepEqual([occurrence.event, occurrence.start, occurrence.end, occurrence.title, occurrence.id], [made.id, "2026-11-20T14:00:00.000Z", "2026-11-20T14:30:00.000Z", "Standup", `${made.id}/2026-11-20T09:00:00`]);
    assert.equal((await http<{ version: number }[]>("calendar.calendar.list", {}))[0].version, 1);

    // A change is made from the version it was made from; a stale one is refused, over both ways in.
    const { event: renamed } = await http<{ event: EventView }>("calendar.event.update", { event: made.id, expectedVersion: 1, title: "Daily standup", location: "Room 4" });
    assert.deepEqual([renamed.version, renamed.title, renamed.location], [2, "Daily standup", "Room 4"]);
    const stale = await app.capability("calendar.event.update", { event: made.id, expectedVersion: 1, title: "Late" }, grace);
    assert.deepEqual([stale.status, stale.body.code], [409, "conflict"]);
    // Nobody else sees it: the calendar is not shared, and the organization sees only free and busy.
    assert.equal((await app.capability("calendar.event.get", { event: made.id }, hedy)).status, 404);
    assert.equal((await app.capability("calendar.event.list", { calendars: ["primary:grace"], from: "2026-11-20T00:00:00.000Z", to: "2026-11-21T00:00:00.000Z" }, hedy)).status, 403);
    assert.deepEqual(await mcp("calendar.event.delete", { event: made.id }), { deleted: true });
    assert.equal((await app.capability("calendar.event.get", { event: made.id }, grace)).status, 404);

    // Calendars of one's own beside it.
    const team = await http<{ id: string; version: number; color: string }>("calendar.calendar.create", { name: "Team", color: "#0B8043", timeZone: TOKYO });
    assert.equal(team.color, "#0b8043");
    const changed = await mcp<{ name: string; version: number; organization: string }>("calendar.calendar.update", { calendar: team.id, expectedVersion: 1, name: "Team days", organization: "none" });
    assert.deepEqual([changed.name, changed.version, changed.organization], ["Team days", 2, "none"]);
    assert.deepEqual((await http<{ id: string }[]>("calendar.calendar.list", {})).map((entry) => entry.id), ["primary:grace", team.id]);
    assert.equal((await app.capability("calendar.calendar.delete", { calendar: "primary:grace" }, grace)).status, 403);
    assert.deepEqual(await http("calendar.calendar.delete", { calendar: team.id }), { calendar: team.id, deleted: true });

    assert.deepEqual((await published("calendar.event.created")).map((data) => [data.calendar, data.event, data.version]), [["primary:grace", made.id, 1]]);
    assert.deepEqual((await published("calendar.event.updated")).map((data) => [data.event, data.version, data.fields]), [[made.id, 2, ["title", "location"]]]);
    assert.deepEqual((await published("calendar.event.deleted")).map((data) => [data.event, data.scope]), [[made.id, "all"]]);
    assert.deepEqual((await published("calendar.calendar.updated")).map((data) => [data.calendar, data.fields]), [[team.id, ["name", "organization"]]]);
    assert.equal((await published("calendar.calendar.deleted")).length, 1);
  });

  test(`${engine}: GAT-14: all-day events and birthdays are the same dates in Tokyo and New York, opened there and exchanged as iCalendar`, async (t) => {
    const { hedy, grace, http, mcp, list } = await start(t);
    // Hedy, in Tokyo, keeps a birthday and a three-day offsite; Grace, in New York, reads her calendar.
    const birthday = await http<EventView>("calendar.event.create", { title: "Ada's birthday", time: { kind: "allDay", start: "2026-02-03", end: "2026-02-04" }, recurrence: "FREQ=YEARLY" }, hedy);
    const offsite = await http<EventView>("calendar.event.create", { title: "Offsite", time: { kind: "allDay", start: "2026-11-20", end: "2026-11-23" } }, hedy);
    // All-day events are free unless said otherwise, as Google Calendar makes them.
    assert.deepEqual([birthday.time, (birthday as unknown as { busy: boolean }).busy], [{ kind: "allDay", start: "2026-02-03", end: "2026-02-04" }, false]);
    await http("calendar.access.share", { calendar: "primary:hedy", subject: { kind: "user", id: "grace" }, level: "read" }, hedy);
    const week = { calendars: ["primary:hedy"], from: "2026-11-19T00:00:00.000Z", to: "2026-11-26T00:00:00.000Z" };
    const [inNewYork] = await list({ ...week, timeZone: NEW_YORK });
    const [inTokyo] = await list({ ...week, timeZone: TOKYO }, hedy);
    // The same days on each wall clock, the end exclusive; only where those days begin differs.
    assert.deepEqual([inNewYork.time, inNewYork.start, inNewYork.end], [{ kind: "allDay", start: "2026-11-20", end: "2026-11-23" }, "2026-11-20T05:00:00.000Z", "2026-11-23T05:00:00.000Z"]);
    assert.deepEqual([inTokyo.time, inTokyo.start, inTokyo.end, inTokyo.id], [inNewYork.time, "2026-11-19T15:00:00.000Z", "2026-11-22T15:00:00.000Z", inNewYork.id]);
    assert.equal(inTokyo.event, offsite.id);
    const february = (zone: string, who = grace) => list({ calendars: ["primary:hedy"], from: "2027-02-01T00:00:00.000Z", to: "2027-02-08T00:00:00.000Z", timeZone: zone }, who);
    assert.deepEqual((await february(NEW_YORK)).map((entry) => [entry.recurrenceId, entry.time.start, entry.time.end]), [["2027-02-03", "2027-02-03", "2027-02-04"]]);
    assert.deepEqual((await february(TOKYO, hedy)).map((entry) => [entry.recurrenceId, entry.time.start]), [["2027-02-03", "2027-02-03"]]);

    // Exchanged: dates go out as dates with their exclusive end, and come back as the same dates, once.
    const exported = await mcp<{ ics: string; events: number }>("calendar.event.export", { calendar: "primary:hedy" });
    assert.equal(exported.events, 2);
    assert.match(exported.ics, /DTSTART;VALUE=DATE:20260203\r\nDTEND;VALUE=DATE:20260204\r\nRRULE:FREQ=YEARLY/);
    assert.match(exported.ics, /DTSTART;VALUE=DATE:20261120\r\nDTEND;VALUE=DATE:20261123/);
    assert.match(exported.ics, /TRANSP:TRANSPARENT/);
    const first = await mcp<{ created: string[]; updated: string[] }>("calendar.event.import", { ics: exported.ics });
    assert.deepEqual([first.created.length, first.updated.length], [2, 0]);
    const again = await http<{ created: string[]; updated: string[] }>("calendar.event.import", { ics: exported.ics });
    assert.deepEqual([again.created, again.updated.sort()], [[], [...first.created].sort()]);
    const mine = await list({ calendars: ["primary:grace"], from: "2027-02-01T00:00:00.000Z", to: "2027-02-08T00:00:00.000Z", timeZone: NEW_YORK });
    assert.deepEqual(mine.map((entry) => [entry.title, entry.time.start, entry.time.end]), [["Ada's birthday", "2027-02-03", "2027-02-04"]]);
    const imported = await http<EventView>("calendar.event.get", { event: mine[0].event });
    assert.equal(imported.uid, birthday.uid);
  });

  test(`${engine}: GAT-15: a start the clocks skip or repeat is refused with its choices until one is made, and iCalendar keeps its source's zones, rules and exceptions`, async (t) => {
    const { app, grace, http, mcp, tool, list } = await start(t);
    const at = (start: string, end: string, dst?: object) => ({ title: "Early call", time: { kind: "zoned", start, end, timeZone: NEW_YORK, ...(dst ? { dst } : {}) } });
    const skipped = await app.capability("calendar.event.create", at("2026-03-08T02:30", "2026-03-08T03:30"), grace);
    assert.deepEqual([skipped.status, skipped.body.code, skipped.body.detail.kind, skipped.body.detail.choices], [400, "invalid_input", "skipped", ["skip", "shiftForward"]]);
    assert.match(skipped.body.message, /does not exist in America\/New_York/);
    const skippedTool = await tool("calendar.event.create", at("2026-03-08T02:30", "2026-03-08T03:30"));
    assert.deepEqual([skippedTool.refused, skippedTool.body.detail.choices], [true, ["skip", "shiftForward"]]);
    // Skipping the only start leaves no event: that is refused too.
    assert.equal((await app.capability("calendar.event.create", at("2026-03-08T02:30", "2026-03-08T03:30", { skipped: "skip", repeated: "earlier" }), grace)).status, 400);
    const forward = await http<EventView>("calendar.event.create", at("2026-03-08T02:30", "2026-03-08T03:30", { skipped: "shiftForward", repeated: "earlier" }));
    assert.deepEqual([forward.time.dst, forward.defaults], [{ skipped: "shiftForward", repeated: "earlier" }, undefined]);
    const repeated = await tool("calendar.event.create", at("2026-11-01T01:30", "2026-11-01T02:00"));
    assert.deepEqual([repeated.refused, repeated.body.detail.kind, repeated.body.detail.choices], [true, "repeated", ["earlier", "later"]]);
    const later = await mcp<EventView>("calendar.event.create", at("2026-11-01T01:30", "2026-11-01T02:00", { skipped: "shiftForward", repeated: "later" }));
    const occurrences = await list({ from: "2026-03-08T00:00:00.000Z", to: "2026-03-09T00:00:00.000Z", timeZone: NEW_YORK });
    assert.deepEqual(occurrences.map((entry) => [entry.event, entry.start, entry.applied]), [[forward.id, "2026-03-08T07:30:00.000Z", "shiftForward"]]);
    assert.deepEqual((await list({ from: "2026-11-01T00:00:00.000Z", to: "2026-11-02T00:00:00.000Z", timeZone: NEW_YORK })).map((entry) => [entry.event, entry.start, entry.applied]),
      [[later.id, "2026-11-01T06:30:00.000Z", "later"]]);

    // A series from elsewhere: its zone, rule, exceptions and a moved occurrence are kept; a zone that is not IANA's is said, not guessed.
    const ics = [
      "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Elsewhere//EN",
      "BEGIN:VEVENT", "UID:review@elsewhere", "DTSTAMP:20261001T000000Z", "DTSTART;TZID=America/New_York:20261005T090000", "DTEND;TZID=America/New_York:20261005T100000",
      "RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=6", "EXDATE;TZID=America/New_York:20261012T090000", "SUMMARY:Review", "X-ELSEWHERE-COLOR:teal", "DESCRIPTION:Bring the numbers\\, please", "END:VEVENT",
      "BEGIN:VEVENT", "UID:review@elsewhere", "DTSTAMP:20261001T000000Z", "RECURRENCE-ID;TZID=America/New_York:20261019T090000",
      "DTSTART;TZID=America/New_York:20261019T110000", "DTEND;TZID=America/New_York:20261019T120000", "SUMMARY:Review", "END:VEVENT",
      "BEGIN:VEVENT", "UID:local@elsewhere", "DTSTAMP:20261001T000000Z", "DTSTART;TZID=Eastern Standard Time:20261007T090000", "DTEND;TZID=Eastern Standard Time:20261007T100000", "SUMMARY:Somewhere", "END:VEVENT",
      "END:VCALENDAR", "",
    ].join("\r\n");
    const imported = await mcp<{ created: string[]; differences: { uid: string; code: string }[] }>("calendar.event.import", { ics });
    assert.equal(imported.created.length, 2);
    assert.deepEqual(imported.differences.map((difference) => [difference.uid, difference.code]), [["local@elsewhere", "time_zone_unknown"]]);
    const october = await list({ from: "2026-10-01T00:00:00.000Z", to: "2026-11-15T00:00:00.000Z", timeZone: NEW_YORK });
    const review = october.filter((entry) => entry.title === "Review");
    assert.deepEqual(review.map((entry) => [entry.recurrenceId, entry.start, entry.changed ?? false]), [
      ["2026-10-05T09:00:00", "2026-10-05T13:00:00.000Z", false], ["2026-10-19T09:00:00", "2026-10-19T15:00:00.000Z", true],
      ["2026-10-26T09:00:00", "2026-10-26T13:00:00.000Z", false], ["2026-11-02T09:00:00", "2026-11-02T14:00:00.000Z", false], ["2026-11-09T09:00:00", "2026-11-09T14:00:00.000Z", false],
    ]);
    const kept = await http<EventView>("calendar.event.get", { event: review[0].event });
    assert.deepEqual([kept.recurrence, kept.exdates, kept.overrides?.map((entry) => entry.recurrenceId), kept.description], [
      "FREQ=WEEKLY;BYDAY=MO;COUNT=6", ["2026-10-12T09:00:00"], ["2026-10-19T09:00:00"], "Bring the numbers, please",
    ]);
    const floating = october.find((entry) => entry.title === "Somewhere")!;
    assert.deepEqual(floating.time, { kind: "floating", start: "2026-10-07T09:00:00", end: "2026-10-07T10:00:00" });
    // Written back, the source's semantics come out as they went in.
    const out = (await http<{ ics: string }>("calendar.event.export", { calendar: "primary:grace" })).ics;
    for (const line of ["RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=6", "EXDATE;TZID=America/New_York:20261012T090000", "RECURRENCE-ID;TZID=America/New_York:20261019T090000",
      "X-ELSEWHERE-COLOR:teal", "DESCRIPTION:Bring the numbers\\, please", "DTSTART;TZID=Eastern Standard Time:20261007T090000"]) {
      assert.ok(out.includes(line), `${line} in\n${out}`);
    }
  });

  test(`${engine}: GAT-16: a weekly meeting keeps nine o'clock in New York across daylight saving time, is changed by its occurrences and from versions, and never doubles`, async (t) => {
    const { app, grace, http, mcp, list, published } = await start(t);
    const weekly = await mcp<EventView>("calendar.event.create", {
      title: "Planning", time: { kind: "zoned", start: "2026-10-26T09:00", end: "2026-10-26T10:00", timeZone: NEW_YORK }, recurrence: "FREQ=WEEKLY;BYDAY=MO",
    });
    const range = { from: "2026-10-26T00:00:00.000Z", to: "2026-11-24T00:00:00.000Z" };
    const inNewYork = await list({ ...range, timeZone: NEW_YORK });
    // Nine o'clock on the wall each Monday: 13:00 UTC before the clocks go back on 1 November, 14:00 after.
    assert.deepEqual(inNewYork.map((entry) => [entry.recurrenceId, entry.start]), [
      ["2026-10-26T09:00:00", "2026-10-26T13:00:00.000Z"], ["2026-11-02T09:00:00", "2026-11-02T14:00:00.000Z"],
      ["2026-11-09T09:00:00", "2026-11-09T14:00:00.000Z"], ["2026-11-16T09:00:00", "2026-11-16T14:00:00.000Z"], ["2026-11-23T09:00:00", "2026-11-23T14:00:00.000Z"],
    ]);
    // Looked at from Tokyo, the same occurrences, by the same ids.
    assert.deepEqual((await list({ ...range, timeZone: TOKYO })).map((entry) => [entry.id, entry.start]), inNewYork.map((entry) => [entry.id, entry.start]));

    // This event only: one occurrence moves, the rest stay.
    const { event: moved } = await http<{ event: EventView }>("calendar.event.update", {
      event: weekly.id, expectedVersion: 1, scope: "this", recurrenceId: "2026-11-02T09:00:00", time: { kind: "zoned", start: "2026-11-02T11:00", end: "2026-11-02T12:00", timeZone: NEW_YORK },
    });
    assert.deepEqual([moved.version, moved.overrides?.map((entry) => entry.recurrenceId)], [2, ["2026-11-02T09:00:00"]]);
    const refusedThis = await app.capability("calendar.event.update", { event: weekly.id, expectedVersion: 2, scope: "this", recurrenceId: "2026-11-03T09:00:00", time: moved.time }, grace);
    assert.equal(refusedThis.status, 400);
    // An old version is not built on: the change is made again from the newest.
    const stale = await app.capability("calendar.event.update", { event: weekly.id, expectedVersion: 1, scope: "following", recurrenceId: "2026-11-16T09:00:00", title: "Planning (new)" }, grace);
    assert.deepEqual([stale.status, stale.body.code], [409, "conflict"]);
    // This and following: the series ends before, and a new one starts there with its own id.
    const { event: following } = await mcp<{ event: EventView }>("calendar.event.update", {
      event: weekly.id, expectedVersion: 2, scope: "following", recurrenceId: "2026-11-16T09:00:00", title: "Planning (new)",
    });
    assert.notEqual(following.id, weekly.id);
    assert.notEqual(following.uid, weekly.uid);
    const split = await list({ ...range, timeZone: NEW_YORK });
    assert.deepEqual(split.map((entry) => [entry.recurrenceId, entry.title, entry.start, entry.event === weekly.id]), [
      ["2026-10-26T09:00:00", "Planning", "2026-10-26T13:00:00.000Z", true], ["2026-11-02T09:00:00", "Planning", "2026-11-02T16:00:00.000Z", true],
      ["2026-11-09T09:00:00", "Planning", "2026-11-09T14:00:00.000Z", true], ["2026-11-16T09:00:00", "Planning (new)", "2026-11-16T14:00:00.000Z", false],
      ["2026-11-23T09:00:00", "Planning (new)", "2026-11-23T14:00:00.000Z", false],
    ]);
    // A new time for the whole first part says which single changes no longer apply, rather than moving them silently.
    const retimed = await http<{ event: EventView; dropped: string[] }>("calendar.event.update", {
      event: weekly.id, expectedVersion: 3, time: { kind: "zoned", start: "2026-10-26T08:30", end: "2026-10-26T09:30", timeZone: NEW_YORK },
    });
    assert.deepEqual([retimed.dropped, retimed.event.overrides], [["2026-11-02T09:00:00"], undefined]);
    // One occurrence of the new part is deleted, then the rest from a date on.
    const left = await mcp<{ deleted: boolean; event: EventView }>("calendar.event.delete", { event: following.id, scope: "this", recurrenceId: "2026-11-23T09:00:00" });
    assert.deepEqual([left.deleted, left.event.exdates], [false, ["2026-11-23T09:00:00"]]);
    assert.deepEqual((await list({ ...range, timeZone: NEW_YORK })).filter((entry) => entry.event === following.id).map((entry) => entry.recurrenceId), ["2026-11-16T09:00:00"]);

    // Exported and imported again into the same calendar, nothing is doubled: each comes back as itself.
    const before = await list({ ...range, timeZone: NEW_YORK });
    const { ics } = await http<{ ics: string }>("calendar.event.export", { calendar: "primary:grace" });
    const again = await mcp<{ created: string[]; updated: string[] }>("calendar.event.import", { ics });
    assert.deepEqual([again.created, again.updated.sort()], [[], [weekly.id, following.id].sort()]);
    assert.deepEqual((await list({ ...range, timeZone: NEW_YORK })).map((entry) => [entry.id, entry.start]), before.map((entry) => [entry.id, entry.start]));
    assert.deepEqual((await published("calendar.event.updated")).map((data) => [data.event, data.scope ?? null, data.recurrenceId ?? null]).slice(0, 3), [
      [weekly.id, "this", "2026-11-02T09:00:00"], [weekly.id, "following", "2026-11-16T09:00:00"], [weekly.id, "all", null],
    ]);
  });

  test(`${engine}: GAT-17: free and busy names the version of a person's working hours, and a new version changes the answer without rewriting the old`, async (t) => {
    const { hedy, http, mcp } = await start(t);
    const hours = (start: string, end: string) => ({ timeZone: NEW_YORK, workingDays: [1, 2, 3, 4, 5], hours: [{ start, end }], holidays: [], exceptions: [] });
    await mcp("calendar.workinghours.save", { rules: hours("10:00", "16:00"), expectedVersion: 0 });
    await mcp("calendar.event.create", { title: "Busy", time: { kind: "zoned", start: "2026-11-20T10:00", end: "2026-11-20T11:00", timeZone: NEW_YORK } });
    const ask = { people: ["grace"], from: "2026-11-20T00:00:00.000Z", to: "2026-11-21T00:00:00.000Z", timeZone: NEW_YORK };
    const first = await http<{ calendars: { workingHours: { calendar: string; version: number; hours: object[] }; busy: object[] }[] }>("calendar.freebusy.query", ask, hedy);
    assert.deepEqual([first.calendars[0].workingHours.calendar, first.calendars[0].workingHours.version, first.calendars[0].workingHours.hours], ["person:grace", 1, [{ start: "10:00:00", end: "16:00:00" }]]);
    await mcp("calendar.workinghours.save", { rules: hours("09:00", "17:00"), expectedVersion: 1 });
    const second = await http<typeof first>("calendar.freebusy.query", ask, hedy);
    assert.deepEqual([second.calendars[0].workingHours.version, second.calendars[0].workingHours.hours, second.calendars[0].busy], [2, [{ start: "09:00:00", end: "17:00:00" }], first.calendars[0].busy]);
    // The hours as they were stay readable by the version that was named.
    const old = await mcp<{ version: number; rules: { hours: object[] } }>("calendar.businesscalendar.get", { id: "person:grace", version: 1 });
    assert.deepEqual([old.version, old.rules.hours], [1, [{ start: "10:00:00", end: "16:00:00" }]]);
  });

  test(`${engine}: AT-36: a calendar shared for free and busy only shows when, never what, and an invitation gives no access to the files an event links`, async (t) => {
    let store!: CalendarRepository;
    const { app, hedy, grace, ada, http, mcp, list } = await start(t, repository => { store = repository; });
    const folder = await http<{ id: string }>("drive.folder.create", { name: "Review papers" });
    const review = await mcp<EventView>("calendar.event.create", {
      title: "Salary review", description: "Numbers for Q4", location: "Room 9", attendees: ["ada"], attachments: [{ type: "drive.file", id: folder.id }],
      time: { kind: "zoned", start: "2026-11-20T10:00", end: "2026-11-20T11:00", timeZone: NEW_YORK }, visibility: "private",
    });
    await mcp("calendar.event.create", { title: "Dentist", time: { kind: "zoned", start: "2026-11-20T10:30", end: "2026-11-20T12:00", timeZone: NEW_YORK } });
    await mcp("calendar.event.create", { title: "Lunch maybe", busy: false, time: { kind: "zoned", start: "2026-11-20T13:00", end: "2026-11-20T14:00", timeZone: NEW_YORK } });
    // Only Hedy is given free and busy; the organization sees nothing of it.
    await http("calendar.calendar.update", { calendar: "primary:grace", expectedVersion: 1, organization: "none" });
    const shared = await mcp<{ entries: { subject: object; level: string; name?: string }[] }>("calendar.access.share", { calendar: "primary:grace", subject: { kind: "user", id: "hedy" }, level: "freeBusy" });
    assert.deepEqual(shared.entries, [{ subject: { kind: "user", id: "hedy" }, level: "freeBusy", name: "hedy" }]);
    const day = { from: "2026-11-20T00:00:00.000Z", to: "2026-11-21T00:00:00.000Z" };

    const asked = await app.capability("calendar.freebusy.query", { ...day, people: ["grace"], timeZone: NEW_YORK }, hedy);
    assert.equal(asked.status, 200);
    // Busy from ten until noon, merged, the free lunch left out; nothing of what the events are.
    assert.deepEqual(asked.body.calendars, [{ calendar: "primary:grace", person: "grace", busy: [{ start: "2026-11-20T15:00:00.000Z", end: "2026-11-20T17:00:00.000Z" }] }]);
    for (const secret of ["Salary review", "Numbers for Q4", "Room 9", "Dentist", folder.id, "ada"]) assert.ok(!JSON.stringify(asked.body).includes(secret), secret);
    const seen = (await http<{ id: string; access: string }[]>("calendar.calendar.list", {}, hedy)).find((entry) => entry.id === "primary:grace");
    assert.equal(seen?.access, "freeBusy");
    const details = await app.capability("calendar.event.list", { ...day, calendars: ["primary:grace"] }, hedy);
    assert.deepEqual([details.status, details.body.code, details.body.hintCapabilities], [403, "forbidden", ["calendar.freebusy.query"]]);
    assert.equal((await app.capability("calendar.event.get", { event: review.id }, hedy)).status, 404);
    assert.equal((await app.capability("calendar.event.export", { calendar: "primary:grace" }, hedy)).status, 403);
    assert.ok(!JSON.stringify((await list({ ...day, timeZone: NEW_YORK }, hedy))).includes("Salary review"));

    // Ada is invited: she sees the event and what it links, and the link opens nothing for her.
    const invited = await http<EventView>("calendar.event.get", { event: review.id }, ada);
    assert.deepEqual([invited.title, invited.invited, invited.canEdit, invited.attachments], ["Salary review", true, false, [{ type: "drive.file", id: folder.id }]]);
    assert.equal((await app.capability("drive.file.read", { id: folder.id }, ada)).status, 404);
    assert.deepEqual((await list({ ...day, timeZone: NEW_YORK }, ada)).map((entry) => [entry.event, entry.invited]), [[review.id, true]]);
    assert.equal((await app.capability("calendar.event.update", { event: review.id, expectedVersion: 1, title: "Mine now" }, ada)).status, 403);
    // Her invitation shows her nothing else of the calendar, not even when it is busy.
    const hers = await http<{ calendars: { error?: string; busy?: object[] }[] }>("calendar.freebusy.query", { ...day, people: ["grace"] }, ada);
    assert.deepEqual(hers.calendars, [{ calendar: "primary:grace", person: "grace", error: "unavailable" }]);

    // Shared to read, a private event is still busy only; shared to change events, it is shown.
    await http("calendar.access.share", { calendar: "primary:grace", subject: { kind: "user", id: "hedy" }, level: "read" });
    const reading = await list({ ...day, calendars: ["primary:grace"], timeZone: NEW_YORK }, hedy);
    assert.deepEqual(reading.map((entry) => [entry.title, entry.hidden ?? false]), [["", true], ["Dentist", false], ["Lunch maybe", false]]);
    const reviewedEvent = async (id = review.id) => (await http<AccessReviewByPersonResult>("authorization.review.byPerson", {
      userId: "hedy", resourceType: "calendar.event",
    }, hedy)).entries.find(entry => entry.resource.id === id);
    const busyOnly = await reviewedEvent();
    assert.equal(busyOnly?.readScope, "availability");
    assert.equal(busyOnly?.actions?.list_access?.allowed, false);
    assert.equal(busyOnly?.actions?.edit?.allowed, false);
    assert.ok(!JSON.stringify(busyOnly).includes("Salary review"));
    // Resolving event references for a project must not turn free/busy into details.
    const selected = { ids: [review.id, review.id, "unavailable"] };
    assert.deepEqual(await http("calendar.event.list", selected, hedy), { series: [] });
    const summaries = await mcp<{ series: EventView[] }>("calendar.event.list", selected);
    assert.deepEqual(summaries.series.map(row => row.id), [review.id]);
    assert.equal(summaries.series[0].description, undefined);
    assert.deepEqual(summaries.series[0].attachments, review.attachments);
    assert.deepEqual((await http<{ series: EventView[] }>("calendar.event.list", selected, ada)).series.map(row => row.title), [review.title]);
    assert.equal((await app.capability("calendar.event.list", { ...selected, ...day }, grace)).status, 400);
    const privately = await http<EventView>("calendar.event.get", { event: review.id }, hedy);
    assert.deepEqual([privately.hidden, privately.title, privately.description, privately.attachments], [true, "", undefined, []]);

    // Being invited to one occurrence cannot disclose the private series to a calendar reader.
    const series = await mcp<EventView>("calendar.event.create", {
      title: "Private series", visibility: "private", recurrence: "FREQ=WEEKLY;BYDAY=MO",
      time: { kind: "zoned", start: "2026-10-26T09:00", end: "2026-10-26T10:00", timeZone: NEW_YORK },
    });
    const event = await store.event("default", series.id);
    assert.ok(event);
    await store.putEvent({ ...event, occurrences: [{ recurrenceId: "2026-11-02T09:00:00", attendees: ["hedy"] }] });
    assert.equal((await http<EventView>("calendar.event.get", { event: series.id }, hedy)).hidden, true);
    assert.equal((await reviewedEvent(series.id))?.readScope, "availability");
    await http("calendar.access.share", { calendar: "primary:grace", subject: { kind: "user", id: "hedy" }, level: "write" });
    assert.equal((await reviewedEvent())?.actions?.edit?.allowed, true);
    assert.equal((await http<EventView>("calendar.event.get", { event: review.id }, hedy)).title, "Salary review");
    assert.deepEqual((await http<{ entries: { level: string }[] }>("calendar.access.list", { calendar: "primary:grace" })).entries.map((entry) => entry.level), ["write"]);
    assert.equal((await app.capability("calendar.access.list", { calendar: "primary:grace" }, hedy)).status, 403);
    // A synchronized meeting stays read-only for a non-organizer even on a writable calendar.
    const record = await store.event("default", review.id);
    assert.ok(record);
    await store.putEvent({ ...record, googleMeeting: { organizer: false, guests: [] } });
    assert.equal((await reviewedEvent())?.actions?.edit?.allowed, false);
    assert.equal((await app.capability("calendar.event.update", { event: review.id, expectedVersion: 1, title: "Blocked" }, hedy)).status, 403);
    // And taken back, she is where she started: nothing.
    await mcp("calendar.access.remove", { calendar: "primary:grace", subject: { kind: "user", id: "hedy" } });
    assert.equal(await reviewedEvent(), undefined);
    assert.equal((await app.capability("calendar.event.get", { event: review.id }, hedy)).status, 404);
    assert.deepEqual((await http<{ calendars: { error?: string }[] }>("calendar.freebusy.query", { ...day, people: ["grace"] }, hedy)).calendars[0].error, "unavailable");
    void grace;
  });

  test(`${engine}: administrator default conferencing policy is declared, translated, and exposed to members over HTTP and MCP`, async (t) => {
    const { app, hedy, grace, http, mcp } = await start(t);
    type SettingRow = {
      key: string;
      effective: { value: unknown };
      own?: { version: number; value?: unknown };
      translations?: Record<string, { label?: string; description?: string }>;
    };
    const readSetting = async () => {
      const listed = await http<SettingRow[]>("admin.setting.list", { scope: "organization" }, hedy);
      const found = listed.find((entry) => entry.key === "calendar.defaultConferencing");
      assert.ok(found, "calendar.defaultConferencing must be declared");
      return found;
    };

    // Default is false and carries Chinese translations inside Calendar's own catalog.
    const initial = await readSetting();
    assert.equal(initial.effective.value, false);
    assert.ok(initial.translations?.["zh-CN"]?.label);
    assert.ok(initial.translations?.["zh-CN"]?.description);

    // Non-admin member cannot change the organization setting.
    assert.equal((await app.capability("admin.setting.change", { key: "calendar.defaultConferencing", value: true, expectedVersion: initial.own?.version ?? 0 }, grace)).status, 403);

    // When disabled, defaultConferencing is omitted from calendar.calendar.list on HTTP and MCP.
    const beforeHttp = await http<{ id: string; defaultConferencing?: boolean }[]>("calendar.calendar.list", {}, grace);
    const beforeMcp = await mcp<{ id: string; defaultConferencing?: boolean }[]>("calendar.calendar.list", {});
    assert.equal(beforeHttp[0]?.defaultConferencing, undefined);
    assert.equal(beforeMcp[0]?.defaultConferencing, undefined);

    // Administrator enables calendar.defaultConferencing -> non-admin members and programs see defaultConferencing: true.
    await http("admin.setting.change", { key: "calendar.defaultConferencing", value: true, expectedVersion: initial.own?.version ?? 0 }, hedy);
    const enabledHttp = await http<{ id: string; defaultConferencing?: boolean }[]>("calendar.calendar.list", {}, grace);
    const enabledMcp = await mcp<{ id: string; defaultConferencing?: boolean }[]>("calendar.calendar.list", {});
    assert.equal(enabledHttp[0]?.defaultConferencing, true);
    assert.equal(enabledMcp[0]?.defaultConferencing, true);

    // Another organization keeps its own default (false) unaffected.
    await app.organization("other", "Other Org");
    const otherMember = await app.person("linus", "member", "other");
    const otherList = await http<{ id: string; defaultConferencing?: boolean }[]>("calendar.calendar.list", {}, otherMember);
    assert.equal(otherList[0]?.defaultConferencing, undefined);

    // Administrator turns calendar.defaultConferencing off again -> omitted once more.
    const afterEnable = await readSetting();
    assert.equal(afterEnable.effective.value, true);
    await http("admin.setting.change", { key: "calendar.defaultConferencing", value: false, expectedVersion: afterEnable.own?.version ?? 0 }, hedy);
    const disabledHttp = await http<{ id: string; defaultConferencing?: boolean }[]>("calendar.calendar.list", {}, grace);
    const disabledMcp = await mcp<{ id: string; defaultConferencing?: boolean }[]>("calendar.calendar.list", {});
    assert.equal(disabledHttp[0]?.defaultConferencing, undefined);
    assert.equal(disabledMcp[0]?.defaultConferencing, undefined);
  });
}
