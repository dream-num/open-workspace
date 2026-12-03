import type { CandidateCursor, IndexCandidate, IndexQuery } from "@open-workspace/knowledge-server/repository";
import { currentPassage, passageFilters, resourceJoin, resourceRevision, type Argument, type IndexSql } from "../knowledge.ts";

const words = `(SELECT string_agg(NULLIF(plainto_tsquery('simple',word)::text,''),' | ')::tsquery
  FROM jsonb_array_elements_text($2::jsonb) AS input(word))`;
interface Group { signature: string; first: string; score: number }

function canPrecede(group: Group, cutoff: CandidateCursor) {
  return group.score > cutoff.score || group.score === cutoff.score && group.first < cutoff.id;
}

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
    const active = groups.filter(group => !cutoff || canPrecede(group, cutoff));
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
        WHERE p.word_signature=decode(g.signature,'hex') AND ${filters.join(" AND ")}
        ORDER BY p.id LIMIT $3) member ORDER BY g.score DESC,member.id LIMIT $3
    ) SELECT p.passage,m.passage_revision,m.passage_updated_at,ranked.id,ranked.score FROM ranked
      JOIN knowledge_passages p ON p.workspace_id=$1 AND p.id=ranked.id ${resourceJoin}`, values);
    best.push(...rows.map(row => ({ cursor: { id: String(row.id), score: Number(row.score) }, passage: currentPassage(row) })));
    best.sort((a,b) => b.cursor.score-a.cursor.score || (a.cursor.id < b.cursor.id ? -1 : a.cursor.id > b.cursor.id ? 1 : 0));
    best = best.slice(0, query.limit);
    previous = groups[groups.length - 1];
    // Remaining groups have an equal or worse bound. The last actual result proves when another ranking scan is unnecessary.
    if (groups.length < page || best.length === query.limit && !canPrecede(previous, best[best.length - 1].cursor)) return best;
  }
}

/** Unknown or very large source vocabularies are included. Every hit still passes the original live source check. */
export async function lexicalResourceKeys(query: IndexQuery, sql: IndexSql) {
  const values: Argument[] = [query.workspace, JSON.stringify(query.words)];
  const module = query.module ? " AND m.module=$" + values.push(query.module) : "";
  const sources = `SELECT m.resource_key,m.passage_revision FROM knowledge_resources m
    WHERE m.workspace_id=$1 AND m.module IS NOT NULL${module}`;
  // The two sets are disjoint. The known-vocabulary branch can use the GIN index without reading every source's terms.
  const rows = await sql.rows(`${sources} AND m.term_counts IS NULL
    UNION ALL ${sources} AND m.lexical_terms @@ ${words}`, values);
  return rows.map(row => resourceRevision(query.workspace, row));
}
