import type { ChatRepository } from "@open-workspace/chat-server/repository";
import { chatStatements, type Steps } from "../schema/chat.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

/** Chat's repository on SQLite: the statements of schema/chat.ts, each query answered at once. */
export function sqliteChat(database: SqliteDatabase): ChatRepository {
  const prepared = new Map<string, ReturnType<SqliteDatabase["prepare"]>>();
  const statement = (sql: string) => prepared.get(sql) ?? prepared.set(sql, database.prepare(sql)).get(sql)!;
  function run<T>(steps: Steps<T>): T {
    let next = steps.next(undefined as never);
    while (!next.done) next = steps.next(statement(next.value.sql).all(...next.value.params) as Record<string, unknown>[]);
    return next.value;
  }
  const statements = Object.fromEntries(Object.entries(chatStatements).map(([name, make]) =>
    [name, (...input: unknown[]) => run((make as (...input: unknown[]) => Steps<unknown>)(...input))]));
  return repositoryOf<ChatRepository>(database, statements as never, { readJoins: ["memberships", "conversation", "activeConversations", "message", "conversationMembership", "activeConversationMemberships"], joinMethods: ["incomingRule"] });
}
