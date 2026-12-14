import assert from "node:assert/strict";
import { test } from "node:test";
import type { KnowledgePassage } from "../../platform/core/src/knowledge.ts";
import { checkResults, workdayRoom } from "./enterprise-workday.mts";

test("scheduled rooms stay inside the online cohort and exclude the observer", () => {
  for (const online of [10, 37, 499, 501, 10000]) {
    for (const profile of ["office", "challenge"] as const) {
      for (let i = 0; i < 12000; i++) {
        const room = workdayRoom(i, 200, online, profile);
        assert(room.first >= 0 && room.first + room.size <= online);
        if (i === 0) assert.deepEqual(room, { id: "company", first: 0, size: online });
      }
    }
  }
});

test("the office schedule and the 200/s challenge have distinct fan-out budgets", () => {
  for (const profile of ["office", "challenge"] as const) {
    const rooms = Array.from({ length: 12000 }, (_, i) => workdayRoom(i, 200, 10000, profile));
    const count = (kind: string) => rooms.filter(room => room.id.startsWith(kind)).length;
    assert.deepEqual(["pair", "team", "dept", "company"].map(count),
      profile === "office" ? [10800, 960, 239, 1] : [7200, 3600, 1080, 120]);
  }
});

test("global search rejects a missing original, a private hit, a partial response or a leaked cursor", () => {
  const common = { text: "project1", revision: "1", language: "en", updatedAt: 1 };
  const todo: KnowledgePassage = { ...common, id: "task", resource: { type: "todos.item", id: "u33-1", workspace: "default" },
    anchor: { kind: "task", listId: "primary:u33", taskId: "u33-1" } };
  const event: KnowledgePassage = { ...common, id: "event", resource: { type: "calendar.event", id: "u33-1", workspace: "default" },
    anchor: { kind: "calendarEvent", eventId: "u33-1", calendarId: "primary:u33" } };
  const passages = [event, todo];
  checkResults({ passages }, "u33", common.text, true);
  checkResults({ passages: [] }, "u34", common.text, false);
  assert.throws(() => checkResults({ passages: [todo] }, "u33", common.text, true));
  assert.throws(() => checkResults({ passages }, "u34", common.text, true));
  assert.throws(() => checkResults({ passages }, "u34", common.text, false));
  assert.throws(() => checkResults({ passages, unavailableModules: ["calendar"] }, "u33", common.text, true));
  assert.throws(() => checkResults({ passages: [], nextCursor: "more" }, "u34", common.text, false));
});
