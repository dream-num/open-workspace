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

/** Adds facts taken from one resource. An entity or a relation that is already there stays as it is. */
export async function addFacts(tx: IndexSql, resource: ResourceRef, facts: readonly GraphFact[]) {
  const source = keyOf(resource);
  for (const fact of facts) {
    for (const end of [fact.from, fact.to]) {
      if (end.resource && end.resource.workspace !== resource.workspace) throw new Error("A fact names a resource of another organization.");
      const { id, type, ...reference } = end;
      await tx.write(`INSERT INTO knowledge_entities(workspace_id,id,type,resource_key,entity) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(workspace_id,id) DO NOTHING`, [resource.workspace, id, type, end.resource ? keyOf(end.resource) : null, JSON.stringify(reference)]);
    }
    await tx.write(`INSERT INTO knowledge_relations(workspace_id,id,type,from_id,to_id) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(workspace_id,id) DO NOTHING`, [resource.workspace, fact.id, fact.type, fact.from.id, fact.to.id]);
    await tx.write(`INSERT INTO knowledge_provenance(workspace_id,relation_id,resource_key,module,origin,evidence) VALUES($1,$2,$3,$4,$5,$6)
      ON CONFLICT(workspace_id,relation_id,resource_key,module,origin) DO NOTHING`, [resource.workspace, fact.id, source, fact.module, fact.origin, fact.evidence ? JSON.stringify(fact.evidence) : null]);
  }
}

const UNSTATED = `NOT EXISTS (SELECT 1 FROM knowledge_provenance s WHERE s.workspace_id=knowledge_relations.workspace_id AND s.relation_id=knowledge_relations.id)`;
const UNNAMED = `NOT EXISTS (SELECT 1 FROM knowledge_relations r WHERE r.workspace_id=knowledge_entities.workspace_id
  AND (r.from_id=knowledge_entities.id OR r.to_id=knowledge_entities.id))`;

/** Removes every fact one resource is the source of, then the relations nothing states and the entities nothing names. */
export async function dropFactsOf(tx: IndexSql, resource: ResourceRef, kind?: "model" | "citedModule") {
  const filter = (alias: string) => kind === "model" ? ` AND ${alias}origin='model'` : kind === "citedModule" ? ` AND ${alias}origin='module' AND ${alias}evidence IS NOT NULL` : "";
  const coordinates = [resource.workspace, keyOf(resource)];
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
export async function forgetExtractions(tx: IndexSql, workspace: string, module: string, generation: number) {
  await tx.write("DELETE FROM knowledge_provenance WHERE workspace_id=$1 AND module=$2 AND origin='model'", [workspace, module]);
  await tx.write(`DELETE FROM knowledge_relations WHERE workspace_id=$1 AND ${UNSTATED}`, [workspace]);
  await tx.write(`DELETE FROM knowledge_entities WHERE workspace_id=$1 AND ${UNNAMED}`, [workspace]);
  await tx.write("UPDATE knowledge_resources SET extraction_revision=NULL, extracted_revision=NULL, generation=$3 WHERE workspace_id=$1 AND module=$2", [workspace, module, generation]);
}

/** Removes the facts taken from a module's resources, or from those in one of its places, when its indexing is switched off. */
export async function dropFactsIn(tx: IndexSql, workspace: string, module: string, place: string) {
  const values: Argument[] = [workspace, module];
  const inPlace = place ? ` AND resource_key IN (SELECT resource_key FROM knowledge_places WHERE workspace_id=$1 AND place=$${values.push(place)})` : "";
  await tx.write(`DELETE FROM knowledge_provenance WHERE workspace_id=$1
    AND resource_key IN (SELECT resource_key FROM knowledge_resources WHERE workspace_id=$1 AND module=$2)${inPlace}`, values);
  // A switch is rare and may cover most of an organization: what is left without a source is found in one pass.
  await tx.write(`DELETE FROM knowledge_relations WHERE workspace_id=$1 AND ${UNSTATED}`, [workspace]);
  await tx.write(`DELETE FROM knowledge_entities WHERE workspace_id=$1 AND ${UNNAMED}`, [workspace]);
}

/** Limits ranked passages to an entity's own or to those of resources that are entities (knowledge.ts, `rankedPassages`). */
export function entityFilters(query: { entities?: { type?: string }; about?: string }, bind: (value: Argument) => string) {
  const filters: string[] = [];
  if (query.entities) {
    const type = query.entities.type ? ` AND e.type=${bind(query.entities.type)}` : "";
    filters.push(`EXISTS (SELECT 1 FROM knowledge_entities e WHERE e.workspace_id=p.workspace_id AND e.resource_key=p.resource_key${type})`);
  }
  if (query.about) {
    const entity = bind(query.about);
    filters.push(`(EXISTS (SELECT 1 FROM knowledge_entities e WHERE e.workspace_id=p.workspace_id AND e.id=${entity} AND e.resource_key=p.resource_key)
      OR EXISTS (SELECT 1 FROM knowledge_provenance s JOIN knowledge_relations r ON r.workspace_id=s.workspace_id AND r.id=s.relation_id
        WHERE s.workspace_id=p.workspace_id AND s.resource_key=p.resource_key AND (r.from_id=${entity} OR r.to_id=${entity})))`);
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
    async relationsOf(workspace, entities, { types, after, limit }) {
      if (!entities.length || limit <= 0 || types?.length === 0) return [];
      const values: Argument[] = [workspace];
      const ends = marks(values, [...new Set(entities)]);
      // The same positions twice: PostgreSQL reuses a numbered parameter, and the SQLite adapter binds it again.
      const filters = [`workspace_id=$1`, `(from_id IN (${ends}) OR to_id IN (${ends}))`];
      if (types) filters.push(`type IN (${marks(values, [...new Set(types)])})`);
      if (after !== undefined) filters.push(`id > $${values.push(after)}`);
      const rows = await sql.rows(`SELECT id,type,from_id,to_id FROM knowledge_relations WHERE ${filters.join(" AND ")} ORDER BY id LIMIT $${values.push(limit)}`, values);
      if (!rows.length) return [];
      const found: Argument[] = [workspace];
      const sources = await sql.rows(`SELECT relation_id,resource_key,module,origin,evidence FROM knowledge_provenance
        WHERE workspace_id=$1 AND relation_id IN (${marks(found, rows.map(row => String(row.id)))}) ORDER BY relation_id,resource_key,module`, found);
      const relations = new Map<string, GraphRelation>(rows.map(row =>
        [String(row.id), { id: String(row.id), type: String(row.type), from: String(row.from_id), to: String(row.to_id), sources: [] }]));
      for (const row of sources) {
        const source = { resource: refOf(workspace, String(row.resource_key)), module: String(row.module) };
        const relation = relations.get(String(row.relation_id));
        if (row.origin === "module") relation?.sources.push({ ...source, origin: "module", ...(row.evidence ? { evidence: JSON.parse(String(row.evidence)) } : {}) });
        else if (row.origin === "model" && row.evidence) relation?.sources.push({ ...source, origin: "model", evidence: JSON.parse(String(row.evidence)) });
      }
      return [...relations.values()];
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
