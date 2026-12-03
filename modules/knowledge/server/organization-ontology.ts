import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  knowledgeMappingCapabilities, type EntityReference, type EntityRelatedInput, type EntitySearchInput, type KnowledgeEntity,
  type MappedKnowledgeSample, type MappingPreview, type OntologyDescription, type OntologyMapping, type OntologyMappingInput,
} from "@open-workspace/core/knowledge";
import { administers } from "@open-workspace/core/organization";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { knowledgeGraph } from "./graph.ts";
import type { KnowledgeRepository } from "./repository.ts";

type Graph = ReturnType<typeof knowledgeGraph>;
const own = (id?: string) => Boolean(id?.startsWith("org."));
const invalid = (message: string) => new WorkspaceError("invalid_input", message);
const missing = () => new WorkspaceError("not_found", "No such published ontology mapping is available.");
const noSuggestion = () => new WorkspaceError("not_found", "This topic has no current suggestion from your readable messages.");
function definition(catalog: OntologyDescription, mapping: OntologyMapping) {
  return (mapping.kind === "type" ? catalog.types : catalog.relations).find(item => item.id === mapping.source);
}
function validate(mappings: OntologyMapping[], catalog: OntologyDescription) {
  const names = new Set([...catalog.types, ...catalog.relations].map(item => item.id));
  for (const term of mappings) {
    const pattern = term.kind === "type" ? /^org\.[A-Z][a-zA-Z0-9]*$/ : /^org\.[a-z][a-zA-Z0-9]*$/;
    if (!pattern.test(term.id) || names.has(term.id) || !term.description.trim()) throw invalid("Give every organization type or relation a unique name in the org namespace and a description.");
    names.add(term.id);
    if (term.topic && (term.kind !== "type" || term.source !== "Topic")) throw invalid("A source topic can only restrict a Topic type mapping.");
    if (!definition(catalog, term)) throw invalid(`The source of ${term.id} is unavailable in this organization.`);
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
export function organizationOntology(store: KnowledgeRepository, graph: Graph, memberships: Memberships | undefined, events: Events, registry?: CapabilityRegistry, suggestionsEnabled: (workspace: string) => Promise<boolean> = async () => false) {
  async function reviewEditor(context: ExecutionContext) {
    if (!context.scopes.includes("admin") && memberships) {
      const places = await memberships.of(context.actor.id);
      if (!administers(places.find(place => place.id === context.workspace)?.role)) throw new WorkspaceError("forbidden", "The editor's organization role changed.");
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
    for (const term of terms) {
      if (term.kind === "type") {
        const source = catalog.types.find(item => item.id === term.source);
        if (source) types.push({ id: term.id, module: "organization", kindOf: source.id, description: term.description, resources: source.resources,
          properties: (term.fields ?? []).map(field => ({ id: field.name, description: field.source })) });
      } else {
        const source = catalog.relations.find(item => item.id === term.source);
        if (source) relations.push({ ...source, id: term.id, module: "organization", description: term.description });
      }
    }
    return { types, relations };
  }
  async function getMapped(term: OntologyMapping, example: EntityReference, context: ExecutionContext) {
    const entity = await graph.get(example.id ? { id: example.id } : { ...example, type: term.source }, context);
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
    if (!own(input.type)) return graph.get(input, context);
    const term = termOf(await active(context), await graph.describe(context), input.type!, "type");
    return { ...await getMapped(term, input, context), type: term.id };
  }
  async function search(input: EntitySearchInput, context: ExecutionContext) {
    if (!own(input.type)) return graph.search(input, context);
    const term = termOf(await active(context), await graph.describe(context), input.type!, "type");
    const result = await graph.search({ ...input, type: term.source }, context, term.topic);
    return { entities: result.entities.map(entity => ({ ...entity, type: term.id })) };
  }
  async function related(input: EntityRelatedInput, context: ExecutionContext) {
    if (!own(input.type) && !input.relations?.some(id => own(id))) return graph.related(input, context);
    const [terms, catalog] = await Promise.all([active(context), graph.describe(context)]);
    const root = own(input.type) ? termOf(terms, catalog, input.type!, "type") : undefined;
    const picks = input.relations?.map(id => ({ id, source: own(id) ? termOf(terms, catalog, id, "relation").source : id }));
    const found = await graph.related({ ...input, type: root?.source ?? input.type, relations: picks?.map(item => item.source) }, context);
    if (root && (found.entity.type !== root.source || root.topic && found.entity.name !== root.topic)) throw missing();
    return { ...found, entity: root ? { ...found.entity, type: root.id } : found.entity,
      relations: picks ? found.relations.flatMap(edge => picks.filter(pick => pick.source === edge.type).map(pick => ({ ...edge, type: pick.id }))) : found.relations };
  }
  const entry = <T,>(definition: CapabilityDefinition, run: (input: T, context: ExecutionContext) => Promise<unknown>): Capability =>
    ({ definition, run: run as Capability["run"] });
  return { describe, get, search, related, capabilities: [
    entry(knowledgeMappingCapabilities.settings, async (_, context) => { administrator(context); return store.mappingState(context.workspace); }),
    entry<{ after?: string }>(knowledgeMappingCapabilities.suggestions, async ({ after }, context) => {
      administrator(context);
      const empty = { enabled: false, suggestions: [] };
      if (!await suggestionsEnabled(context.workspace)) return empty;
      const state = await store.mappingState(context.workspace);
      const published = state.revision !== state.published ? await active(context) : [];
      const excluded = new Set([...state.mappings, ...published].flatMap(mapping => mapping.topic ? [mapping.topic] : []));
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
      if (state.revision !== state.published && (await active(context)).some(mapping => mapping.topic === input.label)) throw noSuggestion();
      if (state.revision !== input.expectedRevision || state.mappings.length >= 100) throw new WorkspaceError("conflict", "Review the current mapping draft before adding another type.");
      const digest = createHash("sha256").update(input.label).digest("hex").slice(0, 8);
      const ascii = input.label.normalize("NFKD").match(/[A-Za-z][A-Za-z0-9]*/g)?.map(word => word[0].toUpperCase() + word.slice(1)).join("");
      const stem = (ascii || "Topic" + digest).slice(0, 38);
      const id = "org." + (state.mappings.some(mapping => mapping.id === "org." + stem) ? stem + digest : stem);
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
  ] };
}
