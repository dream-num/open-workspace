import { searchStore } from "../knowledge-search.ts";
import { load } from "sqlite-vec";
import { knowledgeRepository, rankedPassages, resourceRevision, sqliteMatch, usableVector, type Argument, type IndexSql, type Row } from "../knowledge.ts";
import { repositoryOf, withTransactionReads, type SqliteDatabase } from "./database.ts";

export function sqliteKnowledge(database: SqliteDatabase) {
  // SQLite binds positional placeholders in appearance order; the shared queries can reuse a numbered PostgreSQL parameter.
  function statement(sql: string, values: Argument[]) {
    const args: Argument[] = [];
    const source = sql.replace(/\$(\d+)/g, (_, index: string) => { args.push(values[Number(index) - 1]); return "?"; });
    return { query: database.prepare(source), args };
  }
  const statements = {
    rows(source: string, values: Argument[]) {
      const { query, args } = statement(source, values);
      return query.all(...args) as Row[];
    },
    write(source: string, values: Argument[]) {
      const { query, args } = statement(source, values);
      query.run(...args);
    },
  };
  const sql = repositoryOf<IndexSql>(database, statements);
  let vectorsLoaded = false;
  const repository = knowledgeRepository(sql, (query, store) => {
    if (usableVector(query.vector) && !vectorsLoaded) { load(database); vectorsLoaded = true; }
    return rankedPassages(store, query, "sqlite");
  }, "sqlite", (_workspace, write) => sql.atomically(tx => withTransactionReads(database, () => write(tx))));
  // The access clock must advance in the same transaction as the grant.
  repository.refreshSearchAcl = searchStore(repositoryOf<IndexSql>(database, statements, { joins: true })).refreshSearchAcl;
  repository.lexicalResources = async query => {
    const values = [query.workspace, sqliteMatch(query.words)];
    const module = query.module ? " AND p.module=$" + values.push(query.module) : "";
    const rows = await sql.rows(`SELECT DISTINCT p.resource_key,m.passage_revision FROM knowledge_fts JOIN knowledge_passages p ON p.rowid=knowledge_fts.rowid
      JOIN knowledge_resources m ON m.workspace_id=p.workspace_id AND m.resource_key=p.resource_key
      WHERE p.workspace_id=$1 AND knowledge_fts MATCH $2${module}`, values);
    return rows.map(row => resourceRevision(query.workspace, row));
  };
  return repository;
}
