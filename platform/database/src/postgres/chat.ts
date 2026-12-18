import type { ChatRepository, ChatWriteScope, StoredMember, StoredNotification } from "@open-workspace/chat-server/repository";
import { chatStatements, clearNotifications, conversationMemberRow, conversationMemberSelect, conversationRow, messageDetails, messageRow, providerEventRow, writeRead, type Steps } from "../schema/chat.ts";
import { activityReader, providerReader, timelineReader } from "./chat-activity.ts";
import { appendWithNotifications, orderedPosts, orderedProviderMessages } from "./chat-posts.ts";
import { orderedReads } from "./chat-reads.ts";
import { roleInputs } from "./role-inputs.ts";
import { credentialReads, primaryBatch } from "./credential-reads.ts";
import { repositoryOf, type PostgresDatabase, type Queryable } from "./database.ts";

/** PostgreSQL numbers its placeholders; the statements are written with `?`, never inside a literal. */
const numbered = (sql: string) => { let count = 0; return sql.replace(/\?/g, () => `$${++count}`); };

/**
 * The organization a statement of Chat is about: its first argument, or the `workspace` of the entry it keeps. Every
 * row of Chat carries its organization, and every rule Chat keeps holds within one: the order of its messages
 * (`chat_counters`), each conversation's members, read positions and notifications, and every unique index begins
 * with it. General writers exclude all scoped writers within that organization (CAT-27, N6). Both
 * `workspaces()` and `providerSearchHeads()` name none, and reaches the whole store.
 */
export function organizationOf(_method: string, input: readonly unknown[]): string | undefined {
  const [first] = input;
  if (typeof first === "string") return first;
  const workspace = (first as { workspace?: unknown } | null | undefined)?.workspace;
  return typeof workspace === "string" ? workspace : undefined;
}

/** Chat's repository on PostgreSQL: the statements of schema/chat.ts, each query awaited in turn. */
export function postgresChat(database: PostgresDatabase): ChatRepository {
  const cache = new Map<string, string>();
  async function run<T>(on: Queryable, steps: Steps<T>): Promise<T> {
    let next = steps.next(undefined as never);
    while (!next.done) {
      const { sql, params } = next.value;
      const text = cache.get(sql) ?? cache.set(sql, numbered(sql)).get(sql)!;
      next = steps.next((await on.query(text, params)).rows);
    }
    return next.value;
  }
  const statements = Object.fromEntries(Object.entries(chatStatements).map(([name, make]) =>
    [name, (on: Queryable, ...input: unknown[]) => run(on, (make as (...input: unknown[]) => Steps<unknown>)(...input))]));
  // The transaction already holds the provider stream or the entire organization. Keep the counter and its event in
  // one round trip, with no sequence consumed on retry and no sequence visible before commit.
  const appendProviderMessage = async (on: Queryable, entry: Parameters<ChatRepository["appendProviderMessage"]>[0]) => {
    const { rows } = await on.query(`WITH existing AS (
        SELECT * FROM chat_provider_events WHERE workspace_id = $1 AND tx_key = $2
      ), advanced AS (
        INSERT INTO chat_provider_counters (workspace_id, value)
        SELECT $1, 1 WHERE NOT EXISTS (SELECT 1 FROM existing)
        ON CONFLICT (workspace_id) DO UPDATE SET value = chat_provider_counters.value + 1 RETURNING value
      ), appended AS (
        INSERT INTO chat_provider_events
          (workspace_id, seq, room_id, event_id, tx_key, event_type, sender, target_event_id, at, payload, search_text, redacted_at)
        SELECT $1, value, $3, $4, $2, 'message', $5, $6, $7, $8, $9, $10 FROM advanced RETURNING *
      ) SELECT * FROM existing UNION ALL SELECT * FROM appended`,
    [entry.workspace, entry.txKey, entry.room, entry.eventId, entry.sender, entry.target, entry.at,
      JSON.stringify(entry.payload), entry.searchText, entry.redactedAt]);
    return providerEventRow(rows[0]);
  };
  const pageDetails = (on: Queryable, workspace: string, user: string, ids: string[]) => run(on, messageDetails(workspace, user, ids, "postgres"));
  type Append = NonNullable<ChatRepository["appendWithNotifications"]>;
  const appendPlainMessage = async (on: Queryable, entry: Parameters<Append>[0], at: number) => {
    return (await appendWithNotifications(on, entry, at, [])).position;
  };
  const acknowledgeRead = async (on: Queryable, ...input: Parameters<ChatRepository["acknowledgeRead"]>) => {
    const [entry, share] = input;
    const mark = writeRead(entry, share);
    const clear = clearNotifications(entry.workspace, entry.user, entry.conversation, entry.thread, entry.position, entry.at);
    // The UPDATE depends on RETURNING. A stale device cannot dismiss a later notification.
    const { rows } = await on.query(numbered(`WITH moved AS (${mark.sql}),
      cleared AS (${clear.sql} AND EXISTS (SELECT 1 FROM moved))
      SELECT position FROM moved`), [...mark.params, ...clear.params]);
    return rows.length > 0;
  };
  // An undecorated page otherwise needs separate card and thread lookups. Presence alone
  // never grants visibility. The regular readers still enforce history and expiry.
  type Features = Awaited<ReturnType<NonNullable<ChatRepository["pageFeatures"]>>>;
  type Page = { room: string; user: string; messages: string[] };
  const features = primaryBatch(database.primary, async (on, workspace, pages: Page[]) => {
    const rooms: string[] = [], people: string[] = [], messages: string[] = [], indexes: number[] = [];
    for (const [index, page] of pages.entries()) {
      for (const message of page.messages) {
        rooms.push(page.room);
        people.push(page.user);
        messages.push(message);
        indexes.push(index);
      }
    }
    // The empty thread is the main timeline. With few replies the planner
    // can otherwise scan every root for each page of unknown message ids.
    const { rows } = await on.query<Features & { ordinal: number }>(`SELECT asked.ordinal,
      EXISTS (SELECT 1 FROM chat_messages WHERE workspace_id = $1 AND conversation_id = asked.room
        AND thread_id > '' AND thread_id = ANY(asked.ids)) AS replies,
      EXISTS (SELECT 1 FROM chat_thread_resolutions WHERE workspace_id = $1 AND thread_id = ANY(asked.ids)) AS resolutions,
      EXISTS (SELECT 1 FROM chat_follows WHERE workspace_id = $1 AND conversation_id = asked.room AND user_id = asked.person AND thread_id = ANY(asked.ids)) AS follows,
      EXISTS (SELECT 1 FROM chat_reactions WHERE workspace_id = $1 AND message_id = ANY(asked.ids)) AS reactions,
      EXISTS (SELECT 1 FROM chat_starred_messages WHERE workspace_id = $1 AND person_id = asked.person AND message_id = ANY(asked.ids)) AS stars,
      EXISTS (SELECT 1 FROM chat_polls WHERE workspace_id = $1 AND message_id = ANY(asked.ids)) AS polls,
      EXISTS (SELECT 1 FROM chat_surveys WHERE workspace_id = $1 AND message_id = ANY(asked.ids)) AS surveys,
      EXISTS (SELECT 1 FROM chat_agent_meetings WHERE workspace_id = $1 AND poll_message_id = ANY(asked.ids)) AS meetings,
      EXISTS (SELECT 1 FROM chat_forward_deliveries WHERE workspace_id = $1 AND message_id = ANY(asked.ids)) AS forwards
      FROM (SELECT ordinal, room, person, array_agg(id) AS ids
        FROM unnest($2::text[], $3::text[], $4::text[], $5::integer[]) AS items(room, person, id, ordinal)
        GROUP BY ordinal, room, person) asked`, [workspace, rooms, people, messages, indexes]);
    return new Map(rows.map(({ ordinal, ...flags }) => [pages[ordinal], flags]));
  });
  const pageFeatures = async (on: Queryable, workspace: string, room: string, user: string, messages: string[]) => {
    if (!messages.length) return { replies: false, resolutions: false, follows: false, reactions: false, stars: false,
      polls: false, surveys: false, meetings: false, forwards: false };
    const page = { room, user, messages };
    return (await features(on, workspace, page)).get(page)!;
  };
  type Roles = Awaited<ReturnType<ChatRepository["readerRoles"]>>;
  type Readers = { conversation: string; users: string[] };
  const largeRoles = roleInputs<StoredMember["role"]>(database.primary, "conversation");
  async function roleList(on: Queryable, workspace: string, { conversation, users }: Readers) {
    if (users.length > 32) return largeRoles(on, workspace, users, conversation);
    const roles: Roles = new Map();
    if (!users.length) return roles;
    const { rows } = await on.query(`SELECT user_id, role FROM chat_members
      WHERE workspace_id = $1 AND conversation_id = $2 AND state = 'active' AND user_id = ANY($3::text[])`,
    [workspace, conversation, users]);
    for (const row of rows) roles.set(row.user_id, row.role);
    return roles;
  }
  const collectReaders = primaryBatch(database.primary, async (on, workspace, requests: Readers[]) => {
    const results = new Map<Readers, Roles>();
    if (requests.length === 1) {
      results.set(requests[0], await roleList(on, workspace, requests[0]));
      return results;
    }
    const rooms: string[] = [], people: string[] = [], ordinals: number[] = [];
    for (const [i, request] of requests.entries()) {
      results.set(request, new Map());
      for (const user of request.users) {
        rooms.push(request.conversation);
        people.push(user);
        ordinals.push(i);
      }
    }
    const { rows } = await on.query(`SELECT asked.ordinal, m.user_id, m.role
      FROM unnest($2::text[], $3::text[], $4::integer[]) AS asked(room, person, ordinal)
      JOIN chat_members m ON m.workspace_id = $1 AND m.conversation_id = asked.room
        AND m.user_id = asked.person AND m.state = 'active'`, [workspace, rooms, people, ordinals]);
    for (const row of rows) results.get(requests[row.ordinal])!.set(row.user_id, row.role);
    return results;
  });
  async function readerRoles(on: Queryable, workspace: string, conversation: string, users: string[]) {
    const request = { conversation, users };
    if (!users.length || users.length > 32 || on !== database.primary) return roleList(on, workspace, request);
    return (await collectReaders(on, workspace, request)).get(request)!;
  }
  // Batch only simultaneous point lookups. Each caller decodes its own
  // object and each transaction still reads through its own connection.
  const rooms = credentialReads(database.primary, async (on, workspace, ids) => {
    const { rows } = await on.query("SELECT * FROM chat_conversations WHERE workspace_id = $1 AND id = ANY($2::text[])", [workspace, ids]);
    return new Map(rows.map(row => [row.id, row]));
  });
  const messages = primaryBatch(database.primary, async (on, workspace, groups: string[][]) => {
    const ids = [...new Set(groups.flat())];
    const { rows } = await on.query("SELECT * FROM chat_messages WHERE workspace_id = $1 AND id = ANY($2::text[])", [workspace, ids]);
    return new Map(rows.map(row => [row.id, row]));
  });
  const memberships = credentialReads(database.primary, async (on, workspace, keys) => {
    const pairs = keys.map(key => JSON.parse(key) as [string, string]);
    const { rows } = await on.query(`${conversationMemberSelect}
      JOIN unnest($2::text[], $3::text[]) AS asked(room, person) ON c.id = asked.room AND m.user_id = asked.person
      WHERE c.workspace_id = $1`, [workspace, pairs.map(([room]) => room), pairs.map(([, user]) => user)]);
    return new Map(rows.map(row => [JSON.stringify([row.id, row.user_id]), row]));
  });
  async function conversation(on: Queryable, workspace: string, id: string) {
    const row = await rooms(on, workspace, id);
    return row && conversationRow(row);
  }
  async function message(on: Queryable, workspace: string, id: string) {
    const row = (await messages(on, workspace, [id])).get(id);
    return row && messageRow(row);
  }
  async function messagesById(on: Queryable, workspace: string, ids: string[]) {
    if (on !== database.primary || ids.length > 16) return run(on, chatStatements.messagesById(workspace, ids));
    if (!ids.length) return [];
    const rows = await messages(on, workspace, ids);
    return [...new Set(ids)].flatMap(id => {
      const row = rows.get(id);
      return row ? [messageRow(row)] : [];
    }).sort((a, b) => a.position - b.position);
  }
  // After a send, recheck access and the current projection in one primary
  // snapshot. Keep different callers, rooms and messages distinct in a batch.
  const memberMessages = credentialReads(database.primary, async (on, workspace, keys) => {
    const requests = keys.map(key => JSON.parse(key) as [string, string, string]);
    const { rows } = await on.query(`SELECT asked.ordinal, membership.*, post.id IS NULL AS missing,
        CASE WHEN post.conversation_id = asked.room THEN row_to_json(post) END AS post
      FROM unnest($2::text[], $3::text[], $4::text[]) WITH ORDINALITY AS asked(room, person, message, ordinal)
      JOIN (${conversationMemberSelect} WHERE c.workspace_id = $1) AS membership
        ON membership.id = asked.room AND membership.user_id = asked.person
      LEFT JOIN chat_messages post ON post.workspace_id = $1 AND post.id = asked.message
        AND membership.state = 'active'`,
    [workspace, requests.map(r => r[0]), requests.map(r => r[1]), requests.map(r => r[2])]);
    return new Map(rows.map(row => [keys[Number(row.ordinal) - 1], row]));
  });
  async function conversationMembership(on: Queryable, workspace: string, id: string, user: string, requested?: string) {
    if (requested !== undefined) {
      const row = await memberMessages(on, workspace, JSON.stringify([id, user, requested]));
      return row && { ...conversationMemberRow(row), ...(row.post && { message: messageRow(row.post) }),
        ...(row.missing && row.state === "active" && { messageMissing: true as const }) };
    }
    const row = await memberships(on, workspace, JSON.stringify([id, user]));
    return row && conversationMemberRow(row);
  }
  async function activeConversationMemberships(on: Queryable, workspace: string, user: string, ids?: string[]) {
    if (ids?.length !== 1) return run(on, chatStatements.activeConversationMemberships(workspace, user, ids));
    const entry = await conversationMembership(on, workspace, ids[0], user);
    return entry?.member.state === "active" && entry.conversation.deletedAt === undefined ? [entry] : [];
  }
  const all = { ...statements, ...providerReader(database.primary), activitySnapshot: activityReader(database.primary),
    timeline: timelineReader(database.primary, (on, ...args) => run(on, chatStatements.timeline(...args))),
    messageDetails: pageDetails, conversation, message, messagesById, conversationMembership, activeConversationMemberships,
    appendProviderMessage, appendPlainMessage, appendWithNotifications, acknowledgeRead, pageFeatures, readerRoles };
  const repository = repositoryOf<ChatRepository>(database, all as never, {
    lock: "chat", partOf: organizationOf, readJoins: ["memberships", "conversation", "activeConversations", "message", "conversationMembership", "activeConversationMemberships"], joinMethods: ["incomingRule"],
  });
  repository.orderedRead = orderedReads(database);
  repository.orderedPost = orderedPosts(database);
  repository.orderedProviderMessage = orderedProviderMessages(database, appendProviderMessage);
  // Construct a limited repository for each scope. No membership, unrelated message or
  // configuration mutation is reachable with only a shared organization lock.
  repository.scoped = (workspace, scope, change) => {
    // Different readers update disjoint rows. Keep the conversation shared against posts
    // and serialize devices of one member across timelines and across API processes.
    const resources = scope.kind === "read"
      ? [{ shared: "conversation:" + scope.conversation }, JSON.stringify(["reader", scope.conversation, scope.user])]
      : scope.kind === "stream" || scope.kind === "checkpoint" ? [scope.kind] : ["conversation:" + scope.conversation];
    if (scope.kind === "post") resources.push("message:" + scope.message, "event:" + scope.event);
    const methods = scope.kind === "stream" ? { appendProviderMessage }
      : scope.kind === "checkpoint" ? { stream: statements.stream, putStream: statements.putStream }
      : scope.kind === "read" ? {
        receiptPreference: statements.receiptPreference, putRead: statements.putRead, readNotifications: statements.readNotifications, acknowledgeRead,
      } : {
        directBlocks: statements.directBlocks, conversation: statements.conversation, hasMessage: statements.hasMessage, projectionMembers: statements.projectionMembers,
        nextPosition: statements.nextPosition, activeMemberIds: statements.activeMemberIds, appendPlainMessage, appendWithNotifications,
        addNotifications: statements.addNotifications,
      };
    return repositoryOf<ChatRepository>(database, methods as never, {
      lock: "chat", resources,
      partOf(method, input) {
        if (organizationOf(method, input) !== workspace || !inScope(scope, method, input)) {
          throw new Error(`Chat statement ${method} is outside the declared write scope.`);
        }
        return workspace;
      },
    }).atomically(workspace, change);
  };
  return repository;
}

function inScope(scope: ChatWriteScope, method: string, input: readonly unknown[]): boolean {
  const [first, second, third] = input;
  if (scope.kind === "checkpoint") return method === "stream" || method === "putStream";
  if (scope.kind === "stream") return method === "appendProviderMessage" && (first as { txKey: string }).txKey === scope.transaction;
  if (scope.kind === "read") {
    if (method === "receiptPreference") return second === scope.user;
    if (method === "readNotifications") return second === scope.user && third === scope.conversation;
    const entry = first as { user: string; conversation: string };
    return (method === "putRead" || method === "acknowledgeRead") && entry.user === scope.user && entry.conversation === scope.conversation;
  }
  switch (method) {
    case "conversation": case "projectionMembers": case "activeMemberIds": return second === scope.conversation;
    case "directBlocks": return !!scope.sender && second === scope.sender;
    case "hasMessage": return second === scope.message && third === scope.event;
    // The counter's row lock is kept through commit. A reader can never step past a pending lower position.
    case "nextPosition": return true;
    case "appendWithNotifications": case "appendPlainMessage": {
      const entry = first as { conversation: string; id: string; eventId: string };
      return entry.conversation === scope.conversation && entry.id === scope.message && entry.eventId === scope.event;
    }
    case "addNotifications": return (second as StoredNotification[]).every(row => row.conversation === scope.conversation && row.message === scope.message);
    default: return false;
  }
}
