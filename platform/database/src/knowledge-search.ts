import type { ResourceRef } from "@open-workspace/core/resource";
import type { KnowledgeRepository, SearchEntities, SearchExport } from "@open-workspace/knowledge-server/repository";
import { currentPassage, resourceJoin, resourceKey, resourceRevision, tick, type IndexSql, type Row } from "./knowledge.ts";

// Search, erasure and ACL publications share the workspace clock.
// Keep a pending full projection at its original position. Moving it to the ACL clock could put the content
// behind the next page's cursor, leaving an ACL-only update for a document that was never exported.
// Likewise a content edit must not let an offline host page past an unacknowledged erasure. Publish the latest
// projection at the earlier purge position first, then allow subsequent changes to advance normally.
const streams = [
  `SELECT resource_key,search_version AS version,0 AS acl_only,0 AS purge FROM knowledge_resources
    WHERE workspace_id=$1 AND search_version>0 AND (search_version,resource_key)>($2,$3)
      AND (purge_version=0 OR (purge_version,resource_key)<=($2,$3))`,
  `SELECT resource_key,purge_version AS version,0 AS acl_only,1 AS purge FROM knowledge_resources
    WHERE workspace_id=$1 AND purge_version>0 AND (purge_version,resource_key)>($2,$3)`,
  `SELECT resource_key,acl_version AS version,1 AS acl_only,0 AS purge
    FROM knowledge_resources WHERE workspace_id=$1 AND acl_version>0 AND acl_version>search_version
      AND (search_version,resource_key)<=($2,$3) AND (acl_version,resource_key)>($2,$3)`,
];
const pending = streams.join(" UNION ALL ");
// No stream can contribute more than a page to the first page of the union.
// Let each version index stop early during a rebuild. Lag still counts the full union.
const pageOrder = "ORDER BY version,resource_key LIMIT $4";
const page = streams.map(stream => `SELECT * FROM (${stream} ${pageOrder}) AS candidates`).join(" UNION ALL ");

type SearchStore = Pick<KnowledgeRepository, "searchCheckpoint" | "saveSearchCheckpoint" | "resetSearchCheckpoint" |
  "searchChanges" | "searchLag" | "refreshSearchAcl" | "resourcesInPlace" | "searchExport" | "searchExportPage" | "searchEntities">;

export function searchStore(sql: IndexSql): SearchStore {
  async function searchEntities(workspace: string, resources: readonly ResourceRef[]) {
    const indexed = new Map<string, SearchEntities>();
    for (const resource of resources) {
      if (resource.workspace !== workspace) continue;
      const entityTypes = resource.type === "decisions.policy" ? ["Policy"] : resource.type === "decisions.decision" ? ["Decision"] : [];
      indexed.set(resourceKey(resource), { resource, entityIds: [], entityTypes });
    }
    if (!indexed.size) return [];
    const ids = [...indexed.keys()];
    const marks = ids.map((_, n) => "$" + (n + 2)).join(",");
    const entities = await sql.rows(`SELECT resource_key,id,type FROM knowledge_entities
      WHERE workspace_id=$1 AND resource_key IN (${marks})
      UNION
      SELECT s.resource_key,e.id,e.type FROM knowledge_provenance s
        JOIN knowledge_relations r ON r.workspace_id=s.workspace_id AND r.id=s.relation_id
        JOIN knowledge_entities e ON e.workspace_id=r.workspace_id AND e.id IN (r.from_id,r.to_id)
      WHERE s.workspace_id=$1 AND s.resource_key IN (${marks}) ORDER BY resource_key,id`, [workspace, ...ids]);
    for (const row of entities) {
      const entry = indexed.get(String(row.resource_key))!;
      entry.entityIds.push(String(row.id));
      if (!entry.entityTypes.includes(String(row.type))) entry.entityTypes.push(String(row.type));
    }
    return [...indexed.values()];
  }
  const exportColumns = "p.resource_key,p.id,p.module,p.resource_type,p.passage,p.field,p.words,m.passage_revision,m.passage_updated_at";
  const placeholders = (values: readonly unknown[]) => values.map((_, n) => "$" + (n + 2)).join(",");
  async function exportsByKey(workspace: string, rows: Row[]) {
    const result = new Map<string, SearchExport[]>();
    if (!rows.length) return result;
    const keys = [...new Set(rows.map(row => String(row.resource_key)))];
    const refs = keys.map(resource_key => resourceRevision(workspace, { resource_key }).resource);
    const metadata = new Map((await searchEntities(workspace, refs)).map(entry => [resourceKey(entry.resource), entry]));
    const entities = new Map(keys.map((key, i) => [key, metadata.get(resourceKey(refs[i]))!]));
    const places = new Map<string, ResourceRef[]>();
    const locations = await sql.rows(`SELECT resource_key,place FROM knowledge_places
      WHERE workspace_id=$1 AND resource_key IN (${placeholders(keys)}) ORDER BY place`, [workspace, ...keys]);
    for (const row of locations) {
      const key = String(row.resource_key);
      if (!places.has(key)) places.set(key, []);
      places.get(key)!.push(resourceRevision(workspace, { resource_key: row.place }).resource);
    }
    // Erasure can remove participants independently of the original.
    const people = await sql.rows(`SELECT passage_id,person FROM knowledge_passage_people
      WHERE workspace_id=$1 AND passage_id IN (${placeholders(rows)}) ORDER BY person`, [workspace, ...rows.map(row => String(row.id))]);
    const persons = new Map<string, string[]>();
    for (const row of people) {
      const id = String(row.passage_id);
      if (!persons.has(id)) persons.set(id, []);
      persons.get(id)!.push(String(row.person));
    }
    for (const row of rows) {
      const key = String(row.resource_key);
      const passage = currentPassage(row);
      if (!result.has(key)) result.set(key, []);
      result.get(key)!.push({
        ...entities.get(key)!, places: places.get(key) ?? [], id: passage.id, module: String(row.module),
        type: String(row.resource_type), words: String(row.words), revision: passage.revision, field: String(row.field),
        persons: persons.get(passage.id) ?? [], updatedAt: passage.updatedAt,
      });
    }
    return result;
  }
  return {
    searchEntities,
    async searchCheckpoint(workspace, target) {
      const [row] = await sql.rows("SELECT version,resource_key FROM knowledge_search_targets WHERE workspace_id=$1 AND target=$2", [workspace, target]);
      return row ? { version: Number(row.version), key: String(row.resource_key) } : { version: 0, key: "" };
    },
    async resetSearchCheckpoint(workspace, target) {
      await sql.write("DELETE FROM knowledge_search_targets WHERE workspace_id=$1 AND target=$2", [workspace, target]);
    },
    async saveSearchCheckpoint(workspace, target, previous, next) {
      // After a reset a stale worker must not recreate an already advanced checkpoint.
      const args = [workspace, target, next.version, next.key];
      if (previous.version === 0) {
        await sql.write(`INSERT INTO knowledge_search_targets(workspace_id,target,version,resource_key) VALUES($1,$2,$3,$4)
          ON CONFLICT(workspace_id,target) DO NOTHING`, args);
      } else {
        await sql.write(`UPDATE knowledge_search_targets SET version=$3,resource_key=$4
          WHERE workspace_id=$1 AND target=$2 AND version=$5 AND resource_key=$6`, [...args, previous.version, previous.key]);
      }
    },
    async searchChanges(workspace, after, limit) {
      const changes = await sql.rows(`${page} ${pageOrder}`, [workspace, after.version, after.key, limit]);
      return changes.map(row => {
        const cursor = { key: String(row.resource_key), version: Number(row.version) };
        if (Number(row.acl_only)) return { ...cursor, aclOnly: true as const, resource: resourceRevision(workspace, row).resource };
        if (Number(row.purge)) return { ...cursor, purge: true as const };
        return cursor;
      });
    },
    async searchLag(workspace, after) {
      const [row] = await sql.rows(`SELECT COUNT(*) AS lag FROM (${pending}) changes`, [workspace, after.version, after.key]);
      return Number(row.lag);
    },
    refreshSearchAcl: resource => sql.atomically(async tx => {
      const generation = await tick(tx, resource.workspace);
      await tx.write(`UPDATE knowledge_resources SET acl_version=$3 WHERE workspace_id=$1 AND module IS NOT NULL AND
        (resource_key=$2 OR resource_key IN (SELECT resource_key FROM knowledge_places WHERE workspace_id=$1 AND place=$2))`,
      [resource.workspace, resourceKey(resource), generation]);
    }),
    async resourcesInPlace(workspace, place) {
      if (workspace !== place.workspace) return [];
      const rows = await sql.rows("SELECT resource_key FROM knowledge_places WHERE workspace_id=$1 AND place=$2 ORDER BY resource_key", [workspace, resourceKey(place)]);
      return rows.map(row => resourceRevision(workspace, row).resource);
    },
    async searchExport(workspace, key, after, limit) {
      const rows = await sql.rows(`SELECT ${exportColumns} FROM knowledge_passages p ${resourceJoin}
        WHERE p.workspace_id=$1 AND p.resource_key=$2 AND p.id>$3 ORDER BY p.id LIMIT $4`, [workspace, key, after, limit]);
      return (await exportsByKey(workspace, rows)).get(key) ?? [];
    },
    async searchExportPage(workspace, keys) {
      if (!keys.length) return new Map();
      if (keys.length > 128) return;
      const rows = await sql.rows(`SELECT ${exportColumns} FROM knowledge_passages p ${resourceJoin}
        WHERE p.workspace_id=$1 AND p.resource_key IN (${placeholders(keys)}) ORDER BY p.resource_key,p.id LIMIT 257`, [workspace, ...keys]);
      if (rows.length > 256) return;
      return exportsByKey(workspace, rows);
    },
  };
}
