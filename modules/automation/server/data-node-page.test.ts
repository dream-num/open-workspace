import assert from "node:assert/strict";
import { test } from "node:test";
import { selectRows } from "./data-node-page.ts";

test("the row window and full-result reductions use only projected values and a consistent snapshot", () => {
  const rows = Array.from({ length: 41 }, (_, index) => ({ amount: index ? String(index) : null }));
  const summary = { columnNames: ["amount"], rowCount: rows.length, sampleRows: rows.slice(0, 20) };
  const { next, snapshot } = selectRows(rows, summary, {});
  assert.equal(next, 20);
  assert.ok(snapshot);
  assert.deepEqual(selectRows(rows, summary, { offset: next, snapshot, limit: 1 }).sampleRows, [rows[20]]);
  assert.throws(() => selectRows(rows.toReversed(), summary, { offset: next, snapshot }), { code: "conflict" });
  const reduced = (operation: "count" | "sum" | "average" | "min" | "max", column?: string) =>
    selectRows(rows, summary, { aggregate: { operation, column } });
  assert.equal(reduced("count").aggregate?.value, 41);
  assert.equal(reduced("count", "amount").aggregate?.value, 40);
  assert.equal(reduced("average", "amount").aggregate?.value, 20.5);
  assert.equal(reduced("min", "amount").aggregate?.value, 1);
  assert.equal(reduced("max", "amount").aggregate?.value, 40);
  assert.equal(reduced("sum", "amount").aggregate?.value, 820);
  assert.deepEqual(reduced("sum", "amount").sampleRows, []);
  assert.throws(() => reduced("sum", "private"), { code: "invalid_input" });
  rows[22].amount = "unknown";
  assert.throws(() => reduced("average", "amount"), { code: "invalid_input" });
  rows[22].amount = "9007199254740993";
  assert.throws(() => reduced("sum", "amount"), { code: "invalid_input" });
});
