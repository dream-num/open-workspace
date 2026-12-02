import assert from "node:assert/strict";
import { test } from "node:test";
import type { NotificationPage } from "@open-workspace/core/notification";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { createTimeService, fixedClock } from "@open-workspace/automation-server/flows";
import { AUTHORIZATION, type Authorization } from "@open-workspace/server-core/authorization";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import type { ServerModule } from "@open-workspace/server-core/module";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { TIME } from "@open-workspace/server-core/time";
import { installed } from "./modules.ts";
import { accountsServer, type Headers } from "./testing.ts";

interface Event { id: string; version: number; reminderMinutes?: number | null }

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: personal Calendar reminders follow the current occurrence, recipient and access through the durable worker`, async t => {
    const clock = fixedClock("2026-10-31T12:00:00Z");
    t.mock.method(Date, "now", () => Date.parse(clock.now()));
    let tasks!: Tasks, events!: Events, authorization!: Authorization;
    const probe: ServerModule = {
      manifest: { id: "reminderfixture", version: "0.1.0", platform: 1, testing: true, requires: [TASKS, EVENTS], provides: [TIME] },
      start(_context, services) {
        tasks = services.get(TASKS);
        events = services.get(EVENTS);
        services.provide(TIME, createTimeService({ clock }));
        return {};
      },
    };
    const modules = installed.map(module => module.manifest.id !== "calendar" ? module : { ...module, start(context, services) {
      authorization = services.find(AUTHORIZATION)!;
      return module.start(context, services);
    } } satisfies ServerModule);
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const app = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "organization,authorization,admin,localization,calendar,notifications,reminderfixture",
      ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }) }, [...modules, probe]).catch(async error => { await pg?.stop(); throw error; });
    if (pg) t.after(pg.stop);
    const week = 7 * 86_400_000;
    const owner = await app.person("owner", "owner", "default", week);
    const guest = await app.person("guest", "member", "default", week);
    const other = await app.person("other", "member", "default", week);
    async function call<T>(id: string, input: object, who: Headers) {
      const result = await app.capability(id, input, who);
      assert.equal(result.status, 200, id + " " + JSON.stringify(result.body));
      return result.body as T;
    }
    const reminders = async (who: Headers) => (await call<NotificationPage>("notifications.notification.list", { app: "calendar" }, who)).notifications.filter(note => note.category === "reminder");
    const drain = async () => {
      for (let i = 0; i < 5; i++) { await events.dispatch(); await tasks.tick(); await tasks.idle(); }
    };
    const advance = async (instant: string) => { clock.set(instant); await drain(); };
    const time = (start: string, end: string) => ({ kind: "zoned", start, end, timeZone: "America/New_York" });
    const event = (id: string, who: Headers) => call<Event>("calendar.event.get", { event: id }, who);
    const set = (id: string, minutes: number | null, who: Headers) => call<{ minutes: number | null }>("calendar.reminder.set", { event: id, minutes }, who);
    const create = (input: object) => call<Event>("calendar.event.create", input, owner);

    const daily = await create({ title: "Daily review", time: time("2026-10-31T09:00", "2026-10-31T09:20"),
      recurrence: "FREQ=DAILY;COUNT=2", visibility: "private", attendees: ["guest"], reminderMinutes: 5 });
    assert.equal(daily.reminderMinutes, 5);
    assert.equal((await event(daily.id, guest)).reminderMinutes, null);
    assert.equal((await app.capability("calendar.reminder.set", { event: daily.id, minutes: 15 }, other)).status, 404);
    const program = await app.app("Personal planner", guest);
    const result = await app.mcp("tools/call", { name: "calendar_reminder_set", arguments: { event: daily.id, minutes: 15 } }, program.headers);
    assert.ok(result.body.result && !result.body.result.isError, JSON.stringify(result.body));
    await Promise.all([set(daily.id, 15, guest), set(daily.id, 15, guest)]);
    const personal = await call<{ event: Event }>("calendar.event.update", { event: daily.id, expectedVersion: daily.version, reminderMinutes: 5 }, owner);
    assert.equal(personal.event.version, daily.version);
    assert.deepEqual([(await event(daily.id, guest)).reminderMinutes, (await event(daily.id, owner)).reminderMinutes, (await event(daily.id, owner)).version], [15, 5, daily.version]);
    await advance("2026-10-31T12:44:59Z");
    assert.deepEqual(await reminders(guest), []);
    await advance("2026-10-31T12:45:00Z");
    const first = await reminders(guest);
    assert.equal(first.length, 1);
    assert.deepEqual([first[0].title, first[0].resource, first[0].link], ["Daily review", { type: "calendar.event", id: daily.id }, "/#/calendar/day/2026-10-31"]);
    assert.deepEqual(await reminders(owner), []);
    await advance("2026-10-31T12:55:00Z");
    assert.equal((await reminders(owner)).length, 1);
    await set(daily.id, 10, guest);
    await drain();
    assert.equal((await reminders(guest)).length, 1, "changing the lead after delivery cannot repeat the same occurrence");

    const one = time("2026-10-31T11:00", "2026-10-31T11:15");
    const moved = await create({ title: "Moved", time: one, attendees: ["guest"] });
    const cancelled = await create({ title: "Cancelled", time: one, reminderMinutes: 10 });
    const switched = await create({ title: "Switched off", time: one, reminderMinutes: 10 });
    const revoked = await create({ title: "Invitation removed", time: one, attendees: ["guest"], visibility: "private" });
    const declined = await create({ title: "Declined", time: one, attendees: ["guest"] });
    for (const item of [moved, revoked, declined]) await set(item.id, 10, guest);
    await drain();
    await call("calendar.event.update", { event: moved.id, expectedVersion: moved.version, time: time("2026-10-31T12:00", "2026-10-31T12:15"), title: "Now at noon" }, owner);
    await call("calendar.event.delete", { event: cancelled.id }, owner);
    await set(switched.id, null, owner);
    await call("calendar.event.update", { event: revoked.id, expectedVersion: revoked.version, attendees: [] }, owner);
    await call("calendar.event.respond", { event: declined.id, response: "declined" }, guest);
    await advance("2026-10-31T14:50:00Z");
    assert.equal((await reminders(owner)).length, 1);
    assert.equal((await reminders(guest)).length, 1);
    await advance("2026-10-31T15:50:00Z");
    const movedNotice = (await reminders(guest)).filter(note => note.resource?.id === moved.id);
    assert.deepEqual(movedNotice.map(note => note.title), ["Now at noon"]);
    assert.deepEqual(await reminders(other), []);

    // New York falls back overnight. Both private leads follow the 09:00 wall time, now 14:00Z.
    await advance("2026-11-01T13:49:59Z");
    assert.equal((await reminders(guest)).length, 2);
    await advance("2026-11-01T13:50:00Z");
    assert.equal((await reminders(guest)).filter(note => note.resource?.id === daily.id).length, 2);
    await advance("2026-11-01T13:55:00Z");
    assert.equal((await reminders(owner)).length, 2);
    await drain();
    assert.equal((await reminders(guest)).length, 3);

    // A floating event follows the viewer. Changing to an earlier time zone must wake its reminder earlier, too.
    const changeZone = (timeZone: string, expectedVersion: number) => call("localization.preferences.update", { changes: { timeZone: { value: timeZone, expectedVersion } } }, guest);
    await changeZone("America/New_York", 0);
    const floating = await create({ title: "Local office opens", attendees: ["guest"], time: { kind: "floating", start: "2026-11-02T09:00", end: "2026-11-02T09:20" } });
    await set(floating.id, 30, guest);
    await drain();
    await advance("2026-11-02T07:29:00Z");
    await changeZone("Europe/Paris", 1);
    await advance("2026-11-02T07:30:00Z");
    const floatingNotices = async () => (await reminders(guest)).filter(note => note.resource?.id === floating.id);
    assert.equal((await floatingNotices()).length, 1);
    await advance("2026-11-02T13:30:00Z");
    assert.equal((await floatingNotices()).length, 1);

    await call("workspace.module.turn", { module: "notifications", on: false }, owner);
    assert.equal((await event(daily.id, guest)).reminderMinutes, undefined);
    assert.equal((await app.capability("calendar.reminder.set", { event: daily.id, minutes: 20 }, guest)).status, 403);
    await call("workspace.module.turn", { module: "notifications", on: true }, owner);
    assert.equal((await event(daily.id, guest)).reminderMinutes, 10);

    // Revoke a calendar grant after the worker's first successful read. Grants have their own version.
    const shared = await call<{ id: string }>("calendar.calendar.create", { name: "Planning" }, owner);
    const subject = { kind: "user", id: "other" };
    await call("calendar.access.share", { calendar: shared.id, subject, level: "read" }, owner);
    const guarded = await create({ calendar: shared.id, title: "Upcoming shared work", time: time("2026-11-02T10:00", "2026-11-02T10:20") });
    await set(guarded.id, 30, other);
    await drain();
    let entered!: () => void, release!: () => void;
    const checked = new Promise<void>(resolve => { entered = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    const check = authorization.check.bind(authorization);
    let held = false;
    t.mock.method(authorization, "check", async (...args: Parameters<typeof check>) => {
      const result = await check(...args);
      if (!held && args[0].channel === "automation" && args[0].actor.id === "other" && args[1].type === "calendar.event" && args[1].id === guarded.id) {
        held = true;
        entered();
        await released;
      }
      return result;
    });
    clock.set("2026-11-02T14:30:00Z");
    const turn = drain();
    try {
      await checked;
      await call("calendar.access.remove", { calendar: shared.id, subject }, owner);
      assert.equal((await event(guarded.id, owner)).version, guarded.version);
    } finally { release(); }
    await turn;
    assert.deepEqual(await reminders(other), []);
  });
}
