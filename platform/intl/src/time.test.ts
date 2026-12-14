import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  automationDstPolicy, instantSchema, localDateTimeSchema, plainDateSchema, plainTimeSchema, type DstPolicy, type LocalizationContext,
} from "@open-workspace/core/localization";
import { deriveContext } from "./context.ts";
import { formatters } from "./format.ts";
import {
  addDays, addLocal, addMonths, allDay, atTime, calendarDays, createTimeService, dateOf, daysBetween, daysOf, epochMilliseconds, explainResolution, fixedClock, icalendarDstPolicy,
  instant, intlZoneRules, isInstant, isLocalDateTime, isPlainDate, isPlainTime, lastDayOf, localDateTime, parseLocalDateTime, parsePlainDate, parsePlainTime, plainDate, plainTime,
  systemClock, timeOf, timeRuntime, weekDayOf, withZoneChange, type ZoneRules,
} from "./time.ts";

/*
 * The five kinds of time, the clock and the hours daylight saving time skips or repeats (GLB-027 to GLB-030,
 * GLB-034; GAT-13 to GAT-15, GAT-18). The zones are the ones the requirements name: Asia without daylight saving
 * time, Europe and America with it, offsets that are not whole hours, and local times that cross midnight.
 */

const time = createTimeService({ clock: fixedClock("2026-11-20T03:00:00.000Z") });
const refused = (code: string, text?: RegExp) => (error: unknown) => error instanceof WorkspaceError && error.code === code && (!text || text.test(error.message));
const context = (formatLocale: string, timeZone: string): LocalizationContext => deriveContext({ uiLocale: "en-US", formatLocale, timeZone }).context;
const matches = (schema: { pattern?: unknown }, value: string) => new RegExp(String(schema.pattern)).test(value);

test("GAT-13: each of the five kinds of time reads only its own form, and writes what the core's schema describes", () => {
  // The requirements' own examples (section 5.1), read and written back.
  assert.equal(instant(epochMilliseconds("2026-11-20T03:00:00.000Z")), "2026-11-20T03:00:00.000Z");
  assert.equal(plainDate(parsePlainDate("2026-11-20")), "2026-11-20");
  assert.equal(plainTime(parsePlainTime("09:00:00")), "09:00:00");
  assert.equal(localDateTime(parseLocalDateTime("2026-11-20T09:00:00")), "2026-11-20T09:00:00");
  // A shorter spelling of the same value is the same value; what is written is always the full form.
  assert.equal(plainTime(parsePlainTime("09:00")), "09:00:00");
  assert.equal(localDateTime(parseLocalDateTime("2026-11-20T09:00")), "2026-11-20T09:00:00");
  assert.equal(instant(epochMilliseconds("2026-11-20T03:00:00Z")), "2026-11-20T03:00:00.000Z");
  assert.equal(plainTime(parsePlainTime("23:59:59.5")), "23:59:59.500");
  for (const [schema, value] of [[instantSchema, instant(0)], [plainDateSchema, plainDate({ year: 2026, month: 2, day: 28 })], [plainTimeSchema, plainTime(parsePlainTime("07:05"))],
    [localDateTimeSchema, atTime("2026-02-28", "07:05")]] as const) assert.ok(matches(schema, value), value);

  // One kind is never taken for another: no instant without its Z, no local time with an offset, no date as midnight.
  assert.ok(isInstant("2026-11-20T03:00:00.000Z") && !isInstant("2026-11-20T03:00:00") && !isInstant("2026-11-20T03:00:00+09:00") && !isInstant("2026-11-20"));
  assert.ok(isLocalDateTime("2026-11-20T09:00") && !isLocalDateTime("2026-11-20T09:00Z") && !isLocalDateTime("2026-11-20T09:00+09:00") && !isLocalDateTime("2026-11-20"));
  assert.ok(isPlainDate("2026-11-20") && !isPlainDate("2026-11-20T00:00") && !isPlainDate("20261120") && !isPlainDate(20261120));
  assert.ok(isPlainTime("09:00") && !isPlainTime("9:00") && !isPlainTime("09:00Z") && !isPlainTime("2026-11-20T09:00"));
  assert.throws(() => epochMilliseconds("2026-11-20"), refused("invalid_input", /not an instant/));
  // A day that is not on the calendar and an hour that is not on the clock are refused, not rolled over.
  for (const wrong of ["2026-02-29", "2026-13-01", "2026-04-31", "0000-01-01"]) assert.ok(!isPlainDate(wrong), wrong);
  assert.ok(isPlainDate("2024-02-29") && isPlainDate("2000-02-29") && !isPlainDate("1900-02-29"));
  for (const wrong of ["24:00", "23:60", "23:59:60"]) assert.ok(!isPlainTime(wrong), wrong);
});

test("GAT-13: a machine value is never read back from what a person is shown", () => {
  const american = formatters(context("en-US", "America/New_York")), german = formatters(context("de-DE", "Europe/Berlin"));
  const shown = [american.plainDate("2026-11-20"), german.plainDate("2026-11-20", { dateStyle: "short" }), american.plainTime("21:30"), american.localDateTime("2026-11-20T09:00"),
    american.dateTime("2026-11-20T03:00:00.000Z", { dateStyle: "short", timeStyle: "short" }), "11/20/2026", "20.11.26", "Nov 20, 2026", "9:00 AM"];
  assert.equal(shown[0], "Nov 20, 2026");
  assert.equal(shown[1], "20.11.26");
  assert.match(shown[2], /^9:30\sPM$/);
  for (const text of shown) {
    assert.ok(!isInstant(text) && !isPlainDate(text) && !isPlainTime(text) && !isLocalDateTime(text), text);
    assert.throws(() => parsePlainDate(text), refused("invalid_input"));
  }
});

test("GAT-14: a birthday is the same day in Tokyo and in New York, however it is shown and whenever it is opened", () => {
  const birthday = "2026-03-08";
  const tokyo = formatters(context("ja-JP", "Asia/Tokyo")), newYork = formatters(context("en-US", "America/New_York"));
  assert.equal(newYork.plainDate(birthday, { dateStyle: "long" }), "March 8, 2026");
  assert.equal(tokyo.plainDate(birthday, { dateStyle: "long" }), "2026年3月8日");
  // The same reader in either zone, and a reader far east and far west of UTC, are shown the same day.
  for (const zone of ["Asia/Tokyo", "America/New_York", "Pacific/Kiritimati", "Pacific/Pago_Pago", "UTC"]) {
    assert.equal(formatters(context("en-US", zone)).plainDate(birthday, { dateStyle: "long" }), "March 8, 2026", zone);
  }
  // Whatever zone the process itself runs in, the date does not move.
  const own = process.env.TZ;
  try {
    for (const zone of ["Pacific/Kiritimati", "Pacific/Pago_Pago", "America/New_York"]) {
      process.env.TZ = zone;
      assert.equal(formatters(context("en-GB", "Asia/Tokyo")).plainDate(birthday, { dateStyle: "long" }), "8 March 2026", zone);
      assert.equal(weekDayOf(birthday), 7);
      assert.equal(addDays(birthday, 1), "2026-03-09");
    }
  } finally {
    if (own === undefined) delete process.env.TZ; else process.env.TZ = own;
  }
});

test("GAT-14: an all-day event keeps its days and its exclusive end; only its bounds in a zone are instants", () => {
  const event = allDay("2026-03-07", 2);
  assert.deepEqual(event, { start: "2026-03-07", end: "2026-03-09" });
  assert.deepEqual(daysOf(event), ["2026-03-07", "2026-03-08"]);
  assert.equal(lastDayOf(event), "2026-03-08");
  assert.deepEqual(allDay("2026-12-31"), { start: "2026-12-31", end: "2027-01-01" });
  assert.throws(() => daysOf({ start: "2026-03-09", end: "2026-03-09" }), refused("invalid_input", /ends after it starts/));
  // The day it covers begins at different instants for different people, and it is still the same day for each.
  const inTokyo = time.dayBounds("2026-03-08", "Asia/Tokyo"), inNewYork = time.dayBounds("2026-03-08", "America/New_York");
  assert.deepEqual(inTokyo, { start: "2026-03-07T15:00:00.000Z", end: "2026-03-08T15:00:00.000Z" });
  // In New York that day is the one the clocks go forward on: 23 hours long.
  assert.deepEqual(inNewYork, { start: "2026-03-08T05:00:00.000Z", end: "2026-03-09T04:00:00.000Z" });
  assert.equal(dateOf(time.toLocal(inTokyo.start, "Asia/Tokyo")), "2026-03-08");
  assert.equal(dateOf(time.toLocal(inNewYork.start, "America/New_York")), "2026-03-08");
  // Had the date been taken as midnight UTC, New York would have shown the day before. It cannot be: a date is no instant.
  assert.equal(dateOf(time.toLocal("2026-03-08T00:00:00.000Z", "America/New_York")), "2026-03-07");
  assert.throws(() => epochMilliseconds("2026-03-08"), refused("invalid_input"));
  // A day whose midnight the clocks skip starts at the first time there is (Sao Paulo, 4 November 2018).
  assert.deepEqual(time.dayBounds("2018-11-04", "America/Sao_Paulo"), { start: "2018-11-04T03:00:00.000Z", end: "2018-11-05T02:00:00.000Z" });
  // A day a zone never had: Samoa crossed the date line and skipped 30 December 2011. It has no length.
  const skippedDay = time.dayBounds("2011-12-30", "Pacific/Apia");
  assert.equal(skippedDay.start, skippedDay.end);
});

test("dates are counted on the calendar: weeks, months that are shorter, leap years", () => {
  assert.equal(weekDayOf("2026-11-20"), 5);
  assert.equal(weekDayOf("1970-01-01"), 4);
  assert.equal(weekDayOf("2000-02-29"), 2);
  assert.equal(addDays("2024-02-28", 2), "2024-03-01");
  assert.equal(addDays("2026-01-01", -1), "2025-12-31");
  assert.equal(daysBetween("2026-01-01", "2027-01-01"), 365);
  assert.equal(daysBetween("2024-03-01", "2024-02-28"), -2);
  assert.equal(addMonths("2026-01-31", 1), "2026-02-28");
  assert.equal(addMonths("2024-01-31", 1), "2024-02-29");
  assert.equal(addMonths("2026-03-31", -1), "2026-02-28");
  assert.equal(addMonths("2026-11-30", 14), "2028-01-30");
  assert.throws(() => addMonths("2026-01-31", 1, "reject"), refused("invalid_input", /no day 31/));
  assert.equal(timeOf("2026-11-20T09:00"), "09:00:00");
});

test("GAT-15: a local time that does not exist is explained, and each policy does what it says with it", () => {
  // New York, 8 March 2026: the clocks go from 02:00 to 03:00.
  const skipped = time.resolve("2026-03-08T02:30", "America/New_York");
  assert.deepEqual(skipped, {
    kind: "skipped", transition: "2026-03-08T07:00:00.000Z", offsetBefore: -18_000, offsetAfter: -14_400,
    shiftedForward: { local: "2026-03-08T03:30:00", instant: "2026-03-08T07:30:00.000Z" },
  });
  assert.match(explainResolution("2026-03-08T02:30", "America/New_York", skipped), /does not exist in America\/New_York.*UTC−05:00 to UTC−04:00.*Skip it, or move it forward to 2026-03-08 03:30:00/);

  // Automation's default: the run that day is skipped, and that is said, not hidden.
  assert.deepEqual(automationDstPolicy, { skipped: "skip", repeated: "earlier" });
  const byDefault = time.toInstant("2026-03-08T02:30", "America/New_York", automationDstPolicy);
  assert.equal(byDefault.instant, undefined);
  assert.equal(byDefault.applied, "skip");
  // Chosen explicitly: moved on by the length of the gap, as RFC 5545 and Temporal read such a time.
  const forward = time.toInstant("2026-03-08T02:30", "America/New_York", { skipped: "shiftForward", repeated: "earlier" });
  assert.deepEqual([forward.instant, forward.applied, forward.local], ["2026-03-08T07:30:00.000Z", "shiftForward", "2026-03-08T03:30:00"]);
  assert.deepEqual(icalendarDstPolicy, { skipped: "shiftForward", repeated: "earlier" });
  // A person is asked: the refusal carries the reason and the choices, for a page or a program to offer.
  const ask: DstPolicy = { skipped: "reject", repeated: "reject" };
  assert.throws(() => time.toInstant("2026-03-08T02:30", "America/New_York", ask), (error: unknown) => {
    assert.ok(error instanceof WorkspaceError && error.code === "invalid_input");
    const body = error.toBody();
    assert.deepEqual(body.detail, {
      kind: "skipped", local: "2026-03-08T02:30:00", timeZone: "America/New_York", transition: "2026-03-08T07:00:00.000Z", shiftedForward: "2026-03-08T07:30:00.000Z", choices: ["skip", "shiftForward"],
    });
    assert.match(body.hint ?? "", /skip or shiftForward/);
    return true;
  });
  // The edges of the gap: 01:59:59 is the last second before it, 03:00 the first after.
  assert.equal(time.toInstant("2026-03-08T01:59:59", "America/New_York", ask).instant, "2026-03-08T06:59:59.000Z");
  assert.equal(time.toInstant("2026-03-08T03:00", "America/New_York", ask).instant, "2026-03-08T07:00:00.000Z");
  assert.equal(time.resolve("2026-03-08T02:00", "America/New_York").kind, "skipped");
});

test("GAT-15: a local time that happens twice is explained, and earlier and later are an hour apart", () => {
  // New York, 1 November 2026: the clocks go from 02:00 back to 01:00.
  const repeated = time.resolve("2026-11-01T01:30", "America/New_York");
  assert.deepEqual(repeated, {
    kind: "repeated", transition: "2026-11-01T06:00:00.000Z",
    earlier: { instant: "2026-11-01T05:30:00.000Z", offsetSeconds: -14_400 }, later: { instant: "2026-11-01T06:30:00.000Z", offsetSeconds: -18_000 },
  });
  assert.match(explainResolution("2026-11-01T01:30", "America/New_York", repeated), /happens twice.*Choose the earlier \(2026-11-01T05:30:00.000Z\) or the later \(2026-11-01T06:30:00.000Z\)/);
  assert.deepEqual([time.toInstant("2026-11-01T01:30", "America/New_York", automationDstPolicy).instant, time.toInstant("2026-11-01T01:30", "America/New_York", automationDstPolicy).applied],
    ["2026-11-01T05:30:00.000Z", "earlier"]);
  assert.equal(time.toInstant("2026-11-01T01:30", "America/New_York", { skipped: "skip", repeated: "later" }).instant, "2026-11-01T06:30:00.000Z");
  assert.throws(() => time.toInstant("2026-11-01T01:30", "America/New_York", { skipped: "skip", repeated: "reject" }), (error: unknown) => {
    assert.ok(error instanceof WorkspaceError);
    assert.deepEqual((error.toBody().detail as { choices: string[] }).choices, ["earlier", "later"]);
    return true;
  });
  // 02:00 that night happens once, after the change.
  assert.deepEqual(time.resolve("2026-11-01T02:00", "America/New_York"), { kind: "exact", instant: "2026-11-01T07:00:00.000Z", offsetSeconds: -18_000 });
});

test("zones without daylight saving time, with it, and with offsets that are not whole hours", () => {
  const exact = (local: string, zone: string) => { const found = time.resolve(local, zone); assert.equal(found.kind, "exact", `${local} ${zone}`); return found.kind === "exact" ? found.instant : ""; };
  // Tokyo has no change: every local time is one instant, all year.
  assert.equal(exact("2026-03-08T02:30", "Asia/Tokyo"), "2026-03-07T17:30:00.000Z");
  assert.equal(exact("2026-11-01T01:30", "Asia/Tokyo"), "2026-10-31T16:30:00.000Z");
  // India is five and a half hours ahead, Nepal five and three quarters.
  assert.equal(exact("2026-11-20T09:00", "Asia/Kolkata"), "2026-11-20T03:30:00.000Z");
  assert.equal(exact("2026-11-20T09:00", "Asia/Kathmandu"), "2026-11-20T03:15:00.000Z");
  assert.equal(time.offsetSeconds("Asia/Kathmandu", "2026-11-20T03:15:00.000Z"), 20_700);
  // Berlin changes at 01:00 UTC on the last Sundays of March and October.
  assert.equal(time.resolve("2026-03-29T02:30", "Europe/Berlin").kind, "skipped");
  assert.equal(time.resolve("2026-10-25T02:30", "Europe/Berlin").kind, "repeated");
  // Lord Howe Island moves its clocks by half an hour: 02:00 to 02:30, and back.
  const half = time.resolve("2026-10-04T02:15", "Australia/Lord_Howe");
  assert.ok(half.kind === "skipped" && half.shiftedForward.local === "2026-10-04T02:45:00" && half.offsetAfter - half.offsetBefore === 1800);
  assert.equal(time.resolve("2026-04-05T01:45", "Australia/Lord_Howe").kind, "repeated");
  // A local time just after midnight is the day before in UTC, or the day after: the date belongs to the zone.
  assert.equal(exact("2026-11-20T00:30", "Asia/Tokyo"), "2026-11-19T15:30:00.000Z");
  assert.equal(exact("2026-11-20T23:30", "America/Los_Angeles"), "2026-11-21T07:30:00.000Z");
  assert.equal(time.toLocal("2026-11-20T03:00:00.000Z", "Asia/Tokyo"), "2026-11-20T12:00:00");
  assert.equal(time.toLocal("2026-11-20T03:00:00.000Z", "America/New_York"), "2026-11-19T22:00:00");
});

test("the clock is handed over: now and today come from it, and today depends on the zone asked", () => {
  const clock = fixedClock("2026-11-20T03:00:00.000Z");
  const service = createTimeService({ clock });
  assert.equal(service.now(), "2026-11-20T03:00:00.000Z");
  assert.equal(service.today("Asia/Tokyo"), "2026-11-20");
  assert.equal(service.today("America/New_York"), "2026-11-19");
  clock.advance(24 * 3_600_000);
  assert.equal(service.today("America/New_York"), "2026-11-20");
  clock.set("2027-01-01T00:00:00.000Z");
  assert.equal(service.now(), "2027-01-01T00:00:00.000Z");
  assert.ok(isInstant(systemClock.now()));
  assert.ok(Math.abs(epochMilliseconds(createTimeService().now()) - Date.now()) < 5000);
});

test("a natural day is not 24 hours, and a calendar month is not a number of seconds (GLB-032)", () => {
  const policy = automationDstPolicy;
  // The same wall-clock time the next day, across the night the clocks go forward: 23 hours later.
  const before = time.toInstant("2026-03-07T09:00", "America/New_York", policy).instant!;
  const nextDay = time.toInstant(atTime(addDays("2026-03-07", 1), "09:00"), "America/New_York", policy).instant!;
  assert.equal(epochMilliseconds(nextDay) - epochMilliseconds(before), 23 * 3_600_000);
  // 24 hours later is 10:00 on that wall clock.
  assert.equal(time.toLocal(instant(epochMilliseconds(before) + 24 * 3_600_000), "America/New_York"), "2026-03-08T10:00:00");
  // Wall-clock arithmetic moves the hands and knows nothing of the zone.
  assert.equal(addLocal("2026-03-07T09:00", 24 * 3_600_000), "2026-03-08T09:00:00");
  // A month later is the same day of the next month, 28 to 31 days on.
  assert.equal(daysBetween("2026-02-15", addMonths("2026-02-15", 1)), 28);
  assert.equal(daysBetween("2026-03-15", addMonths("2026-03-15", 1)), 31);
});

test("GAT-18: a zone that is not known is refused, never replaced by the server's own", () => {
  for (const zone of ["Mars/Olympus_Mons", "", "EST5EDT4,M3.2.0,M11.1.0", "America/New_York; DROP"]) {
    assert.equal(time.isZone(zone), false, zone);
    assert.throws(() => time.resolve("2026-11-20T09:00", zone), refused("invalid_input", /not a time zone known here/));
    assert.throws(() => time.toLocal("2026-11-20T03:00:00.000Z", zone), refused("invalid_input"));
  }
  assert.ok(time.isZone("UTC") && time.isZone("Asia/Tokyo"));
  assert.ok(time.zones().includes("UTC") && time.zones().includes("America/New_York"));
  // The process's own zone is not an input: the same answers whatever it is.
  const own = process.env.TZ;
  try {
    for (const zone of ["Asia/Tokyo", "America/New_York", "UTC"]) {
      process.env.TZ = zone;
      const fresh = createTimeService({ clock: fixedClock("2026-11-20T03:00:00.000Z") });
      assert.equal(fresh.toInstant("2026-11-20T09:00", "Europe/Berlin", automationDstPolicy).instant, "2026-11-20T08:00:00.000Z", zone);
      assert.equal(fresh.today("Asia/Tokyo"), "2026-11-20", zone);
    }
  } finally {
    if (own === undefined) delete process.env.TZ; else process.env.TZ = own;
  }
});

test("GAT-18: the runtime says which time zone data it has, and nothing is worked out where it cannot be trusted", () => {
  // This server: its zones pass the known facts of the past, and Node names the release of the IANA database.
  const here = timeRuntime();
  assert.deepEqual([here.ok, here.authoritative, here.failed], [true, true, []]);
  assert.match(here.tzdb, /^\d{4}[a-z]+$/);
  assert.equal(time.databaseVersion(), here.tzdb);
  assert.ok(here.zones > 300);
  time.assertAuthoritative();

  // A browser's zones may be right while it cannot say which release they are: good for showing, not for scheduling.
  const unnamed: ZoneRules = { version: "unknown", offsetSeconds: intlZoneRules.offsetSeconds, zones: intlZoneRules.zones };
  const browser = createTimeService({ rules: unnamed });
  assert.deepEqual([browser.runtime().ok, browser.runtime().authoritative], [true, false]);
  assert.equal(browser.toLocal("2026-11-20T03:00:00.000Z", "Asia/Tokyo"), "2026-11-20T12:00:00");
  assert.throws(() => browser.assertAuthoritative(), refused("unavailable", /does not say which release/));

  // A runtime without zone data (every zone at UTC) is found out by the past it gets wrong, and nothing goes on in it.
  const broken = createTimeService({ rules: { version: "2026e", offsetSeconds: () => 0, zones: () => ["UTC"] } });
  assert.equal(broken.runtime().ok, false);
  assert.ok(broken.runtime().failed.includes("Asia/Tokyo at 2021-06-01T00:00:00Z"));
  assert.throws(() => broken.toLocal("2026-11-20T03:00:00.000Z", "Asia/Tokyo"), refused("unavailable", /cannot be trusted/));
  assert.throws(() => broken.resolve("2026-11-20T09:00", "UTC"), refused("unavailable"));
  assert.throws(() => broken.assertAuthoritative(), refused("unavailable"));
});

test("GAT-18: when a zone's rules change, past instants stay and a future local time is worked out again", () => {
  // As if a later release ended daylight saving time in New York from 2027 on: standard time all year.
  const upgraded = createTimeService({ rules: withZoneChange(intlZoneRules, "2027a", [{ zone: "America/New_York", from: "2027-01-01T05:00:00Z", offsetSeconds: -18_000 }]) });
  assert.equal(upgraded.databaseVersion(), "2027a");
  assert.equal(upgraded.runtime().authoritative, true);
  // What happened keeps its instant and its wall clock under both releases.
  const past = "2026-07-01T13:00:00.000Z";
  assert.equal(time.toLocal(past, "America/New_York"), "2026-07-01T09:00:00");
  assert.equal(upgraded.toLocal(past, "America/New_York"), "2026-07-01T09:00:00");
  // What is planned keeps its local time, and its instant follows the rules in force: 09:00 next July is an hour later in UTC.
  const planned = "2027-07-01T09:00";
  assert.equal(time.toInstant(planned, "America/New_York", automationDstPolicy).instant, "2027-07-01T13:00:00.000Z");
  assert.equal(upgraded.toInstant(planned, "America/New_York", automationDstPolicy).instant, "2027-07-01T14:00:00.000Z");
  // A time the old rules skipped exists under the new ones.
  assert.equal(time.resolve("2027-03-14T02:30", "America/New_York").kind, "skipped");
  assert.equal(upgraded.resolve("2027-03-14T02:30", "America/New_York").kind, "exact");
  // Other zones are untouched.
  assert.equal(upgraded.toInstant(planned, "Europe/Berlin", automationDstPolicy).instant, time.toInstant(planned, "Europe/Berlin", automationDstPolicy).instant);
});

test("reused time slots keep the exact instant, zone and injected rules across a clock change", () => {
  const zone = "America/New_York";
  const transition = "2026-11-01T06:00:00.000Z";
  const earlier = "2026-11-01T05:59:59.999Z";
  const time = createTimeService();
  const alternate = createTimeService({ rules: withZoneChange(intlZoneRules, "alternate", [{ zone, from: transition, offsetSeconds: -14400 }]) });
  for (let i = 0; i < 2; i++) {
    assert.equal(time.offsetSeconds(zone, earlier), -14400);
    assert.equal(time.offsetSeconds(zone, transition), -18000);
    assert.equal(time.offsetSeconds("UTC", transition), 0);
    assert.equal(alternate.offsetSeconds(zone, transition), -14400);
  }
});

test("activity ranges use the reader's calendar and exclusive next midnight (GLB-026)", () => {
  const spring = calendarDays("America/New_York", Date.parse("2026-03-09T04:30Z"));
  assert.equal(spring.today, "2026-03-09");
  assert.equal(spring.daysAgo(0) - spring.daysAgo(1), 23 * 3600000);
  assert.equal(spring.end("2026-03-08"), spring.daysAgo(0));
  assert.equal(spring.end("2026-11-01") - spring.start("2026-11-01"), 25 * 3600000);
  const tokyo = calendarDays("Asia/Tokyo", Date.parse("2026-12-31T16:00Z"));
  assert.equal(tokyo.bounds("invalid"), undefined);
  assert.equal(tokyo.bounds("9999-12-31"), undefined);
  assert.equal(tokyo.bounds("0001-01-01"), undefined);
  assert.equal(tokyo.year, 2027);
  assert.equal(tokyo.yearStart(0), Date.parse("2026-12-31T15:00Z"));
});
