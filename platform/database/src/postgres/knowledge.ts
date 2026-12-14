import { createHash } from "node:crypto";
import type { CandidateCursor, IndexQuery } from "@open-workspace/knowledge-server/repository";
import { currentPassage, knowledgeRepository, rankedPassages, resourceKey, usableVector, type Argument, type IndexSql } from "../knowledge.ts";
import { repositoryOf, withTransactionReads, type PostgresDatabase, type Queryable } from "./database.ts";
import { searchStore } from "../knowledge-search.ts";
import { installIndexPages } from "./index-pages.ts";
import { lexicalRank, lexicalResourceKeys } from "./knowledge-lexical.ts";

interface RankedPage { version: string; cursors: CandidateCursor[] }

/** Remember just the ranking, never passage contents or a caller's authorization decision. */
function lexicalPages() {
  const pages = new Map<string, RankedPage>();
  function remember(key: string, page: RankedPage) {
    pages.delete(key);
    pages.set(key, page);
    if (pages.size > 128) pages.delete(pages.keys().next().value!);
  }
  return async (query: IndexQuery, store: IndexSql) => {
    if (query.resources || query.limit > 100 || query.limit <= 0 || !query.words.length) return lexicalRank(query, store);
    const key = createHash("sha256").update(JSON.stringify([query.workspace, query.words, query.module, query.type,
      query.place && resourceKey(query.place), query.entities ? [query.entities.type ?? null] : null, query.about, query.entityType, query.field, query.person, query.from, query.to, query.after?.score, query.after?.id, query.limit])).digest("hex");
    const previous = pages.get(key);
    // Check the epoch and fetch the current contents in one statement snapshot. An absent or changed
    // epoch returns a state row even if the previous ranking had no hits. Its row version also
    // changes when a server running an earlier release publishes under its original reservation.
    const rows = await store.rows(`WITH epoch AS (
      SELECT COALESCE((SELECT generation::text||':'||xmin::text FROM knowledge_epochs WHERE workspace_id=$1),'empty') AS version
    )
    SELECT epoch.version,p.id,p.passage,m.passage_revision,m.passage_updated_at FROM epoch
      LEFT JOIN jsonb_array_elements_text($3::jsonb) WITH ORDINALITY AS requested(id,position) ON epoch.version=$2
      LEFT JOIN knowledge_passages p ON p.workspace_id=$1 AND p.id=requested.id
      LEFT JOIN knowledge_resources m ON m.workspace_id=p.workspace_id AND m.resource_key=p.resource_key ORDER BY requested.position`,
      [query.workspace, previous?.version ?? "", JSON.stringify(previous?.cursors.map(hit => hit.id) ?? [])]);
    const version = String(rows[0].version);
    if (previous?.version === version && previous.cursors.every((hit, i) => rows[i]?.id === hit.id)) {
      remember(key, previous);
      return previous.cursors.map((cursor, i) => ({ cursor: { ...cursor }, passage: currentPassage(rows[i]) }));
    }
    const hits = await lexicalRank(query, store);
    const cursors = hits.map(hit => ({ ...hit.cursor }));
    if (JSON.stringify(cursors).length <= 32_768) remember(key, { version, cursors });
    return hits;
  };
}

export function postgresKnowledge(database: PostgresDatabase) {
  const statements = {
    async rows(on: Queryable, source: string, values: Argument[]) { return (await on.query(source, values)).rows; },
    async write(on: Queryable, source: string, values: Argument[]) { await on.query(source, values); },
  };
  const sql = repositoryOf<IndexSql>(database, statements, { lock: "knowledge", reads: ["organization"] });
  type MappingSql = IndexSql & { atomically<T>(workspace: string, change: (inside: IndexSql) => Promise<T>): Promise<T> };
  const mappings = repositoryOf<MappingSql>(database, statements, { lock: "knowledge", reads: ["chat", "config", "organization"], readParts: ["chat"] });
  const lexical = lexicalPages();
  const repository = knowledgeRepository(sql, async (query, store) => {
    if (!usableVector(query.vector)) return lexical(query, store);
    // The deployment owns its extensions. Plain PostgreSQL still opens and can compare the same stored vectors.
    const vector = (await store.rows("SELECT to_regtype('vector') IS NOT NULL AS available", []))[0].available;
    return rankedPassages(store, query, "postgres", vector === true);
  }, "postgres", (workspace, write) => mappings.atomically(workspace, tx => withTransactionReads(database, () => write(tx))));
  // Publication SQL always binds the workspace first. The parent remains
  // exclusive for migrations, history, deletion and scope changes.
  const pages = repositoryOf<MappingSql>(database, statements, {
    lock: "knowledge", reads: ["organization"],
    partOf: (_method, args) => (args[1] as Argument[])[0] as string,
  });
  installIndexPages(repository, (workspace, change) => pages.atomically(workspace, change));
  // The access clock must advance in the same transaction as the grant.
  repository.refreshSearchAcl = searchStore(repositoryOf<IndexSql>(database, statements, { joins: true, lock: "knowledge" })).refreshSearchAcl;
  repository.lexicalResources = query => lexicalResourceKeys(query, sql);
  return repository;
}
