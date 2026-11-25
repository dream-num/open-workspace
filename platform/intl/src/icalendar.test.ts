import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkspaceError } from "@open-workspace/core/errors";
import { automationDstPolicy } from "@open-workspace/core/localization";
import { exportICalendar, importICalendar, occurrenceIdOf, parseICalendar, readItip, writeICalendar, writeItip } from "./icalendar.ts";
import { expandSeries } from "./recurrence.ts";
import { createTimeService, fixedClock } from "./time.ts";

/* Events as calendars exchange them, RFC 5545 (GLB-029 to GLB-031; GAT-14, GAT-15). */

const time = createTimeService({ clock: fixedClock("2026-02-20T00:00:00.000Z") });
const lines = (...content: string[]) => `${content.join("\r\n")}\r\n`;
const calendar = (...events: string[][]) => lines("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Example//Calendar//EN", ...events.flatMap((event) => ["BEGIN:VEVENT", ...event, "END:VEVENT"]), "END:VCALENDAR");
const written = { productId: "-//Open Workspace//G4//EN", stamp: "2026-02-20T00:00:00.000Z" };

const source = calendar(
  // A weekly meeting in New York's own time, with one occurrence taken out, one moved and one cancelled.
  ["UID:standup@example.com", "DTSTAMP:20260201T120000Z", "DTSTART;TZID=America/New_York:20260223T090000", "DTEND;TZID=America/New_York:20260223T093000",
    "RRULE:FREQ=WEEKLY;BYDAY=MO", "EXDATE;TZID=America/New_York:20260302T090000", "SUMMARY:Stand-up\\, weekly", "LOCATION:Room 4", "X-COLOR:tomato",
    "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT10M", "END:VALARM"],
  ["UID:standup@example.com", "DTSTAMP:20260201T120000Z", "RECURRENCE-ID;TZID=America/New_York:20260309T090000", "DTSTART;TZID=America/New_York:20260309T100000",
    "DTEND;TZID=America/New_York:20260309T103000", "SUMMARY:Stand-up\\, weekly"],
  ["UID:standup@example.com", "DTSTAMP:20260201T120000Z", "RECURRENCE-ID;TZID=America/New_York:20260316T090000", "DTSTART;TZID=America/New_York:20260316T090000", "STATUS:CANCELLED"],
  // Two whole days: the end is the day after the last day.
  ["UID:retreat@example.com", "DTSTAMP:20260201T120000Z", "DTSTART;VALUE=DATE:20260307", "DTEND;VALUE=DATE:20260309", "SUMMARY:Retreat"],
  // A birthday: one day, every year, with no end written.
  ["UID:birthday@example.com", "DTSTAMP:20260201T120000Z", "DTSTART;VALUE=DATE:19900308", "RRULE:FREQ=YEARLY", "SUMMARY:Ada's birthday"],
  // A call fixed in UTC, by its length.
  ["UID:launch@example.com", "DTSTAMP:20260201T120000Z", "DTSTART:20260308T063000Z", "DURATION:PT45M", "SUMMARY:Launch"],
  // A time on the wall with no zone: wherever the reader is.
  ["UID:lunch@example.com", "DTSTAMP:20260201T120000Z", "DTSTART:20260310T120000", "DTEND:20260310T130000", "SUMMARY:Lunch"],
);

test("GAT-15: importing iCalendar keeps each event's kind of time, zone, rule, exceptions and id", () => {
  const { events, differences } = importICalendar(source, time);
  assert.deepEqual(differences, []);
  const byUid = Object.fromEntries(events.map((event) => [event.series.uid, event]));
  const standup = byUid["standup@example.com"];
  assert.equal(standup.summary, "Stand-up, weekly");
  assert.deepEqual(standup.series, {
    uid: "standup@example.com", recurrence: "FREQ=WEEKLY;BYDAY=MO", exdates: ["2026-03-02T09:00:00"],
    // The source's reading of skipped and repeated hours comes with it; automation's defaults are not put in its place.
    time: { kind: "zoned", start: "2026-02-23T09:00:00", end: "2026-02-23T09:30:00", timeZone: "America/New_York", dst: { skipped: "shiftForward", repeated: "earlier" } },
    overrides: [
      { recurrenceId: "2026-03-09T09:00:00", time: { kind: "zoned", start: "2026-03-09T10:00:00", end: "2026-03-09T10:30:00", timeZone: "America/New_York", dst: { skipped: "shiftForward", repeated: "earlier" } } },
      { recurrenceId: "2026-03-16T09:00:00", cancelled: true },
    ],
  });
  // What this does not model is kept as it was written, alarms included.
  assert.deepEqual(standup.kept?.map(({ name, value }) => `${name}:${value}`), ["DTSTAMP:20260201T120000Z", "LOCATION:Room 4", "X-COLOR:tomato"]);
  assert.deepEqual(standup.keptComponents?.map(({ name, properties }) => [name, properties.length]), [["VALARM", 2]]);
  assert.deepEqual(byUid["retreat@example.com"].series.time, { kind: "allDay", start: "2026-03-07", end: "2026-03-09" });
  assert.deepEqual(byUid["birthday@example.com"].series, { uid: "birthday@example.com", time: { kind: "allDay", start: "1990-03-08", end: "1990-03-09" }, recurrence: "FREQ=YEARLY" });
  assert.deepEqual(byUid["launch@example.com"].series.time, { kind: "instant", start: "2026-03-08T06:30:00.000Z", end: "2026-03-08T07:15:00.000Z" });
  assert.deepEqual(byUid["lunch@example.com"].series.time, { kind: "floating", start: "2026-03-10T12:00:00", end: "2026-03-10T13:00:00" });

  // The series runs as its source meant: nothing on the 2nd, ten o'clock on the 9th, nothing on the 16th.
  const shown = expandSeries(time, standup.series, { from: "2026-02-22T00:00:00.000Z", to: "2026-03-25T00:00:00.000Z", viewerZone: "Asia/Tokyo" });
  assert.deepEqual(shown.map(({ recurrenceId, start }) => [recurrenceId, start]),
    [["2026-02-23T09:00:00", "2026-02-23T14:00:00.000Z"], ["2026-03-09T09:00:00", "2026-03-09T14:00:00.000Z"], ["2026-03-23T09:00:00", "2026-03-23T13:00:00.000Z"]]);
});

test("GAT-14, GAT-15: what is exported reads back as the same events, dates as dates and zones by name", () => {
  const { events } = importICalendar(source, time);
  const text = exportICalendar(events, written);
  assert.deepEqual(importICalendar(text, time), { events, differences: [] });
  // Dates go out as dates with the exclusive end, never as midnights; the zone goes out by its name; UTC with its Z.
  assert.match(text, /\r\nDTSTART;VALUE=DATE:20260307\r\nDTEND;VALUE=DATE:20260309\r\n/);
  assert.match(text, /\r\nDTSTART;VALUE=DATE:19900308\r\nDTEND;VALUE=DATE:19900309\r\nRRULE:FREQ=YEARLY\r\n/);
  assert.match(text, /\r\nDTSTART;TZID=America\/New_York:20260223T090000\r\nDTEND;TZID=America\/New_York:20260223T093000\r\nRRULE:FREQ=WEEKLY;BYDAY=MO\r\nEXDATE;TZID=America\/New_York:20260302T090000\r\n/);
  assert.match(text, /\r\nRECURRENCE-ID;TZID=America\/New_York:20260316T090000\r\nDTSTART;TZID=America\/New_York:20260316T090000\r\nSTATUS:CANCELLED\r\n/);
  assert.match(text, /\r\nDTSTART:20260308T063000Z\r\nDTEND:20260308T071500Z\r\n/);
  assert.match(text, /\r\nDTSTART:20260310T120000\r\nDTEND:20260310T130000\r\n/);
  assert.match(text, /\r\nSUMMARY:Stand-up\\, weekly\r\nLOCATION:Room 4\r\nX-COLOR:tomato\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT10M\r\nEND:VALARM\r\nEND:VEVENT\r\n/);
  assert.ok(text.startsWith("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Open Workspace//G4//EN\r\n") && text.endsWith("END:VCALENDAR\r\n"));
  // Sent from Tokyo and opened in New York, or the other way round: the text has no reader's zone in it at all.
  const own = process.env.TZ;
  try {
    for (const zone of ["Asia/Tokyo", "America/New_York"]) {
      process.env.TZ = zone;
      assert.equal(exportICalendar(importICalendar(text, time).events, written), text, zone);
    }
  } finally {
    if (own === undefined) delete process.env.TZ; else process.env.TZ = own;
  }
});

test("GAT-15: an imported time that does not exist is read as RFC 5545 reads it, not by automation's default", () => {
  const { events: [event] } = importICalendar(calendar(["UID:early@example.com", "DTSTART;TZID=America/New_York:20260308T023000", "DTEND;TZID=America/New_York:20260308T033000", "SUMMARY:Early"]), time);
  assert.ok(event.series.time.kind === "zoned");
  const [shown] = expandSeries(time, event.series, { from: "2026-03-08T00:00:00.000Z", to: "2026-03-09T00:00:00.000Z", viewerZone: "UTC" });
  // 02:30 with the offset from before the gap is 07:30 UTC, 03:30 on the wall; the local time written is kept.
  assert.deepEqual([shown.start, shown.applied, shown.recurrenceId], ["2026-03-08T07:30:00.000Z", "shiftForward", "2026-03-08T02:30:00"]);
  // The same time under automation's default would be skipped: the import does not swap one policy for the other.
  assert.equal(time.toInstant("2026-03-08T02:30", "America/New_York", automationDstPolicy).instant, undefined);
  assert.equal(time.toInstant("2026-03-08T02:30", "America/New_York", event.series.time.dst).instant, "2026-03-08T07:30:00.000Z");
});

test("GAT-15: what cannot be kept as written is listed, and nothing is replaced in silence", () => {
  const { events, differences } = importICalendar(calendar(
    // A zone by a name that is not IANA's.
    ["UID:windows@example.com", "DTSTART;TZID=Eastern Standard Time:20260309T090000", "DTEND;TZID=Eastern Standard Time:20260309T100000", "SUMMARY:Review"],
    // A rule this does not expand.
    ["UID:weekno@example.com", "DTSTART;TZID=Europe/Berlin:20260105T090000", "DTEND;TZID=Europe/Berlin:20260105T100000", "RRULE:FREQ=YEARLY;BYWEEKNO=2;BYDAY=MO"],
    // An end written in another zone than the start.
    ["UID:flight@example.com", "DTSTART;TZID=Asia/Tokyo:20260310T110000", "DTEND;TZID=America/New_York:20260310T100000"],
    // A change for one occurrence "and all after it".
    ["UID:series@example.com", "DTSTART:20260302T090000Z", "DTEND:20260302T100000Z", "RRULE:FREQ=DAILY;COUNT=5"],
    ["UID:series@example.com", "RECURRENCE-ID;RANGE=THISANDFUTURE:20260304T090000Z", "DTSTART:20260304T110000Z", "DTEND:20260304T120000Z"],
    // Nothing to tell it from another, and nothing to belong to.
    ["DTSTART:20260302T090000Z", "SUMMARY:No id"],
    ["UID:orphan@example.com", "RECURRENCE-ID:20260304T090000Z", "DTSTART:20260304T110000Z"],
  ), time);
  assert.deepEqual(differences.map(({ uid, code }) => [uid, code]), [
    ["", "event_skipped"], ["windows@example.com", "time_zone_unknown"], ["weekno@example.com", "recurrence_not_expanded"], ["flight@example.com", "end_zone_converted"],
    ["series@example.com", "range_not_applied"], ["orphan@example.com", "event_skipped"],
  ]);
  const byUid = Object.fromEntries(events.map((event) => [event.series.uid, event]));
  // The unknown zone: the times stay as written, floating, with the zone's name beside them. They are not moved into anyone's zone.
  assert.deepEqual([byUid["windows@example.com"].series.time, byUid["windows@example.com"].sourceTimeZone],
    [{ kind: "floating", start: "2026-03-09T09:00:00", end: "2026-03-09T10:00:00" }, "Eastern Standard Time"]);
  assert.match(differences[1].message, /not an IANA time zone.*not moved into yours/);
  // The rule is kept word for word, and it goes out again as it came in.
  assert.equal(byUid["weekno@example.com"].series.recurrence, "FREQ=YEARLY;BYWEEKNO=2;BYDAY=MO");
  assert.throws(() => expandSeries(time, byUid["weekno@example.com"].series, { from: "2026-01-01T00:00:00.000Z", to: "2027-01-01T00:00:00.000Z", viewerZone: "UTC" }),
    (error: unknown) => error instanceof WorkspaceError && error.code === "unsupported");
  // 10:00 in New York on 10 March is 23:00 in Tokyo: the same moment, on the wall clock of the start.
  assert.deepEqual(byUid["flight@example.com"].series.time, { kind: "zoned", start: "2026-03-10T11:00:00", end: "2026-03-10T23:00:00", timeZone: "Asia/Tokyo", dst: { skipped: "shiftForward", repeated: "earlier" } });
  const text = exportICalendar(events, written);
  assert.match(text, /DTSTART;TZID=Eastern Standard Time:20260309T090000\r\nDTEND;TZID=Eastern Standard Time:20260309T100000/);
  assert.match(text, /RRULE:FREQ=YEARLY;BYWEEKNO=2;BYDAY=MO/);
});

test("lines are unfolded when read and folded at 75 octets when written, without cutting a character", () => {
  const long = "会議".repeat(40);
  const [parsed] = parseICalendar(lines("BEGIN:VEVENT", "SUMMARY;LANGUAGE=ja;X-NOTE=\"a:b;c\":Quarterly", "  review of the", "\t whole plan", `DESCRIPTION:${long}`, "END:VEVENT"));
  assert.deepEqual(parsed.properties[0], { name: "SUMMARY", params: { LANGUAGE: "ja", "X-NOTE": "a:b;c" }, value: "Quarterly review of the whole plan" });
  const text = writeICalendar(parsed);
  const encoder = new TextEncoder();
  for (const line of text.split("\r\n")) assert.ok(encoder.encode(line).length <= 75, line);
  assert.ok(text.includes("SUMMARY;LANGUAGE=ja;X-NOTE=\"a:b;c\":Quarterly review of the whole plan\r\n"));
  assert.deepEqual(parseICalendar(text), [parsed]);
  for (const wrong of ["BEGIN:VEVENT\r\nno colon here\r\nEND:VEVENT", "BEGIN:VEVENT\r\nSUMMARY:x", "END:VEVENT"]) {
    assert.throws(() => parseICalendar(wrong), (error: unknown) => error instanceof WorkspaceError && error.code === "invalid_input", wrong);
  }
});

test("G7: an invitation to one occurrence names it by RECURRENCE-ID in the event's own zone, and its reply names the same occurrence", () => {
  const series = {
    uid: "review@open-workspace", recurrence: "FREQ=WEEKLY;BYDAY=TH",
    time: { kind: "zoned" as const, start: "2026-12-03T09:00:00", end: "2026-12-03T10:00:00", timeZone: "Europe/London", dst: { skipped: "shiftForward" as const, repeated: "earlier" as const } },
  };
  const request = writeItip({
    method: "REQUEST", ...written, series, recurrenceId: "2026-12-10T09:00:00", sequence: 3, summary: "Review, weekly",
    time: { ...series.time, start: "2026-12-10T14:00:00", end: "2026-12-10T15:00:00" },
    organizer: { address: "ada@example.test", name: "Ada Lovelace" }, attendees: [{ address: "dan@example.test", name: "Dan" }],
  });
  const text = request.replace(/\r\n /g, "");
  assert.match(text, /^BEGIN:VCALENDAR\r\nVERSION:2\.0\r\nPRODID:[^\r]+\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\n/);
  assert.match(text, /\r\nRECURRENCE-ID;TZID=Europe\/London:20261210T090000\r\nDTSTART;TZID=Europe\/London:20261210T140000\r\nDTEND;TZID=Europe\/London:20261210T150000\r\n/);
  assert.match(text, /\r\nSEQUENCE:3\r\n/);
  assert.match(text, /\r\nSUMMARY:Review\\, weekly\r\n/);
  assert.match(text, /\r\nORGANIZER;CN=Ada Lovelace:mailto:ada@example\.test\r\n/);
  assert.match(text, /\r\nATTENDEE;CN=Dan;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:dan@example\.test\r\n/);
  assert.equal(/RRULE/.test(text), false, "one occurrence carries no rule: the rest of the series is not offered");
  assert.equal(text.match(/BEGIN:VEVENT/g)?.length, 1);

  // A cancellation of the occurrence is the same occurrence, cancelled.
  const cancel = writeItip({ method: "CANCEL", ...written, series, recurrenceId: "2026-12-10T09:00:00", sequence: 4, organizer: { address: "ada@example.test" }, attendees: [{ address: "dan@example.test" }] });
  assert.match(cancel, /METHOD:CANCEL\r\n/);
  assert.match(cancel, /RECURRENCE-ID;TZID=Europe\/London:20261210T090000\r\n/);
  assert.match(cancel, /STATUS:CANCELLED\r\n/);

  // The whole event, with its rule; its changed occurrences go with it.
  const whole = writeItip({ method: "REQUEST", ...written, series: { ...series, overrides: [{ recurrenceId: "2026-12-17T09:00:00", time: { ...series.time, start: "2026-12-17T11:00:00", end: "2026-12-17T12:00:00" } }] },
    sequence: 1, organizer: { address: "ada@example.test" }, attendees: [{ address: "dan@example.test" }] });
  assert.match(whole, /RRULE:FREQ=WEEKLY;BYDAY=TH\r\n/);
  assert.equal(whole.match(/BEGIN:VEVENT/g)?.length, 2);

  // Dan's mail program answers for that occurrence: his answer, in whatever zone it wrote it, names the same one.
  const reply = lines("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Mail//EN", "METHOD:REPLY", "BEGIN:VEVENT", "UID:review@open-workspace", "DTSTAMP:20261201T000000Z",
    "RECURRENCE-ID;TZID=Asia/Tokyo:20261210T180000", "SEQUENCE:3", "ATTENDEE;PARTSTAT=accepted;CN=Dan:MAILTO:Dan@Example.test", "END:VEVENT", "END:VCALENDAR");
  const read = readItip(reply);
  assert.equal(read.method, "REPLY");
  assert.deepEqual(read.events, [{ uid: "review@open-workspace", sequence: 3, recurrenceId: { local: "2026-12-10T18:00:00", timeZone: "Asia/Tokyo" }, attendees: [{ address: "dan@example.test", name: "Dan", partstat: "ACCEPTED" }] }]);
  assert.equal(occurrenceIdOf(series, read.events[0].recurrenceId!, time), "2026-12-10T09:00:00");
  assert.equal(occurrenceIdOf(series, { instant: "2026-12-10T09:00:00.000Z" }, time), "2026-12-10T09:00:00");
  assert.equal(occurrenceIdOf({ ...series, time: { kind: "allDay", start: "2026-12-03", end: "2026-12-04" } }, { date: "2026-12-10" }, time), "2026-12-10");
  assert.throws(() => occurrenceIdOf(series, { date: "2026-12-10" }, time), WorkspaceError);
});
