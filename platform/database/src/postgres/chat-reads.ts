import type { ChatRepository, PendingRead, PublishPosts } from "@open-workspace/chat-server/repository";
import { clearNotifications, writeRead } from "../schema/chat.ts";
import { outboxInsert, projectionTicket } from "./work.ts";
import { commitOutcome, repositoryOf, scopedProjection, type FinalStatement, type PostgresDatabase, type Queryable } from "./database.ts";

// Use the same guarded upsert as individual devices. Sibling statements never
// touch the same reader in a room. A stale mark clears nothing and emits nothing.
async function mark(on: Queryable, workspace: string, reads: PendingRead[], publish: PublishPosts,
  projection?: { database: PostgresDatabase; finish: FinalStatement }) {
  const personal = reads.filter(read => read.receipt?.personal).map(read => read.entry.user);
  const preferences = new Map<string, { enabled: number; revision: number }>();
  if (personal.length) {
    const { rows } = await on.query("SELECT user_id, enabled, revision FROM chat_receipt_preferences WHERE workspace_id = $1 AND user_id = ANY($2::text[])", [workspace, personal]);
    for (const row of rows) preferences.set(row.user_id, { enabled: Number(row.enabled), revision: Number(row.revision) });
  }
  const params: unknown[] = [];
  const writes: string[] = [], results: string[] = [];
  for (const [i, { entry, receipt }] of reads.entries()) {
    const preference = preferences.get(entry.user);
    const share = receipt && (!receipt.personal || preference?.enabled !== 0)
      ? { ...receipt, revision: receipt.personal ? preference?.revision ?? 0 : -1 } : undefined;
    const move = writeRead(entry, share);
    const clear = clearNotifications(workspace, entry.user, entry.conversation, entry.thread, entry.position, entry.at);
    writes.push(`m${i} AS (${move.sql}), c${i} AS (${clear.sql} AND EXISTS (SELECT 1 FROM m${i}))`);
    results.push(`SELECT ${i} AS ordinal FROM m${i}`);
    params.push(...move.params, ...clear.params);
  }
  let n = 0;
  const changes = writes.join(", ").replace(/\?/g, () => `$${++n}`);
  const selected = results.join(" UNION ALL ");
  if (projection && publish.project) {
    const moved = new Set<number>();
    const ticket = projectionTicket(projection.database, async entries => {
      const emit = outboxInsert(entries, params, {
        required: reads.map((_, i) => String(i)), inserted: "ARRAY(SELECT ordinal::text FROM moved)",
      });
      const [row] = await projection.finish(`WITH ${changes}, moved AS MATERIALIZED (${selected}),
        emitted AS (${emit} RETURNING id)
        SELECT ARRAY(SELECT ordinal FROM moved) AS moved, ARRAY(SELECT id FROM emitted) AS events`, params);
      for (const ordinal of row.moved) moved.add(ordinal);
      return new Set<string>(row.events);
    });
    await publish.project(ticket, reads.map(read => read.publication));
    return moved;
  }
  const sql = `WITH ${changes} ${selected}`;
  const { rows } = await on.query<{ ordinal: number }>(sql, params);
  const moved = new Set(rows.map(row => row.ordinal));
  const entries = reads.filter((_, i) => moved.has(i)).map(read => read.publication);
  if (entries.length) await publish(entries);
  return moved;
}

interface ReaderWriter {
  atomically(workspace: string, work: (store: ReaderWriter) => Promise<Set<number>>): Promise<Set<number>>;
  mark(workspace: string): Promise<Set<number>>;
}

export function orderedReads(database: PostgresDatabase): NonNullable<ChatRepository["orderedRead"]> {
  type Batch = { reads: PendingRead[]; readers: Map<string, number>; publish: PublishPosts; result: Promise<Set<number>>; flush(): void };
  // A higher mark may subsume a concurrent lower mark only within one
  // timeline and one consent period. Never merge manual-unread operations.
  function compatible(a: PendingRead, b: PendingRead) {
    return a.entry.thread === b.entry.thread && a.receipt?.policy === b.receipt?.policy
      && a.receipt?.personal === b.receipt?.personal && a.receipt?.floor === b.receipt?.floor
      && a.receipt?.joined === b.receipt?.joined && a.publication.context.actor.kind === "person"
      && b.publication.context.actor.kind === "person";
  }
  const pending = new Map<string, Batch>();
  function begin(workspace: string, publish: PublishPosts) {
    const reads: PendingRead[] = [];
    const readers = new Map<string, number>();
    let resolve!: () => void;
    const promise = new Promise<void>(ready => { resolve = ready; });
    // Let bursts from independent devices join one transaction. Drain a
    // full batch immediately and never acknowledge before the commit.
    const timer = setTimeout(resolve, 5);
    function flush() {
      clearTimeout(timer);
      resolve();
    }
    const result = promise.then(() => {
      if (pending.get(workspace)?.reads === reads) pending.delete(workspace);
      const resources = [...readers.keys(), ...reads.map(({ entry }) => ({ shared: "conversation:" + entry.conversation }))];
      if (publish.project && (!("projectedReads" in database.pool) || database.pool.projectedReads)) {
        return scopedProjection(database, "chat", workspace, undefined, () => resources,
          (on, finish) => mark(on, workspace, reads, publish, { database, finish }), true);
      }
      const writer = repositoryOf<ReaderWriter>(database, {
        mark: on => mark(on, workspace, reads, publish),
      }, { lock: "chat", resources, partOf: () => workspace });
      return writer.atomically(workspace, store => store.mark(workspace));
    });
    const batch = { reads, readers, publish, result, flush };
    pending.set(workspace, batch);
    return batch;
  }
  return async (read, publish) => {
    if (commitOutcome(database)) throw new Error("Cannot nest an ordered read.");
    const { entry: { workspace, conversation, user }, publication } = read;
    if (publication.context.workspace !== workspace || publication.context.actor.id !== user || publication.subject !== user
      || publication.type !== "chat.read.changed") throw new Error("Read outside its declared scope.");
    const reader = JSON.stringify(["reader", conversation, user]);
    let batch = pending.get(workspace);
    const previous = batch?.readers.get(reader);
    if (batch && batch.publish === publish && previous !== undefined && compatible(batch.reads[previous], read)) {
      const higher = read.entry.position > batch.reads[previous].entry.position;
      if (higher) batch.reads[previous] = read;
      const moved = await batch.result;
      return higher && batch.reads[previous] === read && moved.has(previous);
    }
    if (!batch || batch.publish !== publish || previous !== undefined) {
      batch?.flush();
      batch = begin(workspace, publish);
    }
    const index = batch.reads.push(read) - 1;
    batch.readers.set(reader, index);
    if (batch.reads.length === 16) {
      pending.delete(workspace);
      batch.flush();
    }
    const moved = await batch.result;
    return batch.reads[index] === read && moved.has(index);
  };
}
