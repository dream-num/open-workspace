import assert from "node:assert/strict";
import { test } from "node:test";
import { accountsServer, type Headers } from "../apps/api/src/testing.ts";
import { openPostgres, type Queryable } from "../platform/database/src/postgres/database.ts";
import { startTestPostgres } from "../platform/database/src/testing/postgres.ts";

// Bulk-load copies of one real Chat message into the disposable database. Writes are outside the timed interval.
async function seed(db: Queryable, conversations: string[], template: string) {
  await db.query(`CREATE TEMP TABLE load_messages AS
    SELECT n, c.id AS conversation, c.room_id, 'benchmsg' || n AS id, 'benchevent' || n AS event,
      'weekly project update ' || md5(n::text) AS words
    FROM generate_series(1, 200000) n
    JOIN unnest($1::text[]) WITH ORDINALITY r(id, slot) ON r.slot = (n - 1) % 100 + 1
    JOIN chat_conversations c ON c.workspace_id = 'default' AND c.id = r.id`, [conversations]);
  await db.query(`INSERT INTO chat_provider_events (workspace_id, seq, room_id, event_id, event_type, sender, at, payload, search_text)
    SELECT 'default', b.n + 1000000, b.room_id, b.event, 'message', s.sender, s.at + b.n,
      jsonb_set(jsonb_set(s.payload::jsonb, '{message,id}', to_jsonb(b.id)), '{message,text}', to_jsonb(b.words))::text, b.words
    FROM load_messages b CROSS JOIN chat_provider_events s
    WHERE s.workspace_id = 'default' AND s.event_id = (SELECT event_id FROM chat_messages WHERE workspace_id = 'default' AND id = $1)`, [template]);
  await db.query(`INSERT INTO chat_messages (workspace_id, id, conversation_id, event_id, position, thread_id, sender,
      sent_at, mentions, everyone, files, history_enabled)
    SELECT 'default', b.id, b.conversation, b.event, b.n + 1000000, s.thread_id, s.sender,
      s.sent_at + b.n, s.mentions, s.everyone, s.files, s.history_enabled
    FROM load_messages b CROSS JOIN chat_messages s WHERE s.workspace_id = 'default' AND s.id = $1`, [template]);
  await db.query(`UPDATE chat_conversations c SET last_position = m.position FROM
    (SELECT conversation, max(n) + 1000000 AS position FROM load_messages GROUP BY conversation) m
    WHERE c.workspace_id = 'default' AND c.id = m.conversation`);
  await db.query("ANALYZE chat_provider_events; ANALYZE chat_messages; ANALYZE chat_members; ANALYZE chat_conversations");
}

test("authenticated built-in Chat search across 200,000 messages in 100 spaces", async t => {
  const pg = await startTestPostgres();
  const url = await pg.database().catch(async error => { await pg.stop(); throw error; });
  const api = await accountsServer(t, { WORKSPACE_MODULES: "organization,authorization,admin,files,drive,chat",
    WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: url, WORKSPACE_TESTING: "1" }).finally(() => t.after(() => pg.stop()));
  const owner = await api.person("owner", "owner"), reader = await api.person("reader", "member", "default", 7_200_000);
  const address = await api.server.app.listen({ host: "127.0.0.1", port: 0 });
  async function call<T>(name: string, input: object, who: Headers): Promise<T> {
    const result = await fetch(address + "/workspace-api/capabilities/" + name, {
      method: "POST", headers: { ...who, "content-type": "application/json" }, body: JSON.stringify(input), signal: AbortSignal.timeout(120_000),
    });
    assert.equal(result.status, 200, name);
    return await result.json() as T;
  }
  const conversations: string[] = [];
  for (let i = 0; i < 100; i++) {
    const space = await call<{ id: string }>("chat.conversation.create", { kind: "space", name: "Search " + i, people: ["reader"] }, owner);
    conversations.push(space.id);
  }
  const template = await call<{ id: string }>("chat.message.send", { conversation: conversations[0], text: "weekly project update" }, owner);
  const store = await openPostgres(url, []);
  try {
    const connection = await store.pool.connect();
    try { await seed(connection, conversations, template.id); } finally { connection.release(); }
  } finally { await store.close(); }

  for (const scope of ["room", "all"]) {
    async function search(hit: boolean) {
      const page = await call<{ results: { text: string }[] }>("chat.message.search", {
        ...(scope === "room" && { conversation: conversations[0] }), query: hit ? "weekly" : "nevermatched", limit: 20,
      }, reader);
      assert.equal(page.results.length, hit ? 20 : 0);
      assert.ok(page.results.every(message => message.text.includes("weekly")));
    }
    await search(true);
    await search(false);
    for (const concurrency of [1, 4, 8]) {
      const hits: number[] = [], misses: number[] = [];
      const start = performance.now();
      for (let round = 0; round < 3; round++) {
        let issued = 0;
        await Promise.all(Array.from({ length: concurrency }, async () => {
          while (issued < 24) {
            const hit = issued++ % 2 === 0;
            const before = performance.now();
            await search(hit);
            (hit ? hits : misses).push(performance.now() - before);
          }
        }));
      }
      const elapsed = (performance.now() - start) / 1000;
      const all = [...hits, ...misses];
      const p95 = (times: number[]) => Math.round(times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1]);
      t.diagnostic(JSON.stringify({ scope, concurrency, requests: all.length, p95Ms: p95(all), hitP95Ms: p95(hits),
        missP95Ms: p95(misses), requestsPerSecond: Number((all.length / elapsed).toFixed(2)) }));
    }
  }
});
