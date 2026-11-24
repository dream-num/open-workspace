import assert from "node:assert/strict";
import { test } from "node:test";
import type { BusinessCalendarRules } from "@open-workspace/intl/business";
import type { BusinessCalendarRecord, BusinessCalendarVersion, CalendarRepository } from "./repository.ts";

/* What every store of business calendars does, run against each (memory here, both databases in platform/database). */

const rules = (change: Partial<BusinessCalendarRules> = {}): BusinessCalendarRules => ({
  timeZone: "Asia/Shanghai", workingDays: [1, 2, 3, 4, 5], hours: [{ start: "09:00:00", end: "18:00:00" }],
  holidays: [{ date: "2026-10-01", name: "National Day" }], holidaySource: { provider: "State Council notice", version: "2026" },
  exceptions: [{ date: "2026-09-27", working: true, reason: "Worked in exchange" }], ...change,
});
const calendar = (id: string, change: Partial<BusinessCalendarRecord> = {}): BusinessCalendarRecord =>
  ({ id, workspace: "default", name: `Calendar ${id}`, owner: { kind: "organization" }, version: 1, createdAt: 100, ...change });
const version = (id: string, number: number, change: Partial<BusinessCalendarVersion> = {}): BusinessCalendarVersion =>
  ({ calendar: id, workspace: "default", version: number, rules: rules(), savedAt: 100 + number, savedBy: { id: "ada", name: "Ada" }, ...change });

export function calendarRepositoryContract(name: string, make: () => CalendarRepository | Promise<CalendarRepository>) {
  test(`${name}: business calendars are kept as given, per organization, each with whose it is`, async () => {
    const store = await make();
    await store.putBusinessCalendar(calendar("company"));
    await store.putBusinessCalendar(calendar("ada", { owner: { kind: "person", id: "ada" }, createdAt: 200 }));
    await store.putBusinessCalendar(calendar("room", { owner: { kind: "resource", id: "room-4" }, createdAt: 300 }));
    await store.putBusinessCalendar(calendar("company", { workspace: "other", name: "Theirs" }));
    assert.deepEqual(await store.businessCalendar("default", "company"), calendar("company"));
    assert.deepEqual(await store.businessCalendar("other", "company"), calendar("company", { workspace: "other", name: "Theirs" }));
    assert.equal(await store.businessCalendar("other", "ada"), undefined);
    assert.deepEqual((await store.businessCalendars("default")).map((entry) => [entry.id, entry.owner]),
      [["company", { kind: "organization" }], ["ada", { kind: "person", id: "ada" }], ["room", { kind: "resource", id: "room-4" }]]);
    await store.putBusinessCalendar(calendar("company", { name: "Renamed", version: 2 }));
    assert.deepEqual(await store.businessCalendar("default", "company"), calendar("company", { name: "Renamed", version: 2 }));
    assert.equal((await store.businessCalendar("other", "company"))?.name, "Theirs");
  });

  test(`${name}: a version is added once and never replaced, and each is found again with its rules (GAT-17)`, async () => {
    const store = await make();
    await store.putBusinessCalendar(calendar("company"));
    assert.equal(await store.addBusinessCalendarVersion(version("company", 1)), true);
    const second = version("company", 2, { rules: rules({ exceptions: [{ date: "2026-09-26", working: true }], effectiveFrom: "2026-01-01" }), note: "The Sunday is given back" });
    assert.equal(await store.addBusinessCalendarVersion(second), true);
    // The same number again changes nothing: what a schedule or a deadline was worked out with stays what it was.
    assert.equal(await store.addBusinessCalendarVersion(version("company", 1, { rules: rules({ workingDays: [1] }), savedAt: 999 })), false);
    assert.deepEqual(await store.businessCalendarVersion("default", "company", 1), version("company", 1));
    assert.deepEqual(await store.businessCalendarVersion("default", "company", 2), second);
    assert.equal(await store.businessCalendarVersion("default", "company", 3), undefined);
    assert.equal(await store.businessCalendarVersion("other", "company", 1), undefined);
    assert.deepEqual((await store.businessCalendarVersions("default", "company")).map((entry) => entry.version), [2, 1]);
    assert.deepEqual(await store.businessCalendarVersions("default", "nothing"), []);
  });

  test(`${name}: a change that fails leaves nothing behind`, async () => {
    const store = await make();
    await store.putBusinessCalendar(calendar("company"));
    await store.addBusinessCalendarVersion(version("company", 1));
    await assert.rejects(store.atomically(async (inside) => {
      await inside.addBusinessCalendarVersion(version("company", 2));
      await inside.putBusinessCalendar(calendar("company", { version: 2 }));
      throw new Error("stop");
    }), /stop/);
    assert.equal((await store.businessCalendar("default", "company"))?.version, 1);
    assert.equal(await store.businessCalendarVersion("default", "company", 2), undefined);
    await store.atomically(async (inside) => {
      await inside.addBusinessCalendarVersion(version("company", 2));
      await inside.putBusinessCalendar(calendar("company", { version: 2 }));
    });
    assert.equal((await store.businessCalendar("default", "company"))?.version, 2);
  });
}
