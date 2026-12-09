import assert from "node:assert/strict";
import { test } from "node:test";
import { OPEN_WORKSPACE_FRAGMENT_CONFORMS_TO, toWebAnnotationTarget } from "@open-workspace/core/anchors";
import { isPassageAnchor } from "@open-workspace/core/knowledge";
import { buildCalendarEventAnchor } from "./knowledge.ts";

test("buildCalendarEventAnchor emits a valid calendarEvent anchor mapped to a W3C SpecificResource (E.8, E.10)", () => {
  const anchor = buildCalendarEventAnchor(
    { id: "evt-42", calendar: "primary:ada" },
    { start: "2031-05-16T09:00:00.000Z" },
  );
  assert.deepEqual(anchor, {
    kind: "calendarEvent",
    calendarId: "primary:ada",
    eventId: "evt-42",
    occurrence: "2031-05-16T09:00:00.000Z",
  });
  assert.equal(isPassageAnchor(anchor), true);

  const webTarget = toWebAnnotationTarget("urn:open-workspace:calendar.event:evt-42", anchor!, "4");
  assert.equal(typeof webTarget, "object");
  if (typeof webTarget !== "string") {
    assert.equal(webTarget.type, "SpecificResource");
    assert.equal(webTarget.revision, "4");
    assert.deepEqual(webTarget.selector, {
      type: "FragmentSelector",
      value: "calendarEvent=primary%3Aada/evt-42/2031-05-16T09%3A00%3A00.000Z",
      conformsTo: OPEN_WORKSPACE_FRAGMENT_CONFORMS_TO,
    });
  }

  // Without occurrence: still valid
  const seriesOnly = buildCalendarEventAnchor({ id: "evt-42", calendar: "primary:ada" });
  assert.deepEqual(seriesOnly, { kind: "calendarEvent", calendarId: "primary:ada", eventId: "evt-42" });
  assert.equal(isPassageAnchor(seriesOnly), true);
});
