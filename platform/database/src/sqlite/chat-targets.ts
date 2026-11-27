import type { ChatTargetRepository } from "@open-workspace/identity-server/chat-targets-repository";
import { createParameters, takenParameters, targetOf, targetStatements, updateParameters, type TargetRow } from "../chat-targets.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqliteChatTargets(database: SqliteDatabase): ChatTargetRepository {
  const sql = targetStatements(index => "?" + index);
  const list = database.prepare(sql.list), get = database.prepare(sql.get), create = database.prepare(sql.create);
  const taken = database.prepare(sql.taken), update = database.prepare(sql.update), remove = database.prepare(sql.remove);
  return repositoryOf<ChatTargetRepository>(database, {
    list: org => (list.all(org) as unknown as TargetRow[]).map(targetOf),
    get(org, id) {
      const row = get.get(org, id) as TargetRow | undefined;
      return row && targetOf(row);
    },
    create: (row, shown) => create.run(...createParameters(row, shown)).changes === 1,
    update(row, shown) {
      if (taken.get(...takenParameters(row, shown))) return false;
      return update.run(...updateParameters(row, shown)).changes === 1;
    },
    remove: (org, id) => remove.run(org, id).changes === 1,
  });
}
