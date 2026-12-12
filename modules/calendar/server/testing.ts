import assert from "node:assert/strict";
import { test } from "node:test";
import type { BusinessCalendarRules } from "@open-workspace/intl/business";
import type { AppointmentScheduleRecord, GuestAppointmentRecord, BusinessCalendarRecord, BusinessCalendarVersion, CalendarRecord, CalendarRepository, EventRecord } from "./repository.ts";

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

const owned = (id: string, change: Partial<CalendarRecord> = {}): CalendarRecord =>
  ({ id, workspace: "default", owner: "ada", name: `Calendar ${id}`, color: "#039be5", timeZone: "Asia/Tokyo", primary: false, organization: "freeBusy", version: 1, createdAt: 100, updatedAt: 100, ...change });
const event = (id: string, change: Partial<EventRecord> = {}): EventRecord => ({
  id, workspace: "default", calendar: "work", title: `Event ${id}`, attendees: [], attachments: [], busy: true, visibility: "default",
  series: { uid: `${id}@example.com`, time: { kind: "zoned", start: "2026-11-20T09:00:00", end: "2026-11-20T10:00:00", timeZone: "America/New_York", dst: { skipped: "shiftForward", repeated: "earlier" } } },
  firstAt: 1000, lastAt: 2000, version: 1, createdBy: "ada", createdAt: 100, updatedAt: 100, ...change,
});

export function calendarRepositoryContract(name: string, make: () => CalendarRepository | Promise<CalendarRepository>) {
  test(`${name}: appointment publication, guest receipts and cancellation stay with their workspace and booking`, async () => {
    const store = await make(), calendar = owned("booking-calendar");
    await store.putCalendar(calendar);
    const page: AppointmentScheduleRecord = { workspace: "default", owner: "ada", calendar: calendar.id, id: "page-one", title: "Office hours", timeZone: "UTC",
      windows: [], durationMinutes: 30, minimumLeadMinutes: 0, advanceDays: 7, bufferMinutes: 5, version: 1 };
    assert.equal(await store.putSchedule(page, null), true);
    assert.equal(await store.putSchedule(page, null), false);
    const published = { ...page, version: 2, publicId: "public-one" };
    assert.equal(await store.putSchedule(published, 1), true);
    assert.equal(await store.putSchedule({ ...page, version: 2 }, 1), false);
    assert.deepEqual(await store.publishedSchedule("public-one"), published);
    assert.equal(await store.appointmentSchedule("other", page.id), undefined);
    assert.deepEqual(await store.appointmentSchedules(page.workspace, page.calendar), [published]);
    const booking: GuestAppointmentRecord = { workspace: "default", calendar: calendar.id, schedule: page.id, scheduleVersion: published.version, id: "booking-one", requestId: "request-one",
      publicId: published.publicId, manageHash: "digest-one", start: "2026-12-01T09:00:00Z", end: "2026-12-01T09:30:00Z",
      title: page.title, timeZone: "UTC", name: "Example guest", email: "guest@example.test", bufferMinutes: 5,
      event: "calendar-event", meeting: "held-meeting", meetingCode: "abc-defg-hij", cancelled: false };
    await store.atomically(async inside => { await inside.putBooking(booking); });
    assert.deepEqual(await store.guestRequest(booking.publicId, booking.requestId), booking);
    assert.equal(await store.guestRequest("some-other-page", booking.requestId), undefined);
    assert.deepEqual(await store.managedBooking(booking.manageHash), booking);
    assert.deepEqual(await store.bookingsIn("other", page.calendar, Date.parse(booking.start), Date.parse(booking.end)), []);
    assert.deepEqual(await store.bookingsIn("default", page.calendar, Date.parse(booking.start), Date.parse(booking.end)), [booking]);
    const cancelled = { ...booking, cancelled: true };
    await store.putBooking(cancelled);
    assert.deepEqual(await store.bookingsIn("default", page.calendar, Date.parse(booking.start), Date.parse(booking.end)), []);
    assert.equal(await store.putSchedule({ ...page, version: 3 }, 2), true);
    assert.equal(await store.publishedSchedule(published.publicId), undefined);
    assert.deepEqual(await store.managedBooking(cancelled.manageHash), cancelled);
    await store.removeCalendar("default", calendar.id);
    assert.equal(await store.appointmentSchedule("default", page.id), undefined);
    assert.equal(await store.managedBooking(cancelled.manageHash), undefined);
  });
  test(`${name}: a person's calendars are kept per organization, their own first, and changed whole`, async () => {
    const store = await make();
    await store.putCalendar(owned("work", { createdAt: 50 }));
    await store.putCalendar(owned("primary:ada", { primary: true, createdAt: 200, description: "Mine", organization: "read" }));
    await store.putCalendar(owned("grace", { owner: "grace" }));
    await store.putCalendar(owned("work", { workspace: "other" }));
    assert.deepEqual((await store.calendars("default", "ada")).map((entry) => entry.id), ["primary:ada", "work"]);
    assert.deepEqual(await store.calendar("default", "primary:ada"), owned("primary:ada", { primary: true, createdAt: 200, description: "Mine", organization: "read" }));
    assert.equal(await store.calendar("default", "nothing"), undefined);
    const { timeZone: _left, ...withoutZone } = owned("work", { name: "Renamed", version: 2, createdAt: 50, updatedAt: 300 });
    await store.putCalendar(withoutZone);
    assert.deepEqual(await store.calendar("default", "work"), withoutZone);
    assert.equal((await store.calendar("other", "work"))?.name, "Calendar work");
  });

  test(`${name}: an event is kept as its series and found by range, by uid and by whom it invites`, async () => {
    const store = await make();
    await store.putCalendar(owned("work"));
    await store.putCalendar(owned("home"));
    const repeating = event("weekly", {
      series: { ...event("weekly").series, recurrence: "FREQ=WEEKLY;BYDAY=MO", exdates: ["2026-11-30T09:00:00"], overrides: [{ recurrenceId: "2026-12-07T09:00:00", cancelled: true }] },
      firstAt: 500, lastAt: null, attendees: ["grace", "hedy"], attachments: [{ type: "drive.file", id: "doc" }], description: "Agenda", location: "Room 4",
      visibility: "private", source: { timeZone: "Eastern", kept: [{ name: "X-KEPT", params: {}, value: "1" }] }, defaults: ["dst"],
    });
    await store.putEvent(repeating);
    await store.putEvent(event("early", { firstAt: 100, lastAt: 400 }));
    await store.putEvent(event("other", { calendar: "home", busy: false, firstAt: 0, lastAt: null, series: { uid: "birthday", time: { kind: "allDay", start: "2026-02-03", end: "2026-02-04" }, recurrence: "FREQ=YEARLY" } }));
    assert.deepEqual(await store.event("default", "weekly"), repeating);
    // Whatever can fall in the range is read: an event without an end, and one that ends in it; not one before it.
    assert.deepEqual((await store.events("default", ["work"], 450, 10_000)).map((entry) => entry.id).sort(), ["weekly"]);
    assert.deepEqual((await store.events("default", ["work", "home"], 0, 450)).map((entry) => entry.id).sort(), ["early", "other"]);
    assert.deepEqual(await store.events("other", ["work"], 0, 10_000), []);
    assert.deepEqual((await store.eventByUid("default", "work", "weekly@example.com"))?.id, "weekly");
    assert.equal(await store.eventByUid("default", "home", "weekly@example.com"), undefined);
    assert.deepEqual((await store.invitations("default", "grace", 0, 10_000)).map((entry) => entry.id), ["weekly"]);
    // Replaced whole: the people it invites with it.
    await store.putEvent({ ...repeating, attendees: ["hedy"], version: 2 });
    assert.deepEqual(await store.invitations("default", "grace", 0, 10_000), []);
    assert.deepEqual((await store.event("default", "weekly"))?.attendees, ["hedy"]);
    await store.removeEvent("default", "early");
    assert.equal(await store.event("default", "early"), undefined);
    // A calendar that goes takes its events.
    await store.removeCalendar("default", "work");
    assert.equal(await store.event("default", "weekly"), undefined);
    assert.deepEqual(await store.invitations("default", "hedy", 0, 10_000), []);
    assert.equal((await store.event("default", "other"))?.calendar, "home");
  });

  test(`${name}: a change to events that fails leaves nothing behind`, async () => {
    const store = await make();
    await store.putCalendar(owned("work"));
    await store.putEvent(event("kept"));
    await assert.rejects(store.atomically(async (inside) => {
      await inside.putEvent(event("kept", { title: "Changed", version: 2 }));
      await inside.putEvent(event("added"));
      throw new Error("stop");
    }), /stop/);
    assert.deepEqual([(await store.event("default", "kept"))?.title, await store.event("default", "added")], ["Event kept", undefined]);
  });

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

export { verifyGoogleRecovery } from "./google-oauth-testing.ts";
