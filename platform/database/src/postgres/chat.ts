import type { ChatRepository } from "@open-workspace/chat-server/repository";
import { chatStatements, type Steps } from "../schema/chat.ts";
import { repositoryOf, type PostgresDatabase, type Queryable } from "./database.ts";

/** PostgreSQL numbers its placeholders; the statements are written with `?`, never inside a literal. */
const numbered = (sql: string) => { let count = 0; return sql.replace(/\?/g, () => `$${++count}`); };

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
  return repositoryOf<ChatRepository>(database, statements as never, { lock: "chat", readJoins: ["memberships", "conversation"], joinMethods: ["claimUploadFolder"] });
}
