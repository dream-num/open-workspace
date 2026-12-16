import { createHash } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EntityNeighbourhood, EntityReference, EntityRelatedInput, KnowledgeEntity, KnowledgeRelation, OntologyMapping } from "@open-workspace/core/knowledge";
import { AUTOMATION_EXTERNAL_REF_CAPABILITIES, type StoredExternalRecordReference } from "@open-workspace/core/trace-propagation";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { cursorOf, skipOf, type knowledgeGraph } from "./graph.ts";
import { relationId } from "./ontology.ts";
import type { KnowledgeRepository } from "./repository.ts";

const missing = () => new WorkspaceError("not_found", "No such accessible mapped record.");
const recordKey = (connection: string, type: string, record: string) => JSON.stringify([connection, type, record]);
const identifier = (workspace: string, key: string) =>
  "outside:" + createHash("sha256").update(JSON.stringify([workspace, key])).digest("hex");

export const outsideReference = (input: EntityReference) =>
  input.id?.startsWith("outside:") || input.resource?.type === "automation.externalRef";

/** Resolve the caller's observed references, never call an outside service on a search or a suggestion.
 * The list operation verifies current connection and decision access. No global cache or copied state. */
export function outsideEntities(store: KnowledgeRepository, graph: ReturnType<typeof knowledgeGraph>, registry?: CapabilityRegistry) {
  async function records(context: ExecutionContext, mappings: OntologyMapping[], input?: EntityReference) {
    const terms = mappings.filter(term => term.outside && term.kind === "type");
    const found = new Map<string, { entity: KnowledgeEntity; decisions: Map<string, KnowledgeEntity["sources"][number]>; updated: number }>();
    if (!terms.length || !registry || context.role === "guest" || context.actor.kind === "service" ||
      context.delegation?.rules?.blockedSensitivityLabels?.length || input?.asOf !== undefined || input?.knownAt !== undefined) return found;
    const byConnection = new Map(terms.map(term => [recordKey(term.outside!.connectionId, term.outside!.recordType, ""), term]));
    const connectionId = input?.resource?.source?.connection;
    const recordId = input?.resource?.source?.id;
    if (connectionId && !terms.some(term => term.outside!.connectionId === connectionId)) return found;
    let rows: StoredExternalRecordReference[];
    try {
      const response = await registry.execute(AUTOMATION_EXTERNAL_REF_CAPABILITIES.list,
        { connectedOnly: true, ...(connectionId && { connectionId }), ...(recordId && { recordId }), limit: 500 },
        { ...context, idempotencyKey: undefined }) as { items: StoredExternalRecordReference[] };
      rows = response.items;
    } catch {
      // Automation can be absent or denied independently of the local graph.
      return found;
    }
    const enabled = new Map<string, boolean>();
    for (const row of rows) {
      const term = byConnection.get(recordKey(row.connectionId, row.recordType, ""));
      if (!term || row.workspaceId !== context.workspace) continue;
      if (!enabled.has(row.connectionId)) enabled.set(row.connectionId, await store.enabled(context.workspace, "automation",
        [{ workspace: context.workspace, type: "automation.connection", id: row.connectionId }]));
      if (!enabled.get(row.connectionId)) continue;
      const id = identifier(context.workspace, recordKey(row.connectionId, row.recordType, row.recordId));
      const previous = found.get(id);
      const decisions = previous?.decisions ?? new Map<string, KnowledgeEntity["sources"][number]>();
      const resource = { workspace: context.workspace, type: "automation.externalRef", id: row.id };
      if (row.decisionId) decisions.set(row.decisionId, { resource, origin: "module" });
      const sources = previous?.entity.sources ?? [];
      if (sources.length < 3) sources.push({ resource, origin: "module" });
      if (previous && previous.updated >= row.updatedAt) continue;
      const entity: KnowledgeEntity = {
        id, type: term.id, name: row.displayLabel, sources,
        resource: { ...resource, source: { connection: row.connectionId, id: row.recordId } },
        ...(row.lastSeenAt !== undefined && row.lastSeenStatus && { observation: { status: row.lastSeenStatus, seenAt: row.lastSeenAt } }),
      };
      found.set(id, { entity, decisions, updated: row.updatedAt });
    }
    return found;
  }

  async function lookup(context: ExecutionContext, terms: OntologyMapping[], input: EntityReference) {
    if (input.principal || input.id && (input.type || input.resource) || input.resource && input.resource.workspace !== context.workspace) throw missing();
    const all = await records(context, terms, input);
    const hit = input.id ? all.get(input.id) : [...all.values()].find(({ entity }) => entity.type === input.type &&
      entity.resource?.id === input.resource?.id && (!input.resource?.source ||
        entity.resource?.source?.connection === input.resource.source.connection && entity.resource?.source?.id === input.resource.source.id));
    if (!hit) throw missing();
    return hit;
  }

  function about(workspace: string, from: string, to: string, source: KnowledgeEntity["sources"][number]): KnowledgeRelation {
    return { id: relationId(workspace, "about", from, to), from, to, type: "about", sources: [source] };
  }

  // A visible decision is also a starting point. Only attach explicitly linked records and
  // cite the precise reference that connects them, even when several fields name one record.
  async function connected(context: ExecutionContext, terms: OntologyMapping[], decisions: KnowledgeEntity[], includeWatched: boolean) {
    const byId = new Map(decisions.map(entity => [entity.resource!.id, entity.id]));
    const entities: KnowledgeEntity[] = [], relations: KnowledgeRelation[] = [];
    const watched = new Map(terms.map(term => [term.id, term.watchStates]));
    for (const record of (await records(context, terms)).values()) {
      const { entity } = record;
      const links = [...record.decisions].filter(([id]) => byId.has(id));
      if (!links.length && !(includeWatched && entity.observation && watched.get(entity.type)?.includes(entity.observation.status))) continue;
      if (entities.length === 8) return { entities, relations, truncated: true };
      entities.push(entity);
      for (const [id, source] of links) relations.push(about(context.workspace, byId.get(id)!, entity.id, source));
    }
    return { entities, relations, truncated: false };
  }

  async function related(context: ExecutionContext, terms: OntologyMapping[], input: EntityRelatedInput): Promise<EntityNeighbourhood> {
    const { entity, decisions } = await lookup(context, terms, input);
    const result: EntityNeighbourhood = { entity, entities: [], relations: [] };
    if (input.relations && !input.relations.includes("about")) return result;
    const skip = skipOf(input.cursor), limit = Math.min(12, input.limit ?? 12);
    let position = 0;
    for (const [id, source] of decisions) {
      const decision = await graph.get({ type: "Decision", resource: { workspace: context.workspace, type: "decisions.decision", id } }, context).catch(() => undefined);
      if (!decision || position++ < skip) continue;
      if (result.relations.length === limit) { result.nextCursor = cursorOf(skip + limit); break; }
      result.entities.push(decision);
      result.relations.push(about(context.workspace, decision.id, entity.id, source));
    }
    return result;
  }
  return { records, lookup, related, connected };
}
