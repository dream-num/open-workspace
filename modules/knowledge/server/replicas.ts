import type { CallerSearchTokens } from "@open-workspace/server-core/authorization";
import type { SearchReplicas } from "@open-workspace/server-core/search-replicas";
import type { IndexQuery, KnowledgeRepository } from "./repository.ts";
import { hydrate, type RankingBackend } from "./ranker.ts";
import type { tantivy } from "./tantivy.ts";

const key = "knowledge.passages";
interface Request { query: IndexQuery; tokens?: CallerSearchTokens }
interface Hit { pid: string; revision: string; score: number }

/** The API owns the caller's tokens and re-reads every candidate under its original filters. */
export function replicaRanking(replicas: SearchReplicas, store: KnowledgeRepository, local: ReturnType<typeof tantivy>): RankingBackend {
  if (replicas.serving) {
    replicas.register<Request, Hit[]>(key, async ({ query, tokens }) => {
      const ranker = await local.ranker({ workspace: query.workspace }, tokens);
      if (!ranker) return;
      const candidates = await ranker.rank(query);
      return candidates.map(({ passage, cursor }) => ({ pid: passage.id, revision: passage.revision, score: cursor.score }));
    });
    return local;
  }
  return {
    async ranker({ workspace }, tokens) {
      return {
        id: "replicas:tantivy:v1",
        async rank(query) {
          if (query.workspace !== workspace) throw new Error("The search workspace changed.");
          const hits = await replicas.query<Hit[]>(key, { query: { ...query, vector: undefined }, tokens });
          if (!hits) throw new Error("No current search replica.");
          return hydrate(store, query, hits);
        },
      };
    },
  };
}
