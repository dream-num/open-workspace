import { channel } from "node:diagnostics_channel";
import type { ChatRepository, PostScope, PostSnapshot, PreparedPost, PublishPosts, StoredNotification } from "@open-workspace/chat-server/repository";
import { advanceConversation, allocatedPosition, clearNotifications, conversationRow, insertNotifications, providerEventRow, writeMessages, writePlainReads } from "../schema/chat.ts";
import { outboxInsert, projectionTicket } from "./work.ts";
import { commitOutcome, keyOf, repositoryOf, scopedBatch, scopedProjection, type PostgresDatabase, type ProjectionTimings, type Queryable } from "./database.ts";

const postTimings = channel("open-workspace.chat.post-batch");
const streamTimings = channel("open-workspace.chat.provider-batch");

type Append = NonNullable<ChatRepository["appendWithNotifications"]>;
type Request = {
  scope: PostScope;
  prepare: Parameters<NonNullable<ChatRepository["orderedPost"]>>[3];
};
type Outcome = Awaited<ReturnType<NonNullable<ChatRepository["orderedPost"]>>>;

// Allocate one contiguous range, visible only after the transaction commits.
// Sibling CTEs share a snapshot. Fold each mutable row once and apply reads
// of notifications created in this statement at insertion time.
type Post = Pick<PreparedPost, "entry" | "at" | "alerts">;
function postStatement(workspace: string, posts: Post[]) {
  const values: unknown[] = [workspace, posts.length];
  const writes = [`allocated AS (
    INSERT INTO chat_counters (workspace_id, value) VALUES ($1, $2)
    ON CONFLICT (workspace_id) DO UPDATE SET value = chat_counters.value + excluded.value RETURNING value
  )`];
  const ids: string[] = [];
  const readAt = new Map<string, number>();
  const candidates: { alert: Post["alerts"][number]; index: number }[] = [];
  const rooms = new Map<string, { last: number; latest: number }>();
  const authors = new Map<string, { first: number; last: number }>();
  const authorKeys = posts.map(({ entry }, i) => {
    const room = rooms.get(entry.conversation);
    rooms.set(entry.conversation, { last: i, latest: Math.max(room?.latest ?? entry.sentAt, entry.sentAt) });
    const key = JSON.stringify([entry.conversation, entry.sender, entry.thread]);
    authors.set(key, { first: authors.get(key)?.first ?? i, last: i });
    return key;
  });
  for (const [i, { entry, at, alerts }] of posts.entries()) {
    if (entry.workspace !== workspace || alerts.length > 100 || alerts.some(alert => alert.user === entry.sender
      || alert.workspace !== workspace || alert.conversation !== entry.conversation || alert.message !== entry.id || alert.thread !== entry.thread)) {
      throw new Error("Invalid plain post recipients.");
    }
    const room = rooms.get(entry.conversation)!;
    const author = authors.get(authorKeys[i])!;
    if (room.last === i) add("advanced" + i, advanceConversation(workspace, entry.conversation, allocatedPosition, at, room.latest), [i]);
    if (author.first === i) add("cleared" + i, clearNotifications(workspace, entry.sender, entry.conversation, entry.thread, allocatedPosition, at), [i]);
    for (const alert of alerts) {
      candidates.push({ alert, index: i });
      if (room.last === i) continue;
      const reply = posts.find((post, j) => j > i && post.entry.conversation === entry.conversation
        && post.entry.thread === entry.thread && post.entry.sender === alert.user);
      if (reply) readAt.set(alert.id, reply.at);
    }
  }

  // One upsert per relation. A sender may occur several times, but a
  // multi-row ON CONFLICT can only update a given cursor once.
  add("posted", writeMessages(posts.map(({ entry }) => ({ ...entry, position: allocatedPosition }))), posts.map((_, i) => i));
  const last = [...authors.values()].map(author => author.last);
  add("seen", writePlainReads(last.map(i => {
    const { entry, at } = posts[i];
    return { workspace, conversation: entry.conversation, user: entry.sender, thread: entry.thread, position: allocatedPosition, at };
  })), last);
  for (let first = 0; first < candidates.length; first += 100) {
    const batch = candidates.slice(first, first + 100);
    const alerts = batch.map(({ alert }) => ({ ...alert, position: allocatedPosition as typeof allocatedPosition }));
    add("alerted" + first, insertNotifications(workspace, alerts, readAt.size ? readAt : undefined), batch.map(row => row.index));
    ids.push(`SELECT id FROM alerted${first}`);
  }

  // Each marker in the shared schema belongs to one input row. Bind its
  // original ordinal even when a cursor was folded or an alert was skipped.
  function add(name: string, statement: ReturnType<typeof writeMessages>, ordinals: number[]) {
    let param = 0, row = 0;
    const sql = statement.sql.replace(/\?/g, () => {
      const value = statement.params[param++];
      if (value === allocatedPosition) return `(SELECT value - ${posts.length - 1 - ordinals[row++]} FROM allocated)`;
      values.push(value);
      return `$${values.length}`;
    });
    if (row !== ordinals.length) throw new Error("Missing post position.");
    writes.push(`${name} AS (${sql})`);
  }
  const inserted = ids.length ? `ARRAY(${ids.join(" UNION ALL ")})` : "ARRAY[]::text[]";
  return { writes, values, inserted };
}

async function appendPosts(on: Queryable, workspace: string, posts: Post[]) {
  const { writes, values, inserted } = postStatement(workspace, posts);
  const { rows } = await on.query<{ value: string; ids: string[] }>(
    `WITH ${writes.join(", ")} SELECT value, ${inserted} AS ids FROM allocated`, values);
  const first = Number(rows[0].value) - posts.length + 1;
  const kept = new Set(rows[0].ids);
  return posts.map(({ alerts }, index) => {
    const position = first + index;
    const added: StoredNotification[] = alerts.filter(alert => kept.has(alert.id)).map(alert => ({ ...alert, position }));
    return { position, added };
  });
}

export const appendWithNotifications: (on: Queryable, ...args: Parameters<Append>) => ReturnType<Append> = async (on, entry, at, alerts) => {
  const candidates = alerts.map(({ id, user, reason, at }) => ({
    workspace: entry.workspace, conversation: entry.conversation, message: entry.id, thread: entry.thread, id, user, reason, at,
  }));
  return (await appendPosts(on, entry.workspace, [{ entry, at, alerts: candidates }]))[0];
};

async function preparePosts(on: Queryable, workspace: string, items: Request[], limit: number) {
  // Under the same locks as the single writer, retrieve exactly the inputs
  // for a top-level post with no mentions. Never use a truncated audience.
  const rooms = [...new Set(items.map(item => item.scope.conversation))];
  const { rows } = await on.query(`WITH snapshots AS MATERIALIZED (
    SELECT c.*,
      (SELECT json_agg(candidate) FROM (
        SELECT user_id AS "user", notify, muted, paused_until FROM chat_members
        WHERE workspace_id = $1 AND conversation_id = c.id AND state = 'active'
          AND (c.kind <> 'space' OR (notify = 'all' AND muted = 0)) LIMIT 101
      ) AS candidate) AS recipients,
      CASE WHEN c.kind = 'space' THEN ARRAY(
        SELECT user_id FROM chat_members WHERE workspace_id = $1 AND conversation_id = c.id AND state = 'active' LIMIT $5
      ) END AS audience
    FROM chat_conversations c WHERE c.workspace_id = $1 AND c.id = ANY($6::text[])
  ) SELECT c.*, asked.ordinal,
    ARRAY(SELECT user_id FROM chat_members WHERE workspace_id = $1 AND blocked_peer = asked.sender
      AND c.kind IN ('group', 'space') AND c.recipients IS NOT NULL) AS blocked_by,
    EXISTS (SELECT 1 FROM chat_messages WHERE workspace_id = $1 AND id = asked.message)
      OR EXISTS (SELECT 1 FROM chat_messages WHERE workspace_id = $1 AND event_id = asked.event) AS duplicate
    FROM unnest($2::text[], $3::text[], $4::text[], $7::text[]) WITH ORDINALITY AS asked(room, message, event, sender, ordinal)
    JOIN snapshots c ON c.id = asked.room ORDER BY asked.ordinal`,
  [workspace, items.map(i => i.scope.conversation), items.map(i => i.scope.message), items.map(i => i.scope.event), limit + 1, rooms, items.map(i => i.scope.sender)]);
  const outcomes = new Map<Request, Outcome>();
  const staged = new Map<Request, PreparedPost>();
  for (const row of rows) {
    const item = items[Number(row.ordinal) - 1];
    if (row.duplicate) {
      outcomes.set(item, {});
      continue;
    }
    const conversation = conversationRow(row);
    if (!["space", "group", "direct"].includes(conversation.kind) || row.recipients?.length > 100) continue;
    type Candidate = { user: string; notify: PostSnapshot["members"][number]["notify"]; muted: number; paused_until: number | null };
    const members = ((row.recipients ?? []) as Candidate[]).map(({ user, notify, muted, paused_until }) => ({
      user, notify, muted: Boolean(Number(muted)), ...(paused_until === null ? {} : { conversationPausedUntil: Number(paused_until) }),
    }));
    const candidates: string[] | undefined = row.audience?.length <= limit ? row.audience : undefined;
    const post = await item.prepare({ conversation, members, candidates, blockedBy: row.blocked_by });
    if (!post) continue;
    if (post.entry.conversation !== item.scope.conversation || post.entry.id !== item.scope.message
      || post.entry.eventId !== item.scope.event || post.entry.thread) throw new Error("Post outside its declared scope.");
    staged.set(item, post);
  }
  return { outcomes, staged };
}

interface Publisher {
  atomically(workspace: string, work: (store: Publisher) => Promise<Map<Request, Outcome>>): Promise<Map<Request, Outcome>>;
  commit(workspace: string): Promise<Map<Request, Outcome>>;
}

export function orderedPosts(database: PostgresDatabase): NonNullable<ChatRepository["orderedPost"]> {
  type Batch = {
    items: Request[]; resources: Set<string>; publish: PublishPosts; limit: number;
    result: Promise<Map<Request, Outcome>>; flush?: () => void;
  };
  const pending = new Map<string, Batch>();
  // Only a hot room should wait for its previous local projection before
  // borrowing another client. The database fences still order remote writers.
  const inFlight = new Map<string, Batch>();

  const lanes = (database.pool as { projectionLanes?: number }).projectionLanes ?? 0;
  function start(workspace: string, limit: number, publish: PublishPosts, key: string, room: string, lane?: number): Batch {
    const resources = new Set<string>();
    const items: Request[] = [];
    const started = postTimings.hasSubscribers ? performance.now() : undefined;
    const previous = inFlight.get(room);
    // During a burst let independent IO callbacks share a transaction.
    // Never wait for another room to commit or hold a client while gathering.
    let flush: (() => void) | undefined;
    const ready = previous ? previous.result.catch(() => undefined) : new Promise<void>(resolve => {
      if (!inFlight.size) {
        setImmediate(resolve);
        return;
      }
      const timer = setTimeout(resolve, 6);
      flush = () => { clearTimeout(timer); resolve(); };
    });
    const result = ready.then(() => {
      const seal = () => {
        if (pending.get(key)?.items === items) pending.delete(key);
        return [...resources];
      };
      const project = publish.project;
      const timings: ProjectionTimings | undefined = started === undefined ? undefined : {};
      const readyAt = timings ? performance.now() : 0;
      if (project) return scopedProjection(database, "chat", workspace, lane, seal, async (on, finish) => {
        const preparing = timings ? performance.now() : 0;
        const { outcomes, staged } = await preparePosts(on, workspace, items, limit);
        const prepared = timings ? performance.now() : 0;
        if (!staged.size) return outcomes;
        const posts = [...staged.values()];
        const alerts: (string | null)[] = [];
        const publications = posts.flatMap(post => {
          const entries = post.publications(post.alerts);
          for (const entry of entries) {
            if (entry.context.workspace !== workspace) throw new Error("Post publication outside its workspace.");
            if (entry.type === "chat.message.created") alerts.push(null);
            else {
              const id = (entry.data as { notification?: string }).notification;
              if (entry.type !== "chat.notification.created" || !id ||
                !post.alerts.some(alert => alert.id === id && alert.user === entry.subject)) {
                throw new Error("Unmatched projected notification.");
              }
              alerts.push(id);
            }
          }
          return entries;
        });
        // Oversized publications fall back to the general projector before
        // allocating a position. Only a complete batch can share the fence.
        if (!publications.length || publications.length > 100) return outcomes;
        const { writes, values, inserted } = postStatement(workspace, posts);
        const ticket = projectionTicket(database, async entries => {
          const publish = outboxInsert(entries, values, { required: alerts, inserted });
          const rows = await finish(`WITH ${writes.join(", ")}, emitted AS (${publish} RETURNING id)
            SELECT value, ARRAY(SELECT id FROM emitted) AS events FROM allocated`, values);
          const first = Number(rows[0].value) - posts.length + 1;
          let index = 0;
          for (const [item, post] of staged) {
            outcomes.set(item, { message: { ...post.entry, position: first + index++ } });
          }
          return new Set<string>(rows[0].events);
        });
        await project(ticket, publications);
        if (timings && started !== undefined) {
          const done = performance.now();
          postTimings.publish({
            ...timings, size: posts.length, rooms: new Set(posts.map(post => post.entry.conversation)).size,
            publications: publications.length, local: readyAt - started, prepare: prepared - preparing,
            total: done - started,
          });
        }
        return outcomes;
      }, false, timings);
      const writer = repositoryOf<Publisher>(database, {
        async commit(on) {
          const { outcomes, staged } = await preparePosts(on, workspace, items, limit);
          if (!staged.size) return outcomes;
          const posts = [...staged.values()];
          const committed = await appendPosts(on, workspace, posts);
          const entries = posts.flatMap((post, index) => post.publications(committed[index].added));
          if (entries.some(entry => entry.context.workspace !== workspace)) throw new Error("Post publication outside its workspace.");
          await publish(entries);
          let index = 0;
          for (const [item, post] of staged) {
            outcomes.set(item, { message: { ...post.entry, position: committed[index++].position } });
          }
          return outcomes;
        },
      }, { lock: "chat", resources: seal, partOf: () => workspace });
      return writer.atomically(workspace, store => store.commit(workspace));
    });
    // A failed checkout can precede sealing. Never leave a rejected group
    // available to a later, independent call.
    const release = () => {
      if (pending.get(key)?.items === items) pending.delete(key);
      for (const { scope } of items) {
        const room = JSON.stringify([workspace, scope.conversation]);
        if (inFlight.get(room)?.items === items) inFlight.delete(room);
      }
    };
    void result.then(release, release);
    const batch = { items, resources, publish, limit, result, flush };
    pending.set(key, batch);
    return batch;
  }

  return async (workspace, scope, limit, prepare, publish) => {
    if (commitOutcome(database)) throw new Error("Cannot nest an ordered post.");
    const keys = ["conversation:" + scope.conversation, "message:" + scope.message, "event:" + scope.event];
    const lane = publish.project && lanes ? (keyOf(scope.conversation) >>> 0) % lanes : undefined;
    const key = JSON.stringify([workspace, lane]);
    const room = JSON.stringify([workspace, scope.conversation]);
    let batch = pending.get(key);
    // The room lock is shared by this batch. Retry keys still need a new snapshot.
    const conflict = batch && (batch.resources.has(keys[1]) || batch.resources.has(keys[2]));
    if (!batch || batch.items.length >= 8 || batch.publish !== publish || batch.limit !== limit || conflict) {
      batch = start(workspace, limit, publish, key, room, lane);
    }
    inFlight.set(room, batch);
    for (const key of keys) batch.resources.add(key);
    let failure: { error: unknown } | undefined;
    const item: Request = { scope, async prepare(snapshot) {
      try { return await prepare(snapshot); }
      catch (error) {
        // A stale role snapshot must retry only its own post before allocation.
        failure = { error };
        return undefined;
      }
    } };
    batch.items.push(item);
    if (batch.items.length === 8) batch.flush?.();
    const outcomes = await batch.result;
    if (failure) throw failure.error;
    return outcomes.get(item);
  };
}

type AppendEvent = ChatRepository["appendProviderMessage"];
type Input = Parameters<AppendEvent>[0];
type Stored = Awaited<ReturnType<AppendEvent>>;
interface StreamWriter {
  atomically(workspace: string, change: (store: StreamWriter) => Promise<Map<string, Stored>>): Promise<Map<string, Stored>>;
  append(workspace: string, entries: Input[]): Promise<Map<string, Stored>>;
}

/** The stream key already serializes appends. Gather the next requests while
 * the preceding group commits and while the shared stream lock is queued on
 * another node. Seal at the first SQL statement that consumes the group.
 * There is no fixed batching delay on an idle writer. */
export function orderedProviderMessages(database: PostgresDatabase, single: (on: Queryable, entry: Input) => Promise<Stored>): AppendEvent {
  function statement(workspace: string, entries: Input[]) {
    return { text: `WITH incoming AS (
        SELECT * FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::bigint[], $8::text[], $9::text[], $10::bigint[])
          WITH ORDINALITY AS batch(tx_key, room, event, sender, target, at, payload, search_text, redacted_at, ordinal)
      ), existing AS (
        SELECT p.* FROM chat_provider_events p JOIN incoming i USING (tx_key) WHERE p.workspace_id = $1
      ), fresh AS (
        SELECT i.*, row_number() OVER (ORDER BY ordinal) AS offset_in_group FROM incoming i
          WHERE NOT EXISTS (SELECT 1 FROM existing e WHERE e.tx_key = i.tx_key)
      ), advanced AS (
        INSERT INTO chat_provider_counters (workspace_id, value)
        SELECT $1, count(*) FROM fresh HAVING count(*) > 0
        ON CONFLICT (workspace_id) DO UPDATE SET value = chat_provider_counters.value + excluded.value RETURNING value
      ), appended AS (
        INSERT INTO chat_provider_events
          (workspace_id, seq, room_id, event_id, tx_key, event_type, sender, target_event_id, at, payload, search_text, redacted_at)
        SELECT $1, value - (SELECT count(*) FROM fresh) + offset_in_group, room, event, tx_key, 'message',
          sender, target, at, payload, search_text, redacted_at FROM fresh CROSS JOIN advanced RETURNING *
      ) SELECT * FROM existing UNION ALL SELECT * FROM appended`,
      values: [workspace, entries.map(e => e.txKey), entries.map(e => e.room), entries.map(e => e.eventId), entries.map(e => e.sender),
        entries.map(e => e.target), entries.map(e => e.at), entries.map(e => JSON.stringify(e.payload)),
        entries.map(e => e.searchText), entries.map(e => e.redactedAt)] };
  }
  const writer = repositoryOf<StreamWriter>(database, {
    async append(on, workspace, entries) {
      if (entries.length === 1) return new Map([[entries[0].txKey, await single(on, entries[0])]]);
      const { text, values } = statement(workspace, entries);
      const { rows } = await on.query(text, values);
      return new Map(rows.map(row => [String(row.tx_key), providerEventRow(row)]));
    },
  }, { lock: "chat", resources: ["stream"], partOf: (_name, input) => String(input[0]) });

  type Batch = { entries: Map<string, Input>; result: Promise<Map<string, Stored>>; sealed: boolean };
  const tails = new Map<string, Batch>();
  function start(workspace: string, previous?: Batch): Batch {
    const started = streamTimings.hasSubscribers ? performance.now() : undefined;
    const entries = new Map<string, Input>();
    // A failed commit is reported to its callers. The following batch still
    // looks up its keys in PostgreSQL, including after an uncertain commit.
    const ready = previous ? previous.result.catch(() => undefined) : new Promise<void>(resolve => setImmediate(resolve));
    const result = ready.then(() => {
      const seal = () => {
        batch.sealed = true;
        return [...entries.values()];
      };
      const committed = scopedBatch(database, "chat", workspace, "stream", () => statement(workspace, seal()));
      if (committed) return committed.then(rows => new Map(rows.map(row => [String(row.tx_key), providerEventRow(row)])));
      return writer.atomically(workspace, store => store.append(workspace, seal()));
    }).then(rows => {
      if (started !== undefined) streamTimings.publish({ size: entries.size, total: performance.now() - started });
      return rows;
    }).finally(() => {
      if (tails.get(workspace) === batch) tails.delete(workspace);
    });
    const batch: Batch = { entries, result, sealed: false };
    tails.set(workspace, batch);
    return batch;
  }

  return async entry => {
    if (commitOutcome(database)) throw new Error("Cannot nest a provider append.");
    const previous = tails.get(entry.workspace);
    const batch = !previous || previous.sealed || previous.entries.size >= 32 ? start(entry.workspace, previous) : previous;
    if (!batch.entries.has(entry.txKey)) batch.entries.set(entry.txKey, entry);
    const row = (await batch.result).get(entry.txKey);
    if (!row) throw new Error("Missing committed provider event.");
    return structuredClone(row);
  };
}
