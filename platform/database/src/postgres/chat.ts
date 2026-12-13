import type { ChatRepository } from "@open-workspace/chat-server/repository";
import { chatStatements, messageDetails, providerEventRow, type Steps } from "../schema/chat.ts";
import { repositoryOf, type PostgresDatabase, type Queryable } from "./database.ts";

/** PostgreSQL numbers its placeholders; the statements are written with `?`, never inside a literal. */
const numbered = (sql: string) => { let count = 0; return sql.replace(/\?/g, () => `$${++count}`); };

/**
 * The organization a statement of Chat is about: its first argument, or the `workspace` of the entry it keeps. Every
 * row of Chat carries its organization, and every rule Chat keeps holds within one: the order of its messages
 * (`chat_counters`), each conversation's members, read positions and notifications, and every unique index begins
 * with it. So Chat's transactions take turns by organization rather than as one store (CAT-27, N6).
 * `workspaces()` and `providerSearchHeads()` reach the whole store.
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
  // The transaction already holds the organization's lock. Keep the counter and its event in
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
  return repositoryOf<ChatRepository>(database, { ...statements, appendProviderMessage, messageDetails: pageDetails } as never, {
    lock: "chat", partOf: organizationOf, readJoins: ["memberships", "conversation", "activeConversations", "message", "conversationMembership", "activeConversationMemberships"], joinMethods: ["incomingRule"],
  });
}
