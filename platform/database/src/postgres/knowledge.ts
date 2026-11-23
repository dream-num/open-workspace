import { knowledgeRepository, rankedPassages, usableVector, type IndexSql } from "../knowledge.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

export function postgresKnowledge(database: PostgresDatabase) {
  const sql = repositoryOf<IndexSql>(database, {
    async rows(on, source, values) { return (await on.query(source, values)).rows; },
    async write(on, source, values) { await on.query(source, values); },
  });
  return knowledgeRepository(sql, async (query, store) => {
    // The deployment owns its extensions. Plain PostgreSQL still opens and can compare the same stored vectors.
    const vector = usableVector(query.vector) && (await store.rows("SELECT to_regtype('vector') IS NOT NULL AS available", []))[0].available;
    return rankedPassages(store, query, "postgres", vector ? "vector" : undefined);
  });
}
