import { load } from "sqlite-vec";
import { knowledgeRepository, rankedPassages, usableVector, type Argument, type IndexSql, type Row } from "../knowledge.ts";
import { repositoryOf, withTransactionReads, type SqliteDatabase } from "./database.ts";

export function sqliteKnowledge(database: SqliteDatabase) {
  // SQLite binds positional placeholders in appearance order; the shared queries can reuse a numbered PostgreSQL parameter.
  function statement(sql: string, values: Argument[]) {
    const args: Argument[] = [];
    const source = sql.replace(/\$(\d+)/g, (_, index: string) => { args.push(values[Number(index) - 1]); return "?"; });
    return { query: database.prepare(source), args };
  }
  const sql = repositoryOf<IndexSql>(database, {
    rows(source, values) {
      const { query, args } = statement(source, values);
      return query.all(...args) as Row[];
    },
    write(source, values) {
      const { query, args } = statement(source, values);
      query.run(...args);
    },
  });
  let vectorsLoaded = false;
  return knowledgeRepository(sql, (query, store) => {
    if (usableVector(query.vector) && !vectorsLoaded) { load(database); vectorsLoaded = true; }
    return rankedPassages(store, query, "sqlite");
  }, "sqlite", (_workspace, write) => sql.atomically(tx => withTransactionReads(database, () => write(tx))));
}
