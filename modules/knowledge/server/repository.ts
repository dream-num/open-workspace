import type { KnowledgeFilters, KnowledgePassage, NotebookCitation, NotebookNoteKind, NotebookSourceKind, OntologyMapping, OntologyMappingState } from "@open-workspace/core/knowledge";
import type { ResourceRef } from "@open-workspace/core/resource";
import { token } from "@open-workspace/server-core/module";

/** Only vectors produced by the same connection, model and dimension may be compared. */
export interface PassageVector { connection: string; model: string; values: number[] }
export interface IndexedPassage { passage: KnowledgePassage; words: string[]; vector?: PassageVector }
/** An entity of the graph: a resource or a principal, with the ontology type it was stated as. */
export interface GraphEntity { id: string; type: string; resource?: ResourceRef; principal?: string; passage?: string; quote?: string }
export interface ObservationEvidence {
  passage: Pick<KnowledgePassage, "id" | "anchor" | "revision">;
  confidence: number;
}
type Provenance = { origin: "module"; evidence?: Pick<ObservationEvidence, "passage"> } | { origin: "model"; evidence: ObservationEvidence };
export interface FactTemporalMeta {
  factKey?: string;
  validFrom?: number;
  validTo?: number | null;
  recordedAt?: number;
  supersededAt?: number | null;
  sourceTime?: number;
  extracted?: boolean;
  confidence?: number;
  conflictGroupId?: string;
  inConflict?: boolean;
}
export type GraphFact = { id: string; type: string; from: GraphEntity; to: GraphEntity; module: string } & Provenance & FactTemporalMeta;
export type GraphSource = { resource: ResourceRef; module: string } & Provenance & FactTemporalMeta;
export interface GraphRelation { id: string; type: string; from: string; to: string; sources: GraphSource[] }

export interface StoredBitemporalFact {
  id: string;
  workspace: string;
  factKey: string;
  subjectId: string;
  subjectType: string;
  predicate: string;
  objectId?: string;
  objectType?: string;
  valueText?: string;
  valueJson?: unknown;
  relationId?: string;
  sourceResource: ResourceRef;
  sourceModule: string;
  origin: "module" | "model";
  evidence?: { passage?: Pick<KnowledgePassage, "id" | "anchor" | "revision">; quote?: string; confidence?: number; subjectName?: string };
  sourceTime?: number;
  validFrom: number;
  validTo: number | null;
  recordedAt: number;
  supersededAt: number | null;
  extracted: boolean;
  confidence?: number;
  conflictGroupId?: string;
  inConflict: boolean;
  principalId?: string;
  createdBy?: string;
}

export interface StoredKnowledgeConflict {
  id: string;
  workspace: string;
  factKey: string;
  entityId: string;
  entityType: string;
  predicate: string;
  status: "open" | "resolved";
  factIds: string[];
  overlapStart: number;
  overlapEnd: number | null;
  assignedToOwnerId?: string;
  resolvedWinningFactId?: string;
  resolvedBy?: string;
  resolvedAt?: number;
  resolutionNote?: string;
  createdAt: number;
  updatedAt: number;
}

export interface StoredPassageVersion {
  id: string;
  passageId: string;
  workspace: string;
  resource: ResourceRef;
  module: string;
  resourceType: string;
  documentVersion: string;
  versionValidFrom: number;
  versionValidTo: number | null;
  recordedAt: number;
  retained: boolean;
  purgedAt?: number;
  passage: KnowledgePassage;
  words: string;
  field: string;
}

export interface StoredFactQuery {
  factKey?: string;
  subjectId?: string;
  subjectType?: string;
  predicate?: string;
  sourceResource?: ResourceRef;
  query?: string;
  validAt?: number;
  knownAt?: number;
  activeOnly?: boolean;
  inConflictOnly?: boolean;
  includeHistory?: boolean;
  limit?: number;
}

export interface ResourceIndex {
  module: string;
  resource: ResourceRef;
  places: ResourceRef[];
  passages: IndexedPassage[];
  revision?: string;
  documentVersion?: string;
  updatedAt?: number;
  recordedAt?: number;
  checkpoint?: string;
  /** Replace these exact passage IDs under the previous source checkpoint. Everything else carries forward. */
  delta?: { previous: string; ids: string[] };
  /** Only sources that support model observations reserve a revision for extraction. */
  extractionRevision?: string;
  /** Facts taken from this resource, added to the ones kept: a fact stays until its source leaves the index. */
  facts?: GraphFact[];
  /** Replace cited source facts whenever their current snapshot is published. */
  citedFacts?: GraphFact[];
}

export interface CandidateCursor { score: number; id: string }
export interface IndexCandidate { passage: KnowledgePassage; cursor: CandidateCursor }
export interface IndexQuery extends Pick<KnowledgeFilters, "field" | "person" | "from" | "to"> {
  workspace: string;
  words: string[];
  vector?: PassageVector;
  module?: string;
  type?: string;
  place?: ResourceRef;
  /** Limit candidates to sources that another module explicitly shared. */
  resources?: readonly ResourceRef[];
  /** Include this type of source inside an authorized place alongside the explicitly shared resources. */
  includePlace?: { type: string; place: ResourceRef };
  /** Only passages of resources that are entities of the graph, of this type when one is named. */
  entities?: { type?: string };
  /** Only passages of this entity: of the resource it is, and of the sources of its relations. */
  about?: string;
  /** The resource itself or an endpoint of a relation it states has this type. */
  entityType?: string;
  after?: CandidateCursor;
  limit: number;
}

/** Administration may disable a whole source module or a place within that module in one organization. */
export interface IndexScope { workspace: string; module: string; place?: ResourceRef }

export interface SearchCheckpoint { version: number; key: string }
/** A local replica must physically purge old postings before acknowledging a marked publication. */
export type SearchChange = SearchCheckpoint & ({ aclOnly: true; resource: ResourceRef; purge?: never } | { aclOnly?: false; purge?: true });
export interface SearchEntities { resource: ResourceRef; entityIds: string[]; entityTypes: string[] }
export interface SearchExport extends SearchEntities {
  id: string; revision: string; words: string; module: string; type: string;
  places: ResourceRef[]; field: string; persons: string[]; updatedAt: number;
}

export interface StoredNotebook {
  id: string;
  workspace: string;
  owner: string;
  title: string;
  description: string;
  version: number;
  createdAt: number;
  updatedAt: number;
}

export interface StoredNotebookSource {
  id: string;
  notebookId: string;
  workspace: string;
  kind: NotebookSourceKind;
  title: string;
  resource?: ResourceRef;
  passageId?: string;
  content?: string;
  addedBy: string;
  addedAt: number;
}

export interface StoredNotebookNote {
  id: string;
  notebookId: string;
  workspace: string;
  kind: NotebookNoteKind;
  title: string;
  content: string;
  citations: NotebookCitation[];
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface KnowledgeRepository {
  /** Durable OCR polling receipt. Neither uploaded bytes nor extracted text is stored in it. */
  claimOcr(workspace: string, id: string, version: string, owner: string, now: number): Promise<{ claimed: boolean; operation?: string }>;
  recordOcr(workspace: string, id: string, version: string, owner: string, operation: string): Promise<boolean>;
  forgetOcr(workspace: string, id: string, version: string, operation: string): Promise<void>;
  searchCheckpoint(workspace: string, target: string): Promise<SearchCheckpoint>;
  resetSearchCheckpoint(workspace: string, target: string): Promise<void>;
  searchChanges(workspace: string, after: SearchCheckpoint, limit: number): Promise<SearchChange[]>;
  searchLag(workspace: string, after: SearchCheckpoint): Promise<number>;
  refreshSearchAcl(resource: ResourceRef): Promise<void>;
  resourcesInPlace(workspace: string, place: ResourceRef): Promise<ResourceRef[]>;
  searchEntities(workspace: string, resources: readonly ResourceRef[]): Promise<SearchEntities[]>;
  searchExport(workspace: string, key: string, after: string, limit: number): Promise<SearchExport[]>;
  /** Complete small originals together. An oversized page falls back to per-original cursors. */
  searchExportPage?(workspace: string, keys: readonly string[]): Promise<Map<string, SearchExport[]> | undefined>;
  saveSearchCheckpoint(workspace: string, target: string, previous: SearchCheckpoint, next: SearchCheckpoint): Promise<void>;
  searchPassages(workspace: string, ids: string[], scope?: Pick<IndexQuery, "module" | "type" | "place" | "about" | "entityType" | "field" | "person" | "from" | "to" | "resources" | "includePlace" | "entities">): Promise<{ passage: KnowledgePassage; words: string; module: string }[]>;
  hiddenContributions(workspace: string, relations: string[]): Promise<string[]>;
  setContribution(workspace: string, person: string, personEntity: string, relation: string, hidden: boolean, onChange: () => Promise<void>): Promise<void>;
  mappingState(workspace: string): Promise<OntologyMappingState>;
  publishedMappings(workspace: string, version?: number): Promise<{ version: number; mappings: OntologyMapping[] } | undefined>;
  writeMappings(workspace: string, expectedRevision: number, mappings: OntologyMapping[], publish: boolean,
    onWrite: (revision: number, topics: Pick<KnowledgeRepository, "entities" | "topicObservations">) => Promise<void>): Promise<number>;
  /** Existing organizations, for initial indexing after installing the module over an older database. */
  workspaceIds(): Promise<string[]>;
  /** Reserve before reading the source. A slow, older read cannot replace data published by a later one. */
  begin(resource: ResourceRef): Promise<number>;
  /** Return the checkpoint from the row reserved by the same write, when supported. */
  reserve?(resource: ResourceRef): Promise<{ generation: number; checkpoint?: string }>;
  checkpoint(resource: ResourceRef): Promise<string | undefined>;
  /** Atomically replace text, index tokens and vectors when the reservation still owns the resource, and add the
   * facts the index brings to the ones this resource is already the source of.
   * Omitting the index removes all its content, and every fact it is the source of with the relations and entities
   * nothing else states. A disabled scope must reject repopulation.
   */
  /** A worker may publish fresh sources in pages, preserving the generation fence. */
  publish?(resource: ResourceRef, generation: number, index: ResourceIndex): Promise<boolean>;
  replace(resource: ResourceRef, generation: number, index?: ResourceIndex): Promise<boolean>;
  /** A pending revision keeps its reservation while its text or embeddings are reindexed. */
  extractionGeneration(resource: ResourceRef, revision: string): Promise<number | undefined>;
  replaceExtraction(resource: ResourceRef, generation: number, revision: string, facts: GraphFact[]): Promise<void>;
  forgetExtractions(workspace: string, module: string): Promise<void>;
  /** Every read is workspace-scoped. The caller checks the returned revisions and permissions before disclosure. */
  passage(workspace: string, id: string): Promise<KnowledgePassage | undefined>;
  /** Candidate scores descend, with passage ID ascending as a stable tie-break. No unfiltered count is returned. */
  search(query: IndexQuery): Promise<IndexCandidate[]>;
  /** Return only source identities for a permission prefilter after a fully denied lexical page. */
  lexicalResources?(query: IndexQuery): Promise<{ resource: ResourceRef; revision?: string }[]>;
  /** Disabling a scope removes its indexed passages atomically, including their vectors, and the facts taken from its resources. */
  scopeState(scope: IndexScope): Promise<{ enabled: boolean; version: number }>;
  setEnabled(scope: IndexScope, enabled: boolean, options?: {
    expectedVersion: number;
    /** Publish the change or schedule recovery in the same transaction as discarding indexed content. */
    onChanged(version: number): Promise<void>;
  }): Promise<void>;
  /** Whether the module and all the places containing this resource allow indexing. */
  enabled(workspace: string, module: string, places: readonly ResourceRef[]): Promise<boolean>;
  /*
   * The graph. Like the passages, every read is workspace-scoped and decides nothing: the caller checks each
   * relation's sources and ends against the reader's access before anything is disclosed.
   */
  /** These entities, in no particular order; an id nothing states is left out. */
  entities(workspace: string, ids: readonly string[]): Promise<GraphEntity[]>;
  /** Unfiltered model topic links. A consumer must check the source revision and caller before counting or showing any row. */
  topicObservations(workspace: string, label: string | undefined, after: { label: string; id: string }, limit: number): Promise<{ label: string; relation: GraphRelation }[]>;
  /** The entities these resources are. */
  entitiesOf(workspace: string, resources: readonly ResourceRef[]): Promise<GraphEntity[]>;
  /**
   * The relations any of these entities is an end of, by id ascending, each with all its sources. `types` keeps only
   * relations of those types. Optional `validAt`/`knownAt` filter provenance intervals bitemporally. No count is returned.
   */
  relationsOf(workspace: string, entities: readonly string[], options: { types?: readonly string[]; after?: string; limit: number; validAt?: number; knownAt?: number }): Promise<GraphRelation[]>;
  /** Bitemporal facts, historical passage versions, conflict queue, and physical person erasure (BP68 U.1–U.7). */
  insertFact?(fact: StoredBitemporalFact): Promise<void>;
  getFact?(workspace: string, id: string): Promise<StoredBitemporalFact | undefined>;
  listFacts?(workspace: string, filter?: StoredFactQuery): Promise<StoredBitemporalFact[]>;
  /** Same ordering and limit as one listFacts query per distinct source, in input order. */
  factsBySources?(workspace: string, sources: readonly ResourceRef[], validAt: number, knownAt: number, perSource: number): Promise<StoredBitemporalFact[]>;
  supersedeFacts?(workspace: string, ids: readonly string[], supersededAt: number): Promise<void>;
  updateFactConflict?(workspace: string, ids: readonly string[], conflictGroupId: string | null, inConflict: boolean): Promise<void>;
  getConflict?(workspace: string, id: string): Promise<StoredKnowledgeConflict | undefined>;
  findOpenConflict?(workspace: string, factKey: string): Promise<StoredKnowledgeConflict | undefined>;
  saveConflict?(conflict: StoredKnowledgeConflict): Promise<void>;
  listConflicts?(workspace: string, filter?: { status?: "open" | "resolved" | "all"; entityType?: string; assignedToOwnerId?: string; factKey?: string; limit?: number }): Promise<StoredKnowledgeConflict[]>;
  searchPassageVersions?(query: IndexQuery & { validAt: number; knownAt: number }): Promise<{ passages: KnowledgePassage[]; purgedResources: ResourceRef[] }>;
  purgePassageVersion?(workspace: string, resource: ResourceRef, documentVersion: string, purgedAt: number): Promise<number>;
  listPassageVersions?(workspace: string, resource: ResourceRef): Promise<StoredPassageVersion[]>;
  erasePersonFacts?(workspace: string, userId: string, personEntityId: string, extraPersonKeys?: readonly string[]): Promise<{
    /** Internal index invalidations. Never include them in the public response or audit. */
    erasedPassageIds: string[];
    factsDeleted: number;
    relationsDeleted: number;
    conflictsCleaned: number;
    exclusionsDeleted: number;
  }>;
  bitemporalAtomically?<T>(work: (tx: KnowledgeRepository) => Promise<T>): Promise<T>;
  /** The passages that are these resources as a whole: a file's name, a message's text. */
  titles(workspace: string, resources: readonly ResourceRef[]): Promise<KnowledgePassage[]>;
  /** Indexed passages located in a workspace place (e.g., a Chat space or Drive folder); caller must verify live access. */
  placePassages(workspace: string, place: ResourceRef, limit: number): Promise<KnowledgePassage[]>;
  /** Research notebooks (BP35): strictly scoped to workspace and owner. */
  listNotebooks(workspace: string, owner: string): Promise<(StoredNotebook & { sourceCount: number; noteCount: number })[]>;
  getNotebook(workspace: string, owner: string, id: string): Promise<{ notebook: StoredNotebook; sources: StoredNotebookSource[]; notes: StoredNotebookNote[] } | undefined>;
  createNotebook(notebook: StoredNotebook, onWrite?: () => Promise<void>): Promise<void>;
  updateNotebook(workspace: string, owner: string, id: string, patch: { title?: string; description?: string; updatedAt: number }, expectedVersion?: number, onWrite?: (notebook: StoredNotebook) => Promise<void>): Promise<StoredNotebook | undefined>;
  deleteNotebook(workspace: string, owner: string, id: string, onWrite?: () => Promise<void>): Promise<boolean>;
  addNotebookSource(source: StoredNotebookSource, owner: string, updatedAt: number, onWrite?: () => Promise<void>): Promise<boolean>;
  removeNotebookSource(workspace: string, owner: string, notebookId: string, sourceId: string, updatedAt: number, onWrite?: () => Promise<void>): Promise<boolean>;
  addNotebookNote(note: StoredNotebookNote, owner: string, updatedAt: number, onWrite?: () => Promise<void>): Promise<boolean>;
}

export const KNOWLEDGE_REPOSITORY = token<KnowledgeRepository>("knowledge.repository", "the workspace content index");
