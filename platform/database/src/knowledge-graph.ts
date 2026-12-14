import { randomUUID } from "node:crypto";
import { currentPassage, resourceJoin } from "./knowledge-passage.ts";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { GraphEntity, GraphFact, GraphRelation, KnowledgeRepository } from "@open-workspace/knowledge-server/repository";
import type { Argument, IndexSql } from "./knowledge.ts";

/*
 * The knowledge graph's SQL, shared by both databases (KG2, decision 0031): entities, relations and the provenance of
 * each relation. A relation is kept while a source states it and an entity while a relation names it, so removing a
 * source's provenance is followed by removing what nothing states any more. Nothing here decides who may read:
 * the module checks every relation's sources and ends for the caller.
 */

export type Engine = "sqlite" | "postgres";
/** The same key as the passages' resources (knowledge.ts), so a fact and a passage of one resource meet. */
const keyOf = (ref: ResourceRef) => JSON.stringify([ref.type, ref.id, ref.source?.connection ?? null, ref.source?.id ?? null]);
function refOf(workspace: string, key: string): ResourceRef {
  const [type, id, connection, source] = JSON.parse(key) as [string, string, string | null, string | null];
  return { workspace, type, id, ...(connection !== null && source !== null ? { source: { connection, id: source } } : {}) };
}
const marks = (values: Argument[], items: readonly Argument[]) => items.map(item => "$" + values.push(item)).join(",");
const entityOf = (row: Record<string, unknown>): GraphEntity => ({ ...JSON.parse(String(row.entity)) as Omit<GraphEntity, "id" | "type">, id: String(row.id), type: String(row.type) });

async function addEndpoints(tx: IndexSql, workspace: string, facts: readonly GraphFact[]) {
  // Both databases keep the first assertion. Group endpoints and edges, leaving
  // evidence and supersession in source order, including repeated assertions.
  for (let offset = 0; offset < facts.length; offset += 80) {
    const page = facts.slice(offset, offset + 80);
    const entities: Argument[] = [], relations: Argument[] = [];
    const endpoints = page.flatMap(fact => [fact.from, fact.to]).map(end => {
      if (end.resource && end.resource.workspace !== workspace) throw new Error("A fact names a resource of another organization.");
      const { id, type, ...reference } = end;
      return "(" + marks(entities, [workspace, id, type, end.resource ? keyOf(end.resource) : null, JSON.stringify(reference)]) + ")";
    });
    const edges = page.map(fact => "(" + marks(relations, [workspace, fact.id, fact.type, fact.from.id, fact.to.id]) + ")");
    await tx.write(`INSERT INTO knowledge_entities(workspace_id,id,type,resource_key,entity) VALUES ${endpoints.join(",")}
      ON CONFLICT(workspace_id,id) DO NOTHING`, entities);
    await tx.write(`INSERT INTO knowledge_relations(workspace_id,id,type,from_id,to_id) VALUES ${edges.join(",")}
      ON CONFLICT(workspace_id,id) DO NOTHING`, relations);
  }
}

interface Assertion { fact: GraphFact; source: string; at: number }
function assertionRows(workspace: string, { fact, source, at: defaultRecordedAt }: Assertion, restored: boolean) {
  const recordedAt = fact.recordedAt ?? defaultRecordedAt;
  const validFrom = fact.validFrom ?? fact.sourceTime ?? recordedAt;
  const validTo = fact.validTo ?? null;
  const sourceTime = fact.sourceTime ?? validFrom;
  const factKey = fact.factKey ?? `${fact.from.id}:${fact.type}:${fact.to.id}`;
  const extracted = fact.extracted ?? (fact.origin === "model") ? 1 : 0;
  const confidence = fact.confidence ?? (fact.origin === "model" ? fact.evidence.confidence : null);
  const factId = restored ? randomUUID() : `rel:${fact.id}:${fact.module}:${fact.origin}:${source}`;
  const principalId = fact.from.principal ?? fact.to.principal ?? null;
  const provenance = [
    workspace, fact.id, source, fact.module, fact.origin, fact.evidence ? JSON.stringify(fact.evidence) : null,
    validFrom, validTo, recordedAt, fact.supersededAt ?? null, factKey, sourceTime, extracted, confidence,
    fact.conflictGroupId ?? null, fact.inConflict ? 1 : 0,
  ];
  const temporal = [
    workspace, factId, factKey, fact.from.id, fact.from.type, fact.type, fact.to.id, fact.to.type,
    fact.to.quote ?? null, null, fact.id, source, fact.module, fact.origin, fact.evidence ? JSON.stringify(fact.evidence) : null,
    sourceTime, validFrom, validTo, recordedAt, fact.supersededAt ?? null, extracted, confidence,
    fact.conflictGroupId ?? null, fact.inConflict ? 1 : 0, principalId, principalId,
  ];
  return { provenance, temporal };
}

async function insertRows(tx: IndexSql, rows: Argument[][], statement: (tuples: string) => string) {
  for (let i = 0; i < rows.length; i += 32) {
    const values: Argument[] = [];
    const tuples = rows.slice(i, i + 32).map(row => "(" + marks(values, row) + ")");
    await tx.write(statement(tuples.join(",")), values);
  }
}

const provenanceSql = (tuples: string) => `INSERT INTO knowledge_provenance(
        workspace_id,relation_id,resource_key,module,origin,evidence,
        valid_from,valid_to,recorded_at,superseded_at,fact_key,source_time,extracted,confidence,conflict_group_id,in_conflict
      ) VALUES ${tuples}
      ON CONFLICT(workspace_id,relation_id,resource_key,module,origin) DO NOTHING`;
const temporalSql = (tuples: string) => `INSERT INTO knowledge_facts(
          workspace_id,id,fact_key,subject_id,subject_type,predicate,object_id,object_type,
          value_text,value_json,relation_id,source_resource_key,source_module,origin,evidence_json,
          source_time,valid_from,valid_to,recorded_at,superseded_at,extracted,confidence,
          conflict_group_id,in_conflict,principal_id,created_by
        ) VALUES ${tuples}
        ON CONFLICT(workspace_id,id) DO NOTHING`;

/** Only for first publications, with no superseded assertions to restore. */
export async function addInitialFacts(tx: IndexSql, workspace: string, assertions: Assertion[]) {
  if (!assertions.length) return;
  await addEndpoints(tx, workspace, assertions.map(entry => entry.fact));
  const rows = assertions.map(entry => assertionRows(workspace, entry, false));
  await insertRows(tx, rows.map(row => row.provenance), provenanceSql);
  await insertRows(tx, rows.map(row => row.temporal), temporalSql);
}

/** Adds facts taken from one resource. An entity or a relation that is already there stays as it is. */
export async function addFacts(tx: IndexSql, resource: ResourceRef, facts: readonly GraphFact[], defaultRecordedAt = Date.now(), bitemporal = true) {
  const source = keyOf(resource);
  await addEndpoints(tx, resource.workspace, facts);
  for (const fact of facts) {
    if (!bitemporal) {
      await tx.write(`INSERT INTO knowledge_provenance(workspace_id,relation_id,resource_key,module,origin,evidence) VALUES($1,$2,$3,$4,$5,$6)
        ON CONFLICT(workspace_id,relation_id,resource_key,module,origin) DO NOTHING`, [
        resource.workspace, fact.id, source, fact.module, fact.origin, fact.evidence ? JSON.stringify(fact.evidence) : null,
      ]);
      continue;
    }
    const existingFacts = await tx.rows(
      `SELECT id, superseded_at FROM knowledge_facts
       WHERE workspace_id=$1 AND relation_id=$2 AND source_resource_key=$3 AND source_module=$4 AND origin=$5`,
      [resource.workspace, fact.id, source, fact.module, fact.origin],
    );
    const deterministicId = `rel:${fact.id}:${fact.module}:${fact.origin}:${source}`;
    const restored = existingFacts.some(row => String(row.id) === deterministicId);
    const rows = assertionRows(resource.workspace, { fact, source, at: defaultRecordedAt }, restored);
    await insertRows(tx, [rows.provenance], provenanceSql);
    // A restored source can assert the same fact again after supersession.
    if (!existingFacts.some(row => row.superseded_at === null)) {
      await insertRows(tx, [rows.temporal], temporalSql);
    }
  }
}

const UNSTATED = `NOT EXISTS (SELECT 1 FROM knowledge_provenance s WHERE s.workspace_id=knowledge_relations.workspace_id AND s.relation_id=knowledge_relations.id)`;
const UNNAMED = `NOT EXISTS (SELECT 1 FROM knowledge_relations r WHERE r.workspace_id=knowledge_entities.workspace_id
  AND (r.from_id=knowledge_entities.id OR r.to_id=knowledge_entities.id))`;

/** Cleans or deletes conflicts orphaned after bitemporal facts are removed by scope/extraction withdrawal (Finding #10). */
async function cleanConflictsForRemovedFacts(tx: IndexSql, workspace: string, removedIds: ReadonlySet<string>) {
  if (!removedIds.size) return;
  const conflicts = await tx.rows("SELECT id, fact_ids_json FROM knowledge_conflicts WHERE workspace_id=$1", [workspace]);
  for (const row of conflicts) {
    const conflictId = String(row.id);
    const factIds = JSON.parse(String(row.fact_ids_json)) as string[];
    const remaining = factIds.filter(fid => !removedIds.has(fid));
    if (remaining.length === factIds.length) continue;
    if (remaining.length < 2) {
      await tx.write("DELETE FROM knowledge_conflicts WHERE workspace_id=$1 AND id=$2", [workspace, conflictId]);
      if (remaining.length === 1) {
        await tx.write("UPDATE knowledge_facts SET conflict_group_id=NULL, in_conflict=0 WHERE workspace_id=$1 AND id=$2", [workspace, remaining[0]]);
      }
    } else {
      await tx.write("UPDATE knowledge_conflicts SET fact_ids_json=$3 WHERE workspace_id=$1 AND id=$2", [workspace, conflictId, JSON.stringify(remaining)]);
    }
  }
}

/** Removes every fact one resource is the source of, then the relations nothing states and the entities nothing names. */
export async function dropFactsOf(tx: IndexSql, resource: ResourceRef, kind?: "model" | "citedModule", bitemporal = false) {
  const filter = (alias: string) => kind === "model" ? ` AND ${alias}origin='model'` : kind === "citedModule" ? ` AND ${alias}origin='module' AND ${alias}evidence IS NOT NULL` : "";
  const coordinates = [resource.workspace, keyOf(resource)];
  if (bitemporal && kind) {
    const factFilter = kind === "model" ? " AND origin='model'" : " AND origin='module' AND evidence_json IS NOT NULL";
    const removed = await tx.rows(`DELETE FROM knowledge_facts WHERE workspace_id=$1 AND source_resource_key=$2${factFilter} RETURNING id`, coordinates);
    if (removed.length) await cleanConflictsForRemovedFacts(tx, resource.workspace, new Set(removed.map(r => String(r.id))));
  }
  const stated = await tx.rows(`SELECT DISTINCT r.id,r.from_id,r.to_id FROM knowledge_provenance s
    JOIN knowledge_relations r ON r.workspace_id=s.workspace_id AND r.id=s.relation_id
    WHERE s.workspace_id=$1 AND s.resource_key=$2${filter("s.")}`, coordinates);
  if (!stated.length) return;
  await tx.write("DELETE FROM knowledge_provenance WHERE workspace_id=$1 AND resource_key=$2" + filter(""), coordinates);
  // In pieces: a resource may state more facts than one statement takes parameters.
  for (let offset = 0; offset < stated.length; offset += 400) {
    const piece = stated.slice(offset, offset + 400);
    const relations: Argument[] = [resource.workspace];
    await tx.write(`DELETE FROM knowledge_relations WHERE workspace_id=$1 AND id IN (${marks(relations, piece.map(row => String(row.id)))}) AND ${UNSTATED}`, relations);
    const ends: Argument[] = [resource.workspace];
    const ids = [...new Set(piece.flatMap(row => [String(row.from_id), String(row.to_id)]))];
    await tx.write(`DELETE FROM knowledge_entities WHERE workspace_id=$1 AND id IN (${marks(ends, ids)}) AND ${UNNAMED}`, ends);
  }
}

/** Disabling a model use withdraws model observations while retaining module declarations and the lexical index. */
export async function forgetExtractions(tx: IndexSql, workspace: string, module: string, generation: number, bitemporal = false) {
  await tx.write("DELETE FROM knowledge_provenance WHERE workspace_id=$1 AND module=$2 AND origin='model'", [workspace, module]);
  if (bitemporal) {
    const removed = await tx.rows("DELETE FROM knowledge_facts WHERE workspace_id=$1 AND source_module=$2 AND origin='model' RETURNING id", [workspace, module]);
    if (removed.length) await cleanConflictsForRemovedFacts(tx, workspace, new Set(removed.map(r => String(r.id))));
  }
  await tx.write(`DELETE FROM knowledge_relations WHERE workspace_id=$1 AND ${UNSTATED}`, [workspace]);
  await tx.write(`DELETE FROM knowledge_entities WHERE workspace_id=$1 AND ${UNNAMED}`, [workspace]);
  await tx.write(`UPDATE knowledge_resources SET extraction_revision=NULL,extracted_revision=NULL,generation=$3,search_version=$3,projection_version=$3
    WHERE workspace_id=$1 AND module=$2`, [workspace, module, generation]);
}

/** Removes the facts taken from a module's resources, or from those in one of its places, when its indexing is switched off. */
export async function dropFactsIn(tx: IndexSql, workspace: string, module: string, place: string, bitemporal = false) {
  const values: Argument[] = [workspace, module];
  const inPlace = place ? ` AND resource_key IN (SELECT resource_key FROM knowledge_places WHERE workspace_id=$1 AND place=$${values.push(place)})` : "";
  await tx.write(`DELETE FROM knowledge_provenance WHERE workspace_id=$1
    AND resource_key IN (SELECT resource_key FROM knowledge_resources WHERE workspace_id=$1 AND module=$2)${inPlace}`, values);
  if (bitemporal) {
    const factValues: Argument[] = [workspace, module];
    const inPlaceFacts = place ? ` AND source_resource_key IN (SELECT resource_key FROM knowledge_places WHERE workspace_id=$1 AND place=$${factValues.push(place)})` : "";
    const removed = await tx.rows(
      `DELETE FROM knowledge_facts WHERE workspace_id=$1
       AND (source_module=$2 OR source_resource_key IN (SELECT resource_key FROM knowledge_resources WHERE workspace_id=$1 AND module=$2))${inPlaceFacts}
       RETURNING id`,
      factValues,
    );
    if (removed.length) await cleanConflictsForRemovedFacts(tx, workspace, new Set(removed.map(r => String(r.id))));
  }
  // A switch is rare and may cover most of an organization: what is left without a source is found in one pass.
  await tx.write(`DELETE FROM knowledge_relations WHERE workspace_id=$1 AND ${UNSTATED}`, [workspace]);
  await tx.write(`DELETE FROM knowledge_entities WHERE workspace_id=$1 AND ${UNNAMED}`, [workspace]);
}

/** Limits ranked passages to an entity's own or to those of resources that are entities (knowledge.ts, `rankedPassages`). */
export function entityFilters(query: { entities?: { type?: string }; about?: string; entityType?: string }, bind: (value: Argument) => string, alias: "p" | "v" = "p") {
  const filters: string[] = [];
  const own = `SELECT 1 FROM knowledge_entities e WHERE e.workspace_id=${alias}.workspace_id AND e.resource_key=${alias}.resource_key`;
  const sources = `FROM knowledge_provenance s JOIN knowledge_relations r ON r.workspace_id=s.workspace_id AND r.id=s.relation_id`;
  const stated = `s.workspace_id=${alias}.workspace_id AND s.resource_key=${alias}.resource_key`;
  if (query.entities) {
    const type = query.entities.type ? ` AND e.type=${bind(query.entities.type)}` : "";
    filters.push(`EXISTS (${own}${type})`);
  }
  if (query.about) {
    const entity = bind(query.about);
    filters.push(`(EXISTS (${own} AND e.id=${entity})
      OR EXISTS (SELECT 1 ${sources} WHERE ${stated} AND (r.from_id=${entity} OR r.to_id=${entity})))`);
  }
  if (query.entityType) {
    const type = bind(query.entityType);
    const direct = query.entityType === "Policy" ? "decisions.policy" : query.entityType === "Decision" ? "decisions.decision" : undefined;
    filters.push(`(${direct ? `${alias}.resource_type=${bind(direct)} OR ` : ""}EXISTS (${own} AND e.type=${type})
      OR EXISTS (SELECT 1 ${sources} JOIN knowledge_entities e ON e.workspace_id=r.workspace_id AND e.id IN (r.from_id,r.to_id)
        WHERE ${stated} AND e.type=${type}))`);
  }
  return filters;
}

export function graphRepository(sql: IndexSql, engine: Engine): Pick<KnowledgeRepository, "entities" | "entitiesOf" | "relationsOf" | "titles" | "topicObservations"> {
  // The anchor's kind inside the stored passage: a file's name and a message's text are the resource as a whole.
  const anchorKind = engine === "sqlite" ? "json_extract(passage,'$.anchor.kind')" : "(passage::jsonb #>> '{anchor,kind}')";
  const labelOf = engine === "sqlite" ? "json_extract(e.entity,'$.quote')" : "(e.entity::jsonb->>'quote')";
  return {
    async topicObservations(workspace, label, after, limit) {
      const values: Argument[] = [workspace, after.label, after.id, limit];
      const exact = label === undefined ? "" : " AND " + labelOf + "=$" + values.push(label);
      const rows = await sql.rows(`SELECT ${labelOf} AS topic,r.id,r.from_id,r.to_id,s.resource_key,s.module,s.evidence
        FROM knowledge_entities e JOIN knowledge_relations r ON r.workspace_id=e.workspace_id AND r.to_id=e.id
        JOIN knowledge_provenance s ON s.workspace_id=r.workspace_id AND s.relation_id=r.id
        WHERE e.workspace_id=$1 AND e.type='Topic' AND r.type='about' AND s.origin='model' AND s.evidence IS NOT NULL
        AND length(${labelOf}) BETWEEN 1 AND 120 AND (${labelOf}>$2 OR ($3<>'' AND ${labelOf}=$2 AND r.id>$3))${exact}
        ORDER BY ${labelOf},r.id LIMIT $4`, values);
      return rows.map(row => ({ label: String(row.topic), relation: { id: String(row.id), type: "about", from: String(row.from_id), to: String(row.to_id),
        sources: [{ resource: refOf(workspace, String(row.resource_key)), module: String(row.module), origin: "model", evidence: JSON.parse(String(row.evidence)) }] } }));
    },
    async entities(workspace, ids) {
      if (!ids.length) return [];
      const values: Argument[] = [workspace];
      return (await sql.rows(`SELECT id,type,entity FROM knowledge_entities WHERE workspace_id=$1 AND id IN (${marks(values, [...new Set(ids)])})`, values)).map(entityOf);
    },
    async entitiesOf(workspace, resources) {
      const keys = [...new Set(resources.filter(ref => ref.workspace === workspace).map(keyOf))];
      if (!keys.length) return [];
      const values: Argument[] = [workspace];
      return (await sql.rows(`SELECT id,type,entity FROM knowledge_entities WHERE workspace_id=$1 AND resource_key IN (${marks(values, keys)}) ORDER BY id`, values)).map(entityOf);
    },
    async relationsOf(workspace, entities, { types, after, limit, validAt, knownAt }) {
      if (!entities.length || limit <= 0 || types?.length === 0) return [];
      const values: Argument[] = [workspace];
      const ends = marks(values, [...new Set(entities)]);
      // The same positions twice: PostgreSQL reuses a numbered parameter, and the SQLite adapter binds it again.
      const filters = [`workspace_id=$1`, `(from_id IN (${ends}) OR to_id IN (${ends}))`];
      if (types) filters.push(`type IN (${marks(values, [...new Set(types)])})`);
      if (after !== undefined) filters.push(`id > $${values.push(after)}`);
      // Push bitemporal provenance filtering into SQL before LIMIT so out-of-window relations never starve results (Finding #11).
      if (validAt !== undefined || knownAt !== undefined) {
        const subFilters = ["s.workspace_id=knowledge_relations.workspace_id", "s.relation_id=knowledge_relations.id"];
        if (validAt !== undefined) {
          const vParam = "$" + values.push(validAt);
          subFilters.push(`s.valid_from <= ${vParam} AND (s.valid_to IS NULL OR ${vParam} < s.valid_to)`);
        }
        if (knownAt !== undefined) {
          const kParam = "$" + values.push(knownAt);
          subFilters.push(`s.recorded_at <= ${kParam} AND (s.superseded_at IS NULL OR ${kParam} < s.superseded_at)`);
        } else {
          subFilters.push("s.superseded_at IS NULL");
        }
        filters.push(`EXISTS (SELECT 1 FROM knowledge_provenance s WHERE ${subFilters.join(" AND ")})`);
      }
      const rows = await sql.rows(`SELECT id,type,from_id,to_id FROM knowledge_relations WHERE ${filters.join(" AND ")} ORDER BY id LIMIT $${values.push(limit)}`, values);
      if (!rows.length) return [];
      const found: Argument[] = [workspace];
      const provFilters = [`workspace_id=$1`, `relation_id IN (${marks(found, rows.map(row => String(row.id)))})`];
      if (validAt !== undefined) {
        const vParam = "$" + found.push(validAt);
        provFilters.push(`valid_from <= ${vParam} AND (valid_to IS NULL OR ${vParam} < valid_to)`);
      }
      if (knownAt !== undefined) {
        const kParam = "$" + found.push(knownAt);
        provFilters.push(`recorded_at <= ${kParam} AND (superseded_at IS NULL OR ${kParam} < superseded_at)`);
      } else {
        provFilters.push("superseded_at IS NULL");
      }
      const sources = await sql.rows(`SELECT relation_id,resource_key,module,origin,evidence,valid_from,valid_to,recorded_at,superseded_at,source_time,extracted,confidence,fact_key,conflict_group_id,in_conflict FROM knowledge_provenance
        WHERE ${provFilters.join(" AND ")} ORDER BY relation_id,resource_key,module`, found);
      const relations = new Map<string, GraphRelation>(rows.map(row =>
        [String(row.id), { id: String(row.id), type: String(row.type), from: String(row.from_id), to: String(row.to_id), sources: [] }]));
      const includeTemporal = validAt !== undefined || knownAt !== undefined;
      for (const row of sources) {
        const temporal = includeTemporal ? {
          validFrom: Number(row.valid_from ?? 0),
          validTo: row.valid_to == null ? null : Number(row.valid_to),
          recordedAt: Number(row.recorded_at ?? 0),
          supersededAt: row.superseded_at == null ? null : Number(row.superseded_at),
          ...(row.source_time != null ? { sourceTime: Number(row.source_time) } : {}),
          extracted: Number(row.extracted ?? 0) === 1,
          ...(row.confidence != null ? { confidence: Number(row.confidence) } : {}),
          ...(row.fact_key ? { factKey: String(row.fact_key) } : {}),
          ...(row.conflict_group_id != null ? { conflictGroupId: String(row.conflict_group_id) } : {}),
          inConflict: Number(row.in_conflict ?? 0) === 1,
        } : {};
        const source = { resource: refOf(workspace, String(row.resource_key)), module: String(row.module), ...temporal };
        const relation = relations.get(String(row.relation_id));
        if (row.origin === "module") relation?.sources.push({ ...source, origin: "module", ...(row.evidence ? { evidence: JSON.parse(String(row.evidence)) } : {}) });
        else if (row.origin === "model" && row.evidence) relation?.sources.push({ ...source, origin: "model", evidence: JSON.parse(String(row.evidence)) });
      }
      return [...relations.values()].filter(relation => validAt === undefined && knownAt === undefined ? true : relation.sources.length > 0);
    },
    async titles(workspace, resources) {
      const keys = [...new Set(resources.filter(ref => ref.workspace === workspace).map(keyOf))];
      if (!keys.length) return [];
      const values: Argument[] = [workspace];
      const rows = await sql.rows(`SELECT p.passage,m.passage_revision,m.passage_updated_at FROM knowledge_passages p ${resourceJoin}
        WHERE p.workspace_id=$1 AND p.resource_key IN (${marks(values, keys)}) AND ${anchorKind} IN ('file','message') ORDER BY p.id`, values);
      return rows.map(currentPassage);
    },
  };
}
