import type { ExecutionContext } from "@open-workspace/core/context";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { Authorization, CallerSearchTokens } from "@open-workspace/server-core/authorization";
import type { IndexCandidate, IndexQuery, KnowledgeRepository } from "./repository.ts";

export interface KeywordRanker {
  /** Bound into the signed cursor. Scores from different backends are incomparable. */
  id: string;
  rank(query: IndexQuery): Promise<IndexCandidate[]>;
}

export interface RankingBackend {
  ranker(context: ExecutionContext, tokens?: CallerSearchTokens): Promise<KeywordRanker | KeywordRanker[] | undefined>;
}

export const placeKey = (ref: ResourceRef) => JSON.stringify([ref.type, ref.id, ref.source?.connection, ref.source?.id]);

export async function projection(authorization: Authorization | undefined, resource: ResourceRef) {
  return await authorization?.indexTokensFor?.(resource) ?? { allow: ["public:any"], labels: [] };
}

export function searchRankers(authorization: Authorization | undefined, ...backends: RankingBackend[]) {
  return {
    async rankers(context: ExecutionContext) {
      const tokens = await authorization?.callerTokensFor?.(context);
      const available: KeywordRanker[] = [];
      for (const backend of backends) {
        const ranker = await backend.ranker(context, tokens).catch(() => undefined);
        if (Array.isArray(ranker)) available.push(...ranker);
        else if (ranker) available.push(ranker);
      }
      return available;
    },
  };
}

/** External indexes return untrusted identifiers. Reapply the scope and revision before source authorization. */
export async function hydrate(store: KnowledgeRepository, query: IndexQuery, hits: { pid: string; score: number; revision: string }[],
  revisionOf = (value: string) => value) {
  const rows = await store.searchPassages(query.workspace, hits.map(hit => hit.pid), query);
  const current = new Map(rows.map(row => [row.passage.id, row]));
  const candidates: IndexCandidate[] = [];
  for (const { pid, score, revision } of hits) {
    const row = current.get(pid);
    if (!row || revisionOf(row.passage.revision) !== revision) continue;
    if (query.words.length && !row.words.split(" ").some(term => query.words.includes(term))) continue;
    candidates.push({ passage: row.passage, cursor: { score, id: pid } });
  }
  return candidates;
}

/** Re-rank a fixed prefix once per request. Continue in the database beyond it so an unreadable
 * prefix cannot hide later matches. SQL scores sum cosine and a normalized lexical score (at most 2). */
export function hybrid(store: KnowledgeRepository, ranker: KeywordRanker) {
  let prefix: IndexCandidate[] | undefined;
  const reranked = new Set<string>();
  return async (query: IndexQuery) => {
    if (!prefix) {
      const window = { ...query, after: undefined, limit: 500 };
      const lists = await Promise.all([ranker.rank({ ...window, vector: undefined }), store.search({ ...window, words: [] })]);
      const fused = new Map<string, IndexCandidate>();
      for (const list of lists) {
        list.forEach(({ passage }, index) => {
          const score = (fused.get(passage.id)?.cursor.score ?? 3) + 1 / (61 + index);
          fused.set(passage.id, { passage, cursor: { score, id: passage.id } });
          reranked.add(passage.id);
        });
      }
      prefix = [...fused.values()].sort((a, b) => b.cursor.score - a.cursor.score || a.cursor.id.localeCompare(b.cursor.id));
    }
    const { after } = query;
    const page = prefix.filter(({ cursor }) => !after || cursor.score < after.score || cursor.score === after.score && cursor.id > after.id).slice(0, query.limit);
    let tail = after && after.score < 3 ? after : undefined;
    while (page.length < query.limit) {
      const limit = Math.max(query.limit - page.length, 100);
      const rows = await store.search({ ...query, after: tail, limit });
      for (const hit of rows) {
        if (!reranked.has(hit.passage.id)) page.push(hit);
        if (page.length === query.limit) break;
      }
      if (rows.length < limit) break;
      tail = rows.at(-1)!.cursor;
    }
    return page;
  };
}
