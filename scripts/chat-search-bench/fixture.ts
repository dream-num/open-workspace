import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import type { Queryable } from "../../platform/database/src/postgres/database.ts";

export const searchTerms = { common: "weekly", rare: "quartzcheckpoint", absent: "zeppelinmissing", chinese: "项目进展" } as const;
// Keep the same topic across lengths so the number of matching messages stays constant.
export const extendedSearchTerms = {
  ...searchTerms,
  chineseOne: "项",
  chineseTwo: "项目",
  chineseThree: "项目进",
  chineseLong: "请核对负责人和日期。",
  multi: "weekly 已更新",
  chineseTwoMiss: "星海",
} as const;

type Capability = <T>(name: string, input: object) => Promise<T>;
export interface ChatFixture {
  conversations: string[];
  /** Real message IDs for the first caption and plain message, in global sequence order. */
  templates: string[];
  imageId: string;
  perRoom: number;
}

// Two distant occurrences per room, one caption and one plain message, including old history.
function rareRounds(perRoom: number) {
  return [3, Math.max(4, 2 * Math.floor(perRoom / 3))];
}

const updates = [
  "The release checklist is ready for review. 请核对负责人和日期。",
  "Support reviewed the customer feedback and attached the latest findings. 客户反馈已整理。",
  "Please confirm the rollout window with operations. 请确认上线时间。",
  "Design posted the revised navigation after the usability session. 新版设计已更新。",
  "Finance reconciled the forecast with this quarter's actuals. 预算表已更新。",
  "The incident review is ready for the engineering team. 故障复盘已完成。",
  "Please double-check the test results before the handoff. 请复核测试结果。",
  "The supplier confirmed delivery for the next milestone. 交付日期已确认。",
];

function messageText(room: number, round: number, perRoom: number) {
  const topic = (round + room) % 4 < 2 ? "Weekly 项目进展" : "Team handoff";
  const kind = (round + room) % 2 === 1 ? "Screenshot" : "Note";
  const tag = rareRounds(perRoom).includes(round) ? " quartzcheckpoint" : "";
  return `${topic} | ${kind} ${room + 1}-${round}. ${updates[(room * 7 + round) % updates.length]}${tag}`;
}

function messageId(fixture: ChatFixture, ordinal: number) {
  if (ordinal <= fixture.templates.length) return fixture.templates[ordinal - 1];
  const hash = createHash("md5").update(String(ordinal)).digest("hex").slice(0, 8);
  return `${hash}-6000-4000-8000-${String(ordinal).padStart(12, "0")}`;
}

function coordinates(fixture: ChatFixture, id: string) {
  const template = fixture.templates.indexOf(id);
  const ordinal = template < 0 ? Number(id.split("-").at(-1)) : template + 1;
  assert.ok(Number.isSafeInteger(ordinal) && ordinal >= 1 && ordinal <= fixture.perRoom * fixture.conversations.length);
  return { room: (ordinal - 1) % fixture.conversations.length, round: 1 + Math.floor((ordinal - 1) / fixture.conversations.length) };
}

export function expectedText(fixture: ChatFixture, id: string) {
  const { room, round } = coordinates(fixture, id);
  return messageText(room, round, fixture.perRoom);
}

export function expectedImage(fixture: ChatFixture, id: string) {
  const { room, round } = coordinates(fixture, id);
  return (room + round) % 2 === 1;
}

/** Compute the expected page without asking any candidate backend or scanning millions of messages. */
export function expectedIds(fixture: ChatFixture, term: string, room?: string, offset = 0, limit = 20) {
  if (term === searchTerms.absent || term === extendedSearchTerms.chineseTwoMiss) return [];
  assert.ok(Object.values(extendedSearchTerms).some(value => value === term), "unknown benchmark term");
  const tokens = term.toLowerCase().split(/\s+/);
  const rooms = fixture.conversations.length;
  const slot = room === undefined ? undefined : fixture.conversations.indexOf(room);
  assert.notEqual(slot, -1, "unknown conversation");
  const ids: string[] = [];
  const rounds = term === searchTerms.rare ? rareRounds(fixture.perRoom).reverse() : undefined;
  for (let step = 0; step < (rounds?.length ?? fixture.perRoom); step++) {
    const round = rounds?.[step] ?? fixture.perRoom - step;
    for (let i = slot ?? rooms - 1; i >= (slot ?? 0); i--) {
      const text = messageText(i, round, fixture.perRoom).toLowerCase();
      if (!tokens.every(token => text.includes(token))) continue;
      if (offset > 0) { offset--; continue; }
      ids.push(messageId(fixture, (round - 1) * rooms + i + 1));
      if (ids.length === limit) return ids;
    }
  }
  return ids;
}

// These objects are rebuilt from the disposable database's actual migration output before the first search.
async function bulkLoadDefinitions(db: Queryable) {
  const { rows } = await db.query<{ drop_sql: string; create_sql: string }>(`WITH tables AS (
    SELECT unnest(ARRAY['chat_messages'::regclass, 'chat_provider_events'::regclass, 'chat_files'::regclass]) AS id
  ) SELECT format('ALTER TABLE %s DROP CONSTRAINT %I', c.conrelid::regclass, c.conname) AS drop_sql,
      format('ALTER TABLE %s ADD CONSTRAINT %I %s', c.conrelid::regclass, c.conname, pg_get_constraintdef(c.oid)) AS create_sql
    FROM pg_constraint c JOIN tables t ON t.id = c.conrelid WHERE c.contype IN ('p', 'u', 'f')
    UNION ALL
    SELECT format('DROP INDEX %s', i.indexrelid::regclass), pg_get_indexdef(i.indexrelid)
    FROM pg_index i JOIN tables t ON t.id = i.indrelid
    WHERE NOT EXISTS (SELECT FROM pg_constraint c WHERE c.conrelid = i.indrelid AND c.conindid = i.indexrelid)
    ORDER BY 1`);
  return rows;
}

export async function seedChatFixture(db: PoolClient, call: Capability, options: {
  rooms: number; perRoom: number; reader: string; imageId: string; onBatch?: (inserted: number, total: number) => void | Promise<void>;
  onIndex?: (built: number, total: number) => void;
}): Promise<ChatFixture> {
  const { rooms, perRoom, reader, imageId } = options;
  assert.ok(Number.isSafeInteger(rooms) && rooms > 0 && Number.isSafeInteger(perRoom) && perRoom >= 4);
  const total = rooms * perRoom;
  assert.ok(Number.isSafeInteger(total) && total <= 2_000_000_000);
  const fixture: ChatFixture = { conversations: [], templates: [], imageId, perRoom };
  for (let i = 0; i < rooms; i++) {
    const result = await call<{ id: string }>("chat.conversation.create", { kind: "space", name: `Project ${i + 1}`, people: [reader] });
    fixture.conversations.push(result.id);
  }
  // Send both shapes through the production API. Their rows carry the actual provider payload and classified file metadata.
  for (const index of [0, 1]) {
    const room = index % rooms;
    const round = 1 + Math.floor(index / rooms);
    const result = await call<{ id: string }>("chat.message.send", { conversation: fixture.conversations[room],
      text: messageText(room, round, perRoom), ...(index === 0 ? { files: [imageId] } : {}) });
    fixture.templates.push(result.id);
  }
  const { rows: roomRows } = await db.query(`SELECT c.room_id FROM unnest($1::text[]) WITH ORDINALITY r(id, slot)
    JOIN chat_conversations c ON c.workspace_id='default' AND c.id=r.id ORDER BY r.slot`, [fixture.conversations]);
  const providerRooms = roomRows.map(row => row.room_id);
  assert.equal(providerRooms.length, rooms);
  const seeds = fixture.templates.length;
  const { rows: [counters] } = await db.query(`SELECT
    (SELECT value FROM chat_provider_counters WHERE workspace_id = 'default')::bigint AS seq,
    (SELECT value FROM chat_counters WHERE workspace_id = 'default')::bigint AS position`);
  const seq = Number(counters.seq) - seeds;
  const position = Number(counters.position) - seeds;
  const since = Date.now() - total;
  const batchSize = 8192;
  const { rows: [target] } = await db.query("SELECT current_database() AS name");
  assert.match(target.name, /^workspace_test_[0-9a-f]+$/, "bulk loading requires a disposable test database");
  await db.query(`CREATE TEMP TABLE chat_bench_templates AS
    SELECT m.*, e.payload::jsonb AS body FROM chat_messages m JOIN chat_provider_events e
      ON e.workspace_id = m.workspace_id AND e.event_id = m.event_id
    WHERE m.workspace_id = 'default' AND m.id = ANY($1::text[])`, [fixture.templates]);
  await db.query("ANALYZE chat_bench_templates");
  const definitions = await bulkLoadDefinitions(db);
  assert.ok(definitions.length, "expected migrated Chat indexes");
  await db.query(definitions.map(row => row.drop_sql).join(";"));
  // Each statement commits one bounded batch of events, metadata and file references atomically.
  for (let first = seeds + 1; first <= total; first += batchSize) {
    const last = Math.min(total, first + batchSize - 1);
    const texts = Array.from({ length: last - first + 1 }, (_, i) => {
      const index = first + i - 1;
      return messageText(index % rooms, Math.floor(index / rooms) + 1, perRoom);
    });
    await db.query(`WITH words AS (
      SELECT ($2::integer + ix - 1)::integer AS n, words FROM unnest($3::text[]) WITH ORDINALITY AS source(words, ix)
    ), batch AS MATERIALIZED (
      SELECT w.*, left(md5(w.n::text), 8) || '-6000-4000-8000-' || lpad(w.n::text, 12, '0') AS id,
        ($1::text[])[1 + ((w.n - 1) % $4::integer + (w.n - 1) / $4::integer) % 2] AS template,
        ($9::text[])[1 + (w.n - 1) % $4::integer] AS room,
        ($10::text[])[1 + (w.n - 1) % $4::integer] AS conversation
      FROM words w
    ), events AS (
      INSERT INTO chat_provider_events (workspace_id, seq, room_id, event_id, tx_key, event_type, sender, at, payload, search_text)
      SELECT 'default', $5::bigint+b.n, b.room, '$ow_'||b.id, 'msg:'||b.room||':'||t.sender||':'||b.id, 'message',
        t.sender, $7::bigint+b.n, jsonb_set(jsonb_set(t.body, '{message,id}', to_jsonb(b.id)), '{message,text}', to_jsonb(b.words))::text,
        lower(b.words) FROM batch b JOIN chat_bench_templates t ON t.id=b.template
    ), messages AS (
      INSERT INTO chat_messages (workspace_id, id, conversation_id, event_id, position, thread_id, sender, sent_at, mentions,
        everyone, files, history_enabled, has_image, has_video, has_file, has_link, classified_at)
      SELECT 'default', b.id, b.conversation, '$ow_'||b.id, $6::bigint+b.n, t.thread_id, t.sender, $7::bigint+b.n, t.mentions,
        t.everyone, t.files, t.history_enabled, t.has_image, t.has_video, t.has_file, t.has_link, $7::bigint+b.n
      FROM batch b JOIN chat_bench_templates t ON t.id=b.template
    ) INSERT INTO chat_files (workspace_id, message_id, file_id, conversation_id, position)
      SELECT 'default', b.id, $8, b.conversation, $6::bigint+b.n FROM batch b JOIN chat_bench_templates t ON t.id=b.template
      WHERE t.files <> '[]'`, [fixture.templates, first, texts, rooms, seq, position, since, imageId, providerRooms, fixture.conversations]);
    await options.onBatch?.(last, total);
  }
  // Bulk sorts avoid random per-row writes across every B-tree as the database grows beyond RAM.
  for (const [i, definition] of definitions.entries()) {
    await db.query(definition.create_sql);
    options.onIndex?.(i + 1, definitions.length);
  }
  assert.deepEqual(await bulkLoadDefinitions(db), definitions, "restore every migrated Chat key and index");
  await db.query("DROP TABLE pg_temp.chat_bench_templates");
  await db.query("UPDATE chat_provider_counters SET value = $1 WHERE workspace_id = 'default'", [seq + total]);
  await db.query("UPDATE chat_counters SET value = $1 WHERE workspace_id = 'default'", [position + total]);
  await db.query(`UPDATE chat_conversations c SET last_position = $1::bigint+r.ix, last_activity_at = $2::bigint+r.ix
    FROM unnest($3::text[]) WITH ORDINALITY r(id, ix) WHERE c.workspace_id='default' AND c.id=r.id`,
  [position + total - rooms, since + total - rooms, fixture.conversations]);
  for (const relation of ["chat_messages", "chat_provider_events", "chat_files", "chat_members", "chat_conversations"]) {
    await db.query(`ANALYZE ${relation}`);
  }
  const { rows: counts } = await db.query(`SELECT conversation_id, count(*)::int AS total FROM chat_messages
    WHERE workspace_id='default' AND notice IS NULL AND conversation_id = ANY($1::text[]) GROUP BY conversation_id`, [fixture.conversations]);
  assert.equal(counts.length, rooms);
  assert.ok(counts.every(row => row.total === perRoom), "each room must have exactly the requested history");
  return fixture;
}

export async function installTrigram(db: Queryable) {
  await db.query("CREATE EXTENSION IF NOT EXISTS pg_trgm");
  await db.query(`CREATE INDEX chat_bench_search_trgm ON chat_provider_events USING gin (search_text gin_trgm_ops)
    WHERE redacted_at IS NULL AND search_text IS NOT NULL`);
  await db.query("ANALYZE chat_provider_events");
}

export async function fixtureBytes(db: Queryable) {
  const { rows: [row] } = await db.query(`SELECT pg_database_size(current_database()) AS database,
    pg_total_relation_size('chat_provider_events') AS provider, pg_total_relation_size('chat_messages') AS messages,
    pg_total_relation_size('chat_files') AS files, coalesce(pg_relation_size(to_regclass('chat_bench_search_trgm')), 0) AS trigram`);
  return { database: Number(row.database), provider: Number(row.provider), messages: Number(row.messages),
    files: Number(row.files), trigram: Number(row.trigram) };
}

export async function readCandidateBatch(db: Queryable, afterSeq: number, limit: number) {
  const { rows } = await db.query<{ workspace: string; room: string; eventId: string; seq: string; searchText: string }>(
    `SELECT workspace_id AS workspace, room_id AS room, event_id AS "eventId", seq, search_text AS "searchText"
      FROM chat_provider_events WHERE workspace_id='default' AND seq > $1 AND search_text IS NOT NULL AND redacted_at IS NULL
      ORDER BY seq LIMIT $2`, [afterSeq, limit]);
  return rows.map(row => ({ ...row, seq: Number(row.seq) }));
}

interface PlanNode { "Node Type": string; "Index Name"?: string; "Plan Rows": number; Plans?: PlanNode[] }

/** Time the message lookup shared by all three candidate backends on the same event IDs. */
export async function measureMessageLookup(db: Queryable, events: string[]) {
  const placeholders = (offset: number) => events.map((_, i) => "$" + (offset + i)).join(",");
  const { rows } = await db.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
    SELECT * FROM chat_messages WHERE workspace_id=$1 AND
    (event_id IN (${placeholders(2)}) OR edit_event IN (${placeholders(2 + events.length)})) ORDER BY position`,
  ["default", ...events, ...events]);
  const plan = rows[0]["QUERY PLAN"][0];
  assert.equal(plan.Plan["Actual Rows"], events.length);
  return plan;
}

export async function explainSearchPlans(db: Queryable, fixture: ChatFixture) {
  const { rows } = await db.query(`SELECT c.room_id FROM unnest($1::text[]) WITH ORDINALITY r(id, slot)
    JOIN chat_conversations c ON c.workspace_id='default' AND c.id=r.id ORDER BY r.slot`, [fixture.conversations]);
  const plans = [];
  for (const [scope, ids] of [["room", [rows[0].room_id]], ["all", rows.map(row => row.room_id)]] as const) {
    const slots = ids.map((_, i) => `$${i + 2}`).join(",");
    for (const term of [searchTerms.common, searchTerms.rare, searchTerms.absent]) {
      const { rows: [result] } = await db.query(`EXPLAIN (FORMAT JSON) SELECT room_id, event_id, seq FROM chat_provider_events
        WHERE workspace_id=$1 AND room_id IN (${slots}) AND redacted_at IS NULL AND search_text IS NOT NULL
          AND search_text LIKE $${ids.length + 2} ESCAPE '\\' ORDER BY seq DESC LIMIT 51`, ["default", ...ids, `%${term}%`]);
      const nodes: { type: string; index?: string; rows: number }[] = [];
      function collect(node: PlanNode) {
        nodes.push({ type: node["Node Type"], index: node["Index Name"], rows: node["Plan Rows"] });
        node.Plans?.forEach(collect);
      }
      collect(result["QUERY PLAN"][0].Plan);
      plans.push({ scope, term, nodes });
    }
  }
  return plans;
}
