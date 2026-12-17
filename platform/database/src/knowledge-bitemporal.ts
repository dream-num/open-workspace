import { createHash, randomUUID } from "node:crypto";
import type { KnowledgePassage } from "@open-workspace/core/knowledge";
import type { ResourceRef } from "@open-workspace/core/resource";
import type {
  IndexQuery,
  KnowledgeRepository,
  StoredBitemporalFact,
  StoredFactQuery,
  StoredKnowledgeConflict,
  StoredPassageVersion,
} from "@open-workspace/knowledge-server/repository";
import { currentPassage, personKey, postgresWordsQuery, resourceJoin, resourceKey, tick, type Argument, type IndexSql, type Row } from "./knowledge.ts";
import { documentHead, historicalPassages, purgedWindows } from "./knowledge-versions.ts";
import { entityFilters, type Engine } from "./knowledge-graph.ts";

/*
 * Bitemporal knowledge persistence shared by SQLite and PostgreSQL (BP68; U.1, U.3, U.5, U.6, U.7).
 *
 * Rules enforced on both engines:
 *   - PostgreSQL text columns in `ORDER BY` use `COLLATE "C"` for deterministic cross-engine ordering.
 *   - Inside every transaction (`sql.atomically`), statements run strictly sequentially (never `Promise.all`).
 *   - Corrections and conflict resolutions NEVER overwrite historical rows; they close `superseded_at`
 *     and insert a new row with the workspace clock's `recorded_at`.
 *   - Erasure (U.6) physically deletes EVERY bitemporal version of facts, relations, exclusions,
 *     and orphaned conflicts referencing an erased person.
 */

function refOf(workspace: string, key: string): ResourceRef {
  const [type, id, connection, source] = JSON.parse(key) as [string, string, string | null, string | null];
  return { workspace, type, id, ...(connection !== null && source !== null ? { source: { connection, id: source } } : {}) };
}

const marks = (values: Argument[], items: readonly Argument[]) => items.map((item) => "$" + values.push(item)).join(",");

function escapeLike(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function factFromRow(workspace: string, row: Row): StoredBitemporalFact {
  return {
    id: String(row.id),
    workspace,
    factKey: String(row.fact_key),
    subjectId: String(row.subject_id),
    subjectType: String(row.subject_type),
    predicate: String(row.predicate),
    ...(row.object_id != null ? { objectId: String(row.object_id) } : {}),
    ...(row.object_type != null ? { objectType: String(row.object_type) } : {}),
    ...(row.value_text != null ? { valueText: String(row.value_text) } : {}),
    ...(row.value_json != null ? { valueJson: JSON.parse(String(row.value_json)) } : {}),
    ...(row.relation_id != null ? { relationId: String(row.relation_id) } : {}),
    sourceResource: refOf(workspace, String(row.source_resource_key)),
    sourceModule: String(row.source_module),
    origin: row.origin === "model" ? "model" : "module",
    ...(row.evidence_json != null ? { evidence: JSON.parse(String(row.evidence_json)) } : {}),
    ...(row.source_time != null ? { sourceTime: Number(row.source_time) } : {}),
    validFrom: Number(row.valid_from),
    validTo: row.valid_to == null ? null : Number(row.valid_to),
    recordedAt: Number(row.recorded_at),
    supersededAt: row.superseded_at == null ? null : Number(row.superseded_at),
    extracted: Number(row.extracted) === 1,
    ...(row.confidence != null ? { confidence: Number(row.confidence) } : {}),
    ...(row.conflict_group_id != null ? { conflictGroupId: String(row.conflict_group_id) } : {}),
    inConflict: Number(row.in_conflict) === 1,
    ...(row.principal_id != null ? { principalId: String(row.principal_id) } : {}),
    ...(row.created_by != null ? { createdBy: String(row.created_by) } : {}),
  };
}

function conflictFromRow(workspace: string, row: Row): StoredKnowledgeConflict {
  return {
    id: String(row.id),
    workspace,
    factKey: String(row.fact_key),
    entityId: String(row.entity_id),
    entityType: String(row.entity_type),
    predicate: String(row.predicate),
    status: row.status === "resolved" ? "resolved" : "open",
    factIds: JSON.parse(String(row.fact_ids_json)) as string[],
    overlapStart: Number(row.overlap_start),
    overlapEnd: row.overlap_end == null ? null : Number(row.overlap_end),
    ...(row.assigned_to_owner_id != null ? { assignedToOwnerId: String(row.assigned_to_owner_id) } : {}),
    ...(row.resolved_winning_fact_id != null ? { resolvedWinningFactId: String(row.resolved_winning_fact_id) } : {}),
    ...(row.resolved_by != null ? { resolvedBy: String(row.resolved_by) } : {}),
    ...(row.resolved_at != null ? { resolvedAt: Number(row.resolved_at) } : {}),
    ...(row.resolution_note != null ? { resolutionNote: String(row.resolution_note) } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function passageVersionFromRow(workspace: string, row: Row): StoredPassageVersion {
  const passage = JSON.parse(String(row.passage)) as KnowledgePassage;
  passage.revision = String(row.document_version);
  passage.updatedAt = Number(row.version_valid_from);
  passage.documentVersion = String(row.document_version);
  passage.versionValidFrom = Number(row.version_valid_from);
  passage.versionValidTo = row.version_valid_to == null ? null : Number(row.version_valid_to);
  return {
    id: passageVersionArchiveId(workspace, String(row.resource_key), String(row.document_version), String(row.passage_id)),
    passageId: String(row.passage_id),
    workspace,
    resource: refOf(workspace, String(row.resource_key)),
    module: String(row.module),
    resourceType: String(row.resource_type),
    documentVersion: String(row.document_version),
    versionValidFrom: Number(row.version_valid_from),
    versionValidTo: row.version_valid_to == null ? null : Number(row.version_valid_to),
    recordedAt: Number(row.recorded_at),
    retained: Number(row.retained) === 1,
    ...(row.purged_at != null ? { purgedAt: Number(row.purged_at) } : {}),
    passage,
    words: String(row.words),
    field: String(row.field),
  };
}

/** Deterministic version archive ID so archiving a historical passage version is idempotent. */
export function passageVersionArchiveId(workspace: string, key: string, documentVersion: string, passageId: string): string {
  return createHash("sha256").update(JSON.stringify(["passage_version", workspace, key, documentVersion, passageId])).digest("hex");
}

/** Archives previous version's passages from `knowledge_passages` before they are replaced by a newer revision. */
export async function archivePreviousPassages(
  tx: IndexSql,
  workspace: string,
  key: string,
  newDocumentVersion: string | null,
  newValidFrom: number,
  fallbackValidFrom: number,
): Promise<void> {
  if (!newDocumentVersion) return;
  // Repeated indexing of the same version needs no history, even for a large workbook.
  const [first] = await tx.rows(
    "SELECT document_version FROM knowledge_passages WHERE workspace_id=$1 AND resource_key=$2 LIMIT 1",
    [workspace, key],
  );
  const prevVersion = first?.document_version != null ? String(first.document_version) : undefined;
  if (!prevVersion || prevVersion === newDocumentVersion) return;
  const existing = await tx.rows(
    `SELECT id,module,resource_type,version_valid_from,recorded_at,passage,words,field
     FROM knowledge_passages WHERE workspace_id=$1 AND resource_key=$2`,
    [workspace, key],
  );
  // Match the live index's batch size. Keep every batch inside the publication transaction.
  for (let offset = 0; offset < existing.length; offset += 64) {
    const args: Argument[] = [];
    const rows = existing.slice(offset, offset + 64).map(row => {
      const oldValidFrom = row.version_valid_from != null ? Number(row.version_valid_from) : fallbackValidFrom;
      const oldRecordedAt = row.recorded_at != null ? Number(row.recorded_at) : oldValidFrom;
      const archiveId = passageVersionArchiveId(workspace, key, prevVersion, String(row.id));
      const parsed = JSON.parse(String(row.passage)) as KnowledgePassage;
      parsed.revision = prevVersion;
      parsed.updatedAt = oldValidFrom;
      parsed.documentVersion = prevVersion;
      parsed.versionValidFrom = oldValidFrom;
      parsed.versionValidTo = newValidFrom;
      return "(" + marks(args, [
        workspace, archiveId, String(row.id), key, String(row.module), String(row.resource_type),
        prevVersion, oldValidFrom, newValidFrom, oldRecordedAt, 1, null, JSON.stringify(parsed), String(row.words), String(row.field),
      ]) + ")";
    });
    await tx.write(
      `INSERT INTO knowledge_passage_versions(
         workspace_id,id,passage_id,resource_key,module,resource_type,document_version,
         version_valid_from,version_valid_to,recorded_at,retained,purged_at,passage,words,field
       ) VALUES ${rows.join(",")}
       ON CONFLICT(workspace_id,id) DO UPDATE SET version_valid_to=excluded.version_valid_to`,
      args,
    );
  }
}

/** Closes open valid-time facts backed by a deleted resource while preserving prior record-time history (U.1). */
export async function closeFactsOfDeletedResource(tx: IndexSql, resource: ResourceRef, deletedAt: number): Promise<void> {
  const key = resourceKey(resource);
  const openRows = await tx.rows(
    `SELECT * FROM knowledge_facts
     WHERE workspace_id=$1 AND source_resource_key=$2 AND superseded_at IS NULL AND (valid_to IS NULL OR valid_to > $3)`,
    [resource.workspace, key, deletedAt],
  );
  for (const row of openRows) {
    await tx.write(
      "UPDATE knowledge_facts SET superseded_at=$3 WHERE workspace_id=$1 AND id=$2 AND superseded_at IS NULL",
      [resource.workspace, String(row.id), deletedAt],
    );
    const validFrom = Number(row.valid_from);
    if (deletedAt > validFrom) {
      const closedId = randomUUID();
      await tx.write(
        `INSERT INTO knowledge_facts(
           workspace_id,id,fact_key,subject_id,subject_type,predicate,object_id,object_type,
           value_text,value_json,relation_id,source_resource_key,source_module,origin,evidence_json,
           source_time,valid_from,valid_to,recorded_at,superseded_at,extracted,confidence,
           conflict_group_id,in_conflict,principal_id,created_by
         ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,NULL,$20,$21,$22,$23,$24,$25)`,
        [
          resource.workspace, closedId, String(row.fact_key), String(row.subject_id), String(row.subject_type),
          String(row.predicate), row.object_id != null ? String(row.object_id) : null,
          row.object_type != null ? String(row.object_type) : null,
          row.value_text != null ? String(row.value_text) : null,
          row.value_json != null ? String(row.value_json) : null,
          row.relation_id != null ? String(row.relation_id) : null,
          key, String(row.source_module), String(row.origin),
          row.evidence_json != null ? String(row.evidence_json) : null,
          row.source_time != null ? Number(row.source_time) : null,
          validFrom, deletedAt, deletedAt,
          Number(row.extracted), row.confidence != null ? Number(row.confidence) : null,
          row.conflict_group_id != null ? String(row.conflict_group_id) : null,
          Number(row.in_conflict),
          row.principal_id != null ? String(row.principal_id) : null,
          row.created_by != null ? String(row.created_by) : null,
        ],
      );
    }
  }
}

export function bitemporalRepository(
  sql: IndexSql,
  engine: Engine,
): Pick<
  KnowledgeRepository,
  | "insertFact"
  | "getFact"
  | "listFacts"
  | "factsBySources"
  | "supersedeFacts"
  | "updateFactConflict"
  | "getConflict"
  | "findOpenConflict"
  | "saveConflict"
  | "listConflicts"
  | "searchPassageVersions"
  | "purgePassageVersion"
  | "listPassageVersions"
  | "erasePersonFacts"
> {
  const cOrd = (col: string) => (engine === "postgres" ? `${col} COLLATE "C"` : col);

  return {
    async insertFact(fact) {
      await sql.write(
        `INSERT INTO knowledge_facts(
           workspace_id,id,fact_key,subject_id,subject_type,predicate,object_id,object_type,
           value_text,value_json,relation_id,source_resource_key,source_module,origin,evidence_json,
           source_time,valid_from,valid_to,recorded_at,superseded_at,extracted,confidence,
           conflict_group_id,in_conflict,principal_id,created_by
         ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26)`,
        [
          fact.workspace,
          fact.id,
          fact.factKey,
          fact.subjectId,
          fact.subjectType,
          fact.predicate,
          fact.objectId ?? null,
          fact.objectType ?? null,
          fact.valueText ?? null,
          fact.valueJson !== undefined ? JSON.stringify(fact.valueJson) : null,
          fact.relationId ?? null,
          resourceKey(fact.sourceResource),
          fact.sourceModule,
          fact.origin,
          fact.evidence ? JSON.stringify(fact.evidence) : null,
          fact.sourceTime ?? null,
          fact.validFrom,
          fact.validTo,
          fact.recordedAt,
          fact.supersededAt,
          fact.extracted ? 1 : 0,
          fact.confidence ?? null,
          fact.conflictGroupId ?? null,
          fact.inConflict ? 1 : 0,
          fact.principalId ?? null,
          fact.createdBy ?? null,
        ],
      );
    },

    async getFact(workspace, id) {
      const [row] = await sql.rows("SELECT * FROM knowledge_facts WHERE workspace_id=$1 AND id=$2", [workspace, id]);
      return row ? factFromRow(workspace, row) : undefined;
    },

    async factsBySources(workspace, sources, validAt, knownAt, perSource) {
      const keys = [...new Set(sources.map(resourceKey))];
      if (!keys.length) return [];
      const args = [workspace, JSON.stringify(keys), validAt, knownAt, Math.max(1, Math.min(500, perSource))];
      const current = "f.workspace_id=$1 AND f.valid_from<=$3 AND (f.valid_to IS NULL OR $3<f.valid_to) AND f.recorded_at<=$4 AND (f.superseded_at IS NULL OR $4<f.superseded_at)";
      const order = "f.recorded_at DESC, " + cOrd("f.id") + " ASC";
      const rows = await sql.rows(engine === "postgres"
        ? `SELECT f.* FROM jsonb_array_elements_text($2::jsonb) WITH ORDINALITY AS s(key, ordinal)
           CROSS JOIN LATERAL (
             SELECT * FROM knowledge_facts f WHERE f.source_resource_key=s.key AND ${current}
             ORDER BY ${order} LIMIT $5
           ) f ORDER BY s.ordinal, ${order}`
        : `SELECT * FROM (
             SELECT f.*, s.key AS ordinal, row_number() OVER (PARTITION BY s.key ORDER BY ${order}) AS position
             FROM json_each($2) s JOIN knowledge_facts f ON f.source_resource_key=s.value WHERE ${current}
           ) ranked WHERE position<=$5 ORDER BY ordinal,position`, args);
      return rows.map(row => factFromRow(workspace, row));
    },

    async listFacts(workspace, filter: StoredFactQuery = {}) {
      const args: Argument[] = [workspace];
      const bind = (value: Argument) => "$" + args.push(value);
      const clauses = ["workspace_id=$1"];

      if (filter.factKey) clauses.push(`fact_key=${bind(filter.factKey)}`);
      else clauses.push("fact_key NOT LIKE 'source-history:%'");
      if (filter.subjectId) clauses.push(`subject_id=${bind(filter.subjectId)}`);
      if (filter.subjectType) clauses.push(`subject_type=${bind(filter.subjectType)}`);
      if (filter.predicate) clauses.push(`predicate=${bind(filter.predicate)}`);
      if (filter.sourceResource) clauses.push(`source_resource_key=${bind(resourceKey(filter.sourceResource))}`);
      if (filter.inConflictOnly) clauses.push("in_conflict=1");
      if (filter.activeOnly) clauses.push("superseded_at IS NULL");

      if (!filter.includeHistory) {
        if (filter.validAt !== undefined) {
          const validAt = bind(filter.validAt);
          clauses.push(`valid_from<=${validAt} AND (valid_to IS NULL OR ${validAt}<valid_to)`);
        }
        if (filter.knownAt !== undefined) {
          const knownAt = bind(filter.knownAt);
          clauses.push(`recorded_at<=${knownAt} AND (superseded_at IS NULL OR ${knownAt}<superseded_at)`);
        }
      }

      if (filter.query && filter.query.trim()) {
        const terms = filter.query
          .trim()
          .toLowerCase()
          .split(/\s+/)
          .filter((term) => term.length >= 2)
          .slice(0, 8);
        if (terms.length) {
          const termClauses = terms.map((term) => {
            const pattern = bind(`%${escapeLike(term)}%`);
            return `(LOWER(COALESCE(value_text,'')) LIKE ${pattern} ESCAPE '\\' OR LOWER(predicate) LIKE ${pattern} ESCAPE '\\' OR LOWER(subject_id) LIKE ${pattern} ESCAPE '\\' OR LOWER(subject_type) LIKE ${pattern} ESCAPE '\\' OR LOWER(fact_key) LIKE ${pattern} ESCAPE '\\' OR LOWER(COALESCE(evidence_json,'')) LIKE ${pattern} ESCAPE '\\')`;
          });
          clauses.push(`(${termClauses.join(" OR ")})`);
        }
      }

      const limit = Math.max(1, Math.min(500, filter.limit ?? 200));
      const orderBy = filter.includeHistory
        ? `recorded_at ASC, ${cOrd("id")} ASC`
        : `recorded_at DESC, ${cOrd("id")} ASC`;
      const rows = await sql.rows(
        `SELECT * FROM knowledge_facts WHERE ${clauses.join(" AND ")} ORDER BY ${orderBy} LIMIT ${bind(limit)}`,
        args,
      );
      return rows.map((row) => factFromRow(workspace, row));
    },

    async supersedeFacts(workspace, ids, supersededAt) {
      if (!ids.length) return;
      const args: Argument[] = [workspace, supersededAt];
      const inList = marks(args, [...new Set(ids)]);
      await sql.write(
        `UPDATE knowledge_facts SET superseded_at=$2 WHERE workspace_id=$1 AND id IN (${inList}) AND superseded_at IS NULL`,
        args,
      );
    },

    async updateFactConflict(workspace, ids, conflictGroupId, inConflict) {
      if (!ids.length) return;
      const args: Argument[] = [workspace, conflictGroupId, inConflict ? 1 : 0];
      const inList = marks(args, [...new Set(ids)]);
      await sql.write(
        `UPDATE knowledge_facts SET conflict_group_id=$2, in_conflict=$3 WHERE workspace_id=$1 AND id IN (${inList})`,
        args,
      );
    },

    async getConflict(workspace, id) {
      const [row] = await sql.rows("SELECT * FROM knowledge_conflicts WHERE workspace_id=$1 AND id=$2", [workspace, id]);
      return row ? conflictFromRow(workspace, row) : undefined;
    },

    async findOpenConflict(workspace, factKey) {
      const [row] = await sql.rows(
        `SELECT * FROM knowledge_conflicts WHERE workspace_id=$1 AND fact_key=$2 AND status='open' ORDER BY updated_at DESC, ${cOrd("id")} ASC LIMIT 1`,
        [workspace, factKey],
      );
      return row ? conflictFromRow(workspace, row) : undefined;
    },

    async saveConflict(conflict) {
      await sql.write(
        `INSERT INTO knowledge_conflicts(
           workspace_id,id,fact_key,entity_id,entity_type,predicate,status,fact_ids_json,
           overlap_start,overlap_end,assigned_to_owner_id,resolved_winning_fact_id,
           resolved_by,resolved_at,resolution_note,created_at,updated_at
         ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
         ON CONFLICT(workspace_id,id) DO UPDATE SET
           status=excluded.status,
           fact_ids_json=excluded.fact_ids_json,
           overlap_start=excluded.overlap_start,
           overlap_end=excluded.overlap_end,
           assigned_to_owner_id=excluded.assigned_to_owner_id,
           resolved_winning_fact_id=excluded.resolved_winning_fact_id,
           resolved_by=excluded.resolved_by,
           resolved_at=excluded.resolved_at,
           resolution_note=excluded.resolution_note,
           updated_at=excluded.updated_at`,
        [
          conflict.workspace,
          conflict.id,
          conflict.factKey,
          conflict.entityId,
          conflict.entityType,
          conflict.predicate,
          conflict.status,
          JSON.stringify(conflict.factIds),
          conflict.overlapStart,
          conflict.overlapEnd,
          conflict.assignedToOwnerId ?? null,
          conflict.resolvedWinningFactId ?? null,
          conflict.resolvedBy ?? null,
          conflict.resolvedAt ?? null,
          conflict.resolutionNote ?? null,
          conflict.createdAt,
          conflict.updatedAt,
        ],
      );
    },

    async listConflicts(workspace, filter = {}) {
      const args: Argument[] = [workspace];
      const bind = (value: Argument) => "$" + args.push(value);
      const clauses = ["workspace_id=$1"];
      if (filter.status && filter.status !== "all") clauses.push(`status=${bind(filter.status)}`);
      if (filter.entityType) clauses.push(`entity_type=${bind(filter.entityType)}`);
      if (filter.assignedToOwnerId) clauses.push(`assigned_to_owner_id=${bind(filter.assignedToOwnerId)}`);
      if (filter.factKey) clauses.push(`fact_key=${bind(filter.factKey)}`);
      const limit = Math.max(1, Math.min(200, filter.limit ?? 100));
      const rows = await sql.rows(
        `SELECT * FROM knowledge_conflicts WHERE ${clauses.join(" AND ")} ORDER BY updated_at DESC, ${cOrd("id")} ASC LIMIT ${bind(limit)}`,
        args,
      );
      return rows.map((row) => conflictFromRow(workspace, row));
    },

    async searchPassageVersions(query: IndexQuery & { validAt: number; knownAt: number }) {
      const words = [...new Set(query.words.map((w) => w.trim().toLowerCase()).filter(Boolean))];
      if (!words.length || query.limit <= 0) return { passages: [], purgedResources: [] };

      const scored: { score: number; id: string; passage: KnowledgePassage }[] = [];
      const seen = new Set<string>();
      const scoreWords = (wordsText: string) => {
        const tokenSet = new Set(wordsText.toLowerCase().split(/\s+/).filter(Boolean));
        let matches = 0;
        for (const word of words) if (tokenSet.has(word)) matches += 1;
        return matches;
      };

      const appendCommonFilters = (
        alias: "p" | "v",
        filters: string[],
        bind: (value: Argument) => string,
        options: { includePerson?: boolean; includeDate?: boolean },
      ) => {
        if (query.module) filters.push(`${alias}.module=${bind(query.module)}`);
        if (query.type) filters.push(`${alias}.resource_type=${bind(query.type)}`);
        if (query.resources) {
          const keys = bind(JSON.stringify(query.resources.map(resourceKey)));
          const rows = engine === "sqlite"
            ? `SELECT value FROM json_each(${keys})`
            : `SELECT jsonb_array_elements_text(${keys}::jsonb)`;
          const sharedPred = `${alias}.resource_key IN (${rows})`;
          const additional = query.includePlace;
          if (additional && additional.place.workspace === query.workspace) {
            filters.push(
              `(${sharedPred} OR (${alias}.resource_type=${bind(additional.type)} AND EXISTS (SELECT 1 FROM knowledge_places l WHERE l.workspace_id=${alias}.workspace_id AND l.resource_key=${alias}.resource_key AND l.place=${bind(resourceKey(additional.place))})))`,
            );
          } else {
            filters.push(sharedPred);
          }
        }
        if (query.place) {
          filters.push(`EXISTS (SELECT 1 FROM knowledge_places l WHERE l.workspace_id=${alias}.workspace_id AND l.resource_key=${alias}.resource_key AND l.place=${bind(resourceKey(query.place))})`);
        }
        filters.push(...entityFilters(query, bind, alias));
        if (options.includePerson && query.person) {
          const pk = bind(personKey(query.person));
          if (alias === "p") {
            filters.push(`EXISTS (SELECT 1 FROM knowledge_passage_people person WHERE person.workspace_id=p.workspace_id AND person.passage_id=p.id AND person.person=${pk})`);
          } else {
            const peopleMatch = engine === "sqlite"
              ? `json_type(v.passage, '$.people') = 'array' AND EXISTS (SELECT 1 FROM json_each(v.passage, '$.people') je WHERE lower(CAST(je.value AS TEXT))=lower(${pk}))`
              : `EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(v.passage::jsonb->'people') = 'array' THEN v.passage::jsonb->'people' ELSE '[]'::jsonb END) je(val) WHERE lower(je.val)=lower(${pk}))`;
            filters.push(peopleMatch);
          }
        }
        if (options.includeDate && (query.from !== undefined || query.to !== undefined)) {
          const dateExpr = alias === "p"
            ? "COALESCE(d.version_valid_from, p.version_valid_from, m.passage_updated_at, 0)"
            : "v.version_valid_from";
          if (query.from !== undefined) filters.push(`${dateExpr} >= ${bind(query.from)}`);
          if (query.to !== undefined) filters.push(`${dateExpr} < ${bind(query.to)}`);
        }
      };

      // 1. Live passages in `knowledge_passages` covering (validAt, knownAt).
      // Use recorded_at for knownAt so backdated documents indexed later do not leak into earlier knownAt / M.4 replay queries (Finding #7).
      const liveArgs: Argument[] = [query.workspace, query.validAt, query.knownAt];
      const liveBind = (value: Argument) => "$" + liveArgs.push(value);
      const liveFilters = [
        "p.workspace_id=$1",
        "COALESCE(d.version_valid_from, p.version_valid_from, m.passage_updated_at, 0) <= $2",
        "(p.version_valid_to IS NULL OR $2 < p.version_valid_to)",
        "COALESCE(d.recorded_at, NULLIF(p.recorded_at, 0), p.version_valid_from, m.passage_updated_at, 0) <= $3",
        query.field ? `p.field=${liveBind(query.field)}` : "p.field<>'formula'",
      ];
      appendCommonFilters("p", liveFilters, liveBind, { includePerson: true, includeDate: true });
      if (engine === "postgres") {
        const tsQuery = postgresWordsQuery(liveBind(JSON.stringify(words)));
        liveFilters.push(`knowledge_words_vector(p.words) @@ ${tsQuery}`);
      } else {
        const wordPreds = words.map((word) => `(' ' || p.words || ' ') LIKE ${liveBind(`% ${escapeLike(word)} %`)} ESCAPE '\\'`);
        liveFilters.push(`(${wordPreds.join(" OR ")})`);
      }
      const liveRows = await sql.rows(
        `SELECT p.id,p.passage,p.words,COALESCE(d.document_version,p.document_version) AS document_version,
                COALESCE(d.version_valid_from,p.version_valid_from) AS version_valid_from,p.version_valid_to,m.passage_revision,m.passage_updated_at
         FROM knowledge_passages p ${resourceJoin} ${documentHead}
         WHERE ${liveFilters.join(" AND ")}
         ORDER BY ${cOrd("p.id")} ASC LIMIT ${liveBind(Math.max(100, query.limit * 4))}`,
        liveArgs,
      );
      for (const row of liveRows) {
        const hits = scoreWords(String(row.words));
        if (hits <= 0) continue;
        const passage = currentPassage(row);
        if (row.document_version != null) passage.documentVersion = String(row.document_version);
        if (row.version_valid_from != null) passage.versionValidFrom = Number(row.version_valid_from);
        passage.versionValidTo = row.version_valid_to == null ? null : Number(row.version_valid_to);
        const dedupeKey = `${passage.id}:${passage.documentVersion ?? passage.revision}`;
        if (!seen.has(dedupeKey)) {
          seen.add(dedupeKey);
          scored.push({ score: hits / words.length, id: passage.id, passage });
        }
      }

      // 2. Retained historical passages in `knowledge_passage_versions` covering (validAt, knownAt).
      const histArgs: Argument[] = [query.workspace, query.validAt, query.knownAt];
      const histBind = (value: Argument) => "$" + histArgs.push(value);
      const histFilters = [
        "v.workspace_id=$1",
        "v.retained=1",
        "v.version_valid_from <= $2",
        "(v.version_valid_to IS NULL OR $2 < v.version_valid_to)",
        "v.recorded_at <= $3",
        query.field ? `v.field=${histBind(query.field)}` : "v.field<>'formula'",
      ];
      appendCommonFilters("v", histFilters, histBind, { includePerson: true, includeDate: true });
      if (engine === "postgres") {
        const tsQuery = postgresWordsQuery(histBind(JSON.stringify(words)));
        histFilters.push(`knowledge_words_vector(v.words) @@ ${tsQuery}`);
      } else {
        const wordPreds = words.map((word) => `(' ' || v.words || ' ') LIKE ${histBind(`% ${escapeLike(word)} %`)} ESCAPE '\\'`);
        histFilters.push(`(${wordPreds.join(" OR ")})`);
      }
      const histRows = await sql.rows(
        `SELECT v.* FROM ${historicalPassages} v
         WHERE ${histFilters.join(" AND ")}
         ORDER BY v.version_valid_from DESC, ${cOrd("v.id")} ASC LIMIT ${histBind(Math.max(100, query.limit * 4))}`,
        histArgs,
      );
      for (const row of histRows) {
        const hits = scoreWords(String(row.words));
        if (hits <= 0) continue;
        const versioned = passageVersionFromRow(query.workspace, row);
        const dedupeKey = `${versioned.passageId}:${versioned.documentVersion}`;
        if (!seen.has(dedupeKey)) {
          seen.add(dedupeKey);
          scored.push({ score: hits / words.length, id: versioned.passage.id, passage: versioned.passage });
        }
      }

      // 3. Purged historical version windows covering validAt, scoped to resources matching query filters & live title/text (Finding #8).
      const purgedArgs: Argument[] = [query.workspace, query.validAt, query.knownAt];
      const purgedBind = (value: Argument) => "$" + purgedArgs.push(value);
      const purgedFilters = [
        "v.workspace_id=$1",
        "v.retained=0",
        "v.version_valid_from <= $2",
        "(v.version_valid_to IS NULL OR $2 < v.version_valid_to)",
        "v.recorded_at <= $3",
      ];
      appendCommonFilters("v", purgedFilters, purgedBind, { includePerson: false, includeDate: true });
      if (engine === "postgres") {
        const tsQuery = postgresWordsQuery(purgedBind(JSON.stringify(words)));
        purgedFilters.push(
          `EXISTS (SELECT 1 FROM knowledge_passages lp WHERE lp.workspace_id=v.workspace_id AND lp.resource_key=v.resource_key AND knowledge_words_vector(lp.words) @@ ${tsQuery})`,
        );
      } else {
        const wordPreds = words.map((word) => `(' ' || lp.words || ' ') LIKE ${purgedBind(`% ${escapeLike(word)} %`)} ESCAPE '\\'`);
        purgedFilters.push(
          `EXISTS (SELECT 1 FROM knowledge_passages lp WHERE lp.workspace_id=v.workspace_id AND lp.resource_key=v.resource_key AND (${wordPreds.join(" OR ")}))`,
        );
      }
      const purgedRows = await sql.rows(
        `SELECT v.resource_key FROM ${purgedWindows} v
         WHERE ${purgedFilters.join(" AND ")}
         GROUP BY v.resource_key
         ORDER BY ${cOrd("v.resource_key")} ASC LIMIT 100`,
        purgedArgs,
      );

      scored.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return {
        passages: scored.slice(0, query.limit).map((item) => item.passage),
        purgedResources: purgedRows.map((row) => refOf(query.workspace, String(row.resource_key))),
      };
    },

    purgePassageVersion: (workspace, resource, documentVersion, purgedAt) => sql.atomically(async tx => {
      const key = resourceKey(resource);
      await tick(tx, workspace);
      const args = [workspace, key, documentVersion];
      const [count] = await tx.rows(`SELECT COUNT(*) AS n FROM ${historicalPassages} v
        WHERE workspace_id=$1 AND resource_key=$2 AND document_version=$3 AND retained=1`, args);
      const rows = await tx.rows(`SELECT id,passage FROM knowledge_passage_versions
        WHERE workspace_id=$1 AND resource_key=$2 AND document_version=$3 AND retained=1 AND first_generation IS NULL`, args);
      for (const row of rows) {
        const parsed = JSON.parse(String(row.passage)) as KnowledgePassage;
        if ("quote" in parsed.anchor) delete parsed.anchor.quote;
        await tx.write(`UPDATE knowledge_passage_versions SET retained=0, purged_at=$3, words='', passage=$4
          WHERE workspace_id=$1 AND id=$2`, [workspace, String(row.id), purgedAt, JSON.stringify({ ...parsed, text: "" })]);
      }
      await tx.write(`UPDATE knowledge_document_versions SET retained=0, purged_at=$4 WHERE workspace_id=$1 AND resource_key=$2
        AND document_version=$3 AND retained=1 AND version_valid_to IS NOT NULL`, [...args, purgedAt]);
      // A retired value may still back a different, retained document version.
      await tx.write(`DELETE FROM knowledge_passage_versions AS p WHERE p.workspace_id=$1 AND p.resource_key=$2
        AND p.first_generation IS NOT NULL AND NOT EXISTS (SELECT 1 FROM knowledge_document_versions d
          WHERE d.workspace_id=p.workspace_id AND d.resource_key=p.resource_key AND d.retained=1
            AND d.generation>=p.first_generation AND d.generation<p.until_generation)`, [workspace, key]);
      return Number(count.n);
    }),

    async listPassageVersions(workspace, resource) {
      const rows = await sql.rows(
        `SELECT * FROM ${historicalPassages} v
         WHERE workspace_id=$1 AND resource_key=$2
         ORDER BY version_valid_from ASC, ${cOrd("id")} ASC`,
        [workspace, resourceKey(resource)],
      );
      return rows.map((row) => passageVersionFromRow(workspace, row));
    },

    async erasePersonFacts(workspace, userId, personEntityId, extraPersonKeys = []) {
      return sql.atomically(async (tx) => {
        // Withdraw derived person and entity postings in the same transaction. A participant is not necessarily the
        // author, so erasing a person cannot remove another person's current document.
        const generation = await tick(tx, workspace);
        const personKeys = [...new Set([userId, ...extraPersonKeys].map(k => personKey(k.trim())).filter(Boolean))];
        const args: Argument[] = [workspace, personEntityId];
        const marked = marks(args, personKeys);
        const invalidated = await tx.rows(`SELECT p.id,p.resource_key FROM knowledge_passages p WHERE p.workspace_id=$1 AND
          (p.id IN (SELECT passage_id FROM knowledge_passage_people WHERE workspace_id=$1 AND person IN (${marked}))
           OR p.resource_key IN (SELECT s.resource_key FROM knowledge_provenance s JOIN knowledge_relations r
             ON r.workspace_id=s.workspace_id AND r.id=s.relation_id WHERE s.workspace_id=$1 AND (r.from_id=$2 OR r.to_id=$2)))`, args);
        const erasedPassageIds = invalidated.map(row => String(row.id));
        const changed = [...new Set(invalidated.map(row => String(row.resource_key)))];
        // Invalidate any source reservations made before erasure. Each node acknowledges the purge independently.
        for (let offset = 0; offset < changed.length; offset += 200) {
          const bindings: Argument[] = [workspace, generation];
          const resources = marks(bindings, changed.slice(offset, offset + 200));
          await tx.write(`UPDATE knowledge_resources SET generation=$2,search_version=$2,projection_version=$2,purge_version=$2
            WHERE workspace_id=$1 AND resource_key IN (${resources})`, bindings);
        }

        // 1. Find & physically delete EVERY bitemporal version of facts about or attributed to this person (both raw userId and hashed personEntityId).
        const matchingFacts = await tx.rows(
          `SELECT id FROM knowledge_facts
           WHERE workspace_id=$1 AND (principal_id=$2 OR created_by=$2 OR subject_id IN ($2,$3) OR object_id IN ($2,$3))`,
          [workspace, userId, personEntityId],
        );
        const erasedFactIds = new Set(matchingFacts.map((row) => String(row.id)));
        const factsDeleted = erasedFactIds.size;
        if (factsDeleted > 0) {
          await tx.write(
            `DELETE FROM knowledge_facts
             WHERE workspace_id=$1 AND (principal_id=$2 OR created_by=$2 OR subject_id IN ($2,$3) OR object_id IN ($2,$3))`,
            [workspace, userId, personEntityId],
          );
        }

        // 2. Physically delete graph relations, provenance, and the person entity itself.
        const matchingRelations = await tx.rows(
          "SELECT id FROM knowledge_relations WHERE workspace_id=$1 AND (from_id=$2 OR to_id=$2)",
          [workspace, personEntityId],
        );
        const relationsDeleted = matchingRelations.length;
        if (relationsDeleted > 0) {
          const relArgs: Argument[] = [workspace];
          const relMarks = marks(relArgs, matchingRelations.map((row) => String(row.id)));
          await tx.write(`DELETE FROM knowledge_provenance WHERE workspace_id=$1 AND relation_id IN (${relMarks})`, relArgs);
          await tx.write(`DELETE FROM knowledge_relations WHERE workspace_id=$1 AND id IN (${relMarks})`, relArgs);
        }
        await tx.write("DELETE FROM knowledge_entities WHERE workspace_id=$1 AND id=$2", [workspace, personEntityId]);
        await tx.write(
          `DELETE FROM knowledge_entities WHERE workspace_id=$1
           AND NOT EXISTS (SELECT 1 FROM knowledge_relations r WHERE r.workspace_id=knowledge_entities.workspace_id AND (r.from_id=knowledge_entities.id OR r.to_id=knowledge_entities.id))`,
          [workspace],
        );

        // 3. Remove expertise exclusions, passage-people links, and historical passage versions attributing passages to this person.
        const exclusions = await tx.rows(
          "DELETE FROM knowledge_expertise_exclusions WHERE workspace_id=$1 AND person=$2 RETURNING relation_id",
          [workspace, userId],
        );
        const exclusionsDeleted = exclusions.length;
        const personKeySet = new Set(personKeys.map((k) => k.toLowerCase()));
        if (personKeys.length) {
          const personArgs: Argument[] = [workspace];
          const personMarks = marks(personArgs, personKeys);
          // A retained passage can be read directly or archived on the next edit. Scrub its attribution too,
          // without dropping a co-author or rewriting the searchable text, embeddings or document revision.
          for (let offset = 0; offset < erasedPassageIds.length; offset += 200) {
            const bindings = [...personArgs];
            const ids = marks(bindings, erasedPassageIds.slice(offset, offset + 200));
            const current = await tx.rows(`SELECT id,passage FROM knowledge_passages WHERE workspace_id=$1 AND id IN (${ids})
              AND id IN (SELECT passage_id FROM knowledge_passage_people WHERE workspace_id=$1 AND person IN (${personMarks}))`, bindings);
            for (const row of current) {
              const passage = JSON.parse(String(row.passage)) as KnowledgePassage;
              if (!passage.people) continue;
              passage.people = passage.people.filter(person => !personKeys.includes(personKey(person.trim())));
              if (!passage.people.length) delete passage.people;
              // The scrubbed live row must no longer back historical versions attributed to this person.
              await tx.write(`UPDATE knowledge_passages AS p SET passage=$3,
                first_generation=(SELECT d.generation FROM knowledge_document_versions d
                  WHERE d.workspace_id=p.workspace_id AND d.resource_key=p.resource_key AND d.version_valid_to IS NULL)
                WHERE workspace_id=$1 AND id=$2`,
                [workspace, String(row.id), JSON.stringify(passage)]);
            }
          }
          await tx.write(`DELETE FROM knowledge_passage_people WHERE workspace_id=$1 AND person IN (${personMarks})`, personArgs);

          const histRows = await tx.rows(
            "SELECT id, passage FROM knowledge_passage_versions WHERE workspace_id=$1",
            [workspace],
          );
          for (const hRow of histRows) {
            try {
              const parsed = JSON.parse(String(hRow.passage)) as KnowledgePassage;
              if (parsed.people?.some((p) => personKeySet.has(p.trim().toLowerCase()))) {
                await tx.write("DELETE FROM knowledge_passage_versions WHERE workspace_id=$1 AND id=$2", [workspace, String(hRow.id)]);
              }
            } catch { /* Ignore malformed archive JSON. */ }
          }
        }

        // 4. Clean conflicts referencing erased facts, the erased person entity (hashed or raw userId), owner, or resolver.
        let conflictsCleaned = 0;
        const conflicts = await tx.rows("SELECT * FROM knowledge_conflicts WHERE workspace_id=$1", [workspace]);
        for (const row of conflicts) {
          const conflictId = String(row.id);
          const factIds = JSON.parse(String(row.fact_ids_json)) as string[];
          const remaining = factIds.filter((fid) => !erasedFactIds.has(fid));
          const isTargetEntity = String(row.entity_id) === personEntityId || String(row.entity_id) === userId;
          const isOwner = row.assigned_to_owner_id != null && String(row.assigned_to_owner_id) === userId;
          const isResolver = row.resolved_by != null && String(row.resolved_by) === userId;
          const isWinningErased = row.resolved_winning_fact_id != null && erasedFactIds.has(String(row.resolved_winning_fact_id));
          const mentionsErased = isTargetEntity || remaining.length !== factIds.length || isOwner || isResolver || isWinningErased;
          if (!mentionsErased) continue;
          if (isTargetEntity || remaining.length < 2) {
            await tx.write("DELETE FROM knowledge_conflicts WHERE workspace_id=$1 AND id=$2", [workspace, conflictId]);
            if (remaining.length === 1) {
              await tx.write(
                "UPDATE knowledge_facts SET conflict_group_id=NULL, in_conflict=0 WHERE workspace_id=$1 AND id=$2",
                [workspace, remaining[0]],
              );
            }
            conflictsCleaned += 1;
          } else {
            const nextOwner = isOwner ? null : (row.assigned_to_owner_id != null ? String(row.assigned_to_owner_id) : null);
            const nextResolver = isResolver ? null : (row.resolved_by != null ? String(row.resolved_by) : null);
            const nextWinning = isWinningErased
              ? null
              : (row.resolved_winning_fact_id != null ? String(row.resolved_winning_fact_id) : null);
            await tx.write(
              "UPDATE knowledge_conflicts SET fact_ids_json=$3, assigned_to_owner_id=$4, resolved_by=$5, resolved_winning_fact_id=$6 WHERE workspace_id=$1 AND id=$2",
              [workspace, conflictId, JSON.stringify(remaining), nextOwner, nextResolver, nextWinning],
            );
            conflictsCleaned += 1;
          }
        }

        return { factsDeleted, relationsDeleted, conflictsCleaned, exclusionsDeleted, erasedPassageIds };
      });
    },
  };
}
