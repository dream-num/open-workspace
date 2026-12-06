import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "./capability.ts";
import type { ServiceDisplay } from "./configuration.ts";
import type { ExecutionContext } from "./context.ts";
import type { ResourceRef } from "./resource.ts";

/**
 * A location inside a particular revision. Document offsets use UTF-16; rows and columns start at zero. A message is
 * found in its conversation, and in its thread when it is a reply: `thread` is the thread's root message.
 */
export type PassageAnchor =
  | { kind: "file" }
  | { kind: "paragraph"; start: number; segmentId?: string }
  | { kind: "cell"; sheetId: string; row: number; column: number }
  | { kind: "range"; sheetId: string; startRow: number; endRow: number; startColumn: number; endColumn: number }
  | { kind: "chart"; sheetId: string; chartId: string }
  | { kind: "comment"; subUnitId: string; threadId: string; commentId: string }
  | { kind: "baseRecord"; tableId: string; recordId: string }
  | { kind: "boardElement"; pageId?: string; elementId: string }
  | { kind: "page"; page: number }
  | { kind: "source"; href: string }
  | { kind: "slide"; slideId: string; elementId?: string }
  | { kind: "message"; conversation: string; thread?: string }
  | { kind: "minutes"; item: number; revision: number; segmentId: string; startMs: number; endMs: number; href: string };

export const passageFields = ["body", "formula", "chart", "namedRange", "comment", "record"] as const;
export type PassageField = typeof passageFields[number];

/** A source-owned key identifies the same passage within this resource when the source is indexed again. */
export interface SourcePassage {
  key: string;
  /** Omitted on ordinary body text. Formula expressions are searched only by explicit request. */
  field?: PassageField;
  /** Source-confirmed participants, never inferred from free text. */
  people?: string[];
  anchor: PassageAnchor;
  language: string;
  text: string;
}

export interface PassageSnapshot {
  resource: ResourceRef;
  /** A folder, shared drive, conversation or mailbox whose organization indexing switch applies to this resource. */
  places: ResourceRef[];
  revision: string;
  updatedAt: number;
  passages: SourcePassage[];
}

/** An internal module port. Search callers cannot submit passages, choose an indexing identity or invoke this reader. */
export interface PassageSource {
  module: string;
  /** Reads the current indexable revision of a resource; absent, trashed or deleted resources return undefined. */
  read(resource: ResourceRef): Promise<PassageSnapshot | undefined>;
  /** Rechecks these resources for the real caller. Each position contains its current readable revision or undefined.
   * Candidate checks do not spend grants. A caller may receive stored text only after a full check of its revision.
   */
  readableRevisions(context: ExecutionContext, resources: readonly ResourceRef[], mode?: "candidate"): Promise<readonly (string | undefined)[]>;
}

export interface KnowledgePassage extends Omit<SourcePassage, "key"> {
  id: string;
  resource: ResourceRef;
  revision: string;
  updatedAt: number;
}

export interface KnowledgeFilters {
  /** Keyword search can display sources without waiting for a model connection. */
  ranking?: "keyword" | "hybrid";
  module?: string;
  type?: string;
  place?: ResourceRef;
  /** Only passages of an entity of the graph: of the resource it is, and of the sources that state a fact about it. */
  entity?: string;
  field?: PassageField;
  person?: string;
  /** Source time, in epoch milliseconds: inclusive start and exclusive end. */
  from?: number;
  to?: number;
}

export interface KnowledgeSearchInput extends KnowledgeFilters {
  query: string;
  cursor?: string;
  limit?: number;
}

export interface KnowledgeSearchPage {
  passages: KnowledgePassage[];
  nextCursor?: string;
  /** A transiently unavailable installed product can be retried. Private or unconfigured sources are never listed. */
  unavailableModules?: string[];
}
export interface PassageGetInput { id: string }

const nonempty = { type: "string", minLength: 1 } as const;
const offset = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)) =>
  ({ type: "object" as const, properties, required, additionalProperties: false });
const resource = object({
  workspace: nonempty, type: nonempty, id: nonempty, source: object({ connection: nonempty, id: nonempty }),
}, ["workspace", "type", "id"]);

export const passageAnchorSchema: JsonSchema = { oneOf: [
  object({ kind: { const: "file" } }),
  object({ kind: { const: "paragraph" }, start: offset, segmentId: nonempty }, ["kind", "start"]),
  object({ kind: { const: "cell" }, sheetId: nonempty, row: offset, column: offset }),
  object({ kind: { const: "range" }, sheetId: nonempty, startRow: offset, endRow: offset, startColumn: offset, endColumn: offset }),
  object({ kind: { const: "chart" }, sheetId: nonempty, chartId: nonempty }),
  object({ kind: { const: "comment" }, subUnitId: nonempty, threadId: nonempty, commentId: nonempty }),
  object({ kind: { const: "baseRecord" }, tableId: nonempty, recordId: nonempty }),
  object({ kind: { const: "boardElement" }, pageId: nonempty, elementId: nonempty }, ["kind", "elementId"]),
  object({ kind: { const: "page" }, page: { type: "integer", minimum: 1 } }),
  object({ kind: { const: "source" }, href: { type: "string", pattern: "^#/[a-zA-Z0-9]" } }),
  object({ kind: { const: "slide" }, slideId: nonempty, elementId: nonempty }, ["kind", "slideId"]),
  object({ kind: { const: "message" }, conversation: nonempty, thread: nonempty }, ["kind", "conversation"]),
  object({ kind: { const: "minutes" }, item: offset, revision: offset, segmentId: nonempty, startMs: offset, endMs: offset, href: { type: "string", pattern: "^#/meet/minutes/" } }),
] };

export const knowledgePassageSchema = object({
  id: nonempty, resource, anchor: passageAnchorSchema, revision: nonempty, language: nonempty, text: nonempty, updatedAt: offset,
  field: { enum: passageFields }, people: { type: "array", items: nonempty },
}, ["id", "resource", "anchor", "revision", "language", "text", "updatedAt"]);

const query = {
  version: 1, module: "knowledge", kind: "query", effect: "none", execution: "inline", idempotent: true,
  requires: { scopes: ["read"] }, channels: ["http", "mcp", "cli", "automation"],
} as const;

const filters = {
  module: nonempty, type: nonempty, place: resource, field: { enum: passageFields }, ranking: { enum: ["keyword", "hybrid"] },
  person: { ...nonempty, description: "Source-confirmed user ID or email address." }, from: offset, to: offset,
  entity: { ...nonempty, description: "An entity ID from knowledge.entity.get. Limits results to its resource and supporting sources." },
};
const answerEvidence = { type: "array", minItems: 1, maxItems: 20, items: object({ id: nonempty, revision: nonempty }) } as const;

export const knowledgeCapabilities = {
  sources: {
    ...query, id: "knowledge.source.list", openWorld: false, acts: [{ act: "read", resource: "knowledge.source" }],
    description: "List the installed source types enabled for search in the caller's workspace. Exposes no resources, content, counts or credentials.",
    input: object({}), output: object({ sources: { type: "array", items: object({ module: nonempty, type: nonempty }) } }),
  },
  search: {
    ...query, id: "knowledge.search", openWorld: true, audited: true,
    acts: [
      { act: "search", resource: "knowledge.source", reaches: ["outside"] },
      { act: "spend", resource: "models.use" },
    ],
    description: "Searches the caller’s organization for currently readable passages and returns their source revisions and locations. An allowed embedding model can contribute to ranking.",
    input: object({ query: { ...nonempty, maxLength: 2000 }, ...filters,
      limit: { type: "integer", minimum: 1, maximum: 100 }, cursor: nonempty }, ["query"]),
    output: object({ passages: { type: "array", items: knowledgePassageSchema }, nextCursor: nonempty,
      unavailableModules: { type: "array", items: nonempty } }, ["passages"]),
  },
  get: {
    ...query, id: "knowledge.passage.get", openWorld: false,
    acts: [{ act: "read", resource: "knowledge.passage" }],
    description: "Reads one passage at its source location after checking the caller’s current access and the source revision.",
    input: object({ id: nonempty }), output: knowledgePassageSchema,
  },
} satisfies Record<string, CapabilityDefinition>;

/*
 * The knowledge graph (KG2; KNO-020, KNO-021, KNO-030): entities and the relations between them, each taken from
 * sources. An entity is a resource, a file, a message, a project, or a principal, a member, a group, an agent; its type
 * is one of the ontology's (ontology.ts). Every answer is cut to the caller: a relation is shown only with a source the
 * caller may read and two ends the caller may see, and an entity only through such a source.
 */

/** User-confirmed work connected to the original statement and readable at the time of the query. */
export interface KnowledgeFollowThrough {
  /** An action itself, or an action in the same human-attributed passage as a decision. */
  basis: "action" | "sharedSpeech";
  speech: Extract<PassageAnchor, { kind: "minutes" }>;
  owner: { id: string; name: string };
  todo: { resource: ResourceRef; title: string; version: number; state: "open" | "done"; href: string };
  /** The current file must still match the UTF-8 document digest the employee reviewed. */
  delivered?: { resource: ResourceRef; digest: string; href: string };
}

/** A module declaration or a model observation with a quoted passage of the source revision. */
export interface KnowledgeSource {
  resource: ResourceRef;
  origin: "module" | "model";
  confidence?: number;
  /** The passage that is the source as a whole, its name or its text, to read with `knowledge.passage.get`. */
  passage?: { id: string; anchor: PassageAnchor; revision?: string };
  /** Read live by the module on an entity or neighbourhood lookup. */
  followThrough?: KnowledgeFollowThrough[];
}

export interface KnowledgeEntity {
  id: string;
  /** One of the types `knowledge.ontology.describe` lists. */
  type: string;
  /** What it is called, where the caller may read that: a file's name, a message's text, a member's name. */
  name?: string;
  /** The resource it is, to open with its module's capabilities. */
  resource?: ResourceRef;
  /** The member, group or agent it is, by id. */
  principal?: string;
  /** Sources the caller may read that state something about it; the first few. */
  sources: KnowledgeSource[];
}

/** `from` and `to` are entity ids; read the relation's type from the first to the second. */
export interface KnowledgeRelation {
  id: string;
  type: string;
  from: string;
  to: string;
  sources: KnowledgeSource[];
}

/** An entity by its id, or by what it is: its type with the resource or the principal. */
export interface EntityReference { id?: string; type?: string; resource?: ResourceRef; principal?: string }
export interface EntitySearchInput { query: string; type?: string; limit?: number }
export interface EntitySearchResult { entities: KnowledgeEntity[] }
export interface EntityRelatedInput extends EntityReference { relations?: string[]; depth?: number; limit?: number; cursor?: string }
export interface EntityNeighbourhood {
  entity: KnowledgeEntity;
  /** The relations reached, nearest first; each end is `entity` or one of `entities`. */
  relations: KnowledgeRelation[];
  entities: KnowledgeEntity[];
  nextCursor?: string;
}

export interface DescribedType {
  id: string;
  /** `core`, or the module that declares it. */
  module: string;
  moduleDisplay?: ServiceDisplay;
  description: string;
  sameAs?: string;
  kindOf?: string;
  properties: { id: string; description: string; sameAs?: string }[];
  /** The resource types whose resources are entities of this type, as the installed modules feed them. */
  resources: string[];
}
export interface DescribedRelation {
  id: string;
  module: string;
  moduleDisplay?: ServiceDisplay;
  description: string;
  sameAs?: string;
  inverseOf?: string;
  from?: string[];
  to?: string[];
  /** The events that state it, as the installed modules declare them. Empty: nothing feeds it yet. */
  events: string[];
}
export interface OntologyDescription { types: DescribedType[]; relations: DescribedRelation[] }

export const mappedKnowledgeFields = ["id", "type", "name", "principal", "resourceId"] as const;
/** Organization terms project facts already disclosed by an installed source. */
export interface OntologyMapping {
  id: string; kind: "type" | "relation"; source: string; description: string;
  fields?: { name: string; source: typeof mappedKnowledgeFields[number] }[];
  /** An optional exact source topic for a narrow organization type. */
  topic?: string;
}
export const ontologySuggestionSetting = "knowledge.suggestOntologyTypes";
export interface TopicSuggestion { label: string; count: number; evidence: KnowledgeSource[] }
export interface TopicSuggestions { enabled: boolean; suggestions: TopicSuggestion[]; nextAfter?: string }
export interface OntologyMappingState { revision: number; published: number; mappings: OntologyMapping[]; versions: number[] }
export interface OntologyMappingInput {
  expectedWorkspace: string; expectedRevision: number; action: "draft" | "publish" | "restore";
  mappings?: OntologyMapping[]; version?: number;
}
export interface MappedKnowledgeSample {
  entity: KnowledgeEntity; fields: Record<string, string>; relations: KnowledgeRelation[]; entities: KnowledgeEntity[];
}
export interface MappingPreview {
  added: string[]; changed: string[]; removed: string[]; sample?: MappedKnowledgeSample;
  flows?: { id: string; name: string }[];
}

export type OntologyGraphSourceKind = "core" | "module" | "organization";
export type OntologyGraphStatus = "published" | "draft" | "suggested";
export interface OntologyGraphSource {
  id: string;
  label: string;
  display?: ServiceDisplay;
  kind: OntologyGraphSourceKind;
}
export interface OntologyGraphNode {
  id: string;
  label: string;
  sourceGroup: string;
  sourceKind: OntologyGraphSourceKind;
  sourceDisplay?: ServiceDisplay;
  description: string;
  sameAs?: string;
  kindOf?: string;
  resources: string[];
  properties: { id: string; description: string; sameAs?: string }[];
  status: OntologyGraphStatus;
  topic?: string;
  suggestionCount?: number;
  editable: boolean;
  mapping?: OntologyMapping;
}
export interface OntologyGraphEdge {
  id: string;
  edgeKey: string;
  label: string;
  from: string;
  to: string;
  sourceGroup: string;
  sourceKind: OntologyGraphSourceKind;
  sourceDisplay?: ServiceDisplay;
  description: string;
  sameAs?: string;
  inverseOf?: string;
  events: string[];
  status: "published" | "draft";
  editable: boolean;
  mapping?: OntologyMapping;
}
export interface OntologyGraphView {
  version: number;
  publishedVersion: number;
  draftRevision: number;
  availableVersions: number[];
  sources: OntologyGraphSource[];
  nodes: OntologyGraphNode[];
  edges: OntologyGraphEdge[];
}

export interface KnowledgeAnswerInput extends KnowledgeFilters {
  question: string;
  limit?: number;
  /** Limit the answer to these previously displayed passages, subject to the same scope and current revision. */
  evidence?: { id: string; revision: string }[];
}
export interface KnowledgeAnswer {
  /** False when nothing the caller may read answers the question; then there is no answer and no source. */
  found: boolean;
  answer?: string;
  /** The passages the answer was built from, each at its source. */
  sources: KnowledgePassage[];
}

const sourceSchema = object({
  resource, origin: { type: "string", enum: ["module", "model"] }, confidence: { type: "number", minimum: 0, maximum: 1 },
  passage: object({ id: nonempty, anchor: passageAnchorSchema, revision: nonempty }, ["id", "anchor"]),
  followThrough: { type: "array", items: object({
    basis: { enum: ["action", "sharedSpeech"] }, speech: passageAnchorSchema, owner: object({ id: nonempty, name: nonempty }),
    todo: object({ resource, title: nonempty, version: offset, state: { enum: ["open", "done"] }, href: { type: "string", pattern: "^#/calendar/tasks/item/" } }),
    delivered: object({ resource, digest: { type: "string", pattern: "^[a-f0-9]{64}$" }, href: { type: "string", pattern: "^/d/" } }),
  }, ["basis", "speech", "owner", "todo"]) },
}, ["resource", "origin"]);
export const knowledgeEntitySchema = object({
  id: nonempty, type: nonempty, name: { type: "string" }, resource, principal: nonempty, sources: { type: "array", items: sourceSchema },
}, ["id", "type", "sources"]);
export const knowledgeRelationSchema = object({ id: nonempty, type: nonempty, from: nonempty, to: nonempty, sources: { type: "array", items: sourceSchema } });

// Flat on purpose: some MCP clients refuse a tool whose input is a choice between shapes. The capability says which
// fields go together and refuses the rest.
const entityReference = {
  id: { ...nonempty, description: "The entity's id, as a search or a relation gives it. Alone, or leave it out and give type with resource or principal." },
  type: { ...nonempty, description: "The entity's type, as knowledge.ontology.describe lists it: needed with resource or principal." },
  resource: { ...resource, description: "The resource the entity is, such as a file or a message." },
  principal: { ...nonempty, description: "The id of the member, group or agent the entity is." },
};
const words = { type: "array", items: nonempty };
const displaySchema = object({ name: nonempty, translations: { type: "object", additionalProperties: { type: "string" } } }, ["name"]);
const typeSchema = object({
  id: nonempty, module: nonempty, moduleDisplay: displaySchema, description: nonempty, sameAs: nonempty, kindOf: nonempty,
  properties: { type: "array", items: object({ id: nonempty, description: nonempty, sameAs: nonempty }, ["id", "description"]) }, resources: words,
}, ["id", "module", "description", "properties", "resources"]);
const relationTypeSchema = object({
  id: nonempty, module: nonempty, moduleDisplay: displaySchema, description: nonempty, sameAs: nonempty, inverseOf: nonempty, from: words, to: words, events: words,
}, ["id", "module", "description", "events"]);

const mappingField = object({ name: { ...nonempty, pattern: "^[a-z][a-zA-Z0-9]{0,47}$" }, source: { enum: mappedKnowledgeFields } });
const mappingSchema = object({
  id: { ...nonempty, pattern: "^org\\.[A-Za-z][A-Za-z0-9]{0,47}$" }, kind: { enum: ["type", "relation"] }, source: { ...nonempty, maxLength: 120 },
  description: { ...nonempty, maxLength: 400 }, topic: { ...nonempty, maxLength: 120 }, fields: { type: "array", maxItems: 16, items: mappingField },
}, ["id", "kind", "source", "description"]);
const mappings = { type: "array", maxItems: 100, items: mappingSchema };
const mappingState = object({ revision: offset, published: offset, mappings, versions: { type: "array", items: offset } });
const publishedVersion = { type: "integer", minimum: 1 };
const mappedSample = object({ entity: knowledgeEntitySchema, fields: { type: "object", additionalProperties: { type: "string" } },
  relations: { type: "array", items: knowledgeRelationSchema }, entities: { type: "array", items: knowledgeEntitySchema } });
const readOntology = [{ act: "read", resource: "knowledge.ontology" }] as const;
const mappingAdmin = { ...query, administrative: true, channels: ["http", "cli"], leftOut: administrationLeftOut } as const;

const topicLabel = { ...nonempty, maxLength: 120 };
export const knowledgeMappingCapabilities = {
  suggestions: { ...query, id: "knowledge.ontology.suggestions", openWorld: false, acts: [...readOntology, { act: "read", resource: "knowledge.entity" }],
    description: "Lists recurring unclassified topics for an organization administrator. Counts distinct current sources the caller may read and includes up to three citations per topic.",
    input: object({ after: topicLabel }, []), output: object({ enabled: { type: "boolean" }, suggestions: { type: "array", items: object({ label: topicLabel, count: offset, evidence: { type: "array", items: sourceSchema } }) }, nextAfter: topicLabel }, ["enabled", "suggestions"]) },
  propose: { ...query, id: "knowledge.ontology.propose", kind: "command", effect: "write", openWorld: false,
    channels: ["http", "cli", "mcp"], leftOut: { automation: "An organization rule administrator selects a topic to prepare an editable draft." },
    requires: { scopes: ["read", "write"] }, acts: [{ act: "set_policy", resource: "knowledge.ontology" }, { act: "read", resource: "knowledge.entity" }],
    description: "As the organization administrator, prepare a draft type for a currently supported recurring topic. Rechecks readable evidence and the revision. Publication requires the ordinary separate decision.",
    input: object({ label: topicLabel, expectedWorkspace: nonempty, expectedRevision: offset }), output: mappingState },
  settings: { ...mappingAdmin, id: "knowledge.ontology.settings", openWorld: false, acts: [...readOntology],
    description: "Reads the organization's mapping draft, revision, active version and published version history for an authorized editor.",
    input: object({}), output: mappingState },
  change: { ...mappingAdmin, id: "knowledge.ontology.change", kind: "command", effect: "write", openWorld: false, idempotent: false,
    requires: { scopes: ["write"] }, acts: [{ act: "set_policy", resource: "knowledge.ontology" }],
    description: "Saves a draft, publishes the reviewed draft, or restores a previously published mapping version in this organization. Requires its rule administrator and the last observed revision.",
    input: object({ expectedWorkspace: nonempty, expectedRevision: offset, action: { enum: ["draft", "publish", "restore"] }, mappings, version: publishedVersion }, ["expectedWorkspace", "expectedRevision", "action"]),
    output: mappingState },
  preview: { ...mappingAdmin, id: "knowledge.ontology.preview", openWorld: false, acts: [...readOntology, { act: "read", resource: "knowledge.entity" }],
    description: "Compares a proposed mapping with the active version, optionally applying one term to an example visible to the editor. Changes no data.",
    input: object({ mappings, version: publishedVersion, term: nonempty, example: object(entityReference, []) }, []),
    output: object({ added: words, changed: words, removed: words, sample: mappedSample, flows: { type: "array", items: object({ id: nonempty, name: nonempty }) } }, ["added", "changed", "removed"]) },
  apply: { ...query, id: "knowledge.ontology.apply", openWorld: false, acts: [...readOntology, { act: "read", resource: "knowledge.entity" }],
    description: "Applies one organization term at a specific published version to an accessible graph entity. Flow steps keep this version on later runs.",
    input: object({ version: publishedVersion, term: nonempty, example: object(entityReference, []) }),
    output: mappedSample },
  graph: {
    ...query, id: "knowledge.ontology.graph", administrative: true, openWorld: false,
    channels: ["http", "cli", "automation"], leftOut: { mcp: administrationLeftOut.mcp },
    acts: [...readOntology],
    description: "Returns the organization's ontology as a grouped graph of entity type nodes and relation edges across core, installed modules, organization mappings, unpublished drafts and suggested recurring topic drafts, filterable by source and published version.",
    input: object({
      version: { ...publishedVersion, description: "Optional published ontology version to inspect; omit to inspect active terms with current drafts." },
      source: { ...nonempty, maxLength: 80, description: "Optional source group filter such as core, a module id, or organization." },
      includeDrafts: { type: "boolean", description: "Include unpublished org.* mapping drafts (default true when viewing current state)." },
      includeSuggestions: { type: "boolean", description: "Include recurring topic suggestions as draft nodes when suggestions are enabled (default true)." },
    }, []),
    output: object({
      version: offset, publishedVersion: offset, draftRevision: offset,
      availableVersions: { type: "array", items: publishedVersion },
      sources: { type: "array", items: object({ id: nonempty, label: nonempty, display: displaySchema, kind: { enum: ["core", "module", "organization"] } }, ["id", "label", "kind"]) },
      nodes: { type: "array", items: object({
        id: nonempty, label: nonempty, sourceGroup: nonempty, sourceKind: { enum: ["core", "module", "organization"] }, sourceDisplay: displaySchema,
        description: { type: "string" }, sameAs: nonempty, kindOf: nonempty, resources: words,
        properties: { type: "array", items: object({ id: nonempty, description: { type: "string" }, sameAs: nonempty }, ["id", "description"]) },
        status: { enum: ["published", "draft", "suggested"] }, topic: nonempty, suggestionCount: offset, editable: { type: "boolean" }, mapping: mappingSchema,
      }, ["id", "label", "sourceGroup", "sourceKind", "description", "resources", "properties", "status", "editable"]) },
      edges: { type: "array", items: object({
        id: nonempty, edgeKey: nonempty, label: nonempty, from: nonempty, to: nonempty, sourceGroup: nonempty,
        sourceKind: { enum: ["core", "module", "organization"] }, sourceDisplay: displaySchema,
        description: { type: "string" }, sameAs: nonempty, inverseOf: nonempty, events: words,
        status: { enum: ["published", "draft"] }, editable: { type: "boolean" }, mapping: mappingSchema,
      }, ["id", "edgeKey", "label", "from", "to", "sourceGroup", "sourceKind", "description", "events", "status", "editable"]) },
    }, ["version", "publishedVersion", "draftRevision", "availableVersions", "sources", "nodes", "edges"]),
  },
} satisfies Record<string, CapabilityDefinition>;

export const knowledgeAnswerUse = "knowledge.answer";
export const knowledgeExtractionUse = "knowledge.extract";

export const knowledgeGraphCapabilities = {
  describe: {
    ...query, id: "knowledge.ontology.describe", openWorld: false,
    acts: [{ act: "read", resource: "knowledge.ontology" }],
    description: "Lists what the organization's knowledge graph may hold: the types of entity and of relation, what each means, the schema.org term it corresponds to, which resources are entities of a type and which events state a relation. The core's and those of the modules turned on for the caller's organization. Start here, then search and follow relations.",
    input: object({}),
    output: object({ types: { type: "array", items: typeSchema }, relations: { type: "array", items: relationTypeSchema } }),
  },
  entity: {
    ...query, id: "knowledge.entity.get", openWorld: false,
    acts: [{ act: "read", resource: "knowledge.entity" }],
    description: "Reads one entity of the knowledge graph, by its id or by its type with the resource or the principal it is: its type, its name where the caller may read it, and sources the caller may read that state something about it. An entity nothing the caller may read speaks of answers not_found.",
    input: object(entityReference, []), output: knowledgeEntitySchema,
  },
  search: {
    ...query, id: "knowledge.entity.search", openWorld: false, audited: true,
    acts: [{ act: "search", resource: "knowledge.entity" }],
    description: "Finds entities of the knowledge graph by the words of the resources they are, such as a file's name or a message's text, among what the caller may currently read, best match first, optionally of one type. People are found with the organization's directory and read here by knowledge.entity.get with type Person and their id.",
    input: object({ query: { ...nonempty, maxLength: 2000 }, type: nonempty, limit: { type: "integer", minimum: 1, maximum: 50 } }, ["query"]),
    output: object({ entities: { type: "array", items: knowledgeEntitySchema } }),
  },
  related: {
    ...query, id: "knowledge.entity.related", openWorld: false,
    acts: [{ act: "read", resource: "knowledge.entity" }],
    description: "Follows the relations of an entity, optionally only of some types, to a depth of one to three: the relations with the sources each was taken from, and the entities at their other ends. Only relations with a source the caller may read and two ends the caller may see are followed and returned; nothing is reached through one that is not.",
    input: object({ ...entityReference, relations: { ...words, maxItems: 20, description: "Only relations of these types, as knowledge.ontology.describe lists them." },
      depth: { type: "integer", minimum: 1, maximum: 3 }, limit: { type: "integer", minimum: 1, maximum: 200 }, cursor: nonempty }, []),
    output: object({ entity: knowledgeEntitySchema, relations: { type: "array", items: knowledgeRelationSchema },
      entities: { type: "array", items: knowledgeEntitySchema }, nextCursor: nonempty }, ["entity", "relations", "entities"]),
  },
  answer: {
    ...query, id: "knowledge.answer", openWorld: true, audited: true,
    acts: [
      { act: "read", resource: "knowledge.summary", reaches: ["outside"] },
      { act: "spend", resource: "models.use" },
    ],
    description: "Answers a question from the passages the caller may currently read, with the model the organization chose for knowledge answers, and returns the answer with the passages it was built from, each at its source. It says found false, with no answer, when nothing the caller may read answers the question.",
    input: object({ question: { ...nonempty, maxLength: 2000 }, ...filters, evidence: answerEvidence,
      limit: { type: "integer", minimum: 1, maximum: 20, description: "The most passages handed to the model. Default 8." } }, ["question"]),
    output: object({ found: { type: "boolean" }, answer: { type: "string" }, sources: { type: "array", items: knowledgePassageSchema } }, ["found", "sources"]),
  },
} satisfies Record<string, CapabilityDefinition>;

export const expertiseSetting = "knowledge.expertise";
export const confirmedSpeechType = "minutes.SpokenPassage";
export const speakerRelation = "minutes.speakerOf";
export interface KnowledgeContribution {
  relation: string; role: "authorOf" | "owns" | "assignedTo" | "memberOf" | typeof speakerRelation; person: { id: string; name: string }; subject: string; source: KnowledgeSource; hidden?: boolean;
}
export interface KnowledgeContributions { enabled: boolean; entries: KnowledgeContribution[]; nextCursor?: string }
const contribution = object({
  relation: nonempty, role: { enum: ["authorOf", "owns", "assignedTo", "memberOf", speakerRelation] }, person: object({ id: nonempty, name: nonempty }), subject: nonempty,
  source: sourceSchema, hidden: { type: "boolean" },
}, ["relation", "role", "person", "subject", "source"]);
const contributions = object({ enabled: { type: "boolean" }, entries: { type: "array", items: contribution }, nextCursor: nonempty }, ["enabled", "entries"]);
export const knowledgeExpertiseCapabilities = {
  search: { ...query, id: "knowledge.expertise.search", openWorld: true, audited: true, acts: [{ act: "search", resource: "knowledge.source", reaches: ["outside"] }, { act: "spend", resource: "models.use" }],
    description: "Find colleagues through currently readable evidence of what they wrote, owned, worked on, were assigned or were confirmed saying in a cited meeting passage. Returns the original source and excludes contributions withdrawn by their owner.",
    input: object({ query: { ...nonempty, maxLength: 2000 } }), output: contributions },
  mine: { ...query, id: "knowledge.expertise.mine", openWorld: false, acts: [{ act: "read", resource: "knowledge.profile" }],
    description: "Review your own currently readable evidence for knowledge expertise suggestions, including entries you have hidden.",
    input: object({ cursor: nonempty }, []), output: contributions },
  correct: { ...query, id: "knowledge.expertise.correct", kind: "command", effect: "write", openWorld: false, requires: { scopes: ["write"] },
    channels: ["http", "mcp", "cli"], leftOut: { automation: "Each employee controls the evidence used to suggest their expertise." },
    acts: [{ act: "edit", resource: "knowledge.profile" }], description: "Hide or restore one of your own contributions in expertise suggestions. Authorship and access to the original source stay with the owning product.",
    input: object({ relation: nonempty, hidden: { type: "boolean" } }), output: object({ hidden: { type: "boolean" } }) },
} satisfies Record<string, CapabilityDefinition>;

export const knowledgeOcrSettings = { enabled: "knowledge.ocrEnabled", address: "knowledge.ocrUrl", region: "knowledge.ocrRegion",
  credential: "knowledge.ocrCredential", maxMiB: "knowledge.uploadTextMaxMiB" };
export const knowledgeOcrTest = { ...query, id: "knowledge.ocr.test", kind: "query", openWorld: true, administrative: true,
  channels: ["http", "cli"], leftOut: administrationLeftOut, acts: [{ act: "read", resource: "knowledge.source", reaches: ["outside"] }],
  description: "Test the deployment-configured Document Intelligence Read model for this organization without sending a workspace file.",
  input: object({}), output: object({ state: { enum: ["ready", "not_configured", "unavailable"] } }),
} satisfies CapabilityDefinition;
export const searchBackendSettings = { enabled: "knowledge.openSearchEnabled", address: "knowledge.openSearchUrl", region: "knowledge.openSearchRegion",
  user: "knowledge.openSearchUser", password: "knowledge.openSearchCredential" };
export interface KnowledgeSearchBackend { enabled: boolean; configured: boolean; current: boolean }
export const knowledgeBackendCapabilities = {
  status: { ...query, id: "knowledge.searchbackend.status", openWorld: false, acts: [{ act: "read", resource: "knowledge.source" }],
    description: "Show an organization administrator whether the approved optional OpenSearch ranking service is configured and synchronized. Returns no endpoint or credential.",
    input: object({}), output: object({ enabled: { type: "boolean" }, configured: { type: "boolean" }, current: { type: "boolean" } }) },
  test: { ...query, id: "knowledge.searchbackend.test", kind: "command", effect: "external", openWorld: true, requires: { scopes: ["write"] },
    channels: ["http", "mcp", "cli"], leftOut: { automation: "A deployment administrator explicitly tests the configured service." },
    acts: [{ act: "test_connection", resource: "knowledge.source", reaches: ["outside"] }],
    description: "Test the deployment-approved OpenSearch connection with a temporary synthetic record. Confirms index, search and cleanup permissions before synchronizing.",
    input: object({}), output: object({ ok: { type: "boolean" }, state: { enum: ["not_configured", "incompatible", "unavailable", "ready"] } }) },
} satisfies Record<string, CapabilityDefinition>;

export const knowledgeEmbeddingUse = "knowledge.embedding";

/** An administration target always uses the authenticated organization. */
export interface IndexingTarget { module: string; place?: ResourceRef }
export interface IndexingState { enabled: boolean; effective: boolean; version: number }
export interface IndexingModule { module: string; display?: ServiceDisplay; placeTypes: string[] }

export const indexingTargetProperties = { module: nonempty, place: resource };
export const indexingStateSchema = object({ enabled: { type: "boolean" }, effective: { type: "boolean" }, version: offset });

/*
 * Research notebooks (BP35; KNO-BP-002 to KNO-BP-004): a person collects workspace sources and pasted notes into a
 * notebook, asks grounded questions strictly over the selected sources with inline numbered citations, and generates
 * briefing notes. Every workspace resource is verified for live read access both when added and again on every query.
 */
export const notebookSourceKinds = ["resource", "note"] as const;
export type NotebookSourceKind = typeof notebookSourceKinds[number];
export const notebookBriefKinds = ["study_guide", "briefing", "faq", "timeline"] as const;
export type NotebookBriefKind = typeof notebookBriefKinds[number];
export const notebookNoteKinds = [...notebookBriefKinds, "answer", "note"] as const;
export type NotebookNoteKind = typeof notebookNoteKinds[number];

export interface NotebookSource {
  id: string;
  notebookId: string;
  kind: NotebookSourceKind;
  title: string;
  resource?: ResourceRef;
  passageId?: string;
  content?: string;
  readable?: boolean;
  addedBy: string;
  addedAt: number;
}

export interface NotebookCitation {
  number: number;
  sourceId: string;
  sourceTitle: string;
  passageId?: string;
  resource?: ResourceRef;
  anchor?: PassageAnchor;
  href?: string;
  excerpt: string;
}

export interface NotebookNote {
  id: string;
  notebookId: string;
  kind: NotebookNoteKind;
  title: string;
  content: string;
  citations: NotebookCitation[];
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface NotebookSummary {
  id: string;
  workspace: string;
  owner: string;
  title: string;
  description: string;
  sourceCount: number;
  noteCount: number;
  version: number;
  createdAt: number;
  updatedAt: number;
}

export interface NotebookDetail extends NotebookSummary {
  sources: NotebookSource[];
  notes: NotebookNote[];
}

export interface NotebookCreateInput { title: string; description?: string }
export interface NotebookUpdateInput { id: string; title?: string; description?: string; expectedVersion?: number }
export interface NotebookDeleteInput { id: string }
export interface NotebookGetInput { id: string }
export interface NotebookSourceAddInput {
  notebookId: string;
  kind: NotebookSourceKind;
  title?: string;
  resource?: ResourceRef;
  passageId?: string;
  content?: string;
}
export interface NotebookSourceRemoveInput { notebookId: string; sourceId: string }
export interface NotebookAskInput { notebookId: string; question: string; sourceIds?: string[] }
export interface NotebookAskResult {
  notebookId: string;
  found: boolean;
  answer?: string;
  citations: NotebookCitation[];
  excludedSources: number;
}
export interface NotebookBriefInput {
  notebookId: string;
  kind: NotebookBriefKind;
  title?: string;
  instructions?: string;
  sourceIds?: string[];
}
export interface NotebookBriefResult {
  note: NotebookNote;
  excludedSources: number;
}

const notebookTitle = { type: "string" as const, minLength: 1, maxLength: 200 };
const notebookDescription = { type: "string" as const, maxLength: 2000 };
const notebookSourceSchema = object({
  id: nonempty, notebookId: nonempty, kind: { enum: notebookSourceKinds }, title: notebookTitle,
  resource, passageId: nonempty, content: { type: "string", maxLength: 100_000 }, readable: { type: "boolean" },
  addedBy: nonempty, addedAt: offset,
}, ["id", "notebookId", "kind", "title", "addedBy", "addedAt"]);
const notebookCitationSchema = object({
  number: { type: "integer", minimum: 1 }, sourceId: nonempty, sourceTitle: notebookTitle,
  passageId: nonempty, resource, anchor: passageAnchorSchema, href: { type: "string", pattern: "^#/[a-zA-Z0-9]" },
  excerpt: { type: "string" },
}, ["number", "sourceId", "sourceTitle", "excerpt"]);
const notebookNoteSchema = object({
  id: nonempty, notebookId: nonempty, kind: { enum: notebookNoteKinds }, title: notebookTitle,
  content: { type: "string" }, citations: { type: "array", items: notebookCitationSchema },
  createdBy: nonempty, createdAt: offset, updatedAt: offset,
}, ["id", "notebookId", "kind", "title", "content", "citations", "createdBy", "createdAt", "updatedAt"]);
const notebookSummarySchema = object({
  id: nonempty, workspace: nonempty, owner: nonempty, title: notebookTitle, description: notebookDescription,
  sourceCount: offset, noteCount: offset, version: { type: "integer", minimum: 1 }, createdAt: offset, updatedAt: offset,
}, ["id", "workspace", "owner", "title", "description", "sourceCount", "noteCount", "version", "createdAt", "updatedAt"]);
const notebookDetailSchema = object({
  id: nonempty, workspace: nonempty, owner: nonempty, title: notebookTitle, description: notebookDescription,
  sourceCount: offset, noteCount: offset, version: { type: "integer", minimum: 1 }, createdAt: offset, updatedAt: offset,
  sources: { type: "array", items: notebookSourceSchema }, notes: { type: "array", items: notebookNoteSchema },
}, ["id", "workspace", "owner", "title", "description", "sourceCount", "noteCount", "version", "createdAt", "updatedAt", "sources", "notes"]);
const sourceIdList = { type: "array" as const, items: nonempty, maxItems: 100 };

const notebookCommand = {
  version: 1, module: "knowledge", kind: "command", execution: "inline",
  requires: { scopes: ["write"] }, channels: ["http", "mcp", "cli", "automation"],
} as const;

export const knowledgeNotebookCapabilities = {
  list: {
    ...query, id: "knowledge.notebook.list", openWorld: false,
    acts: [{ act: "read", resource: "knowledge.notebook" }],
    description: "Lists the caller's research notebooks in the current organization with source and note counts, newest updated first.",
    input: object({}),
    output: object({ notebooks: { type: "array", items: notebookSummarySchema } }),
  },
  get: {
    ...query, id: "knowledge.notebook.get", openWorld: false,
    acts: [{ act: "read", resource: "knowledge.notebook" }],
    description: "Reads one research notebook with its selected sources, live source readability flags, and saved briefing notes.",
    input: object({ id: nonempty }),
    output: notebookDetailSchema,
  },
  create: {
    ...notebookCommand, id: "knowledge.notebook.create", effect: "write", idempotent: false, openWorld: false,
    acts: [{ act: "create", resource: "knowledge.notebook" }],
    description: "Creates a new personal research notebook in the caller's organization with a title and optional description.",
    input: object({ title: notebookTitle, description: notebookDescription }, ["title"]),
    output: notebookDetailSchema,
  },
  update: {
    ...notebookCommand, id: "knowledge.notebook.update", effect: "write", idempotent: true, openWorld: false,
    acts: [{ act: "edit", resource: "knowledge.notebook" }],
    description: "Updates the title or description of one of the caller's research notebooks, optionally checking its expected version.",
    input: object({ id: nonempty, title: notebookTitle, description: notebookDescription, expectedVersion: { type: "integer", minimum: 1 } }, ["id"]),
    output: notebookDetailSchema,
  },
  delete: {
    ...notebookCommand, id: "knowledge.notebook.delete", effect: "destructive", idempotent: true, openWorld: false,
    acts: [{ act: "delete", resource: "knowledge.notebook" }],
    description: "Permanently deletes one of the caller's research notebooks along with its selected source references and saved notes.",
    input: object({ id: nonempty }),
    output: object({ deleted: { type: "boolean" }, id: nonempty }),
  },
  addSource: {
    ...notebookCommand, id: "knowledge.notebook.source.add", effect: "write", idempotent: false, openWorld: false,
    requires: { scopes: ["read", "write"] },
    acts: [{ act: "edit", resource: "knowledge.notebook" }],
    description: "Adds a readable workspace resource (Drive file, Chat space, transcript, mail, site) or a pasted text note to a research notebook after checking caller access.",
    input: object({
      notebookId: nonempty, kind: { enum: notebookSourceKinds }, title: notebookTitle,
      resource, passageId: nonempty, content: { type: "string", minLength: 1, maxLength: 100_000 },
    }, ["notebookId", "kind"]),
    output: notebookSourceSchema,
  },
  removeSource: {
    ...notebookCommand, id: "knowledge.notebook.source.remove", effect: "write", idempotent: true, openWorld: false,
    acts: [{ act: "edit", resource: "knowledge.notebook" }],
    description: "Removes a previously added source reference or pasted note from one of the caller's research notebooks.",
    input: object({ notebookId: nonempty, sourceId: nonempty }),
    output: object({ removed: { type: "boolean" }, notebookId: nonempty, sourceId: nonempty }),
  },
  ask: {
    ...query, id: "knowledge.notebook.ask", openWorld: true, audited: true,
    acts: [
      { act: "read", resource: "knowledge.notebook" },
      { act: "read", resource: "knowledge.summary", reaches: ["outside"] },
      { act: "spend", resource: "models.use" },
    ],
    description: "Answers a question grounded strictly in the notebook's selected sources with inline numbered citations after re-checking live read permissions.",
    input: object({ notebookId: nonempty, question: { ...nonempty, maxLength: 2000 }, sourceIds: sourceIdList }, ["notebookId", "question"]),
    output: object({
      notebookId: nonempty, found: { type: "boolean" }, answer: { type: "string" },
      citations: { type: "array", items: notebookCitationSchema }, excludedSources: offset,
    }, ["notebookId", "found", "citations", "excludedSources"]),
  },
  brief: {
    ...notebookCommand, id: "knowledge.notebook.brief", effect: "write", idempotent: false, openWorld: true,
    requires: { scopes: ["read", "write"] },
    acts: [
      { act: "edit", resource: "knowledge.notebook" },
      { act: "read", resource: "knowledge.summary", reaches: ["outside"] },
      { act: "spend", resource: "models.use" },
    ],
    description: "Generates a cited study guide, briefing, FAQ or timeline from the notebook's currently readable selected sources and saves it as a notebook note.",
    input: object({
      notebookId: nonempty, kind: { enum: notebookBriefKinds }, title: notebookTitle,
      instructions: { type: "string", maxLength: 2000 }, sourceIds: sourceIdList,
    }, ["notebookId", "kind"]),
    output: object({ note: notebookNoteSchema, excludedSources: offset }),
  },
} satisfies Record<string, CapabilityDefinition>;
