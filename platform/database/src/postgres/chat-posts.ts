import type { ChatRepository, PostScope, PostSnapshot, PreparedPost, PublishPosts, StoredNotification } from "@open-workspace/chat-server/repository";
import { allocatedPosition, conversationRow, insertNotifications, plainMessageWrites, providerEventRow } from "../schema/chat.ts";
import { outboxInsert, projectionTicket } from "./work.ts";
import { commitOutcome, keyOf, repositoryOf, scopedBatch, scopedProjection, type PostgresDatabase, type Queryable } from "./database.ts";

type Append = NonNullable<ChatRepository["appendWithNotifications"]>;
type Request = {
  scope: PostScope;
  prepare: Parameters<NonNullable<ChatRepository["orderedPost"]>>[3];
};
type Outcome = Awaited<ReturnType<NonNullable<ChatRepository["orderedPost"]>>>;

// Allocate one contiguous range, visible only after the transaction commits.
// PostgreSQL sibling CTEs must never update the same row. For a burst in
// one room, advance activity once and each author's cursor once.
type Post = Pick<PreparedPost, "entry" | "at" | "alerts">;
function postStatement(workspace: string, posts: Post[]) {
  const values: unknown[] = [workspace, posts.length];
  const writes = [`allocated AS (
    INSERT INTO chat_counters (workspace_id, value) VALUES ($1, $2)
    ON CONFLICT (workspace_id) DO UPDATE SET value = chat_counters.value + excluded.value RETURNING value
  )`];
  const ids: string[] = [];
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
    const parts = plainMessageWrites({ ...entry, position: allocatedPosition }, at);
    const position = `(SELECT value - ${posts.length - 1 - i} FROM allocated)`;
    const add = (name: string, statement: typeof parts.message) => {
      let index = 0;
      const sql = statement.sql.replace(/\?/g, () => {
        const value = statement.params[index++];
        if (value === allocatedPosition) return position;
        values.push(value);
        return `$${values.length}`;
      });
      writes.push(`${name}${i} AS (${sql})`);
    };
    add("posted", parts.message);
    const room = rooms.get(entry.conversation)!;
    if (room.last === i) {
      add("advanced", room.latest === entry.sentAt ? parts.activity
        : plainMessageWrites({ ...entry, position: allocatedPosition, sentAt: room.latest }, at).activity);
    }
    const author = authors.get(authorKeys[i])!;
    if (author.last === i) add("seen", parts.read);
    if (author.first === i) add("cleared", parts.notifications);
    if (alerts.length) {
      add("alerted", insertNotifications(workspace, alerts.map(alert => ({ ...alert, position: allocatedPosition }))));
      ids.push(`SELECT id FROM alerted${i}`);
    }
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
  const { rows } = await on.query(`SELECT c.*, asked.ordinal,
    EXISTS (SELECT 1 FROM chat_messages WHERE workspace_id = $1 AND id = asked.message)
      OR EXISTS (SELECT 1 FROM chat_messages WHERE workspace_id = $1 AND event_id = asked.event) AS duplicate,
    (SELECT json_agg(candidate) FROM (
      SELECT user_id AS "user", notify, muted, paused_until FROM chat_members
      WHERE workspace_id = $1 AND conversation_id = c.id AND state = 'active'
        AND (c.kind <> 'space' OR (notify = 'all' AND muted = 0)) LIMIT 101
    ) AS candidate) AS recipients,
    CASE WHEN c.kind = 'space' THEN ARRAY(
      SELECT user_id FROM chat_members WHERE workspace_id = $1 AND conversation_id = c.id AND state = 'active' LIMIT $5
    ) END AS audience
    FROM unnest($2::text[], $3::text[], $4::text[]) WITH ORDINALITY AS asked(room, message, event, ordinal)
    JOIN chat_conversations c ON c.workspace_id = $1 AND c.id = asked.room ORDER BY asked.ordinal`,
  [workspace, items.map(i => i.scope.conversation), items.map(i => i.scope.message), items.map(i => i.scope.event), limit + 1]);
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
    const post = await item.prepare({ conversation, members, candidates });
    if (!post) continue;
    if (post.entry.conversation !== item.scope.conversation || post.entry.id !== item.scope.message
      || post.entry.eventId !== item.scope.event || post.entry.thread) throw new Error("Post outside its declared scope.");
    staged.set(item, post);
  }
  // A sibling UPDATE cannot see an alert inserted by a previous post in
  // this statement. Leave such a room to the ordinary scoped transaction.
  const recipients = new Map<string, Set<string>>();
  const separate = new Set<string>();
  for (const { entry, alerts } of staged.values()) {
    if (recipients.get(entry.conversation)?.has(entry.sender)) separate.add(entry.conversation);
    if (alerts.length) {
      const users = recipients.get(entry.conversation) ?? new Set<string>();
      for (const alert of alerts) users.add(alert.user);
      recipients.set(entry.conversation, users);
    }
  }
  if (separate.size) {
    for (const item of staged.keys()) if (separate.has(item.scope.conversation)) staged.delete(item);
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
    result: Promise<Map<Request, Outcome>>;
  };
  const pending = new Map<string, Batch>();
  // Only a hot room should wait for its previous local projection before
  // borrowing another client. The database fences still order remote writers.
  const inFlight = new Map<string, Batch>();

  const lanes = (database.pool as { projectionLanes?: number }).projectionLanes ?? 0;
  function start(workspace: string, limit: number, publish: PublishPosts, key: string, room: string, lane?: number): Batch {
    const resources = new Set<string>();
    const items: Request[] = [];
    const previous = inFlight.get(room);
    const ready = previous ? previous.result.catch(() => undefined) : new Promise<void>(resolve => setImmediate(resolve));
    const result = ready.then(() => {
      const seal = () => {
        if (pending.get(key)?.items === items) pending.delete(key);
        return [...resources];
      };
      const project = publish.project;
      if (project) return scopedProjection(database, "chat", workspace, lane, seal, async (on, finish) => {
        const { outcomes, staged } = await preparePosts(on, workspace, items, limit);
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
        return outcomes;
      });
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
    const batch = { items, resources, publish, limit, result };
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
