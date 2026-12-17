import assert from "node:assert/strict";
import { test } from "node:test";
import type { Occurrence } from "./api.ts";
import {
  calendarEventHref,
  dateOfCalendarEvent,
  findMatchingOccurrence,
  parseCalendarEventRoute,
  parseTaskAnchorRoute,
  taskAnchorHref,
} from "./knowledge-navigation.ts";

test("calendarEventHref and parseCalendarEventRoute round-trip calendarEvent anchors", () => {
  const href = calendarEventHref(
    {
      kind: "calendarEvent",
      calendarId: "primary:ada",
      eventId: "evt-100",
      occurrence: "2031-05-16T09:00:00.000Z",
    },
    { timeZone: "UTC", passageId: "source.cal1" },
  );
  assert.match(href, /^#\/calendar\/day\/2031-05-16\?/);
  const parsed = parseCalendarEventRoute(href.slice(1));
  assert.deepEqual(parsed, {
    calendarId: "primary:ada",
    eventId: "evt-100",
    occurrence: "2031-05-16T09:00:00.000Z",
    passageId: "source.cal1",
    anchor: true,
  });

  // Without occurrence: navigates to /calendar with anchor params and resolves date later via live event fetch.
  const moved = calendarEventHref({ kind: "calendarEvent", calendarId: "primary:ada", eventId: "evt-100" }, { date: "2030-04-01" });
  assert.ok(moved.startsWith("#/calendar/day/2030-04-01?"));
  assert.equal(parseCalendarEventRoute(moved.slice(1))?.eventId, "evt-100");
  const noOccHref = calendarEventHref({ kind: "calendarEvent", calendarId: "primary:ada", eventId: "evt-100" });
  assert.match(noOccHref, /^#\/calendar\?/);
  assert.deepEqual(parseCalendarEventRoute(noOccHref.slice(1)), {
    calendarId: "primary:ada",
    eventId: "evt-100",
    anchor: true,
  });

  // Tasks route is ignored by parseCalendarEventRoute.
  assert.equal(parseCalendarEventRoute("/calendar/tasks/item/t1?list=primary:ada&anchor=1"), undefined);
});

test("findMatchingOccurrence matches visible occurrence by start or recurrenceId and ignores hidden occurrences", () => {
  const occ = (overrides: Partial<Occurrence>): Occurrence => ({
    id: "evt-1/2031-05-15T09:00:00.000Z",
    event: "evt-1",
    calendar: "primary:ada",
    recurrenceId: "2031-05-15T09:00:00.000Z",
    time: { kind: "instant", start: "2031-05-16T09:00:00.000Z", end: "2031-05-16T09:30:00.000Z" },
    start: "2031-05-16T09:00:00.000Z",
    end: "2031-05-16T09:30:00.000Z",
    title: "Q4 Forecast",
    busy: true,
    visibility: "default",
    recurring: true,
    color: "#039be5",
    canEdit: true,
    ...overrides,
  });
  const hidden = occ({ id: "evt-2/1", event: "evt-2", hidden: true });
  const moved = occ({});

  assert.equal(findMatchingOccurrence([hidden], { eventId: "evt-2" }), undefined);
  assert.equal(findMatchingOccurrence([moved], { calendarId: "primary:ada", eventId: "evt-1", occurrence: "2031-05-16T09:00:00.000Z" })?.id, moved.id);
  assert.equal(findMatchingOccurrence([moved], { calendarId: "primary:ada", eventId: "evt-1", occurrence: "2031-05-15T09:00:00.000Z" })?.id, moved.id);
  assert.equal(findMatchingOccurrence([moved], { calendarId: "primary:other", eventId: "evt-1" }), undefined);
  assert.equal(dateOfCalendarEvent({ time: { kind: "instant", start: "2031-05-16T09:00:00.000Z", end: "2031-05-16T10:00:00.000Z" } }, "UTC"), "2031-05-16");
});

test("taskAnchorHref and parseTaskAnchorRoute round-trip task anchors and reject malformed encoding", () => {
  const href = taskAnchorHref({ kind: "task", listId: "list-finance", taskId: "task-77" }, { passageId: "source.t77" });
  assert.equal(href, "#/calendar/tasks/item/task-77?list=list-finance&anchor=1&passage=source.t77");
  assert.deepEqual(parseTaskAnchorRoute(href.slice(1)), {
    listId: "list-finance",
    taskId: "task-77",
    passageId: "source.t77",
    anchor: true,
  });
  assert.equal(parseTaskAnchorRoute("/calendar/tasks/item/%ZZ?list=list-finance&anchor=1"), undefined);
});
