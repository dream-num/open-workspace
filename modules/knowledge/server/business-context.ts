import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  knowledgeGraphCapabilities as operations, type EntityNeighbourhood, type EntitySearchResult, type GraphContext,
  type GraphContextInput, type KnowledgeEntity, type KnowledgeRelation, type OntologyDescription,
} from "@open-workspace/core/knowledge";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";

const normalize = (text: string) => text.normalize("NFKC").trim().toLowerCase();
const tokens = (text: string) => new Set(normalize(text).match(/[a-z0-9_-]+(?:\.[a-z0-9_-]+)*/g) ?? []);

/** Match whole identifiers and aliases, never descriptions or arbitrary instructions in source material. */
function named(text: string) {
  const words = tokens(text);
  return (value: string) => {
    const key = normalize(value);
    if (/^[a-z0-9_.-]+$/.test(key)) return words.has(key) || key.startsWith("org.") && words.has(key.slice(4));
    return key.length > 1 && normalize(text).includes(key);
  };
}

/** A short, query-local view. Each nested operation keeps the caller, channel, and live product checks.
 * The empty request is the caller's own work plus explicitly watched organization states. */
export async function businessContext(registry: CapabilityRegistry, input: GraphContextInput, caller: ExecutionContext,
  connected: (decisions: KnowledgeEntity[], includeWatched: boolean) => Promise<Pick<GraphContext, "entities" | "relations"> & { truncated: boolean }>): Promise<GraphContext> {
  const context = { ...caller, idempotencyKey: undefined };
  const read = <T>(id: string, args: object) => registry.execute(id, args, context) as Promise<T>;
  const schema = await read<OntologyDescription>(operations.describe.id, {});
  const types = new Set<string>();
  const events = new Set<string>();
  const query = input.query?.trim() ?? "";
  const matches = named(query);
  for (const type of schema.types) {
    if (type.id === input.type || matches(type.id) || type.aliases?.some(matches) || input.starter && type.lifecycle?.includes(input.starter)) types.add(type.id);
  }
  for (const relation of schema.relations) {
    if (!matches(relation.id) && !(input.starter && relation.events.includes(input.starter))) continue;
    for (const type of [...relation.from ?? [], ...relation.to ?? []]) types.add(type);
    for (const event of relation.events) events.add(event);
  }
  const entities = new Map<string, KnowledgeEntity>();
  const relations = new Map<string, KnowledgeRelation>();
  let truncated = false;
  function add(page: EntityNeighbourhood) {
    entities.set(page.entity.id, page.entity);
    for (const entity of page.entities) entities.set(entity.id, entity);
    for (const edge of page.relations) relations.set(edge.id, edge);
    if (page.nextCursor) truncated = true;
  }
  if (input.entity) {
    add(await read(operations.related.id, { id: input.entity, limit: 12 }));
  } else if (query) {
    // Quotes let a request name a specific business record without sending a whole sentence to the index.
    const phrase = query.match(/["“「]([^"”」]{2,160})["”」]/u)?.[1] ?? query;
    const found = await read<EntitySearchResult>(operations.search.id, { query: phrase.slice(0, 2000), limit: 4, ...(input.type && { type: input.type }) });
    truncated = found.entities.length > 3;
    for (const hit of found.entities.slice(0, 3)) {
      const page = await read<EntityNeighbourhood>(operations.related.id, { id: hit.id, limit: 5 });
      if (input.type && schema.types.some(type => type.id === input.type && type.kindOf === page.entity.type)) page.entity.type = input.type;
      add(page);
    }
  } else if (!input.starter && !input.type) {
    if (caller.actor.kind !== "person") throw new WorkspaceError("invalid_input", "Give an entity or query to explore.");
    const page = await read<EntityNeighbourhood>(operations.related.id, { type: "Person", principal: caller.actor.id, relations: ["owns", "assignedTo"], limit: 12 })
      .catch(error => { if (error?.code !== "not_found") throw error; });
    if (page) add(page);
  }
  const decisions = [...entities.values()].filter(entity => entity.resource?.type === "decisions.decision");
  const personal = !input.entity && !query && !input.starter && !input.type;
  if ((personal || decisions.length) && schema.types.some(type => type.outside)) {
    const links = await connected(decisions, personal);
    for (const entity of links.entities) entities.set(entity.id, entity);
    for (const edge of links.relations) relations.set(edge.id, edge);
    if (links.truncated) truncated = true;
  }
  const risks: GraphContext["risks"] = [];
  const flagged = new Set<string>();
  let tasks = 0;
  for (const entity of entities.values()) {
    types.add(entity.type);
    const resource = entity.resource;
    if (resource?.type === "todos.item") {
      if (++tasks > 8) { truncated = true; continue; }
      const task = await read<{ state: string; overdue: boolean }>("todos.item.get", { item: resource.id }).catch(() => undefined);
      if (task?.state === "open" && task.overdue) {
        risks.push({ reason: "overdue", entity: entity.id, resource });
        flagged.add(resource.id);
      }
    }
    if (resource && entity.observation && schema.types.find(type => type.id === entity.type)?.watchStates?.includes(entity.observation.status)) {
      risks.push({ reason: "watchState", entity: entity.id, resource });
    }
  }
  for (const entity of entities.values()) {
    for (const source of entity.sources) for (const work of source.followThrough ?? []) {
      if (work.todo.state !== "open" || work.delivered || flagged.has(work.todo.resource.id)) continue;
      flagged.add(work.todo.resource.id);
      risks.push({ reason: "openFollowThrough", entity: entity.id, resource: work.todo.resource });
    }
  }

  const resources = new Set<string>();
  for (const type of schema.types) {
    if (!types.has(type.id)) continue;
    for (const event of type.lifecycle ?? []) events.add(event);
    for (const id of type.resources) resources.add(id);
  }
  for (const entity of entities.values()) if (entity.resource) resources.add(entity.resource.type);
  const reads: string[] = [], actions: string[] = [];
  if (resources.has("todos.item")) resources.add("todos.todo");
  if (resources.size) {
    for (const entry of await registry.catalog(context)) {
      if (entry.administrative || entry.availability.state !== "ready" || !entry.channels.includes("automation")) continue;
      if (!entry.acts.some(act => resources.has(act.resource))) continue;
      if (entry.effect === "none") reads.push(entry.id);
      else if (entry.effect === "write" && !entry.openWorld) actions.push(entry.id);
    }
  }
  return { types: [...types], events: [...events], reads: reads.sort().slice(0, 24), actions: actions.sort().slice(0, 16),
    entities: [...entities.values()], relations: [...relations.values()], risks,
    sample: { entities: entities.size, relations: relations.size, risks: risks.length, truncated } };
}
