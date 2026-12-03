import type { KnowledgePassage } from "@open-workspace/core/knowledge";

export const resourceJoin = "JOIN knowledge_resources m ON m.workspace_id=p.workspace_id AND m.resource_key=p.resource_key";

/** A sparse publication advances the source revision for every retained passage, including unmodified vectors. */
export function currentPassage(row: Record<string, unknown>): KnowledgePassage {
  const passage = JSON.parse(String(row.passage)) as KnowledgePassage;
  if (typeof row.passage_revision === "string") passage.revision = row.passage_revision;
  if (row.passage_updated_at != null) passage.updatedAt = Number(row.passage_updated_at);
  return passage;
}
