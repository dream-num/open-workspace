import { WorkspaceError } from "@open-workspace/core/errors";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { IndexCandidate, IndexQuery, KnowledgeRepository, PassageVector, StoredNotebook, StoredNotebookNote, StoredNotebookSource } from "@open-workspace/knowledge-server/repository";
import { addFacts, dropFactsIn, dropFactsOf, entityFilters, forgetExtractions, graphRepository, type Engine } from "./knowledge-graph.ts";
import { archivePreviousPassages, bitemporalRepository, closeFactsOfDeletedResource } from "./knowledge-bitemporal.ts";
import { currentPassage, resourceJoin } from "./knowledge-passage.ts";
import { compatibleWriters, publishDocumentVersion } from "./knowledge-versions.ts";
import { sourceTermCounts } from "./knowledge-terms.ts";
import { searchStore } from "./knowledge-search.ts";
export { currentPassage, resourceJoin } from "./knowledge-passage.ts";

export type Argument = string | number | null;
export type Row = Record<string, unknown>;
export interface IndexSql {
  rows(sql: string, values: Argument[]): Promise<Row[]>;
  write(sql: string, values: Argument[]): Promise<void>;
  atomically<T>(work: (store: IndexSql) => Promise<T>): Promise<T>;
}
export type SearchDialect = (query: IndexQuery, sql: IndexSql) => Promise<IndexCandidate[]>;

/** The source-qualified resource is the identity. Component order and escaping are independent of JS object order. */
export const resourceKey = (ref: ResourceRef) => JSON.stringify([ref.type, ref.id, ref.source?.connection ?? null, ref.source?.id ?? null]);
export function resourceRevision(workspace: string, row: Row) {
  const [type, id, connection, source] = JSON.parse(String(row.resource_key)) as [string, string, string | null, string | null];
  const resource: ResourceRef = { workspace, type, id };
  if (connection !== null && source !== null) resource.source = { connection, id: source };
  return { resource, revision: typeof row.passage_revision === "string" ? row.passage_revision : undefined };
}
export const sqliteMatch = (words: string[]) => words.map(word => '"' + word.replaceAll('"', '""') + '"').join(" OR ");
/** Build an OR-of-AND tsquery from pre-tokenized words without invoking PostgreSQL's locale-dependent text parser. */
export const postgresWordsQuery = (param: string) => `(SELECT string_agg('(' || term || ')', ' | ')::tsquery FROM (
  SELECT string_agg('''' || replace(replace(lower(part), '\\', '\\\\'), '''', '''''') || '''', ' & ') AS term
  FROM jsonb_array_elements_text(${param}::jsonb) WITH ORDINALITY AS input(word, idx),
    LATERAL unnest(string_to_array(input.word, ' ')) AS part
  WHERE part <> '' AND octet_length(lower(part)) <= 2046
  GROUP BY idx
) terms WHERE term IS NOT NULL)`;
export const personKey = (person: string) => person.includes("@") ? person.toLowerCase() : person;

export function usableVector(vector: PassageVector | undefined): vector is PassageVector {
  return !!vector && vector.values.length > 0 && vector.values.every(Number.isFinite) && vector.values.some(value => value !== 0);
}

const validPlace = (workspace: string, place: ResourceRef) => {
  if (place.workspace !== workspace) throw new Error("An indexing place must belong to the resource's workspace.");
  return resourceKey(place);
};

export async function tick(sql: IndexSql, workspace: string) {
  const [row] = await sql.rows(`INSERT INTO knowledge_epochs(workspace_id,generation) VALUES($1,1)
    ON CONFLICT(workspace_id) DO UPDATE SET generation=knowledge_epochs.generation+1 RETURNING generation`, [workspace]);
  return Number(row.generation);
}

async function allowed(sql: IndexSql, workspace: string, module: string, places: readonly ResourceRef[], generation?: number) {
  const values: Argument[] = [workspace, module, "", ...places.map(place => validPlace(workspace, place))];
  const marks = values.slice(2).map((_, n) => "$" + (n + 3)).join(",");
  let changed = "";
  if (generation !== undefined) {
    values.push(generation);
    changed = " OR generation>$" + values.length;
  }
  return !(await sql.rows(`SELECT 1 FROM knowledge_scopes WHERE workspace_id=$1 AND module=$2
    AND place IN (${marks}) AND (enabled=0${changed}) LIMIT 1`, values)).length;
}

type MappingTransaction = <T>(workspace: string, write: (store: IndexSql) => Promise<T>) => Promise<T>;

export function knowledgeRepository(rootSql: IndexSql, search: SearchDialect, engine: Engine, mappingTransaction: MappingTransaction): KnowledgeRepository {
  let migrated = false;
  async function checkBitemporalSchema(tx: IndexSql) {
    if (migrated) return { facts: true, versions: true, sparse: true };
    const rows = await tx.rows("SELECT id FROM schema_migrations WHERE id IN (685, 686, 861)", []);
    const ids = new Set(rows.map(row => Number(row.id)));
    migrated = ids.has(685) && ids.has(686) && ids.has(861);
    return { facts: ids.has(685), versions: ids.has(686), sparse: ids.has(861) };
  }
  const make = (sql: IndexSql): KnowledgeRepository => ({
    ...graphRepository(sql, engine),
    ...bitemporalRepository(sql, engine),
    bitemporalAtomically: work => sql.atomically(tx => work(make(tx))),
    ...searchStore(sql),
    async claimOcr(workspace, id, version, owner, now) {
      return sql.atomically(async tx => {
        // The remote Read API retains a completed result for 24 hours. No document content lives in this receipt.
        await tx.write("DELETE FROM knowledge_ocr_operations WHERE claimed_until < $1", [now - 23 * 60 * 60_000]);
        await tx.write(`INSERT INTO knowledge_ocr_operations(workspace_id,resource_id,version,owner,claimed_until) VALUES($1,$2,$3,$4,$5)
          ON CONFLICT(workspace_id,resource_id,version) DO UPDATE SET owner=excluded.owner,claimed_until=excluded.claimed_until
          WHERE knowledge_ocr_operations.operation IS NULL AND knowledge_ocr_operations.claimed_until <= $6`, [workspace, id, version, owner, now + 60_000, now]);
        const [row] = await tx.rows("SELECT owner,operation FROM knowledge_ocr_operations WHERE workspace_id=$1 AND resource_id=$2 AND version=$3", [workspace, id, version]);
        return { claimed: row?.owner === owner, ...(typeof row?.operation === "string" ? { operation: row.operation } : {}) };
      });
    },
    async recordOcr(workspace, id, version, owner, operation) {
      return (await sql.rows(`UPDATE knowledge_ocr_operations SET operation=$5 WHERE workspace_id=$1 AND resource_id=$2 AND version=$3 AND owner=$4
        RETURNING owner`, [workspace, id, version, owner, operation])).length === 1;
    },
    async forgetOcr(workspace, id, version, operation) {
      await sql.write("DELETE FROM knowledge_ocr_operations WHERE workspace_id=$1 AND resource_id=$2 AND version=$3 AND operation=$4", [workspace, id, version, operation]);
    },
    async searchPassages(workspace, ids, scope) {
      if (!ids.length || scope?.place && scope.place.workspace !== workspace) return [];
      const marks = ids.map((_, i) => "$" + (i + 2)).join(",");
      const args: Argument[] = [workspace, ...ids];
      const filters = scope ? passageFilters({ ...scope, workspace, words: [], limit: ids.length }, value => "$" + args.push(value), "$1", engine) : ["p.workspace_id=$1"];
      return (await sql.rows(`SELECT p.passage,p.words,p.module,m.passage_revision,m.passage_updated_at FROM knowledge_passages p ${resourceJoin}
        WHERE p.id IN (${marks}) AND ${filters.join(" AND ")}`, args))
        .map(row => ({ passage: currentPassage(row), words: String(row.words), module: String(row.module) }));
    },
    async hiddenContributions(workspace, relations) {
      if (!relations.length) return [];
      const marks = relations.map((_, index) => "$" + (index + 2)).join(",");
      return (await sql.rows(`SELECT relation_id FROM knowledge_expertise_exclusions WHERE workspace_id=$1 AND relation_id IN (${marks})`, [workspace, ...relations])).map(row => String(row.relation_id));
    },
    setContribution: (workspace, person, personEntity, relation, hidden, onChange) => sql.atomically(async tx => {
      const own = await tx.rows(`SELECT id FROM knowledge_relations WHERE workspace_id=$1 AND id=$2 AND
        ((type IN ('authorOf','owns','memberOf','minutes.speakerOf') AND from_id=$3) OR (type='assignedTo' AND to_id=$3))`, [workspace, relation, personEntity]);
      if (!own.length) throw new WorkspaceError("not_found", "This contribution is unavailable.");
      const values = [workspace, person, relation];
      const changed = await tx.rows(hidden
        ? "INSERT INTO knowledge_expertise_exclusions(workspace_id,person,relation_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING relation_id"
        : "DELETE FROM knowledge_expertise_exclusions WHERE workspace_id=$1 AND person=$2 AND relation_id=$3 RETURNING relation_id", values);
      if (changed.length) await onChange();
    }),
    async mappingState(workspace) {
      const [latest] = await sql.rows("SELECT revision,published,document FROM knowledge_ontology_versions WHERE workspace_id=$1 ORDER BY revision DESC LIMIT 1", [workspace]);
      if (!latest) return { revision: 0, published: 0, mappings: [], versions: [] };
      // Limit history to the state the caller is reading, even if a second editor publishes during this query.
      const versions = await sql.rows("SELECT revision FROM knowledge_ontology_versions WHERE workspace_id=$1 AND revision=published AND revision<=$2 ORDER BY revision DESC", [workspace, Number(latest.revision)]);
      return { revision: Number(latest.revision), published: Number(latest.published), mappings: JSON.parse(String(latest.document)), versions: versions.map(row => Number(row.revision)) };
    },
    async publishedMappings(workspace, version) {
      const condition = version === undefined ? "" : " AND revision=$2";
      const [row] = await sql.rows(`SELECT revision,document FROM knowledge_ontology_versions WHERE workspace_id=$1 AND revision=published${condition} ORDER BY revision DESC LIMIT 1`,
        version === undefined ? [workspace] : [workspace, version]);
      return row && { version: Number(row.revision), mappings: JSON.parse(String(row.document)) };
    },
    writeMappings: (workspace, expected, mappings, publish, onWrite) => mappingTransaction(workspace, async tx => {
      const [latest] = await tx.rows("SELECT revision,published FROM knowledge_ontology_versions WHERE workspace_id=$1 ORDER BY revision DESC LIMIT 1", [workspace]);
      if (Number(latest?.revision ?? 0) !== expected) throw new WorkspaceError("conflict", "The ontology changed. Review the latest revision.");
      const revision = expected + 1;
      await tx.write("INSERT INTO knowledge_ontology_versions(workspace_id,revision,published,document) VALUES($1,$2,$3,$4)",
        [workspace, revision, publish ? revision : Number(latest?.published ?? 0), JSON.stringify(mappings)]);
      await onWrite(revision, graphRepository(tx, engine));
      return revision;
    }),
    async workspaceIds() {
      return (await sql.rows("SELECT id FROM workspaces ORDER BY id", [])).map(row => String(row.id));
    },
    begin: resource => sql.atomically(async tx => {
      const version = await tick(tx, resource.workspace);
      await tx.write(`INSERT INTO knowledge_resources(workspace_id,resource_key,generation) VALUES($1,$2,$3)
        ON CONFLICT(workspace_id,resource_key) DO UPDATE SET generation=excluded.generation`, [resource.workspace, resourceKey(resource), version]);
      return version;
    }),
    async checkpoint(resource) {
      const [row] = await sql.rows("SELECT source_checkpoint FROM knowledge_resources WHERE workspace_id=$1 AND resource_key=$2", [resource.workspace, resourceKey(resource)]);
      return typeof row?.source_checkpoint === "string" ? row.source_checkpoint : undefined;
    },
    replace: (resource, generation, index) => sql.atomically(async tx => {
      const coordinates = [resource.workspace, resourceKey(resource)];
      if (index && (index.resource.workspace !== resource.workspace || resourceKey(index.resource) !== coordinates[1])) throw new Error("Mismatched index resource.");
      // Serialize a publication with changes to the workspace's indexing switches, including a disable/re-enable round trip.
      // Publication must also advance the epoch: a search can run between begin() and replace().
      const published = await tick(tx, resource.workspace);
      const schema = await checkBitemporalSchema(tx);
      const [owner] = await tx.rows(`SELECT generation,extraction_revision,extraction_generation,extracted_revision,source_checkpoint,term_counts,passage_updated_at,passage_revision,projection_version,search_version${schema.sparse ? ",history_generation" : ""}
        FROM knowledge_resources WHERE workspace_id=$1 AND resource_key=$2`, coordinates);
      const removedWords: string[] = [];
      if (Number(owner?.generation) !== generation || (index && !await allowed(tx, resource.workspace, index.module, index.places, generation))) return false;
      if (index?.delta && owner.source_checkpoint !== index.delta.previous) return false;
      const docVersion = index ? (index.documentVersion ?? index.revision ?? index.passages[0]?.passage.revision ?? null) : null;
      const versionValidFrom = index ? (index.updatedAt ?? index.passages[0]?.passage.updatedAt ?? Date.now()) : Date.now();
      const recordedAt = index?.recordedAt ?? Date.now();
      const isProtected = Boolean(index?.revision?.endsWith(":protected"));
      const currentOnly = index?.passages.some(entry => entry.passage.currentOnly);
      const sparse = Boolean(schema.sparse && (index?.checkpoint || currentOnly) && docVersion && !isProtected)
        && (engine !== "postgres" || await compatibleWriters(tx));
      // A pre-861 reader may mistake a retained version for permission to read these passages.
      if (currentOnly && !sparse) throw new WorkspaceError("unavailable",
        "Current-only passages require all readers to support storage revision 861.", { retryable: true, retryAfter: 30 });
      let previousHead = false;
      if (isProtected && schema.versions) {
        // Protected projections must not inherit even a single historical body passage.
        await tx.write("DELETE FROM knowledge_passage_versions WHERE workspace_id=$1 AND resource_key=$2", coordinates);
        if (schema.sparse) await tx.write("DELETE FROM knowledge_document_versions WHERE workspace_id=$1 AND resource_key=$2", coordinates);
      } else if (schema.versions) {
        // A worker predating source checkpoints replaced the live rows without updating the document head.
        if (schema.sparse && owner.projection_version !== owner.search_version) {
          await tx.write("DELETE FROM knowledge_document_versions WHERE workspace_id=$1 AND resource_key=$2 AND version_valid_to IS NULL", coordinates);
        }
        if (schema.sparse && (sparse || owner.source_checkpoint || owner.history_generation)) {
          const repeated = sparse && !!index?.delta && index.delta.previous === index.checkpoint && index.revision === owner.passage_revision &&
            !index.delta.ids.length && !index.passages.length;
          previousHead = await publishDocumentVersion(tx, index, {
            workspace: resource.workspace, key: coordinates[1], generation: published,
            version: docVersion, validFrom: versionValidFrom, recordedAt, repeated, sparse,
          }, engine);
        }
        if (index && !previousHead) {
          const prevUpdatedAt = owner?.passage_updated_at != null ? Number(owner.passage_updated_at) : versionValidFrom;
          await archivePreviousPassages(tx, resource.workspace, coordinates[1], docVersion, versionValidFrom, prevUpdatedAt);
        }
      }
      if (index?.delta) {
        for (let i = 0; i < index.delta.ids.length; i += 200) {
          const ids = index.delta.ids.slice(i, i + 200);
          const removed = await tx.rows(`DELETE FROM knowledge_passages WHERE workspace_id=$1 AND resource_key=$2 AND id IN (${ids.map((_, j) => "$" + (j + 3)).join(",")}) RETURNING words`, [...coordinates, ...ids]);
          for (const row of removed) removedWords.push(String(row.words));
        }
        if (schema.versions && (!previousHead || !sparse)) {
          // Adopt a checkpoint created before migration 861 once, or leave sparse mode.
          const birth = schema.sparse ? ", first_generation=$6" : "";
          await tx.write(
            `UPDATE knowledge_passages SET document_version=$3, version_valid_from=$4, version_valid_to=NULL, recorded_at=$5${birth}
             WHERE workspace_id=$1 AND resource_key=$2`,
            [...coordinates, docVersion, versionValidFrom, recordedAt, ...(schema.sparse ? [sparse ? published : null] : [])],
          );
        }
      } else {
        await tx.write("DELETE FROM knowledge_passages WHERE workspace_id=$1 AND resource_key=$2", coordinates);
        await tx.write("DELETE FROM knowledge_places WHERE workspace_id=$1 AND resource_key=$2", coordinates);
      }
      // A resource that left the index takes the facts it was the source of with it; one indexed again keeps them.
      if (!index) {
        await dropFactsOf(tx, resource);
        if (schema.facts) await closeFactsOfDeletedResource(tx, resource, recordedAt);
      }
      const revision = index?.extractionRevision ?? null;
      const sameRevision = revision !== null && owner.extraction_revision === revision;
      const reservation = sameRevision ? Number(owner.extraction_generation) : generation;
      if (index && owner.extracted_revision != null && !sameRevision) await dropFactsOf(tx, resource, "model", schema.facts);
      if (index?.citedFacts) await dropFactsOf(tx, resource, "citedModule", schema.facts);
      // A stale worker attempting a full overwrite cannot refresh this marker. PostgreSQL
      // rolls the entire write back, including any preceding DELETE of shared live rows.
      const history = schema.sparse ? ", history_generation=" + (sparse ? "$7" : "NULL") : "";
      await tx.write(`UPDATE knowledge_resources SET module=$3, extraction_revision=$4, extraction_generation=$5,
        extracted_revision=$6, search_version=$7, projection_version=$7, passage_revision=$8, passage_updated_at=$9, source_checkpoint=$10, term_counts=$11${history}
        WHERE workspace_id=$1 AND resource_key=$2`, [...coordinates, index?.module ?? null, revision, revision === null ? null : reservation,
        sameRevision && owner.extracted_revision != null ? revision : null, published, index?.revision ?? index?.passages[0]?.passage.revision ?? null,
        index?.updatedAt ?? index?.passages[0]?.passage.updatedAt ?? null, index?.checkpoint ?? null,
        index ? sourceTermCounts(index.passages.map(entry => entry.words), index.delta ? owner.term_counts as string | null : undefined, removedWords) : null]);
      if (!index) return true;
      for (const place of new Set((index.delta ? [] : index.places).map(place => validPlace(resource.workspace, place)))) {
        await tx.write("INSERT INTO knowledge_places(workspace_id,resource_key,place) VALUES($1,$2,$3)", [...coordinates, place]);
      }
      for (let offset = 0; offset < index.passages.length; offset += 64) {
        const args: Argument[] = [];
        const people: Argument[][] = [];
        const rows = index.passages.slice(offset, offset + 64).map(({ passage, words, vector }) => {
          if (passage.resource.workspace !== resource.workspace || resourceKey(passage.resource) !== coordinates[1]) throw new Error("Mismatched passage resource.");
          const embedding = usableVector(vector) ? vector : undefined;
          for (const person of new Set(passage.people?.map(personKey))) people.push([resource.workspace, person, passage.id]);
          const row = [...coordinates, passage.id, index.module, resource.type, JSON.stringify(passage), words.join(" "), embedding?.connection ?? null,
            embedding?.model ?? null, embedding?.values.length ?? null, embedding ? JSON.stringify(embedding.values) : null, passage.field ?? "body",
            ...(schema.versions ? [docVersion, versionValidFrom, null, recordedAt] : []), ...(sparse ? [published] : [])];
          return "(" + row.map(value => "$" + args.push(value)).join(",") + ")";
        });
        const versionCols = schema.versions ? ",document_version,version_valid_from,version_valid_to,recorded_at" : "";
        await tx.write(`INSERT INTO knowledge_passages(workspace_id,resource_key,id,module,resource_type,passage,words,connection,model,dimensions,embedding,field${versionCols}${sparse ? ",first_generation" : ""})
          VALUES ${rows.join(",")}`, args);
        for (let i = 0; i < people.length; i += 200) {
          const values: Argument[] = [];
          const marks = people.slice(i, i + 200).map(row => "(" + row.map(value => "$" + values.push(value)).join(",") + ")");
          await tx.write("INSERT INTO knowledge_passage_people(workspace_id,person,passage_id) VALUES " + marks.join(","), values);
        }
      }
      if (index.facts?.length) await addFacts(tx, resource, index.facts, recordedAt, schema.facts);
      if (index.citedFacts?.length) await addFacts(tx, resource, index.citedFacts, recordedAt, schema.facts);
      return true;
    }),
    forgetExtractions: (workspace, module) => sql.atomically(async tx => {
      const generation = await tick(tx, workspace);
      const schema = await checkBitemporalSchema(tx);
      await forgetExtractions(tx, workspace, module, generation, schema.facts);
    }),
    async extractionGeneration(resource, revision) {
      const [row] = await sql.rows(`SELECT extraction_generation FROM knowledge_resources WHERE workspace_id=$1 AND resource_key=$2
        AND extraction_revision=$3 AND module IS NOT NULL AND extracted_revision IS NULL`, [resource.workspace, resourceKey(resource), revision]);
      return row ? Number(row.extraction_generation) : undefined;
    },
    replaceExtraction: (resource, generation, revision, facts) => sql.atomically(async tx => {
      const coordinates = [resource.workspace, resourceKey(resource), generation, revision];
      const schema = await checkBitemporalSchema(tx);
      const published = await tick(tx, resource.workspace);
      const claimed = await tx.rows(`UPDATE knowledge_resources SET extracted_revision=$4,search_version=$5,projection_version=$5 WHERE workspace_id=$1 AND resource_key=$2
        AND extraction_generation=$3 AND extraction_revision=$4 AND extracted_revision IS NULL
        AND EXISTS (SELECT 1 FROM knowledge_passages p WHERE p.workspace_id=$1 AND p.resource_key=$2) RETURNING module`, [...coordinates, published]);
      if (!claimed.length) return;
      await dropFactsOf(tx, resource, "model", schema.facts);
      await addFacts(tx, resource, facts, Date.now(), schema.facts);
    }),
    async passage(workspace, id) {
      const [row] = await sql.rows(`SELECT p.passage,m.passage_revision,m.passage_updated_at FROM knowledge_passages p ${resourceJoin} WHERE p.workspace_id=$1 AND p.id=$2`, [workspace, id]);
      return row && currentPassage(row);
    },
    async search(query) {
      if (query.place && query.place.workspace !== query.workspace) return [];
      if (!query.about || query.words.length || usableVector(query.vector)) return search(query, sql);
      if (query.limit <= 0 || query.after && query.after.score < 1) return [];
      const args: Argument[] = [query.workspace];
      const filters = passageFilters(query, value => "$" + args.push(value), "$1", engine);
      if (query.after?.score === 1) filters.push("p.id>$" + args.push(query.after.id));
      const rows = await sql.rows(`SELECT p.id,p.passage,m.passage_revision,m.passage_updated_at FROM knowledge_passages p ${resourceJoin}
        WHERE ${filters.join(" AND ")} ORDER BY p.id LIMIT $${args.push(query.limit)}`, args);
      return rows.map(row => ({ passage: currentPassage(row), cursor: { score: 1, id: String(row.id) } }));
    },
    enabled: (workspace, module, places) => allowed(sql, workspace, module, places),
    async scopeState({ workspace, module, place }) {
      const [row] = await sql.rows("SELECT enabled,generation FROM knowledge_scopes WHERE workspace_id=$1 AND module=$2 AND place=$3",
        [workspace, module, place ? validPlace(workspace, place) : ""]);
      return row ? { enabled: Boolean(Number(row.enabled)), version: Number(row.generation) } : { enabled: true, version: 0 };
    },
    setEnabled: (scope, enabled, options) => sql.atomically(async tx => {
      const { workspace, module } = scope;
      const place = scope.place ? validPlace(workspace, scope.place) : "";
      const generation = await tick(tx, workspace);
      const args = [workspace, module, place];
      const [existing] = await tx.rows("SELECT enabled,generation FROM knowledge_scopes WHERE workspace_id=$1 AND module=$2 AND place=$3", args);
      if (options && Number(existing?.generation ?? 0) !== options.expectedVersion) throw new WorkspaceError("conflict", "This indexing setting changed. Read it again before saving.");
      if ((existing ? !!Number(existing.enabled) : true) === enabled) return;
      await tx.write(`INSERT INTO knowledge_scopes(workspace_id,module,place,enabled,generation) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(workspace_id,module,place) DO UPDATE SET enabled=excluded.enabled,generation=excluded.generation`, [...args, Number(enabled), generation]);
      if (!enabled) {
        const schema = await checkBitemporalSchema(tx);
        const placeFilter = place ? " AND resource_key IN (SELECT resource_key FROM knowledge_places WHERE workspace_id=$1 AND place=$3)" : "";
        await tx.write("DELETE FROM knowledge_passages WHERE workspace_id=$1 AND module=$2" + placeFilter, place ? args : args.slice(0, 2));
        if (schema.versions) await tx.write("DELETE FROM knowledge_passage_versions WHERE workspace_id=$1 AND module=$2" + placeFilter, place ? args : args.slice(0, 2));
        if (schema.sparse) await tx.write("DELETE FROM knowledge_document_versions WHERE workspace_id=$1 AND module=$2" + placeFilter, place ? args : args.slice(0, 2));
        await dropFactsIn(tx, workspace, module, place, schema.facts);
        const scopeArgs = place ? args : args.slice(0, 2);
        await tx.write(`UPDATE knowledge_resources SET term_counts=NULL,source_checkpoint=NULL,passage_revision=NULL,passage_updated_at=NULL,${schema.sparse ? "history_generation=NULL," : ""}extraction_revision=NULL, extracted_revision=NULL, search_version=$${scopeArgs.length + 1} WHERE workspace_id=$1 AND module=$2` + placeFilter, [...scopeArgs, generation]);
      }
      await options?.onChanged(generation);
    }),
    async placePassages(workspace, place, limit) {
      if (place.workspace !== workspace || limit <= 0) return [];
      const rows = await sql.rows(`SELECT p.passage,m.passage_revision,m.passage_updated_at FROM knowledge_passages p
        JOIN knowledge_places l ON l.workspace_id=p.workspace_id AND l.resource_key=p.resource_key ${resourceJoin}
        WHERE p.workspace_id=$1 AND l.place=$2 AND p.field<>'formula' ORDER BY m.passage_updated_at DESC,p.id ASC LIMIT $3`,
        [workspace, resourceKey(place), limit]);
      return rows.map(row => currentPassage(row));
    },
    async listNotebooks(workspace, owner) {
      const rows = await sql.rows(`SELECT n.workspace_id,n.id,n.owner_id,n.title,n.description,n.version,n.created_at,n.updated_at,
        (SELECT COUNT(*) FROM knowledge_notebook_sources s WHERE s.workspace_id=n.workspace_id AND s.notebook_id=n.id) AS source_count,
        (SELECT COUNT(*) FROM knowledge_notebook_notes t WHERE t.workspace_id=n.workspace_id AND t.notebook_id=n.id) AS note_count
        FROM knowledge_notebooks n WHERE n.workspace_id=$1 AND n.owner_id=$2 ORDER BY n.updated_at DESC,n.id ASC`, [workspace, owner]);
      return rows.map(row => ({
        id: String(row.id), workspace: String(row.workspace_id), owner: String(row.owner_id),
        title: String(row.title), description: String(row.description), version: Number(row.version),
        createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
        sourceCount: Number(row.source_count), noteCount: Number(row.note_count),
      }));
    },
    async getNotebook(workspace, owner, id) {
      const [row] = await sql.rows("SELECT workspace_id,id,owner_id,title,description,version,created_at,updated_at FROM knowledge_notebooks WHERE workspace_id=$1 AND owner_id=$2 AND id=$3",
        [workspace, owner, id]);
      if (!row) return undefined;
      const notebook: StoredNotebook = {
        id: String(row.id), workspace: String(row.workspace_id), owner: String(row.owner_id),
        title: String(row.title), description: String(row.description), version: Number(row.version),
        createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
      };
      const sourceRows = await sql.rows("SELECT id,notebook_id,workspace_id,kind,title,resource_json,passage_id,content,added_by,added_at FROM knowledge_notebook_sources WHERE workspace_id=$1 AND notebook_id=$2 ORDER BY added_at ASC,id ASC",
        [workspace, id]);
      const sources: StoredNotebookSource[] = sourceRows.map(s => ({
        id: String(s.id), notebookId: String(s.notebook_id), workspace: String(s.workspace_id),
        kind: String(s.kind) as StoredNotebookSource["kind"], title: String(s.title),
        ...(typeof s.resource_json === "string" ? { resource: JSON.parse(s.resource_json) as ResourceRef } : {}),
        ...(typeof s.passage_id === "string" ? { passageId: s.passage_id } : {}),
        ...(typeof s.content === "string" ? { content: s.content } : {}),
        addedBy: String(s.added_by), addedAt: Number(s.added_at),
      }));
      const noteRows = await sql.rows("SELECT id,notebook_id,workspace_id,kind,title,content,citations_json,created_by,created_at,updated_at FROM knowledge_notebook_notes WHERE workspace_id=$1 AND notebook_id=$2 ORDER BY created_at DESC,id ASC",
        [workspace, id]);
      const notes: StoredNotebookNote[] = noteRows.map(n => ({
        id: String(n.id), notebookId: String(n.notebook_id), workspace: String(n.workspace_id),
        kind: String(n.kind) as StoredNotebookNote["kind"], title: String(n.title), content: String(n.content),
        citations: JSON.parse(String(n.citations_json)),
        createdBy: String(n.created_by), createdAt: Number(n.created_at), updatedAt: Number(n.updated_at),
      }));
      return { notebook, sources, notes };
    },
    createNotebook: (notebook, onWrite) => sql.atomically(async tx => {
      await tx.write(`INSERT INTO knowledge_notebooks(workspace_id,id,owner_id,title,description,version,created_at,updated_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [notebook.workspace, notebook.id, notebook.owner, notebook.title, notebook.description, notebook.version, notebook.createdAt, notebook.updatedAt]);
      await onWrite?.();
    }),
    updateNotebook: (workspace, owner, id, patch, expectedVersion, onWrite) => sql.atomically(async tx => {
      const [row] = await tx.rows("SELECT workspace_id,id,owner_id,title,description,version,created_at,updated_at FROM knowledge_notebooks WHERE workspace_id=$1 AND owner_id=$2 AND id=$3",
        [workspace, owner, id]);
      if (!row) return undefined;
      const currentVersion = Number(row.version);
      if (expectedVersion !== undefined && currentVersion !== expectedVersion) {
        throw new WorkspaceError("conflict", "This research notebook changed. Reload it and try again.");
      }
      const next: StoredNotebook = {
        id: String(row.id), workspace: String(row.workspace_id), owner: String(row.owner_id),
        title: patch.title ?? String(row.title), description: patch.description ?? String(row.description),
        version: currentVersion + 1, createdAt: Number(row.created_at), updatedAt: patch.updatedAt,
      };
      await tx.write("UPDATE knowledge_notebooks SET title=$4,description=$5,version=$6,updated_at=$7 WHERE workspace_id=$1 AND owner_id=$2 AND id=$3",
        [workspace, owner, id, next.title, next.description, next.version, next.updatedAt]);
      await onWrite?.(next);
      return next;
    }),
    deleteNotebook: (workspace, owner, id, onWrite) => sql.atomically(async tx => {
      const removed = await tx.rows("DELETE FROM knowledge_notebooks WHERE workspace_id=$1 AND owner_id=$2 AND id=$3 RETURNING id", [workspace, owner, id]);
      if (!removed.length) return false;
      await onWrite?.();
      return true;
    }),
    addNotebookSource: (source, owner, updatedAt, onWrite) => sql.atomically(async tx => {
      const owned = await tx.rows("SELECT id FROM knowledge_notebooks WHERE workspace_id=$1 AND owner_id=$2 AND id=$3", [source.workspace, owner, source.notebookId]);
      if (!owned.length) return false;
      await tx.write(`INSERT INTO knowledge_notebook_sources(workspace_id,id,notebook_id,kind,title,resource_type,resource_id,resource_json,passage_id,content,added_by,added_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [
        source.workspace, source.id, source.notebookId, source.kind, source.title,
        source.resource?.type ?? null, source.resource?.id ?? null, source.resource ? JSON.stringify(source.resource) : null,
        source.passageId ?? null, source.content ?? null, source.addedBy, source.addedAt,
      ]);
      await tx.write("UPDATE knowledge_notebooks SET version=version+1,updated_at=$4 WHERE workspace_id=$1 AND owner_id=$2 AND id=$3",
        [source.workspace, owner, source.notebookId, updatedAt]);
      await onWrite?.();
      return true;
    }),
    removeNotebookSource: (workspace, owner, notebookId, sourceId, updatedAt, onWrite) => sql.atomically(async tx => {
      const owned = await tx.rows("SELECT id FROM knowledge_notebooks WHERE workspace_id=$1 AND owner_id=$2 AND id=$3", [workspace, owner, notebookId]);
      if (!owned.length) return false;
      const removed = await tx.rows("DELETE FROM knowledge_notebook_sources WHERE workspace_id=$1 AND notebook_id=$2 AND id=$3 RETURNING id",
        [workspace, notebookId, sourceId]);
      if (!removed.length) return false;
      await tx.write("UPDATE knowledge_notebooks SET version=version+1,updated_at=$4 WHERE workspace_id=$1 AND owner_id=$2 AND id=$3",
        [workspace, owner, notebookId, updatedAt]);
      await onWrite?.();
      return true;
    }),
    addNotebookNote: (note, owner, updatedAt, onWrite) => sql.atomically(async tx => {
      const owned = await tx.rows("SELECT id FROM knowledge_notebooks WHERE workspace_id=$1 AND owner_id=$2 AND id=$3", [note.workspace, owner, note.notebookId]);
      if (!owned.length) return false;
      await tx.write(`INSERT INTO knowledge_notebook_notes(workspace_id,id,notebook_id,kind,title,content,citations_json,created_by,created_at,updated_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [
        note.workspace, note.id, note.notebookId, note.kind, note.title, note.content, JSON.stringify(note.citations),
        note.createdBy, note.createdAt, note.updatedAt,
      ]);
      await tx.write("UPDATE knowledge_notebooks SET version=version+1,updated_at=$4 WHERE workspace_id=$1 AND owner_id=$2 AND id=$3",
        [note.workspace, owner, note.notebookId, updatedAt]);
      await onWrite?.();
      return true;
    }),
  });
  return make(rootSql);
}

export function passageFilters(query: IndexQuery, bind: (value: Argument) => string, workspace: string, engine: Engine) {
  const filters = [`p.workspace_id=${workspace}`];
  if (query.module) filters.push(`p.module=${bind(query.module)}`);
  if (query.type) filters.push(`p.resource_type=${bind(query.type)}`);
  if (query.resources) {
    const keys = bind(JSON.stringify(query.resources.map(resourceKey)));
    const rows = engine === "sqlite" ? `SELECT value FROM json_each(${keys})` : `SELECT jsonb_array_elements_text(${keys}::jsonb)`;
    const shared = `p.resource_key IN (${rows})`;
    const additional = query.includePlace;
    if (additional && additional.place.workspace === query.workspace) {
      filters.push(`(${shared} OR (p.resource_type=${bind(additional.type)} AND EXISTS (SELECT 1 FROM knowledge_places l
        WHERE l.workspace_id=p.workspace_id AND l.resource_key=p.resource_key AND l.place=${bind(resourceKey(additional.place))})))`);
    } else filters.push(shared);
  }
  if (query.place) filters.push(`EXISTS (SELECT 1 FROM knowledge_places l WHERE l.workspace_id=p.workspace_id AND l.resource_key=p.resource_key AND l.place=${bind(resourceKey(query.place))})`);
  filters.push(...entityFilters(query, bind));
  filters.push(query.field ? `p.field=${bind(query.field)}` : "p.field<>'formula'");
  if (query.person) filters.push(`EXISTS (SELECT 1 FROM knowledge_passage_people person WHERE person.workspace_id=p.workspace_id AND person.passage_id=p.id AND person.person=${bind(personKey(query.person))})`);
  if (query.from !== undefined || query.to !== undefined) {
    const from = query.from !== undefined ? bind(query.from) : undefined, to = query.to !== undefined ? bind(query.to) : undefined;
    // Zero marks an unknown source timestamp. Such a passage cannot satisfy even an open-ended date filter.
    const between = (date: string) => [`${date}<>0`, from && `${date}>=${from}`, to && `${date}<${to}`].filter(Boolean).join(" AND ");
    const oldDate = engine === "sqlite" ? "json_extract(p.passage,'$.updatedAt')" : "(p.passage::jsonb->>'updatedAt')::bigint";
    // An older worker publishes its complete rows and advances search_version without setting projection_version.
    filters.push(`(p.resource_key IN (SELECT m.resource_key FROM knowledge_resources m WHERE m.workspace_id=${workspace}
      AND m.projection_version=m.search_version AND ${between("m.passage_updated_at")})
      OR (EXISTS(SELECT 1 FROM knowledge_resources m WHERE m.workspace_id=p.workspace_id AND m.resource_key=p.resource_key
        AND m.projection_version<>m.search_version) AND ${between(oldDate)}))`);
  }
  return filters;
}

/** Both indexes score only workspace candidates. Each index supplies its own word rank or cosine distance. */
export async function rankedPassages(sql: IndexSql, query: IndexQuery, engine: "sqlite" | "postgres", nativePostgresVector = false): Promise<IndexCandidate[]> {
  const values: Argument[] = [];
  const bind = (value: Argument) => "$" + values.push(value);
  const workspace = bind(query.workspace);
  const candidates: string[] = [];
  const words = [...new Set(query.words.filter(word => word.trim()))];
  // One lexical match per passage needs no score aggregation. Filter and rank its IDs before fetching any passage JSON.
  const lexicalOnly = !usableVector(query.vector);
  const metadata = lexicalOnly ? "p.workspace_id,p.module,p.resource_type,p.resource_key,p.field,p.passage," : "";
  if (words.length && engine === "sqlite") {
    const expression = sqliteMatch(words);
    candidates.push(`SELECT ${metadata}p.id, 0.5 + 0.5 * (-rank)/(1-rank) AS score FROM knowledge_fts
      JOIN knowledge_passages p ON p.rowid=knowledge_fts.rowid
      WHERE p.workspace_id=${workspace} AND knowledge_fts MATCH ${bind(expression)}`);
  } else if (words.length) {
    // Build the OR directly from pre-tokenized words so punctuation is never tsquery syntax and CJK never depends on LC_CTYPE.
    const tsquery = postgresWordsQuery(bind(JSON.stringify(words)));
    candidates.push(`SELECT ${metadata}p.id, 0.5 + 0.5 * ts_rank_cd(knowledge_words_vector(p.words),q.words,32) AS score
      FROM knowledge_passages p CROSS JOIN (SELECT ${tsquery} AS words) q
      WHERE p.workspace_id=${workspace} AND knowledge_words_vector(p.words) @@ q.words`);
  }
  if (usableVector(query.vector)) {
    const { connection, model, values: embedding } = query.vector;
    const value = bind(JSON.stringify(embedding));
    const sameModel = `p.workspace_id=${workspace} AND p.connection=${bind(connection)} AND p.model=${bind(model)} AND p.dimensions=${bind(embedding.length)}`;
    let similarity: string;
    if (engine === "sqlite") similarity = `1.0 - vec_distance_cosine(p.embedding,${value})`;
    else if (nativePostgresVector) similarity = `1.0 - (p.embedding::vector <=> ${value}::vector)`;
    else similarity = `(SELECT SUM(a.val::float8*b.val::float8) /
      NULLIF(sqrt(SUM(a.val::float8*a.val::float8)*SUM(b.val::float8*b.val::float8)),0)
      FROM jsonb_array_elements_text(p.embedding::jsonb) WITH ORDINALITY a(val,pos)
      JOIN jsonb_array_elements_text(${value}::jsonb) WITH ORDINALITY b(val,pos) USING(pos))`;
    candidates.push(`SELECT p.id, CASE WHEN ${sameModel} THEN ${similarity} END AS score FROM knowledge_passages p WHERE ${sameModel}`);
  }
  if (!candidates.length || query.limit <= 0) return [];
  const filters = passageFilters(query, bind, workspace, engine);
  if (query.after) {
    const score = bind(query.after.score);
    const rankedScore = lexicalOnly ? "p.score" : "r.score";
    filters.push(`(${rankedScore} < ${score} OR (${rankedScore} = ${score} AND p.id > ${bind(query.after.id)}))`);
  }
  const limit = bind(query.limit);
  // SQLite can otherwise walk the entire workspace and probe a temporary index of the top hits.
  const hitJoin = engine === "sqlite" ? "CROSS JOIN" : "JOIN";
  const statement = lexicalOnly ? `WITH candidates AS (${candidates[0]}),
    first_hits AS MATERIALIZED (
      SELECT p.id,p.score FROM candidates p WHERE ${filters.join(" AND ")}
      ORDER BY p.score DESC,p.id ASC LIMIT ${limit}
    )
    SELECT p.id,p.passage,r.score,m.passage_revision,m.passage_updated_at FROM first_hits r ${hitJoin} knowledge_passages p ON p.workspace_id=${workspace} AND p.id=r.id ${resourceJoin}
    ORDER BY r.score DESC,p.id ASC` : `WITH candidates AS (${candidates.join(" UNION ALL ")}),
    ranked AS (SELECT id,SUM(score) AS score FROM candidates WHERE score>0 GROUP BY id)
    SELECT p.id,p.passage,r.score,m.passage_revision,m.passage_updated_at FROM ranked r JOIN knowledge_passages p ON p.id=r.id ${resourceJoin}
    WHERE ${filters.join(" AND ")} ORDER BY r.score DESC,p.id ASC LIMIT ${limit}`;
  const rows = await sql.rows(statement, values);
  return rows.map(row => ({ passage: currentPassage(row), cursor: { score: Number(row.score), id: String(row.id) } }));
}
