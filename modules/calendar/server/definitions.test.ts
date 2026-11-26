import assert from "node:assert/strict";
import { test } from "node:test";
import { actConditionProblems, selectCapabilityActs, type CapabilityDefinition } from "@open-workspace/core/capability";
import { isGrantAct, isGrantResourceKind } from "@open-workspace/core/grant";
import { eventOperations } from "./definitions.ts";
import { calendarOperations } from "./index.ts";

test("every Calendar capability declares its grantable acts and resources", () => {
  const definitions: CapabilityDefinition[] = [...Object.values(calendarOperations), ...Object.values(eventOperations)];
  for (const { id, input, acts } of definitions) {
    assert.ok(acts?.length, id);
    assert.deepEqual(actConditionProblems(acts, input), [], id);
    for (const { act, resource, undo } of acts) {
      assert.ok(isGrantAct(act), id);
      assert.ok(isGrantResourceKind(resource), id);
      if (undo) assert.equal(definitions.find(entry => entry.id === undo)?.kind, "command", id);
    }
  }
  assert.deepEqual(eventOperations.freeBusy.acts, [{ act: "read_freebusy", resource: "calendar.calendar" }]);
  assert.equal(eventOperations.createEvent.acts[0].undo, eventOperations.deleteEvent.id);
});

test("Calendar selects guest and invitation acts from the event inputs", () => {
  const definitions: CapabilityDefinition[] = Object.values(eventOperations);
  const selected = (id: string, input: Record<string, unknown>) =>
    selectCapabilityActs(definitions.find(entry => entry.id === id)?.acts, input).map(({ act, resource }) => [act, resource]);
  const guests = ["change_guests", "calendar.event"];
  const invitation = ["send_invitation", "calendar.invitation"];
  for (const [id, act] of [["calendar.event.create", "create"], ["calendar.event.update", "edit"]]) {
    const event = [act, "calendar.event"];
    assert.deepEqual(selected(id, { title: "Planning" }), [event]);
    assert.deepEqual(selected(id, { attendees: [] }), [event, guests, invitation]);
    assert.deepEqual(selected(id, { attendees: ["ada"] }), [event, guests, invitation]);
  }
  for (const input of [{ time: { kind: "allDay", start: "2026-11-26", end: "2026-11-27" } }, { recurrence: "FREQ=WEEKLY" }, { recurrence: null }]) {
    assert.deepEqual(selected("calendar.event.update", input), [["edit", "calendar.event"], invitation]);
  }
  assert.deepEqual(selected("calendar.event.delete", {}), [["delete", "calendar.event"], ["cancel_invitation", "calendar.invitation"]]);
  assert.deepEqual(selected("calendar.event.export", {}), [["export", "calendar.event"]]);
});
