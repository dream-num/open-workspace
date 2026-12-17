import type { ResourceRef } from "@open-workspace/core/resource";
import type { KnowledgeRepository, ResourceIndex } from "@open-workspace/knowledge-server/repository";
import { collectPage } from "@open-workspace/server-core/tasks";
import { resourceKey, tick, type Argument, type IndexSql } from "../knowledge.ts";
import { addInitialFacts } from "../knowledge-graph.ts";
import { sourceTermCounts } from "../knowledge-terms.ts";

type Reservation = { generation: number; checkpoint?: string };
type Publication = { index: ResourceIndex; generation: number };
type Write = <T>(workspace: string, change: (tx: IndexSql) => Promise<T>) => Promise<T>;

/** Reserve before reading originals. Give repeated keys distinct generations
 * even within one page. Only the last reservation can subsequently publish. */
async function reserve(tx: IndexSql, workspace: string, keys: string[]) {
  const rows = await tx.rows(`WITH epoch AS (
      INSERT INTO knowledge_epochs(workspace_id,generation) VALUES($1,$2)
      ON CONFLICT(workspace_id) DO UPDATE SET generation=knowledge_epochs.generation+$2
      RETURNING generation
    ), asked AS (
      SELECT key, ordinal, epoch.generation-$2+ordinal AS generation FROM epoch,
        jsonb_array_elements_text($3::jsonb) WITH ORDINALITY AS req(key,ordinal)
    ), saved AS (
      INSERT INTO knowledge_resources(workspace_id,resource_key,generation)
      SELECT $1,key,max(generation) FROM asked GROUP BY key ORDER BY key
      ON CONFLICT(workspace_id,resource_key) DO UPDATE SET generation=excluded.generation
      RETURNING resource_key,source_checkpoint
    ) SELECT a.generation,s.source_checkpoint FROM asked a JOIN saved s ON s.resource_key=a.key ORDER BY a.ordinal`,
    [workspace, keys.length, JSON.stringify(keys)]);
  return rows.map(row => ({ generation: Number(row.generation), ...(typeof row.source_checkpoint === "string" && { checkpoint: row.source_checkpoint }) }));
}

/** The existing publication path owns prior history, incremental updates,
 * protected documents, embeddings, extractions and member projections. */
function simple(index: ResourceIndex) {
  if (index.delta || index.citedFacts || index.extractionRevision !== undefined || index.revision?.endsWith(":protected")) return false;
  if (index.passages.length !== 1 || index.places.length > 8 || (index.facts?.length ?? 0) > 16) return false;
  const { passage, vector } = index.passages[0];
  return !passage.currentOnly && !vector && !passage.people?.length && passage.resource.workspace === index.resource.workspace
    && resourceKey(passage.resource) === resourceKey(index.resource)
    && index.places.every(place => place.workspace === index.resource.workspace);
}

async function publish(tx: IndexSql, workspace: string, page: Publication[]) {
  // Older installations and changes to scope still take the parent lock.
  // The epoch row orders publication with any ACL refresh joining another store.
  const published = await tick(tx, workspace);
  const inputs = page.map(({ generation, index }) => ({
    key: resourceKey(index.resource), generation, module: index.module,
    places: ["", ...new Set(index.places.map(resourceKey))],
    revision: index.revision ?? index.passages[0].passage.revision,
    updated: index.updatedAt ?? index.passages[0].passage.updatedAt,
    checkpoint: index.checkpoint, terms: sourceTermCounts([index.passages[0].words]),
  }));
  const ready = await tx.rows(`WITH requested AS (
      SELECT * FROM jsonb_to_recordset($2::jsonb) AS r(key text,generation bigint,module text,
        places jsonb,revision text,updated bigint,checkpoint text,terms text)
    ) UPDATE knowledge_resources k SET module=r.module, search_version=$3, projection_version=$3,
        passage_revision=r.revision, passage_updated_at=r.updated, source_checkpoint=r.checkpoint, term_counts=r.terms
      FROM requested r WHERE k.workspace_id=$1 AND k.resource_key=r.key AND k.generation=r.generation
        AND k.search_version=0 AND k.module IS NULL
        AND NOT EXISTS (SELECT 1 FROM knowledge_scopes s WHERE s.workspace_id=$1 AND s.module=r.module
          AND s.place IN (SELECT jsonb_array_elements_text(r.places)) AND (s.enabled=0 OR s.generation>r.generation))
      RETURNING k.resource_key,k.generation`, [workspace, JSON.stringify(inputs), published]);
  const saved = new Map(ready.map(row => [String(row.resource_key), Number(row.generation)]));
  const accepted = inputs.map(row => saved.get(row.key) === row.generation);
  const places: Argument[] = [], passages: Argument[] = [];
  const placeRows: string[] = [], passageRows: string[] = [];
  const tuple = (args: Argument[], values: Argument[]) => "(" + values.map(value => "$" + args.push(value)).join(",") + ")";
  const facts: Parameters<typeof addInitialFacts>[2] = [];
  for (const [i, { index }] of page.entries()) {
    if (!accepted[i]) continue;
    const { key, revision, updated, places: refs } = inputs[i];
    const { passage, words } = index.passages[0];
    const at = index.recordedAt ?? Date.now();
    for (const place of refs.slice(1)) placeRows.push(tuple(places, [workspace, key, place]));
    passageRows.push(tuple(passages, [workspace, key, passage.id, index.module, index.resource.type, JSON.stringify(passage),
      words.join(" "), passage.field ?? "body", index.documentVersion ?? revision, updated, at]));
    for (const fact of index.facts ?? []) facts.push({ fact, source: key, at });
  }
  if (placeRows.length) await tx.write(`INSERT INTO knowledge_places(workspace_id,resource_key,place)
    VALUES ${placeRows.join(",")}`, places);
  if (passageRows.length) await tx.write(`INSERT INTO knowledge_passages(workspace_id,resource_key,id,module,resource_type,passage,
    words,field,document_version,version_valid_from,recorded_at) VALUES ${passageRows.join(",")}`, passages);
  await addInitialFacts(tx, workspace, facts);
  return accepted;
}

export function installIndexPages(repository: KnowledgeRepository, write: Write) {
  // At most one local writer per workspace. Reservations come first so a
  // later edit in this page supersedes a publication of the same original.
  const submit = collectPage<string | Publication, Reservation | boolean>(32, (workspace, page) => write(workspace, async tx => {
    const keys = page.filter(item => typeof item === "string");
    const snapshots = page.filter(item => typeof item !== "string");
    const reserved = keys.length ? await reserve(tx, workspace, keys) : [];
    const published = snapshots.length ? await publish(tx, workspace, snapshots) : [];
    let r = 0, p = 0;
    return page.map(item => typeof item === "string" ? reserved[r++] : published[p++]);
  }));
  repository.reserve = async (resource: ResourceRef) => {
    const result = await submit(resource.workspace, resourceKey(resource));
    if (typeof result === "boolean") throw new Error("Missing index reservation.");
    return result;
  };
  repository.publish = async (resource, generation, index) => {
    if (simple(index) && resource.workspace === index.resource.workspace && resourceKey(resource) === resourceKey(index.resource)) {
      if (await submit(resource.workspace, { index, generation }) === true) return true;
    }
    return repository.replace(resource, generation, index);
  };
}
