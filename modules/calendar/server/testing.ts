import assert from "node:assert/strict";
import { test } from "node:test";
import type { BusinessCalendar } from "@open-workspace/core/time";
import { OPEN_END, type CalendarRepository, type StoredCalendar, type StoredEvent } from "./repository.ts";

/* What every store of calendars does, run against each (memory here, both databases in platform/database). */

const calendar = (id: string, change: Partial<StoredCalendar> = {}): StoredCalendar => ({
  id, workspace: "default", owner: { id: "ada", name: "Ada" }, name: `Calendar ${id}`, color: "#039be5", timeZone: "Europe/London",
  primary: false, organizationAccess: "freeBusy", version: 1, createdAt: 100, ...change,
});
const event = (id: string, change: Partial<StoredEvent> = {}): StoredEvent => ({
  id, workspace: "default", calendar: "c1", title: `Event ${id}`, allDay: false, start: "2026-11-20T09:00:00", end: "2026-11-20T10:00:00", timeZone: "Europe/London",
  startInstant: "2026-11-20T09:00:00.000Z", endInstant: "2026-11-20T10:00:00.000Z", dst: { skipped: "shiftForward", repeated: "earlier" },
  transparency: "busy", visibility: "default", status: "confirmed", organizer: { id: "ada", name: "Ada" },
  attendees: [{ id: "ada", name: "Ada", response: "accepted", organizer: true }], attachments: [], timeZoneRules: "2026a",
  version: 1, createdAt: 100, createdBy: "ada", updatedAt: 100, rangeStart: 1000, rangeEnd: 2000, ...change,
});

export function calendarRepositoryContract(name: string, make: () => CalendarRepository | Promise<CalendarRepository>) {
  test(`${name}: calendars are kept per organization and owner, with one first calendar each and a version`, async () => {
    const store = await make();
    await store.putCalendar(calendar("c2", { name: "Bravo" }));
    await store.putCalendar(calendar("c1", { primary: true, name: "Zulu", description: "Mine" }));
    await store.putCalendar(calendar("c3", { workspace: "other" }));
    assert.deepEqual(await store.calendar("default", "c1"), calendar("c1", { primary: true, name: "Zulu", description: "Mine" }));
    assert.equal(await store.calendar("other", "c1"), undefined);
    assert.deepEqual((await store.owned("default", "ada")).map((entry) => entry.id), ["c1", "c2"]);
    assert.deepEqual((await store.calendars("default", ["c3", "c2", "c9"])).map((entry) => entry.id), ["c2"]);
    await assert.rejects(store.putCalendar(calendar("c4", { primary: true })));
    assert.equal(await store.putCalendar(calendar("c2", { name: "Late", version: 2 }), 5), false);
    assert.equal(await store.putCalendar(calendar("c2", { name: "Charlie", version: 2 }), 1), true);
    assert.equal((await store.calendar("default", "c2"))?.name, "Charlie");
  });

  test(`${name}: a person's list keeps each calendar once, shown or not, in their color`, async () => {
    const store = await make();
    await store.putCalendar(calendar("c1", { primary: true }));
    await store.putCalendar(calendar("c2"));
    await store.putListEntry({ workspace: "default", user: "grace", calendar: "c1", shown: true, addedAt: 1 });
    await store.putListEntry({ workspace: "default", user: "grace", calendar: "c2", shown: true, addedAt: 2 });
    await store.putListEntry({ workspace: "default", user: "grace", calendar: "c1", shown: false, color: "#d50000", addedAt: 1 });
    assert.deepEqual(await store.list("default", "grace"), [
      { workspace: "default", user: "grace", calendar: "c1", shown: false, color: "#d50000", addedAt: 1 },
      { workspace: "default", user: "grace", calendar: "c2", shown: true, addedAt: 2 },
    ]);
    await store.removeListEntry("default", "grace", "c2");
    assert.deepEqual((await store.list("default", "grace")).map((entry) => entry.calendar), ["c1"]);
    assert.deepEqual(await store.list("other", "grace"), []);
  });

  test(`${name}: events are found by calendar and span, a series with its changed occurrences, and a guest finds theirs`, async () => {
    const store = await make();
    await store.putCalendar(calendar("c1", { primary: true }));
    await store.putCalendar(calendar("c2"));
    const single = event("e1", { description: "Agenda", location: "Room 1", color: "#d50000", attachments: [{ type: "drive.file", id: "f1", name: "Plan" }] });
    const series = event("s1", { calendar: "c1", rangeStart: 500, rangeEnd: OPEN_END, recurrence: { rule: "FREQ=WEEKLY", exdates: ["2026-11-27T09:00:00"] },
      attendees: [{ id: "ada", name: "Ada", response: "accepted", organizer: true }, { id: "grace", name: "Grace", email: "grace@example.com", response: "needsAction" }] });
    const changed = event("s1_20261204T090000", { seriesId: "s1", recurrenceId: "2026-12-04T09:00:00", rangeStart: 9000, rangeEnd: 9500, title: "Moved" });
    const elsewhere = event("e2", { calendar: "c2", rangeStart: 1500, rangeEnd: 1600, allDay: true, start: "2026-11-20", end: "2026-11-21", timeZone: undefined, startInstant: undefined, endInstant: undefined, transparency: "free", source: { uid: "abc@example.com", lost: ["VALARM"] } });
    delete elsewhere.timeZone; delete elsewhere.startInstant; delete elsewhere.endInstant;
    for (const entry of [single, series, changed, elsewhere]) assert.equal(await store.putEvent(entry), true);
    assert.deepEqual(await store.event("default", "e1"), single);
    assert.deepEqual(await store.event("default", "e2"), elsewhere);
    assert.equal(await store.event("other", "e1"), undefined);
    assert.deepEqual((await store.events("default", ["c1"], 0, 1200)).map((entry) => entry.id), ["s1", "e1", "s1_20261204T090000"], "the changed occurrence comes with its series");
    assert.deepEqual((await store.events("default", ["c1", "c2"], 1400, 1550)).map((entry) => entry.id), ["s1", "e1", "e2", "s1_20261204T090000"]);
    assert.deepEqual((await store.events("default", ["c1"], 2000, 3000)).map((entry) => entry.id), ["s1", "s1_20261204T090000"]);
    assert.deepEqual((await store.invited("default", "grace", 0, 10_000)).map((entry) => entry.id), ["s1", "s1_20261204T090000"]);
    assert.deepEqual(await store.invited("default", "katherine", 0, 10_000), []);
    assert.deepEqual((await store.overrides("default", "s1")).map((entry) => entry.title), ["Moved"]);
    assert.equal((await store.bySource("default", "c2", "abc@example.com"))?.id, "e2");
    assert.equal(await store.bySource("default", "c1", "abc@example.com"), undefined);
    // A change names the version it was made from; a second change from the same version is not kept.
    assert.equal(await store.putEvent({ ...single, title: "Renamed", version: 2 }, 1), true);
    assert.equal(await store.putEvent({ ...single, title: "Lost", version: 2 }, 1), false);
    assert.equal((await store.event("default", "e1"))?.title, "Renamed");
    // Guests follow the event: one taken off finds it no more.
    await store.putEvent({ ...series, attendees: [series.attendees[0]], version: 2 });
    assert.deepEqual(await store.invited("default", "grace", 0, 10_000), []);
    await store.removeEvent("default", "s1");
    assert.equal(await store.event("default", "s1_20261204T090000"), undefined, "a series goes with its changed occurrences");
    await store.removeCalendar("default", "c2");
    assert.equal(await store.event("default", "e2"), undefined);
    assert.equal(await store.calendar("default", "c2"), undefined);
  });

  test(`${name}: events worked out with other zone rules are found across organizations, future ones only`, async () => {
    const store = await make();
    await store.putCalendar(calendar("c1", { primary: true }));
    await store.putEvent(event("old", { rangeStart: 100, rangeEnd: 200, timeZoneRules: "2025a" }));
    await store.putEvent(event("future", { rangeStart: 5000, rangeEnd: 6000, timeZoneRules: "2025a" }));
    await store.putEvent(event("current", { rangeStart: 5000, rangeEnd: 6000, timeZoneRules: "2026a" }));
    assert.deepEqual((await store.resolvedWithOtherRules("2026a", 1000, 10)).map((entry) => entry.id), ["future"]);
  });

  test(`${name}: business calendars keep every version, and only the next one is added`, async () => {
    const store = await make();
    const first: BusinessCalendar = { id: "acme", name: "Acme", version: 1, timeZone: "Asia/Shanghai", weekdays: [1, 2, 3, 4, 5], hours: [{ start: "09:00", end: "18:00" }],
      holidays: [{ date: "2026-10-01", name: "National Day", source: "provider" }], workdays: [], source: { provider: "manual" }, changedAt: "2026-11-20T00:00:00.000Z", changedBy: "ada" };
    assert.equal(await store.putBusinessCalendar("default", first), true);
    assert.equal(await store.putBusinessCalendar("default", { ...first, version: 1, name: "Twice" }), false);
    assert.equal(await store.putBusinessCalendar("default", { ...first, version: 3 }), false);
    const second = { ...first, version: 2, workdays: [{ date: "2026-10-11", name: "Shifted working day" }] };
    assert.equal(await store.putBusinessCalendar("default", second), true);
    assert.deepEqual(await store.businessCalendar("default", "acme"), second);
    assert.deepEqual(await store.businessCalendar("default", "acme", 1), first);
    assert.deepEqual(await store.businessCalendars("default"), [second]);
    assert.deepEqual(await store.businessCalendars("other"), []);
  });

  test(`${name}: what is changed together is kept together or not at all`, async () => {
    const store = await make();
    await store.putCalendar(calendar("c1", { primary: true }));
    await assert.rejects(store.atomically(async (inside) => {
      await inside.putEvent(event("e1"));
      throw new Error("stop");
    }));
    assert.equal(await store.event("default", "e1"), undefined);
    await store.atomically(async (inside) => { await inside.putEvent(event("e1")); });
    assert.equal((await store.event("default", "e1"))?.id, "e1");
  });
}
