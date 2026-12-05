import type { ChatRepository } from "@open-workspace/chat-server/repository";
import { chatStatements, type Steps } from "../schema/chat.ts";
import { repositoryOf, type PostgresDatabase, type Queryable } from "./database.ts";

/** PostgreSQL numbers its placeholders; the statements are written with `?`, never inside a literal. */
const numbered = (sql: string) => { let count = 0; return sql.replace(/\?/g, () => `$${++count}`); };

/**
 * The organization a statement of Chat is about: its first argument, or the `workspace` of the entry it keeps. Every
 * row of Chat carries its organization, and every rule Chat keeps holds within one: the order of its messages
 * (`chat_counters`), each conversation's members, read positions and notifications, and every unique index begins
 * with it. So Chat's transactions take turns by organization rather than as one store (CAT-27, N6). Only
 * `workspaces()` names none, and reaches the whole store.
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
  return repositoryOf<ChatRepository>(database, statements as never, {
    lock: "chat", partOf: organizationOf, readJoins: ["memberships", "conversation", "activeConversations", "message", "conversationMembership"], joinMethods: ["claimUploadFolder", "incomingRule"],
  });
}
