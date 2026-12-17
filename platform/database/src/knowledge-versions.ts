import { storeRoles } from "@open-workspace/core/cluster";
import type { ResourceIndex } from "@open-workspace/knowledge-server/repository";
import type { IndexSql } from "./knowledge.ts";

type Publication = {
  workspace: string;
  key: string;
  generation: number;
  version: string | null;
  validFrom: number;
  recordedAt: number;
  repeated: boolean;
  sparse: boolean;
};

/** An old worker would delete the rows an unchanged historical passage still needs. */
export async function compatibleWriters(tx: IndexSql) {
  // Acquire the same table lock the INSERT will take before reading the roster. Publishers can
  // run together, but an old node must finish its compatibility check before we read its state.
  await tx.write("LOCK TABLE knowledge_document_versions IN ROW EXCLUSIVE MODE", []);
  const [older] = await tx.rows(`SELECT 1 FROM cluster_nodes WHERE state IN ('active','draining')
    AND storage_revision<861 AND roles::jsonb ?| ARRAY(SELECT jsonb_array_elements_text($1::jsonb)) LIMIT 1`,
  [JSON.stringify(storeRoles)]);
  return !older;
}

/**
 * A content row covers [first_generation, until_generation). Edits advance a single document
 * head. Only retiring rows need copying. A still-live row can also serve earlier retained heads.
 * The workspace epoch serializes publications, independently of source or wall-clock timestamps.
 */
export async function publishDocumentVersion(tx: IndexSql, index: ResourceIndex | undefined, publication: Publication, engine: "sqlite" | "postgres") {
  const { workspace, key, generation, version, validFrom, recordedAt, repeated } = publication;
  const coordinates = [workspace, key];
  const [head] = await tx.rows(
    "SELECT generation,document_version,version_valid_from FROM knowledge_document_versions WHERE workspace_id=$1 AND resource_key=$2 AND version_valid_to IS NULL",
    coordinates,
  );
  if (!head && repeated) {
    // A pre-migration checkpoint (or a single-passage bulk publication) still owns its original
    // record time. Leave it intact until there is a real edit to adopt into sparse history.
    const [current] = await tx.rows(`SELECT document_version,version_valid_from FROM knowledge_passages
      WHERE workspace_id=$1 AND resource_key=$2 LIMIT 1`, coordinates);
    if (current?.document_version === version && Number(current.version_valid_from) === validFrom) return true;
  }
  if (head) {
    const newVersion = index && version && head.document_version !== version;
    if (newVersion) {
      await tx.write(`UPDATE knowledge_document_versions SET version_valid_to=$3
        WHERE workspace_id=$1 AND resource_key=$2 AND version_valid_to IS NULL`, [...coordinates, validFrom]);
    } else {
      if (repeated && head.document_version === version && Number(head.version_valid_from) === validFrom) return true;
      // Rebuilding the same document version must not turn the previous projection into a historical version.
      await tx.write("DELETE FROM knowledge_document_versions WHERE workspace_id=$1 AND resource_key=$2 AND version_valid_to IS NULL", coordinates);
    }

    const ids = publication.sparse ? index?.delta?.ids : undefined;
    if (!ids || ids.length) {
      const args = [workspace, key, generation, validFrom, "span." + generation + "."];
      const selected = engine === "sqlite" ? "SELECT value FROM json_each($6)" : "SELECT jsonb_array_elements_text($6::jsonb)";
      const filter = ids ? ` AND p.id IN (${selected})` : "";
      if (ids) args.push(JSON.stringify(ids));
      await tx.write(`INSERT INTO knowledge_passage_versions(
          workspace_id,id,passage_id,resource_key,module,resource_type,document_version,
          version_valid_from,version_valid_to,recorded_at,passage,words,field,first_generation,until_generation
        ) SELECT p.workspace_id,$5 || p.id,p.id,p.resource_key,p.module,p.resource_type,p.document_version,
                 p.version_valid_from,$4,p.recorded_at,p.passage,p.words,p.field,p.first_generation,$3
          FROM knowledge_passages p
          WHERE p.workspace_id=$1 AND p.resource_key=$2${filter}
            AND EXISTS (SELECT 1 FROM knowledge_document_versions d
              WHERE d.workspace_id=p.workspace_id AND d.resource_key=p.resource_key
                AND d.retained=1 AND d.generation>=p.first_generation)`, args);
    }
  }
  if (publication.sparse && index && version) {
    await tx.write(`INSERT INTO knowledge_document_versions(
      workspace_id,resource_key,generation,module,resource_type,document_version,version_valid_from,recorded_at
    ) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [...coordinates, generation, index.module, index.resource.type, version, validFrom, recordedAt]);
  }
  return Boolean(head);
}

export const documentHead = `LEFT JOIN knowledge_document_versions d
  ON d.workspace_id=p.workspace_id AND d.resource_key=p.resource_key
  AND d.version_valid_to IS NULL AND p.first_generation<=d.generation`;

// Legacy snapshots are already self-contained. For a sparse document, resolve content against
// the requested version before ranking, filtering by person, or limiting the page.
export const historicalPassages = `(
  SELECT workspace_id,id,passage_id,resource_key,module,resource_type,document_version,NULL AS generation,
         version_valid_from,version_valid_to,recorded_at,retained,purged_at,passage,words,field
    FROM knowledge_passage_versions WHERE first_generation IS NULL
  UNION ALL
  SELECT d.workspace_id,p.id,p.id AS passage_id,d.resource_key,d.module,d.resource_type,d.document_version,d.generation,
         d.version_valid_from,d.version_valid_to,d.recorded_at,d.retained,d.purged_at,p.passage,p.words,p.field
    FROM knowledge_document_versions d JOIN knowledge_passages p
      ON d.workspace_id=p.workspace_id AND d.resource_key=p.resource_key AND p.first_generation<=d.generation
    WHERE d.version_valid_to IS NOT NULL AND d.retained=1
  UNION ALL
  SELECT d.workspace_id,p.passage_id AS id,p.passage_id,d.resource_key,d.module,d.resource_type,d.document_version,d.generation,
         d.version_valid_from,d.version_valid_to,d.recorded_at,d.retained,d.purged_at,p.passage,p.words,p.field
    FROM knowledge_document_versions d JOIN knowledge_passage_versions p
      ON d.workspace_id=p.workspace_id AND d.resource_key=p.resource_key
      AND p.first_generation<=d.generation AND d.generation<p.until_generation
    WHERE d.version_valid_to IS NOT NULL AND d.retained=1
)`;

export const purgedWindows = `(
  SELECT workspace_id,resource_key,module,resource_type,version_valid_from,version_valid_to,recorded_at,retained
    FROM knowledge_passage_versions WHERE first_generation IS NULL AND retained=0
  UNION ALL
  SELECT workspace_id,resource_key,module,resource_type,version_valid_from,version_valid_to,recorded_at,retained
    FROM knowledge_document_versions WHERE retained=0
)`;