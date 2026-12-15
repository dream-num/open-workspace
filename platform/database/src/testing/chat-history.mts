import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatRepository } from "@open-workspace/chat-server/repository";
import { postgresChat } from "../postgres/chat.ts";
import { openPostgres } from "../postgres/database.ts";
import { workspaceMigrations } from "../schema/index.ts";
import { sqliteChat } from "../sqlite/chat.ts";
import { startTestPostgres } from "./postgres.ts";
import { openTestDatabase } from "./sqlite.ts";

// Opt-in RT1 diagnostic. One quiet room holds the full CHAT-122 history. The rest spans
// 2,035 more rooms, so scanning every mention for each membership is expensive.
function history(series: (size: number) => string) {
  return `
    INSERT INTO chat_conversations (workspace_id, id, kind, name, allows_guests, discoverable, settings,
      created_by, created_at, changed_at, last_position, last_activity_at, version)
      SELECT 'default', 'c'||i, 'space', 'space', 0, 0, '{}', 'sender', 1, 1, 150000, 1, 1 FROM (${series(2036)}) x;
    INSERT INTO chat_members (workspace_id, conversation_id, user_id, role, state, first_position,
      history, added_at, notify, muted, starred, changed_at)
      SELECT 'default', id, 'reader', 'member', 'active', 0, '{"mode":"all"}', 1, 'default', 0, 0, 1
      FROM chat_conversations WHERE workspace_id = 'default';
    INSERT INTO chat_messages (workspace_id, id, conversation_id, event_id, position, thread_id, sender,
      sent_at, mentions, everyone, files)
      SELECT 'default', 'm'||i, CASE WHEN i <= 100000 THEN 'c1' ELSE 'c'||(2 + i % 2035) END,
        'ev'||i, i, '', 'sender', i, '[]', 0, '[]' FROM (${series(150000)}) x;
    INSERT INTO chat_mentions (workspace_id, message_id, user_id, conversation_id, position)
      SELECT workspace_id, id, 'reader', conversation_id, position FROM chat_messages WHERE position % 11 = 0;
    INSERT INTO chat_reads (workspace_id, conversation_id, user_id, thread_id, position, at)
      SELECT workspace_id, conversation_id, 'reader', '', MAX(position), 149000
      FROM chat_messages WHERE position <= 149000 GROUP BY workspace_id, conversation_id;
    ANALYZE chat_members;
    ANALYZE chat_messages;
    ANALYZE chat_mentions;
    ANALYZE chat_reads;
  `;
}

async function measure(engine: string, repository: ChatRepository) {
  const pages: number[] = [];
  const features: number[] = [];
  for (let before = 100001; before > 1; before -= 1000) {
    const start = performance.now();
    const messages = await repository.timeline("default", "c1", { thread: "", from: 1, before, limit: 50, order: "desc" });
    pages.push(performance.now() - start);
    assert.deepEqual(messages.map(message => message.position), Array.from({ length: 50 }, (_, index) => before - 1 - index));
    if (repository.pageFeatures) {
      const ids = messages.map(message => message.id);
      const check = performance.now();
      const flags = await repository.pageFeatures("default", "c1", "reader", ids);
      features.push(performance.now() - check);
      assert.equal(flags.replies, false);
    }
  }
  console.log({ engine, history: 100000, pageP95Ms: pages.toSorted((a, b) => a - b)[94],
    featuresP95Ms: features.toSorted((a, b) => a - b)[94] });
  for (const ids of [["c1"], Array.from({ length: 50 }, (_, i) => "c" + (i + 1)), undefined]) {
    const milliseconds = [];
    for (let sample = 0; sample < 4; sample++) {
      const start = performance.now();
      const rows = await repository.unread("default", "reader", 200000, ids);
      milliseconds.push(Math.round((performance.now() - start) * 10) / 10);
      assert.equal(rows.length, ids?.length ?? 2036);
      if (!ids || ids.length === 1) {
        assert.equal(rows.reduce((sum, row) => sum + row.unread, 0), ids ? 0 : 1000);
        assert.equal(rows.reduce((sum, row) => sum + row.mentions, 0), ids ? 0 : 91);
      }
    }
    console.log({ engine, rooms: ids?.length ?? 2036, milliseconds });
  }
}

test("RT1 deep unread history on PostgreSQL", async t => {
  const server = await startTestPostgres();
  t.after(() => server.stop());
  const database = await openPostgres(await server.database(), workspaceMigrations);
  try {
    await database.pool.query(history(size => `SELECT generate_series(1, ${size}) AS i`));
    await measure("postgres", postgresChat(database));
  } finally {
    await database.close();
  }
});

test("RT1 deep unread history on SQLite", async () => {
  const database = openTestDatabase("chat-history");
  database.exec(history(size => `WITH RECURSIVE s(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM s WHERE i < ${size}) SELECT i FROM s`));
  await measure("sqlite", sqliteChat(database));
});
