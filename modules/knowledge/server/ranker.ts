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
  ranker(context: ExecutionContext, tokens?: CallerSearchTokens): Promise<KeywordRanker | undefined>;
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
        if (ranker) available.push(ranker);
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

/** Keep both candidate sets bounded and independent of the page size, so RRF order is stable across pages. */
export async function hybrid(store: KnowledgeRepository, ranker: KeywordRanker, query: IndexQuery) {
  const window = { ...query, after: undefined, limit: 500 };
  const results = await Promise.all([ranker.rank({ ...window, vector: undefined }), store.search({ ...window, words: [] })]);
  const fused = new Map<string, IndexCandidate>();
  for (const list of results) {
    list.forEach(({ passage }, index) => {
      const score = (fused.get(passage.id)?.cursor.score ?? 0) + 1 / (61 + index);
      fused.set(passage.id, { passage, cursor: { score, id: passage.id } });
    });
  }
  const { after } = query;
  return [...fused.values()].filter(({ cursor }) => !after || cursor.score < after.score || cursor.score === after.score && cursor.id > after.id)
    .sort((a, b) => b.cursor.score - a.cursor.score || a.cursor.id.localeCompare(b.cursor.id)).slice(0, query.limit);
}
