import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
import { knowledgeEmbeddingUse } from "@open-workspace/core/knowledge";
import type { ModelService } from "@open-workspace/server-core/models";
import type { PassageVector } from "./repository.ts";

/** Model choice, fallback, queue priority and usage belong to Models. Lack of a permitted model leaves lexical search available. */
export async function passageVectors(models: Pick<ModelService, "embed"> | undefined, values: string[], context: ExecutionContext, signal?: AbortSignal,
  authorize?: () => Promise<void>): Promise<PassageVector[]> {
  if (!models || !values.length) return [];
  try {
    const { embeddings, source } = await models.embed({ use: knowledgeEmbeddingUse, values, includeSource: true,
      priority: context.actor.kind === "system" ? "batch" : "interactive", signal, authorize }, context);
    if (!source || embeddings.length !== values.length) return [];
    const size = embeddings[0]?.length;
    if (!size) return [];
    const vectors: PassageVector[] = [];
    for (let i = 0; i < values.length; i++) {
      const row = embeddings[i];
      if (!row || row.length !== size || !Array.from(row).every(Number.isFinite) || !row.some(value => value !== 0)) return [];
      vectors.push({ ...source, values: row });
    }
    return vectors;
  } catch (error) {
    signal?.throwIfAborted();
    if (isWorkspaceError(error) && ["not_configured", "not_enabled", "forbidden", "precondition_failed", "unavailable", "rate_limited", "unsupported"].includes(error.code)) return [];
    throw error;
  }
}
