import { speakerRelation } from "@open-workspace/core/knowledge";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type {
  EntityNeighbourhood, EntityReference, EntityRelatedInput, EntitySearchInput, EntitySearchResult, KnowledgeEntity, KnowledgeFollowThrough, KnowledgePassage, KnowledgeRelation, KnowledgeSource, OntologyDescription, TopicSuggestion,
} from "@open-workspace/core/knowledge";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { IndexedSource } from "@open-workspace/server-core/knowledge";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { resolveBitemporalWindow, type BitemporalWindow } from "./bitemporal.ts";
import { entityOf, type Ontology } from "./ontology.ts";
import type { GraphEntity, GraphRelation, GraphSource, KnowledgeRepository } from "./repository.ts";
import { indexWords } from "./service.ts";

/*
 * The knowledge graph as a caller sees it (KG2; KNO-021, KNO-030, decision 0031 point 4). The store answers for an
 * organization and decides nothing. Every answer is cut here, at the time of the query, by the modules that own the
 * sources, through the same question the passages are checked with (`readableRevisions`):
 *
 *   - a source counts when the caller may read that resource now, and the module that declared the fact and the module
 *     that owns the resource are both on for the organization;
 *   - a relation is shown with at least one such source, and only when both its ends may be seen;
 *   - an entity is shown through at least one such source of a relation that names it; one that is a resource of the
 *     index must itself be readable too, since a reference to a file or a message grants nothing;
 *   - a name is the text of the entity's own passage, read under the passages' rule, or a member's name from the
 *     directory; a source the caller may not read contributes nothing, neither a name nor a count.
 *
 * Relations are followed one level at a time and each level is cut before the next is asked for: nothing is reached
 * through a relation or an entity the caller may not see. An administrator's role gives no reading (KNO-003).
 */

/** How many of an entity's sources an answer carries. They show where to read on; they are not a count. */
const SOURCES_SHOWN = 5;
const PAGE = 200;
const NAME_LENGTH = 120;

const keyOf = (ref: ResourceRef) => JSON.stringify([ref.type, ref.id, ref.source?.connection ?? null, ref.source?.id ?? null]);
const unavailable = () => new WorkspaceError("not_found", "This entity is unavailable.");
/** A name cut at whole characters, so that a long message does not become an entity's name in full. */
function nameOf(text: string) {
  const characters = Array.from(text.trim());
  return characters.length > NAME_LENGTH ? characters.slice(0, NAME_LENGTH).join("") + "…" : characters.join("");
}

export const cursorOf = (skip: number) => Buffer.from(JSON.stringify({ skip })).toString("base64url");
/** A cursor is a position among the caller's own results and nothing else: any value only skips some of them. */
export function skipOf(cursor: string | undefined) {
  if (cursor === undefined) return 0;
  let skip: unknown;
  try { skip = (JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { skip?: unknown }).skip; } catch { skip = undefined; }
  if (typeof skip !== "number" || !Number.isSafeInteger(skip) || skip < 0) throw new WorkspaceError("invalid_input", "The cursor does not belong to this query.");
  return skip;
}

export interface GraphOptions {
  blocked?(context: ExecutionContext, resource: ResourceRef): Promise<boolean>;
  store: KnowledgeRepository;
  sources: ReadonlyMap<string, IndexedSource>;
  ontology: Ontology;
  /** The passages' own check: the ids of those the caller may read now, at the revision indexed (service.ts). */
  visiblePassages(context: ExecutionContext, passages: KnowledgePassage[]): Promise<Set<string>>;
  people?: Pick<Memberships, "people">;
  /** The modules the caller's organization turned off. */
  off(workspace: string): Promise<ReadonlySet<string>>;
  expertise?(workspace: string): Promise<boolean>;
  extractionTypes(workspace: string): Promise<ReadonlySet<string>>;
  now?: () => number;
}

export function knowledgeGraph({ store, sources, ontology, visiblePassages, people, off, extractionTypes, expertise, blocked, now = Date.now }: GraphOptions) {
  /** One call's view: what the caller may read is asked once per resource and never kept beyond the call. */
  async function viewOf(context: ExecutionContext, entityStore: Pick<KnowledgeRepository, "entities"> = store, window?: BitemporalWindow) {
    const workspace = context.workspace;
    const [turnedOff, modelFacts, showSpeakers] = await Promise.all([off(workspace), extractionTypes(workspace), expertise?.(workspace)]);
    const readable = new Map<string, string | undefined>();
    const entities = new Map<string, GraphEntity | undefined>();

    /** Asks the owning modules about the resources not asked about yet. */
    async function ask(refs: readonly ResourceRef[]) {
      const groups = new Map<string, ResourceRef[]>();
      for (const ref of refs) {
        const key = keyOf(ref);
        if (readable.has(key)) continue;
        const source = sources.get(ref.type);
        // Another organization's resource, one nobody offers to the index, or one of a module turned off: unreadable.
        readable.set(key, undefined);
        if (ref.workspace !== workspace || !source || turnedOff.has(source.module)) continue;
        if (context.delegation?.rules?.blockedSensitivityLabels?.length && await blocked?.(context, ref)) continue;
        groups.set(ref.type, [...groups.get(ref.type) ?? [], ref]);
      }
      for (const [type, group] of groups) {
        const revisions = await sources.get(type)!.readableRevisions(context, group);
        if (revisions.length !== group.length) throw new Error("A knowledge source returned an incomplete access check.");
        group.forEach((ref, position) => { readable.set(keyOf(ref), revisions[position]); });
      }
    }
    const reads = (ref: ResourceRef) => readable.get(keyOf(ref)) !== undefined;
    const readsSource = (source: GraphSource) => source.origin === "model"
      ? modelFacts.has(source.resource.type) && readable.get(keyOf(source.resource)) === source.evidence.passage.revision
      : source.evidence ? readable.get(keyOf(source.resource)) === source.evidence.passage.revision : reads(source.resource);
    /** Whether an entity's own resource lets it be seen. `ask` must have covered it. */
    const own = (entity: GraphEntity) => {
      const ref = entity.resource;
      if (!ref) return true;
      if (ref.workspace !== workspace) return false;
      if (sources.has(ref.type)) return reads(ref);
      // A missing optional product cannot authorize a previously indexed reference.
      return !["minutes.summary", "drive.file", "chat.message", "calendar.event", "todos.item", "automation.externalRef"].includes(ref.type);
    };
    const owned = (entity: GraphEntity) => entity.resource && sources.has(entity.resource.type) ? [entity.resource] : [];
    const counted = (relation: GraphRelation) => relation.type === speakerRelation && !showSpeakers ? [] : relation.sources.filter(source => !turnedOff.has(source.module));

    async function load(ids: readonly string[]) {
      const unknown = [...new Set(ids)].filter(id => !entities.has(id));
      for (const id of unknown) entities.set(id, undefined);
      for (let offset = 0; offset < unknown.length; offset += PAGE) {
        for (const entity of await entityStore.entities(workspace, unknown.slice(offset, offset + PAGE))) entities.set(entity.id, entity);
      }
    }

    /** The relations the caller may see, each with the sources the caller may read. */
    async function seen(relations: readonly GraphRelation[]) {
      await load(relations.flatMap(relation => [relation.from, relation.to]));
      const ends = relations.flatMap(relation => [entities.get(relation.from), entities.get(relation.to)]).filter((entity): entity is GraphEntity => Boolean(entity));
      await ask([...relations.flatMap(relation => counted(relation).map(source => source.resource)), ...ends.flatMap(owned)]);
      const visible = new Map<string, GraphSource[]>();
      for (const relation of relations) {
        const from = entities.get(relation.from), to = entities.get(relation.to);
        const stated = counted(relation).filter(readsSource);
        if (stated.length && from && to && own(from) && own(to)) visible.set(relation.id, stated);
      }
      return visible;
    }

    /**
     * The first sources the caller may read among those of the relations that name an entity; none when the entity may
     * not be seen. Whether the other end of such a relation may be seen does not matter here: the source names this one.
     */
    async function witnesses(entity: GraphEntity) {
      await ask(owned(entity));
      if (!own(entity)) return [];
      const found = new Map<string, GraphSource>();
      const temporal = window?.historical ? { validAt: window.validAt, knownAt: window.knownAt } : {};
      for (let after: string | undefined; ;) {
        const page = await store.relationsOf(workspace, [entity.id], { after, limit: PAGE, ...temporal });
        const stated = page.flatMap(counted);
        await ask(stated.map(source => source.resource));
        for (const source of stated) if (readsSource(source) && found.size < SOURCES_SHOWN) found.set(keyOf(source.resource), source);
        if (found.size || page.length < PAGE) return [...found.values()];
        after = page[page.length - 1].id;
      }
    }

    /** Entities as they are answered: with a name the caller may read, and each source with the passage that is it. */
    async function shown(items: readonly { entity: GraphEntity; sources: readonly GraphSource[] }[], relations: readonly (readonly GraphSource[])[] = [], includeWork = false) {
      const wanted = new Map<string, ResourceRef>();
      for (const ref of [...items.flatMap(({ entity, sources: stated }) => [...owned(entity), ...stated.map(source => source.resource)]), ...relations.flat().map(source => source.resource)]) wanted.set(keyOf(ref), ref);
      const titles = wanted.size ? await store.titles(workspace, [...wanted.values()]) : [];
      const allowed = await visiblePassages(context, titles);
      const title = new Map<string, KnowledgePassage>();
      for (const passage of titles) if (allowed.has(passage.id) && !title.has(keyOf(passage.resource))) title.set(keyOf(passage.resource), passage);
      const principals = [...new Set(items.flatMap(({ entity }) => entity.principal ? [entity.principal] : []))];
      const members = new Map((principals.length && people ? await people.people(workspace, principals) : []).map(person => [person.id, person.name]));
      const work = new Map<string, KnowledgeFollowThrough[]>();
      if (includeWork) {
        const groups = new Map<string, { resource: ResourceRef; citations: Map<string, NonNullable<KnowledgeSource["passage"]>> }>();
        for (const stated of [...items.flatMap(item => item.sources.slice(0, SOURCES_SHOWN)), ...relations.flat()]) {
          if (stated.origin !== "model" || !sources.get(stated.resource.type)?.followThrough) continue;
          const key = keyOf(stated.resource);
          let group = groups.get(key);
          if (!group) { group = { resource: stated.resource, citations: new Map() }; groups.set(key, group); }
          const { passage } = stated.evidence;
          group.citations.set(passage.id, passage);
        }
        for (const { resource, citations } of groups.values()) {
          const provider = sources.get(resource.type)!;
          const allowed = async (module: string, place?: ResourceRef) => {
            if (turnedOff.has(module) || place && place.workspace !== workspace) return false;
            const scope = place && sources.get(place.type)?.indexingPlace;
            const parents = scope && place ? await scope.ancestors(place) : [];
            return Boolean(parents && await store.enabled(workspace, module, place ? [...parents, place] : []));
          };
          for (const [id, actions] of await provider.followThrough!(context, resource, [...citations.values()], allowed)) {
            if (citations.has(id) && actions.length) work.set(id, actions);
          }
        }
        // A cross-product lookup can outlive a source share or an edit. Do not return the earlier graph text either.
        for (const { resource, citations } of groups.values()) {
          const [revision] = await sources.get(resource.type)!.readableRevisions(context, [resource]);
          if (!revision || [...citations.values()].some(passage => passage.revision !== revision)) throw unavailable();
        }
      }
      const source = (stated: GraphSource): KnowledgeSource => {
        if (stated.evidence) {
          const actions = stated.origin === "model" && work.get(stated.evidence.passage.id);
          return { resource: stated.resource, origin: stated.origin, ...stated.evidence, ...(actions && { followThrough: actions }) };
        }
        const passage = title.get(keyOf(stated.resource));
        return { resource: stated.resource, origin: stated.origin, ...(passage ? { passage: { id: passage.id, anchor: passage.anchor } } : {}) };
      };
      return {
        source,
        entities: items.map(({ entity, sources: stated }): KnowledgeEntity => {
          const name = entity.quote ?? (entity.resource ? title.get(keyOf(entity.resource))?.text : entity.type === "Person" && entity.principal ? members.get(entity.principal) : undefined);
          return {
            id: entity.id, type: entity.type, ...(name?.trim() ? { name: nameOf(name) } : {}),
            ...(entity.resource ? { resource: entity.resource } : {}), ...(entity.principal ? { principal: entity.principal } : {}),
            sources: stated.slice(0, SOURCES_SHOWN).map(source),
          };
        }),
      };
    }

    /** The entity a reference names, with its witnesses, or `not_found`: for one that does not exist and for one the caller may not see alike. */
    async function find(reference: EntityReference) {
      const id = idOf(reference, context);
      await load([id]);
      const entity = entities.get(id);
      const stated = entity ? await witnesses(entity) : [];
      if (!entity || !stated.length) throw unavailable();
      return { entity, sources: stated };
    }
    return { workspace, entities, seen, witnesses, shown, find };
  }

  /** An entity's id from a reference: the id itself, or the type with the resource or the principal it is. */
  function idOf({ id, type, resource, principal }: EntityReference, context: ExecutionContext) {
    const by = [resource, principal].filter(value => value !== undefined).length;
    if (id !== undefined) {
      if (type !== undefined || by) throw new WorkspaceError("invalid_input", "Name the entity by its id alone, or by its type with its resource or its principal.");
      return id;
    }
    if (type === undefined || by !== 1) throw new WorkspaceError("invalid_input", "Name the entity by its id, or by its type with either the resource or the principal it is.");
    if (resource && resource.workspace !== context.workspace) throw new WorkspaceError("invalid_input", "The entity's resource must belong to this organization.");
    return entityOf(context.workspace, type, resource ? { resource } : { principal: principal! }).id;
  }

  async function get(reference: EntityReference, context: ExecutionContext): Promise<KnowledgeEntity> {
    const window = resolveBitemporalWindow(reference, now());
    const view = await viewOf(context, store, window);
    return (await view.shown([await view.find(reference)], [], true)).entities[0];
  }

  async function search(input: EntitySearchInput, context: ExecutionContext, topic?: string): Promise<EntitySearchResult> {
    const words = indexWords(input.query, context.localization?.uiLocale ?? "und");
    if (!words.length) return { entities: [] };
    const window = resolveBitemporalWindow(input, now());
    const view = await viewOf(context, store, window);
    const limit = input.limit ?? 20;
    const found: { entity: GraphEntity; sources: GraphSource[] }[] = [];
    const tried = new Set<string>();
    for (let after: { score: number; id: string } | undefined; ;) {
      // Candidates are passages of resources that are entities; each is checked as any search result is.
      const batch = await store.search({ workspace: context.workspace, words, entities: { ...(input.type ? { type: input.type } : {}) }, after, limit: 100 });
      const allowed = await visiblePassages(context, batch.map(candidate => candidate.passage));
      const hits = batch.filter(candidate => allowed.has(candidate.passage.id));
      const candidates = new Map<string, GraphEntity[]>();
      for (const entity of await store.entitiesOf(context.workspace, hits.map(hit => hit.passage.resource))) {
        if (!entity.resource || (input.type && entity.type !== input.type)) continue;
        candidates.set(keyOf(entity.resource), [...candidates.get(keyOf(entity.resource)) ?? [], entity]);
      }
      for (const hit of hits) {
        for (const entity of candidates.get(keyOf(hit.passage.resource)) ?? []) {
          if (tried.has(entity.id) || entity.passage && entity.passage !== hit.passage.id || topic && entity.quote !== topic) continue;
          tried.add(entity.id);
          const stated = await view.witnesses(entity);
          if (!stated.length) continue;
          found.push({ entity, sources: stated });
          if (found.length === limit) return { entities: (await view.shown(found)).entities };
        }
      }
      if (batch.length < 100) return { entities: (await view.shown(found)).entities };
      after = batch[batch.length - 1].cursor;
    }
  }

  async function related(input: EntityRelatedInput, context: ExecutionContext): Promise<EntityNeighbourhood> {
    const window = resolveBitemporalWindow(input, now());
    const view = await viewOf(context, store, window);
    const start = await view.find(input);
    const depth = input.depth ?? 1, limit = input.limit ?? 50, skip = skipOf(input.cursor);
    const temporal = window.historical ? { validAt: window.validAt, knownAt: window.knownAt } : {};
    const kept: { relation: GraphRelation; sources: GraphSource[] }[] = [];
    const listed = new Set<string>();
    const reached = new Set([start.entity.id]);
    let frontier = [start.entity.id], position = 0, more = false;
    // Level by level, nearest first, by relation id within a level. A level's frontier holds only entities reached
    // through relations the caller sees, so the walk never passes through one that is hidden.
    walk: for (let level = 1; level <= depth && frontier.length; level += 1) {
      const next: string[] = [];
      for (let offset = 0; offset < frontier.length; offset += PAGE) {
        const ends = frontier.slice(offset, offset + PAGE);
        for (let after: string | undefined; ;) {
          const page = await store.relationsOf(view.workspace, ends, { ...(input.relations ? { types: input.relations } : {}), after, limit: PAGE, ...temporal });
          const visible = await view.seen(page);
          for (const relation of page) {
            const stated = visible.get(relation.id);
            if (!stated || listed.has(relation.id)) continue;
            // Another one the caller may see exists beyond the page asked for: only then is there a next page.
            if (position === skip + limit) { more = true; break walk; }
            listed.add(relation.id);
            for (const end of [relation.from, relation.to]) if (!reached.has(end)) { reached.add(end); next.push(end); }
            if (position >= skip) kept.push({ relation, sources: stated });
            position += 1;
          }
          if (page.length < PAGE) break;
          after = page[page.length - 1].id;
        }
      }
      frontier = next;
    }
    // The other ends, each with the sources of the returned relations that name it.
    const others = new Map<string, { entity: GraphEntity; sources: GraphSource[] }>();
    for (const { relation, sources: stated } of kept) {
      for (const end of [relation.from, relation.to]) {
        const entity = view.entities.get(end);
        if (!entity || end === start.entity.id) continue;
        const entry = others.get(end) ?? { entity, sources: [] };
        for (const source of stated) if (!entry.sources.some(known => keyOf(known.resource) === keyOf(source.resource))) entry.sources.push(source);
        others.set(end, entry);
      }
    }
    const answer = await view.shown([start, ...others.values()], kept.map(entry => entry.sources), true);
    const relations = kept.map(({ relation, sources: stated }): KnowledgeRelation =>
      ({ id: relation.id, type: relation.type, from: relation.from, to: relation.to, sources: stated.map(answer.source) }));
    return { entity: answer.entities[0], relations, entities: answer.entities.slice(1), ...(more ? { nextCursor: cursorOf(skip + limit) } : {}) };
  }

  async function describe(context: ExecutionContext): Promise<OntologyDescription> {
    return ontology.describe(await off(context.workspace));
  }

  /** For a search limited to an entity: refuses one the caller may not see before any passage is looked for. */
  async function require(id: string, context: ExecutionContext) {
    await (await viewOf(context)).find({ id });
  }

  /** Aggregate by distinct current source. The unfiltered label and count never cross this boundary. */
  async function recurring(context: ExecutionContext, { label: exact, after = "", excluded, transaction }: {
    label?: string; after?: string; excluded?: (label: string) => boolean; transaction?: Pick<KnowledgeRepository, "entities" | "topicObservations">;
  } = {}) {
    const minimum = 3, pageSize = 20, read = transaction ?? store;
    const groups = new Map<string, Map<string, GraphRelation>>();
    // An empty relation ID starts strictly after the entire label from the previous response.
    let cursor = { label: after, id: "" }, previous: string | undefined;
    let done = false;
    while (!done) {
      const batch = await read.topicObservations(context.workspace, exact, cursor, 100);
      if (!batch.length) break;
      const visible = await (await viewOf(context, read)).seen(batch.map(row => row.relation));
      for (const { label, relation } of batch) {
        const [source] = visible.get(relation.id) ?? [];
        if (source?.origin !== "model" || excluded?.(label)) continue;
        if (!groups.has(label)) {
          if (previous !== undefined && groups.get(previous)!.size < minimum) groups.delete(previous);
          if (groups.size > pageSize) { done = true; break; }
          groups.set(label, new Map());
          previous = label;
        }
        const group = groups.get(label)!;
        group.set(keyOf(source.resource), relation);
        if (transaction && exact && group.size >= minimum) { done = true; break; }
      }
      const end = batch[batch.length - 1];
      cursor = { label: end.label, id: end.relation.id };
      if (batch.length < 100) break;
    }
    const suggestions: TopicSuggestion[] = [];
    for (const [label, candidates] of groups) {
      if (candidates.size < minimum) continue;
      const rows = [...candidates.values()], evidence: KnowledgeSource[] = [];
      let count = 0;
      for (let at = 0; at < rows.length; at += 100) {
        const current = await (await viewOf(context, read)).seen(rows.slice(at, at + 100));
        for (const [source] of current.values()) {
          if (source.origin !== "model") continue;
          count++;
          if (evidence.length < minimum) evidence.push({ resource: source.resource, origin: source.origin, ...source.evidence });
        }
      }
      if (count >= minimum) suggestions.push({ label, count, evidence });
    }
    const page = suggestions.slice(0, pageSize);
    return { suggestions: page, ...(!exact && page.length > 0 && (done || suggestions.length > page.length) && { nextAfter: page[page.length - 1].label }) };
  }
  /** Only a visible edge connecting an admitted seed to its other endpoint can explain a clue. */
  async function clueTargets(passages: KnowledgePassage[], context: ExecutionContext, window?: BitemporalWindow,
    common?: (resources: ResourceRef[]) => Promise<Set<string>>) {
    const seeds = passages.slice(0, 5).map(passage => passage.resource);
    const keys = new Set(seeds.map(keyOf));
    const associations = await store.searchEntities(context.workspace, seeds);
    const ids = [...new Set(associations.flatMap(row => row.entityIds))].slice(0, 5);
    if (!ids.length) return [];
    const view = await viewOf(context, store, window);
    const temporal = window?.historical ? { validAt: window.validAt, knownAt: window.knownAt } : {};
    const relations = await store.relationsOf(context.workspace, ids, { limit: PAGE, ...temporal });
    const visible = await view.seen(relations);
    if (common) {
      const required = new Map<string, ResourceRef>();
      for (const edge of relations) {
        const witnesses = visible.get(edge.id);
        if (!witnesses) continue;
        for (const source of witnesses) required.set(keyOf(source.resource), source.resource);
        for (const id of [edge.from, edge.to]) {
          const ref = view.entities.get(id)?.resource;
          if (ref) required.set(keyOf(ref), ref);
        }
      }
      const allowed = await common([...required.values()]);
      for (const edge of relations) {
        const witnesses = visible.get(edge.id)?.filter(source => allowed.has(keyOf(source.resource)));
        const denied = [edge.from, edge.to].some(id => {
          const ref = view.entities.get(id)?.resource;
          return ref && !allowed.has(keyOf(ref));
        });
        if (!witnesses?.length || denied) visible.delete(edge.id);
        else visible.set(edge.id, witnesses);
      }
    }
    // A hit can name an entity owned by a different resource. First prove the association through
    // a readable witness. A second readable edge can then lead to another document about that entity.
    const admitted = new Set<string>();
    for (const edge of relations) {
      const witnesses = visible.get(edge.id);
      if (!witnesses) continue;
      for (const id of [edge.from, edge.to]) {
        const entity = view.entities.get(id);
        if (!entity || entity.principal || !ids.includes(id)) continue;
        if (entity.resource && keys.has(keyOf(entity.resource)) || witnesses.some(source => keys.has(keyOf(source.resource)))) admitted.add(id);
      }
    }
    const targets = new Map<string, { id: string; type: string; relation: string; resources: Map<string, ResourceRef> }>();
    for (const edge of relations) {
      const sources = visible.get(edge.id);
      if (!sources) continue;
      for (const [from, to] of [[edge.from, edge.to], [edge.to, edge.from]]) {
        const other = view.entities.get(to);
        if (!admitted.has(from) || !other || other.principal || other.resource && keys.has(keyOf(other.resource))) continue;
        if (!targets.has(to) && targets.size === 10) continue;
        const target = targets.get(to) ?? { id: to, type: other.type, relation: edge.type, resources: new Map<string, ResourceRef>() };
        if (other.resource) target.resources.set(keyOf(other.resource), other.resource);
        for (const source of sources) target.resources.set(keyOf(source.resource), source.resource);
        targets.set(to, target);
      }
    }
    return [...targets.values()];
  }

  return { get, search, related, describe, require, recurring, clueTargets };
}
