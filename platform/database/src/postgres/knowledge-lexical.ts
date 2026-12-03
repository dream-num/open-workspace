import type { ResourceRef } from "@open-workspace/core/resource";
import type { IndexCandidate, IndexQuery } from "@open-workspace/knowledge-server/repository";
import { currentPassage, passageFilters, resourceJoin, type Argument, type IndexSql } from "../knowledge.ts";

const words = `(SELECT string_agg(NULLIF(plainto_tsquery('simple',word)::text,''),' | ')::tsquery
  FROM jsonb_array_elements_text($2::jsonb) AS input(word))`;
interface Group { signature: string; first: string; score: number }

/** first_id is a lower bound even after deleting the group's original first passage. No unseen member
 * can precede this (score, first_id) pair. All scores come from PostgreSQL's original rank function. */
export async function lexicalRank(query: IndexQuery, sql: IndexSql): Promise<IndexCandidate[]> {
  if (query.limit <= 0 || !query.words.length || query.resources?.length === 0 && !query.includePlace) return [];
  let best: IndexCandidate[] = [];
  let previous: Group | undefined;
  const page = Math.max(16, Math.min(64, query.limit + 1));
  for (;;) {
    const marks: Argument[] = [query.workspace, JSON.stringify(query.words), page];
    if (previous) marks.push(previous.score, previous.first, previous.signature);
    const groups = (await sql.rows(`SELECT encode(signature,'hex') AS signature,first_id,score FROM (
      SELECT signature,first_id,0.5+0.5*ts_rank_cd(terms,q.query,32) AS score
      FROM knowledge_lexical_groups CROSS JOIN (SELECT ${words} AS query) q WHERE workspace_id=$1 AND terms @@ q.query
    ) hits ${previous ? "WHERE score<$4 OR (score=$4 AND (first_id,signature)>($5,decode($6,'hex')))" : ""}
    ORDER BY score DESC,first_id,signature LIMIT $3`, marks)).map(row => ({ signature: String(row.signature), first: String(row.first_id), score: Number(row.score) }));
    if (!groups.length) return best;
    const cutoff = best.length === query.limit ? best[best.length - 1].cursor : undefined;
    const active = groups.filter(g => !cutoff || g.score > cutoff.score || g.score === cutoff.score && g.first < cutoff.id);
    if (!active.length) return best;
    const values: Argument[] = [query.workspace, JSON.stringify(active), query.limit];
    const bind = (value: Argument) => "$" + values.push(value);
    const filters = passageFilters(query, bind, "$1", "postgres");
    if (query.after) {
      const score = bind(query.after.score), id = bind(query.after.id);
      filters.push(`(g.score<${score} OR (g.score=${score} AND p.id>${id}))`);
    }
    const rows = await sql.rows(`WITH ranked AS MATERIALIZED (
      SELECT member.id,g.score FROM jsonb_to_recordset($2::jsonb) AS g(signature text,score double precision)
      CROSS JOIN LATERAL (SELECT p.id FROM knowledge_passages p
        WHERE knowledge_word_signature(p.words)=decode(g.signature,'hex') AND ${filters.join(" AND ")}
        ORDER BY p.id LIMIT $3) member ORDER BY g.score DESC,member.id LIMIT $3
    ) SELECT p.passage,m.passage_revision,m.passage_updated_at,ranked.id,ranked.score FROM ranked
      JOIN knowledge_passages p ON p.workspace_id=$1 AND p.id=ranked.id ${resourceJoin}`, values);
    best.push(...rows.map(row => ({ cursor: { id: String(row.id), score: Number(row.score) }, passage: currentPassage(row) })));
    best.sort((a,b) => b.cursor.score-a.cursor.score || (a.cursor.id < b.cursor.id ? -1 : a.cursor.id > b.cursor.id ? 1 : 0));
    best = best.slice(0, query.limit);
    if (active.length < groups.length || groups.length < page) return best;
    previous = groups[groups.length - 1];
  }
}

/** Read source keys from the covering index. The source still authorizes and revision-checks each actual hit. */
export async function lexicalResourceKeys(query: IndexQuery, sql: IndexSql) {
  // Seek past the entire resource in the B-tree. A file with thousands of identical matching
  // passages costs one authorization check and one index seek, including when access is denied.
  const rows = await sql.rows(`WITH RECURSIVE sources(signature,resource_key) AS (
    SELECT g.signature,(SELECT p.resource_key FROM knowledge_passages p
      WHERE p.workspace_id=$1 AND knowledge_word_signature(p.words)=g.signature ORDER BY p.resource_key LIMIT 1)
    FROM knowledge_lexical_groups g WHERE g.workspace_id=$1 AND g.terms @@ ${words}
    UNION ALL
    SELECT s.signature,(SELECT p.resource_key FROM knowledge_passages p
      WHERE p.workspace_id=$1 AND knowledge_word_signature(p.words)=s.signature AND p.resource_key>s.resource_key ORDER BY p.resource_key LIMIT 1)
    FROM sources s WHERE s.resource_key IS NOT NULL
  ) SELECT eligible.resource_key,m.passage_revision FROM (SELECT DISTINCT resource_key FROM sources WHERE resource_key IS NOT NULL) eligible
    JOIN knowledge_resources m ON m.workspace_id=$1 AND m.resource_key=eligible.resource_key`, [query.workspace, JSON.stringify(query.words)]);
  return rows.map(row => {
    const [type, id, connection, key] = JSON.parse(String(row.resource_key)) as [string, string, string | null, string | null];
    const ref: ResourceRef = { workspace: query.workspace, type, id };
    if (connection !== null && key !== null) ref.source = { connection, id: key };
    return { resource: ref, revision: typeof row.passage_revision === "string" ? row.passage_revision : undefined };
  });
}
