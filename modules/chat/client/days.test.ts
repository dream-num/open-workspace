import assert from "node:assert/strict";
import { test } from "node:test";
import { dayBreaks, dayIn } from "./days.ts";

/* G7 (GLB-049, GAT-27): one order for everyone, by position; each reader's own days. */

const messages = [
  { id: "a", position: 1, sentAt: Date.parse("2026-12-02T15:00:00Z") },
  { id: "b", position: 2, sentAt: Date.parse("2026-12-02T17:00:00Z") },
  // Taken in after b, though its server's clock reads a little earlier: it stays after b.
  { id: "c", position: 3, sentAt: Date.parse("2026-12-02T16:59:00Z") },
  { id: "d", position: 4, sentAt: Date.parse("2026-12-03T01:00:00Z") },
];

test("readers in different zones read the same order under their own days", () => {
  const shanghai = dayBreaks(messages, dayIn("Asia/Shanghai"));
  const newYork = dayBreaks(messages, dayIn("America/New_York"));
  assert.deepEqual([...shanghai], [["a", "2026-12-02"], ["b", "2026-12-03"]], "from b on it is past midnight in Shanghai, c included");
  assert.deepEqual([...newYork], [["a", "2026-12-02"]], "all on one evening in New York");
  assert.deepEqual([...dayBreaks(messages, dayIn("UTC"))], [["a", "2026-12-02"], ["d", "2026-12-03"]]);
});

test("a message whose server clock reads earlier opens no day of its own out of order", () => {
  const skewed = [{ id: "x", sentAt: Date.parse("2026-12-03T00:01:00Z") }, { id: "y", sentAt: Date.parse("2026-12-02T23:59:00Z") }, { id: "z", sentAt: Date.parse("2026-12-03T00:02:00Z") }];
  assert.deepEqual([...dayBreaks(skewed, dayIn("UTC"))].map(([id]) => id), ["x", "y", "z"], "each change of day is shown where it happens in the order");
});
