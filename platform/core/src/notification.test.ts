import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv } from "ajv";
import { notificationTextSchema } from "./notification.ts";

test("notification message parameters accept text, numbers, people and instants with optional display settings", () => {
  const valid = new Ajv().compile(notificationTextSchema);
  const instant = "2026-11-23T09:15:00Z";
  for (const params of [undefined, {}, { title: "Meeting", count: 1.5, attendee: { person: "ada" } },
    { start: { instant }, end: { instant, timeZone: "Asia/Shanghai", style: "dateTime" } }]) {
    assert.equal(valid({ id: "calendar.event", params }), true, JSON.stringify(valid.errors));
  }
  for (const value of [null, ["ada"], true, {}, { other: "ada" }, { person: ["ada"] }, { person: "ada", extra: 1 },
    { person: "ada", instant }, { instant: "tomorrow" }, { instant, style: "month" }, { instant, timeZone: 8 }]) {
    assert.equal(valid({ id: "calendar.event", params: { named: value } }), false, JSON.stringify(value));
  }
});
