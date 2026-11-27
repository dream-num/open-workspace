import type { ChatTargetRepository } from "@open-workspace/identity-server/chat-targets-repository";
import { createParameters, takenParameters, targetOf, targetStatements, updateParameters, type TargetRow } from "../chat-targets.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

export function postgresChatTargets(database: PostgresDatabase): ChatTargetRepository {
  const sql = targetStatements(index => "$" + index);
  return repositoryOf<ChatTargetRepository>(database, {
    async list(on, org) {
      return (await on.query<TargetRow>(sql.list, [org])).rows.map(targetOf);
    },
    async get(on, org, id) {
      const [row] = (await on.query<TargetRow>(sql.get, [org, id])).rows;
      return row && targetOf(row);
    },
    async create(on, row, shown) {
      return (await on.query(sql.create, createParameters(row, shown))).rowCount === 1;
    },
    async update(on, row, shown) {
      if ((await on.query(sql.taken, takenParameters(row, shown))).rowCount) return false;
      return (await on.query(sql.update, updateParameters(row, shown))).rowCount === 1;
    },
    async remove(on, org, id) {
      return (await on.query(sql.remove, [org, id])).rowCount === 1;
    },
  }, { lock: "chat_targets" });
}
