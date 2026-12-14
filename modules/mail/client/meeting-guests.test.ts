import assert from "node:assert/strict";
import { test } from "node:test";
import { createTimeService, instant } from "@open-workspace/intl/time";
import { meetingGuests, type EventDetails } from "./meeting-guests.ts";

const time = createTimeService();

test("Mail keeps the organizer separate and supplies initials for guests without directory names", () => {
  const event = { attendees: [{ id: "host" }, { id: "former" }, { id: "guest", name: " ", picture: "portrait" }] };
  assert.deepEqual(meetingGuests(time, event, "host"), [
    { id: "former", name: "former" }, { id: "guest", name: "guest", picture: "portrait" },
  ]);
  assert.deepEqual(meetingGuests(time, undefined, "host"), []);
});

test("Mail applies the original slot's guest changes only to the moved meeting", () => {
  const recurrenceId = "2027-01-12T09:00:00";
  const start = instant(Date.UTC(2027, 0, 12, 11));
  const event: EventDetails = {
    attendees: [{ id: "regular", name: "Ada" }],
    overrides: [{ recurrenceId, time: {
      kind: "zoned", timeZone: "Asia/Tokyo", start: time.toLocal(start, "Asia/Tokyo"),
      end: time.toLocal(instant(Date.UTC(2027, 0, 12, 12)), "Asia/Tokyo"), dst: { skipped: "shiftForward", repeated: "earlier" },
    } }],
    occurrences: [{ recurrenceId, attendees: [{ id: "extra" }], excluded: ["regular"] }],
  };
  assert.deepEqual(meetingGuests(time, event, "host", { start, local: time.toLocal(start, "UTC") }), [{ id: "extra", name: "extra" }]);
  const next = instant(Date.UTC(2027, 0, 19, 9));
  assert.deepEqual(meetingGuests(time, event, "host", { start: next, local: time.toLocal(next, "UTC") }), event.attendees);
});
