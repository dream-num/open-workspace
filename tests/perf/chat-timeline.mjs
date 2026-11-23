/*
 * CAT-27, CHAT-122: exercise the SQL for a 100,000-message timeline with the
 * page size of the Chat client. Run on demand with
 * node --experimental-strip-types tests/perf/chat-timeline.mjs
 *
 * This measures the index and row decoding on SQLite. The release test still
 * needs a running workspace, Matrix, concurrent clients and propagation times.
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { performance } from "node:perf_hooks";
import { chatMigrations, chatStatements } from "../../platform/database/src/schema/chat.ts";

const database = new DatabaseSync(":memory:");
const messages = 100_000;
const pageSize = 50;
const statements = new Map();

function run(steps) {
  let next = steps.next();
  while (!next.done) {
    const { sql, params } = next.value;
    if (!statements.has(sql)) statements.set(sql, database.prepare(sql));
    next = steps.next(statements.get(sql).all(...params));
  }
  return next.value;
}

try {
  database.exec("CREATE TABLE workspaces (id TEXT PRIMARY KEY); INSERT INTO workspaces VALUES ('perf')");
  for (const migration of chatMigrations) database.exec(migration.sqlite);
  database.exec("BEGIN");
  for (let number = 1; number <= messages; number++) {
    // An organization's position sequence is shared between conversations.
    // Interleave another space so a cursor that treats positions as offsets fails.
    for (const [conversation, position] of [["first", 2 * number - 1], ["second", 2 * number]]) {
      run(chatStatements.putMessage({
        workspace: "perf", conversation, id: String(position), eventId: "$" + position, position,
        thread: "", sender: conversation + (number % 500), sentAt: position, mentions: [], files: [],
        everyone: false,
      }));
    }
  }
  database.exec("COMMIT");

  const timings = [];
  let before;
  let expected = 2 * messages - 1;
  do {
    const started = performance.now();
    const page = run(chatStatements.timeline("perf", "first", {
      thread: "", from: 0, before, limit: pageSize, order: "desc",
    }));
    timings.push(performance.now() - started);
    assert.equal(page.length, pageSize);
    for (const item of page) {
      assert.equal(item.conversation, "first");
      assert.equal(item.position, expected);
      assert.equal(item.id, String(expected));
      expected -= 2;
    }
    before = page.at(-1).position;
  } while (expected > 0);

  assert.deepEqual(run(chatStatements.timeline("perf", "first", {
    thread: "", from: 0, before, limit: pageSize, order: "desc",
  })), []);
  const sorted = timings.toSorted((a, b) => a - b);
  console.log(JSON.stringify({
    measurement: "SQLite in-memory chat timeline query and row decoding",
    node: process.version, messages, pageSize, pages: sorted.length,
    p95Milliseconds: sorted[Math.ceil(sorted.length * 0.95) - 1],
    maxMilliseconds: sorted.at(-1),
  }));
} finally {
  database.close();
}
