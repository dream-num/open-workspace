import assert from "node:assert/strict";
import { test } from "node:test";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import { isGrantAct, isGrantResourceKind } from "@open-workspace/core/grant";
import { eventOperations } from "./definitions.ts";
import { calendarOperations } from "./index.ts";

test("every Calendar capability declares its grantable act and resource", () => {
  const definitions: CapabilityDefinition[] = [...Object.values(calendarOperations), ...Object.values(eventOperations)];
  for (const { id, acts } of definitions) {
    assert.ok(acts, id);
    assert.ok(isGrantAct(acts.act), id);
    assert.ok(isGrantResourceKind(acts.resource), id);
  }
  assert.deepEqual(eventOperations.freeBusy.acts, { act: "read_freebusy", resource: "calendar.calendar" });
  assert.equal(eventOperations.createEvent.acts.undo, eventOperations.deleteEvent.id);
});
