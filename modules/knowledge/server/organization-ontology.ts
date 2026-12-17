import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  knowledgeMappingCapabilities, type EntityReference, type EntityRelatedInput, type EntitySearchInput, type KnowledgeEntity,
  type MappedKnowledgeSample, type MappingPreview, type OntologyDescription, type OntologyGraphEdge,
  type OntologyGraphNode, type OntologyGraphSource, type OntologyGraphView, type OntologyMapping, type OntologyMappingInput,
} from "@open-workspace/core/knowledge";
import { TRACE_REFS_DRIVERS_EVENTS } from "@open-workspace/core/trace-propagation";
import { administers } from "@open-workspace/core/organization";
import { grantedAdminPrivilege, stripAdminPrivilege, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { outsideEntities, outsideReference } from "./outside-entities.ts";
import type { knowledgeGraph } from "./graph.ts";
import type { KnowledgeRepository } from "./repository.ts";

type Graph = ReturnType<typeof knowledgeGraph>;
const own = (id?: string) => Boolean(id?.startsWith("org."));
const invalid = (message: string) => new WorkspaceError("invalid_input", message);
const missing = () => new WorkspaceError("not_found", "No such published ontology mapping is available.");
const noSuggestion = () => new WorkspaceError("not_found", "This topic has no current suggestion from your readable messages.");
const labelKey = (label: string) => label.normalize("NFKC").trim().toLowerCase();
function classified(terms: OntologyMapping[]) {
  const labels = new Set<string>();
  for (const term of terms) {
    if (term.kind !== "type") continue;
    if (term.topic) labels.add(labelKey(term.topic));
    for (const alias of term.aliases ?? []) labels.add(labelKey(alias));
  }
  return (label: string) => labels.has(labelKey(label));
}
function definition(catalog: OntologyDescription, mapping: OntologyMapping) {
  return (mapping.kind === "type" ? catalog.types : catalog.relations).find(item => item.id === mapping.source);
}
function validate(mappings: OntologyMapping[], catalog: OntologyDescription) {
  const names = new Set([...catalog.types, ...catalog.relations].map(item => item.id));
  const bindings = new Set<string>();
  for (const term of mappings) {
    const { outside, states, watchStates, aliases } = term;
    if (term.kind !== "type" && (outside || states || watchStates || aliases)) throw invalid("Only types have aliases, lifecycle states or connections.");
    for (const words of [aliases, states, watchStates]) {
      if (words && (words.some(word => !word.trim() || word.trim() !== word) || new Set(words).size !== words.length)) throw invalid("Use distinct, non-empty business terms.");
    }
    if (watchStates?.some(state => !states?.includes(state))) throw invalid("Every watched state must be a declared state.");
    if (outside) {
      const key = JSON.stringify([outside.connectionId, outside.recordType]);
      if (term.topic || !outside.connectionId.trim() || !outside.recordType.trim() || bindings.has(key)) throw invalid("Map each connection and record type once, separately from topic mappings.");
      bindings.add(key);
    }
    const pattern = term.kind === "type" ? /^org\.[A-Z][a-zA-Z0-9]*$/ : /^org\.[a-z][a-zA-Z0-9]*$/;
    if (!pattern.test(term.id) || names.has(term.id) || !term.description.trim()) throw invalid("Give every organization type or relation a unique name in the org namespace and a description.");
    names.add(term.id);
    if (term.topic && (term.kind !== "type" || term.source !== "Topic")) throw invalid("A source topic can only restrict a Topic type mapping.");
    if (!definition(catalog, term)) throw invalid(`The source of ${term.id} is unavailable in this organization.`);
    if (term.ownerId !== undefined && term.kind !== "type") throw invalid("Entity type owners can only be assigned to entity types.");
    const fields = term.fields ?? [];
    if (term.kind === "relation" && fields.length) throw invalid("Field mappings belong to entity types.");
    if (new Set(fields.map(field => field.name)).size !== fields.length) throw invalid("A mapped field name is used twice.");
  }
}
function administrator(context: ExecutionContext) {
  if (!context.scopes.includes("admin") && !administers(context.role)) throw new WorkspaceError("forbidden", "Managing organization ontology mappings requires the organization's rule administrator.");
}
function fieldsOf(entity: KnowledgeEntity, mapping: OntologyMapping): Record<string, string> {
  const values = (mapping.fields ?? []).flatMap(field => {
    const value = field.source === "resourceId" ? entity.resource?.id : entity[field.source];
    return value === undefined ? [] : [[field.name, value]];
  });
  return Object.fromEntries(values);
}
/** Shared deterministic `org.*` term id generator used by both `propose` and the ontology graph view. */
function suggestedTermId(label: string, taken: ReadonlySet<string>): string {
  const digest = createHash("sha256").update(label).digest("hex").slice(0, 8);
  const ascii = label.normalize("NFKD").match(/[A-Za-z][A-Za-z0-9]*/g)?.map((word) => word[0].toUpperCase() + word.slice(1)).join("");
  const stem = (ascii || "Topic" + digest).slice(0, 38);
  return "org." + (taken.has("org." + stem) ? stem + digest : stem);
}

export function organizationOntology(store: KnowledgeRepository, graph: Graph, memberships: Memberships | undefined, events: Events, registry?: CapabilityRegistry, suggestionsEnabled: (workspace: string) => Promise<boolean> = async () => false, adminPrivileges?: AdminPrivilegeService) {
  const outside = outsideEntities(store, graph, registry);
  async function reviewEditor(context: ExecutionContext) {
    if (context.scopes.includes("admin")) return;
    if (memberships) {
      const places = await memberships.of(context.actor.id);
      if (administers(places.find(place => place.id === context.workspace)?.role)) return;
    } else if (!adminPrivileges) {
      return;
    }
    if (adminPrivileges) {
      const scope = await adminPrivileges.scopeForPrivileges({ ...stripAdminPrivilege(context), role: "member" }, ["knowledge.ontology.manage"]);
      if (scope?.mode === "organization") return;
    } else if (grantedAdminPrivilege(context)?.mode === "organization") {
      return;
    }
    throw new WorkspaceError("forbidden", "The editor's organization role changed.");
  }
  async function validateOwners(context: ExecutionContext, mappings: OntologyMapping[]) {
    if (!memberships) return;
    const ownerIds = [...new Set(mappings.map(term => term.ownerId?.trim()).filter((id): id is string => Boolean(id)))];
    for (const ownerId of ownerIds) {
      const places = await memberships.of(ownerId);
      const membership = places.find(place => place.id === context.workspace);
      if (!membership || membership.role === "guest") {
        throw invalid(`Entity type owner "${ownerId}" must be an active non-guest member of this organization.`);
      }
    }
  }
  async function active(context: ExecutionContext, version?: number) {
    const result = await store.publishedMappings(context.workspace, version);
    if (version !== undefined && !result) throw missing();
    return result?.mappings ?? [];
  }
  function termOf(mappings: OntologyMapping[], catalog: OntologyDescription, id: string, kind?: OntologyMapping["kind"]) {
    const term = mappings.find(item => item.id === id && (!kind || item.kind === kind));
    if (!term) throw missing();
    if (!definition(catalog, term)) throw new WorkspaceError("not_enabled", `The source of ${id} is disabled or unavailable.`);
    return term;
  }
  async function describe(context: ExecutionContext): Promise<OntologyDescription> {
    const catalog = await graph.describe(context);
    const terms = await active(context);
    const types = [...catalog.types], relations = [...catalog.relations];
    const visible = new Set([...await outside.records(context, terms)].map(([, record]) => record.entity.type));
    for (const term of terms) {
      if (term.kind === "type") {
        const source = catalog.types.find(item => item.id === term.source);
        if (term.outside && !visible.has(term.id)) continue;
        if (source) types.push({ id: term.id, module: "organization", kindOf: source.id, description: term.description,
          ...(term.aliases && { aliases: term.aliases }), ...(term.states && { states: term.states }), ...(term.watchStates && { watchStates: term.watchStates }),
          ...(term.outside ? { outside: term.outside, lifecycle: [TRACE_REFS_DRIVERS_EVENTS.externalRefObserved] } : { lifecycle: source.lifecycle }),
          resources: term.outside ? ["automation.externalRef"] : source.resources,
          properties: (term.fields ?? []).map(field => ({ id: field.name, description: field.source })) });
      } else {
        const source = catalog.relations.find(item => item.id === term.source);
        if (source) relations.push({ ...source, id: term.id, module: "organization", description: term.description });
      }
    }
    return { types, relations };
  }
  async function getMapped(term: OntologyMapping, example: EntityReference, context: ExecutionContext) {
    if (term.outside) return (await outside.lookup(context, [term], example.id ? example : { ...example, type: term.id })).entity;
    const temporal = { ...(example.asOf !== undefined ? { asOf: example.asOf } : {}), ...(example.knownAt !== undefined ? { knownAt: example.knownAt } : {}) };
    const entity = await graph.get(example.id ? { id: example.id, ...temporal } : { ...example, type: term.source }, context);
    if (entity.type !== term.source || term.topic && entity.name !== term.topic) throw missing();
    return entity;
  }
  async function sample(term: OntologyMapping, example: EntityReference, context: ExecutionContext): Promise<MappedKnowledgeSample> {
    if (term.kind === "type") {
      const entity = await getMapped(term, example, context);
      return { entity: { ...entity, type: term.id }, fields: fieldsOf(entity, term), relations: [], entities: [] };
    }
    const result = await graph.related({ ...example, relations: [term.source], limit: 50 }, context);
    return { entity: result.entity, fields: {}, relations: result.relations.map(edge => ({ ...edge, type: term.id })), entities: result.entities };
  }
  async function get(input: EntityReference, context: ExecutionContext) {
    if (outsideReference(input)) return (await outside.lookup(context, await active(context), input)).entity;
    if (!own(input.type)) return graph.get(input, context);
    const term = termOf(await active(context), await graph.describe(context), input.type!, "type");
    return { ...await getMapped(term, input, context), type: term.id };
  }
  async function search(input: EntitySearchInput, context: ExecutionContext) {
    const terms = await active(context);
    const term = own(input.type) ? termOf(terms, await graph.describe(context), input.type!, "type") : undefined;
    const selected = terms.filter(item => item.outside && (!input.type || item.id === input.type || item.source === input.type));
    const local = term?.outside ? [] : (await graph.search({ ...input, type: term?.source ?? input.type }, context, term?.topic)).entities;
    const entities = term ? local.map(entity => ({ ...entity, type: term.id })) : local;
    const query = input.query.trim().toLowerCase();
    if (selected.length && query && input.asOf === undefined && input.knownAt === undefined) {
      for (const { entity } of (await outside.records(context, selected)).values()) {
        if (entity.name?.toLowerCase().includes(query) || entity.resource?.source?.id === input.query) entities.push(entity);
      }
    }
    return { entities: entities.slice(0, input.limit ?? 20) };
  }
  async function related(input: EntityRelatedInput, context: ExecutionContext) {
    if (outsideReference(input)) return outside.related(context, await active(context), input);
    if (!own(input.type) && !input.relations?.some(id => own(id))) return graph.related(input, context);
    const [terms, catalog] = await Promise.all([active(context), graph.describe(context)]);
    const root = own(input.type) ? termOf(terms, catalog, input.type!, "type") : undefined;
    if (root?.outside) return outside.related(context, [root], input);
    const picks = input.relations?.map(id => ({ id, source: own(id) ? termOf(terms, catalog, id, "relation").source : id }));
    const found = await graph.related({ ...input, type: root?.source ?? input.type, relations: picks?.map(item => item.source) }, context);
    if (root && (found.entity.type !== root.source || root.topic && found.entity.name !== root.topic)) throw missing();
    return { ...found, entity: root ? { ...found.entity, type: root.id } : found.entity,
      relations: picks ? found.relations.flatMap(edge => picks.filter(pick => pick.source === edge.type).map(pick => ({ ...edge, type: pick.id }))) : found.relations };
  }
  const entry = <T,>(definition: CapabilityDefinition, run: (input: T, context: ExecutionContext) => Promise<unknown>): Capability =>
    ({ definition, run: run as Capability["run"] });
  async function connected(context: ExecutionContext, decisions: KnowledgeEntity[], includeWatched: boolean) {
    const terms = (await active(context)).filter(term => term.outside && (decisions.length || term.watchStates?.length));
    return outside.connected(context, terms, decisions, includeWatched);
  }
  return { describe, get, search, related, connected, capabilities: [
    entry(knowledgeMappingCapabilities.settings, async (_, context) => { administrator(context); return store.mappingState(context.workspace); }),
    entry<{ after?: string }>(knowledgeMappingCapabilities.suggestions, async ({ after }, context) => {
      administrator(context);
      const empty = { enabled: false, suggestions: [] };
      if (!await suggestionsEnabled(context.workspace)) return empty;
      const state = await store.mappingState(context.workspace);
      const published = state.revision !== state.published ? await active(context) : [];
      const excluded = classified([...state.mappings, ...published]);
      const page = await graph.recurring(context, { after, excluded });
      await reviewEditor(context);
      return await suggestionsEnabled(context.workspace) ? { enabled: true, ...page } : empty;
    }),
    entry<{ label: string; expectedWorkspace: string; expectedRevision: number }>(knowledgeMappingCapabilities.propose, async (input, context) => {
      administrator(context);
      if (input.expectedWorkspace !== context.workspace) throw new WorkspaceError("conflict", "Reload the active organization's mappings.");
      const eligible = async (transaction?: Pick<KnowledgeRepository, "entities" | "topicObservations">) => {
        if (!await suggestionsEnabled(context.workspace)) throw noSuggestion();
        const page = await graph.recurring(context, { label: input.label, transaction });
        if (!page.suggestions.length || !await suggestionsEnabled(context.workspace)) throw noSuggestion();
      };
      if (!await suggestionsEnabled(context.workspace)) throw noSuggestion();
      const state = await store.mappingState(context.workspace);
      if (state.mappings.some(mapping => mapping.topic === input.label)) {
        await eligible(); await reviewEditor(context); return state;
      }
      const published = state.revision !== state.published ? await active(context) : [];
      if (classified([...state.mappings, ...published])(input.label)) throw noSuggestion();
      if (state.revision !== input.expectedRevision || state.mappings.length >= 100) throw new WorkspaceError("conflict", "Review the current mapping draft before adding another type.");
      const id = suggestedTermId(input.label, new Set(state.mappings.map((mapping) => mapping.id)));
      const mapping: OntologyMapping = { id, source: "Topic", kind: "type", topic: input.label, description: input.label, fields: [{ name: "name", source: "name" }] };
      const mappings = [...state.mappings, mapping];
      validate(mappings, await graph.describe(context));
      await store.writeMappings(context.workspace, input.expectedRevision, mappings, false, async (revision, transaction) => {
        await reviewEditor(context);
        await eligible(transaction);
        await events.publish(context, "knowledge.ontology.changed", { revision, action: "draft", published: state.published });
      });
      return store.mappingState(context.workspace);
    }),
    entry<OntologyMappingInput>(knowledgeMappingCapabilities.change, async (input, context) => {
      administrator(context);
      if (input.expectedWorkspace !== context.workspace) throw new WorkspaceError("conflict", "Reload the active organization's mappings.");
      const state = await store.mappingState(context.workspace);
      if (state.revision !== input.expectedRevision) throw new WorkspaceError("conflict", "Read the current draft before editing it.");
      if ((input.action === "draft") !== (input.mappings !== undefined) || (input.action === "restore") !== (input.version !== undefined)) throw invalid("Save a draft with mappings, publish the current draft, or restore a published version.");
      const mappings = input.action === "restore" ? await active(context, input.version) : input.mappings ?? state.mappings;
      validate(mappings, await graph.describe(context));
      if (input.action === "draft") await validateOwners(context, mappings);
      await store.writeMappings(context.workspace, input.expectedRevision, mappings, input.action !== "draft", async revision => {
        await reviewEditor(context);
        await events.publish(context, "knowledge.ontology.changed", { revision, action: input.action, published: input.action === "draft" ? state.published : revision });
      });
      return store.mappingState(context.workspace);
    }),
    entry<{ mappings?: OntologyMapping[]; version?: number; term?: string; example?: EntityReference }>(knowledgeMappingCapabilities.preview, async (input, context) => {
      administrator(context);
      if ((input.mappings === undefined) === (input.version === undefined)) throw invalid("Preview a set of mappings or one published version.");
      const mappings = input.mappings ?? await active(context, input.version);
      const catalog = await graph.describe(context);
      validate(mappings, catalog);
      const before = new Map((await active(context)).map(term => [term.id, term]));
      const after = new Set(mappings.map(term => term.id));
      const result: MappingPreview = { added: [], changed: [], removed: [...before.keys()].filter(id => !after.has(id)) };
      for (const term of mappings) {
        if (!before.has(term.id)) result.added.push(term.id);
        else if (!isDeepStrictEqual(before.get(term.id), term)) result.changed.push(term.id);
      }
      if (Boolean(input.term) !== Boolean(input.example)) throw invalid("Preview an example with both a term and an entity.");
      if (input.term && input.example) result.sample = await sample(termOf(mappings, catalog, input.term), input.example, context);
      const values = [...result.changed, ...result.removed];
      if (!values.length) result.flows = [];
      else if (registry) {
        const uses = { capability: knowledgeMappingCapabilities.apply.id, field: "term", values };
        const args = { format: "document", uses };
        if (!(await registry.check("automation.flow.list", args, context)).refusal) {
          const flows = await registry.execute("automation.flow.list", args, context) as { id: string; name: string }[];
          result.flows = flows.map(({ id, name }) => ({ id, name }));
        }
      }
      return result;
    }),
    entry<{ version: number; term: string; example: EntityReference }>(knowledgeMappingCapabilities.apply, async (input, context) =>
      sample(termOf(await active(context, input.version), await graph.describe(context), input.term), input.example, context)),
    entry<{ version?: number; source?: string; includeDrafts?: boolean; includeSuggestions?: boolean }>(knowledgeMappingCapabilities.graph, async (input, context) => {
      administrator(context);
      const catalog = await graph.describe(context);
      const state = await store.mappingState(context.workspace);
      const viewingHistorical = input.version !== undefined;
      const publishedMappings = viewingHistorical
        ? await active(context, input.version)
        : (state.published > 0 ? await active(context) : []);
      const includeDrafts = viewingHistorical ? false : (input.includeDrafts ?? true);
      const includeSuggestions = viewingHistorical ? false : (input.includeSuggestions ?? true);

      const sourceMap = new Map<string, OntologyGraphSource>();
      const registerSource = (id: string, display?: OntologyGraphSource["display"]) => {
        if (sourceMap.has(id)) return;
        const kind = id === "core" ? "core" : id === "organization" ? "organization" : "module";
        const label = id === "core" ? (display?.name ?? "Core") : id === "organization" ? "Organization (org.)" : (display?.name ?? id);
        sourceMap.set(id, { id, label, ...(display ? { display } : {}), kind });
      };
      registerSource("core", catalog.types.find((t) => t.module === "core")?.moduleDisplay);

      const nodes: OntologyGraphNode[] = [];
      const edges: OntologyGraphEdge[] = [];
      const nodeIds = new Set<string>();

      for (const entry of catalog.types) {
        registerSource(entry.module, entry.moduleDisplay);
        nodeIds.add(entry.id);
        nodes.push({
          id: entry.id,
          label: entry.id,
          sourceGroup: entry.module,
          sourceKind: entry.module === "core" ? "core" : "module",
          ...(entry.moduleDisplay ? { sourceDisplay: entry.moduleDisplay } : {}),
          description: entry.description,
          ...(entry.sameAs ? { sameAs: entry.sameAs } : {}),
          ...(entry.kindOf ? { kindOf: entry.kindOf } : {}),
          resources: entry.resources,
          properties: entry.properties,
          status: "published",
          editable: false,
        });
      }

      const publishedById = new Map(publishedMappings.map((m) => [m.id, m]));
      const draftById = new Map(state.mappings.map((m) => [m.id, m]));

      // Add published org.* mappings
      const addOrgMapping = (term: OntologyMapping, status: "published" | "draft") => {
        registerSource("organization");
        if (term.kind === "type") {
          const sourceType = catalog.types.find((t) => t.id === term.source);
          nodeIds.add(term.id);
          nodes.push({
            id: term.id,
            label: term.id,
            sourceGroup: "organization",
            sourceKind: "organization",
            description: term.description,
            kindOf: term.source,
            resources: sourceType?.resources ?? [],
            properties: (term.fields ?? []).map((f) => ({ id: f.name, description: f.source })),
            status,
            ...(term.topic ? { topic: term.topic } : {}),
            editable: true,
            mapping: term,
          });
          if (sourceType) {
            edges.push({
              id: term.id,
              edgeKey: `kindOf:${term.id}->${sourceType.id}`,
              label: "mapsFrom",
              from: term.id,
              to: sourceType.id,
              sourceGroup: "organization",
              sourceKind: "organization",
              description: `${term.id} projects ${sourceType.id}${term.topic ? ` (topic: ${term.topic})` : ""}`,
              events: [],
              status,
              editable: true,
              mapping: term,
            });
          }
        } else {
          const sourceRel = catalog.relations.find((r) => r.id === term.source);
          const fromList = sourceRel?.from?.length ? sourceRel.from : [catalog.types[0]?.id ?? "Person"];
          const toList = sourceRel?.to?.length ? sourceRel.to : [catalog.types[1]?.id ?? "Document"];
          for (const from of fromList) {
            for (const to of toList) {
              if (!nodeIds.has(from) || !nodeIds.has(to)) continue;
              edges.push({
                id: term.id,
                edgeKey: `${term.id}:${from}->${to}`,
                label: term.id,
                from,
                to,
                sourceGroup: "organization",
                sourceKind: "organization",
                description: term.description,
                events: sourceRel?.events ?? [],
                status,
                editable: true,
                mapping: term,
              });
            }
          }
        }
      };

      for (const term of publishedMappings) {
        const draftVersion = includeDrafts ? draftById.get(term.id) : undefined;
        // If current draft modified an existing published term, show draft status when viewing current state.
        if (draftVersion && !isDeepStrictEqual(draftVersion, term)) {
          addOrgMapping(draftVersion, "draft");
        } else {
          addOrgMapping(term, "published");
        }
      }
      if (includeDrafts) {
        for (const term of state.mappings) {
          if (!publishedById.has(term.id)) addOrgMapping(term, "draft");
        }
      }

      // Add catalog relations as edges between existing nodes
      for (const rel of catalog.relations) {
        registerSource(rel.module, rel.moduleDisplay);
        const fromList = rel.from?.length ? rel.from : [];
        const toList = rel.to?.length ? rel.to : [];
        for (const from of fromList) {
          for (const to of toList) {
            if (!nodeIds.has(from) || !nodeIds.has(to)) continue;
            edges.push({
              id: rel.id,
              edgeKey: `${rel.id}:${from}->${to}`,
              label: rel.id,
              from,
              to,
              sourceGroup: rel.module,
              sourceKind: rel.module === "core" ? "core" : "module",
              ...(rel.moduleDisplay ? { sourceDisplay: rel.moduleDisplay } : {}),
              description: rel.description,
              ...(rel.sameAs ? { sameAs: rel.sameAs } : {}),
              ...(rel.inverseOf ? { inverseOf: rel.inverseOf } : {}),
              events: rel.events,
              status: "published",
              editable: false,
            });
          }
        }
      }

      // Add recurring topic suggestions as draft nodes when enabled
      if (includeSuggestions && await suggestionsEnabled(context.workspace)) {
        const excluded = classified([...state.mappings, ...publishedMappings]);
        const page = await graph.recurring(context, { excluded });
        for (const suggestion of page.suggestions) {
          registerSource("organization");
          const id = suggestedTermId(suggestion.label, nodeIds);
          nodeIds.add(id);
          nodes.push({
            id,
            label: id,
            sourceGroup: "organization",
            sourceKind: "organization",
            description: suggestion.label,
            kindOf: "Topic",
            resources: catalog.types.find((t) => t.id === "Topic")?.resources ?? [],
            properties: [{ id: "name", description: "name" }],
            status: "suggested",
            topic: suggestion.label,
            suggestionCount: suggestion.count,
            editable: true,
          });
          if (nodeIds.has("Topic")) {
            edges.push({
              id,
              edgeKey: `suggested:${id}->Topic`,
              label: "suggestedFrom",
              from: id,
              to: "Topic",
              sourceGroup: "organization",
              sourceKind: "organization",
              description: `Suggested from recurring topic "${suggestion.label}" (${suggestion.count} sources)`,
              events: [],
              status: "draft",
              editable: true,
            });
          }
        }
      }

      // Apply optional source filter — include only edges whose both endpoints remain in the filtered graph.
      const sourceFilter = input.source?.trim();
      const filteredNodes = sourceFilter ? nodes.filter((n) => n.sourceGroup === sourceFilter) : nodes;
      const filteredNodeIds = new Set(filteredNodes.map((n) => n.id));
      const filteredEdges = sourceFilter
        ? edges.filter((e) => filteredNodeIds.has(e.from) && filteredNodeIds.has(e.to))
        : edges;

      const result: OntologyGraphView = {
        version: viewingHistorical ? input.version! : state.published,
        publishedVersion: state.published,
        draftRevision: state.revision,
        availableVersions: state.versions,
        sources: [...sourceMap.values()],
        nodes: filteredNodes,
        edges: filteredEdges,
      };
      return result;
    }),
  ] };
}
