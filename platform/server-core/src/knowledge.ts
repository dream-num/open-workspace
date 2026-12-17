import type { ExecutionContext } from "@open-workspace/core/context";
import type { AgentPersona } from "@open-workspace/core/agent-face";
import type { EventEnvelope } from "@open-workspace/core/event";
import type { BitemporalFact, FactRecordInput, FactRecordResult, IndexingModule, IndexingState, IndexingTarget, KnowledgeAnswer, KnowledgeAnswerInput, KnowledgeConflict, KnowledgeFollowThrough, KnowledgePassage, KnowledgeSearchInput, KnowledgeSearchPage, KnowledgeSource, PassageAnchor, PassageSnapshot, PassageSource, SourcePassage } from "@open-workspace/core/knowledge";
import type { ResourceRef } from "@open-workspace/core/resource";
import { token } from "./module.ts";

export interface ExtractionPoint { kind: "Decision" | "ActionItem" | "Topic"; assignee?: { id: string; anchor?: PassageAnchor } }
export type LinkedSourceAllowed = (module: string, place?: ResourceRef) => Promise<boolean>;

/** The module providing the content owns the snapshot and the reader's current access. */
export interface IndexedSource extends PassageSource {
  /** Personal products never contribute to an answer in a shared place. */
  private?: boolean;
  /** Reopen existing source links and handle any part of the product that stays federated. */
  original?: NativeKnowledgeSource;
  /** Changes when an installation must rebuild completed projections of pre-existing resources. */
  projectionVersion?: string;
  /** Check the indexing revision and location without reading or projecting file content again. */
  metadata?(resource: ResourceRef): Promise<Pick<PassageSnapshot, "revision" | "places"> | undefined>;
  /** A program may need an additional product grant to read a particular passage in a readable resource. */
  admitPassage?(context: ExecutionContext, passage: Pick<KnowledgePassage, "resource" | "anchor">, mode?: "candidate"): boolean | Promise<boolean>;
  /** Resolve accepted work for the visible citations of one resource. The map is keyed by passage ID. */
  followThrough?(context: ExecutionContext, resource: ResourceRef, citations: readonly NonNullable<KnowledgeSource["passage"]>[], allowed: LinkedSourceAllowed): Promise<ReadonlyMap<string, KnowledgeFollowThrough[]>>;
  /** Optional, source-verified context for deriving graph facts from these passages. Principals never come from a model. */
  read(resource: ResourceRef, previousCheckpoint?: string): Promise<(PassageSnapshot & {
    /** Optional version identifier of the document snapshot (BP68 U.1). */
    documentVersion?: string;
    /** An opaque source-owned checkpoint, including the protection and placement of the resource. */
    checkpoint?: string;
    /** When a checkpoint was supplied, only these source keys changed or disappeared. Absence means a full snapshot. */
    changedKeys?: readonly string[];
    /** Speech quoted by a passage and attributed by a person in the source transcript. */
    confirmedSpeech?: { passageKey: string; segmentId: string; speaker: string; text: string; anchor: PassageAnchor }[];
    extraction?: {
    subject: { type: string; resource: ResourceRef };
    points: ReadonlyMap<string, ExtractionPoint>;
  } }) | undefined>;
  /**
   * Optional Drive/document version retention probe for historical `asOf` passage queries (BP68 U.1/U.3).
   * Returns a map from resource key (`resource.id`) to either `"all"` or the set of currently retained version IDs.
   */
  retainedVersions?(context: ExecutionContext, resources: readonly ResourceRef[]): Promise<ReadonlyMap<string, ReadonlySet<string> | "all">>;
  /**
   * Optional current write/edit check for asserting or modifying facts backed by a resource (BP68 U.1/U.4).
   * Returns the set of resource IDs the caller currently holds edit permission on (excluding trashed or protected resources).
   */
  editableResources?(context: ExecutionContext, resources: readonly ResourceRef[]): Promise<ReadonlySet<string>>;
  events: readonly string[];
  /** Supported containers and their containing places. Checks only identifiers, never opening their content. */
  indexingPlace?: { type: string; ancestors(place: ResourceRef): Promise<ResourceRef[] | undefined> };
  /** Only when the event alone identifies one original to re-read. No lookups or side effects. */
  directOriginal?(event: EventEnvelope): ResourceRef | undefined;
  /** A container change can affect descendants, and a bulk deletion can affect several resources. */
  affected(event: EventEnvelope): Promise<ResourceRef[]>;
  /** A parent can disappear along with children whose IDs the product can no longer enumerate. */
  affectedPlaces?(event: EventEnvelope): ResourceRef[];
  /** Enumerates pre-existing resources when indexing starts or a place is enabled again. */
  existing(workspace: string, after: string | undefined, limit: number): Promise<{ resources: ResourceRef[]; nextCursor?: string }>;
}

/** Native search keeps the source's own credentials, query semantics and authorization. */
export interface NativeKnowledgeHit extends SourcePassage {
  /** Current source-owned containers, used to enforce organization settings and scoped queries. */
  places?: readonly ResourceRef[];
  resource: ResourceRef;
  revision: string;
  updatedAt: number;
}
export interface NativeKnowledgeSource {
  module: string;
  /** A live source can opt a container out without copying its content into the index. */
  indexingPlace?: IndexedSource["indexingPlace"];
  /** An indexed product may still need a live provider for outside or occurrence-specific content. */
  route?(input: KnowledgeSearchInput): "index" | "native" | "both";
  /** Only providers that support the requested container receive a scoped query. */
  placeTypes?: readonly string[];
  /** Check a specific place before sending queries or opening originals at a provider. */
  search(context: ExecutionContext, input: KnowledgeSearchInput, allowed?: LinkedSourceAllowed): Promise<{ hits: NativeKnowledgeHit[]; nextCursor?: string }>;
  get(context: ExecutionContext, resource: ResourceRef, key: string, allowed?: LinkedSourceAllowed): Promise<NativeKnowledgeHit | undefined>;
  /** Reopen a result page with current permissions. Missing entries are denied. Undefined selects individual reads. */
  getMany?(context: ExecutionContext, refs: readonly { id: string; resource: ResourceRef; key: string }[], allowed: LinkedSourceAllowed):
    Promise<ReadonlyMap<string, NativeKnowledgeHit> | undefined>;
}

/** A product whose committed content may advance before its Drive snapshot arrives. Drafts never enter this reader. */
export interface CanonicalPassages {
  /** A content-free event naming the committed file in data.id. */
  events: readonly string[];
  revisions(workspace: string, ids: readonly string[]): Promise<ReadonlyMap<string, string>>;
  /** Read exactly the requested provider revision. A change under the read fails the attempt. */
  read(resource: ResourceRef, revision: string): Promise<SourcePassage[]>;
  /** A complete, contiguous main-document change. An unknown mutation, missing revision or import requires a full read. */
  changes?(resource: ResourceRef, fromExclusive: string, toInclusive: string): Promise<{ keys: string[]; passages: SourcePassage[] } | undefined>;
}

export type PassageProjection = (kind: string, snapshot: unknown) => SourcePassage[];
export interface PassageSources {
  register(type: string, source: IndexedSource): void;
  registerQuery(type: string, source: NativeKnowledgeSource): void;
  registerProjection(kinds: readonly string[], project: PassageProjection, canonical?: CanonicalPassages): void;
  canonical?(kind: string): CanonicalPassages | undefined;
  projectionEvents?(): readonly string[];
  /** An asynchronous native snapshot can finish after the same revision was already indexed. */
  snapshotSaved?(resource: ResourceRef, revision: number): Promise<void>;
  project(kind: string, snapshot: unknown): SourcePassage[];
}

/** Selectable page text extracted locally by the installed PDF exchange provider. */
export const PDF_PASSAGES = token<{ read(bytes: Uint8Array): Promise<{ passages: SourcePassage[]; pageCount: number; ocrPages: number[]; redacted?: boolean }> }>("knowledge.pdf-passages", "read selectable passages from PDF bytes", "on-use");

export const PASSAGE_SOURCES = token<PassageSources>("knowledge.sources", "the workspace's indexable resources and editor text projections");

export type OfficeUploadFormat = "xlsx" | "xls" | "docx" | "doc" | "pptx" | "ppt";
export type RecognizeOfficeImage = (bytes: Uint8Array, mediaType: string) => Promise<string>;
export interface OfficeUploadPassages {
  format(name: string, mediaType?: string): OfficeUploadFormat | undefined;
  read(bytes: Uint8Array, format: OfficeUploadFormat, file: string, recognize?: RecognizeOfficeImage): Promise<SourcePassage[]>;
}
export const OFFICE_UPLOAD_PASSAGES = token<OfficeUploadPassages>("knowledge.office-uploads", "read original Office files locally without creating editor units", "on-use");

/** Drive supplies bytes only after rechecking the committed revision and its protection. */
export interface UploadPassages {
  officeFormat?: OfficeUploadPassages["format"];
  version(workspace: string): Promise<string>;
  ocrPolicy?(workspace: string): Promise<(mediaType: string, size: number) => boolean>;
  read(input: { resource: ResourceRef; places: ResourceRef[]; mediaType: string; officeFormat?: OfficeUploadFormat; size: number; version: string; revision: string;
    /** A Drive read can reuse the trusted PDF engine's result for these same bytes. */
    parsedPdf?: { passages: SourcePassage[]; pageCount: number; ocrPages: number[]; redacted?: boolean };
    bytes(): Promise<Uint8Array>; current(): Promise<boolean> }): Promise<SourcePassage[]>;
}
export const UPLOAD_PASSAGES = token<UploadPassages>("knowledge.upload-passages", "text of eligible unprotected uploads", "on-use");

/** Visible file cards limit the search. The current audience must also be able to read each selected file. */
export interface SharedFileAccess {
  files: ReadonlySet<string>;
  readable(id: string): Promise<boolean>;
  /** An additional source explicitly shared by its owner, checked with the requesting member's live access. */
  passages?: { type: string; place: ResourceRef; reader: ExecutionContext; readable(id: string): Promise<boolean> };
}

/** Optional skill and space-level guidance passed to shared-file answers (AGH-020, AGH-021): instructions only, never widens access. */
export interface SharedFileAnswerGuidance {
  skill?: { name: string; instructions: string };
  extraInstructions?: string;
  tone?: string;
}

/** Knowledge requests fresh access before sending passages to a model and before returning its answer. */
export interface SharedFileAnswers {
  search?(input: KnowledgeSearchInput, service: ExecutionContext, shared: (candidates?: readonly string[]) => Promise<SharedFileAccess>): Promise<KnowledgeSearchPage>;
  answer(question: string, service: ExecutionContext, shared: (candidates?: readonly string[]) => Promise<SharedFileAccess>, signal?: AbortSignal, persona?: AgentPersona, options?: Omit<KnowledgeAnswerInput, "question"> & SharedFileAnswerGuidance): Promise<KnowledgeAnswer>;
}
export const SHARED_FILE_ANSWERS = token<SharedFileAnswers>("knowledge.shared-file-answers", "answer from currently shared, readable files", "on-use");

/*
 * Answers given where others hear or read them (AX2; requirements-agent-host, AGH-010 to AGH-012;
 * docs/design/agent-host.md, section 9): a call's agent that speaks, a space's agent that posts. The question is
 * searched as the reader, the agent's person, in the content index alone, never in a person's own mail, calendar,
 * to-dos or contacts; a candidate that not everyone present in the place may read is dropped before any model sees
 * it, and the sources are asked about again before the model is sent anything and before the answer is returned.
 * Whoever then speaks or posts checks once more with `readableNow` and what `checked` holds.
 */
export interface AudienceChecked {
  /** The audience the sources were last checked for, by its revision; absent where the place has no audience. */
  revision?: string;
  /** The sources used, as the audience service is asked about them. */
  checked: ResourceRef[];
  /**
   * Something that matched was left out because not everyone present may read it, so the agent says that it cannot
   * answer that here rather than that it does not know. Never what was left out, how much, or for whom.
   */
  withheld: boolean;
}
export interface AudienceAnswers {
  /** The passages that match and that the reader and everyone present in the place may read. No model is called. */
  search(input: KnowledgeSearchInput, reader: ExecutionContext, place: ResourceRef): Promise<AudienceChecked & { passages: KnowledgePassage[] }>;
  answer(input: KnowledgeAnswerInput, reader: ExecutionContext, place: ResourceRef, options?: { signal?: AbortSignal; persona?: AgentPersona }): Promise<AudienceChecked & KnowledgeAnswer>;
  /**
   * Passages in the content index that match and that BOTH `reader` (the agent's person) AND `partner` (the asking
   * participant) may read right now (MA6; AGH-154, HAT-50). Never reads either person's private mail/calendar/memory.
   */
  searchBetween?(input: KnowledgeSearchInput, reader: ExecutionContext, partner: ExecutionContext): Promise<{ passages: KnowledgePassage[]; withheld: boolean }>;
  /**
   * Answers a private question from what BOTH `reader` and `partner` may read right now, re-checked immediately before
   * calling the model and before returning (MA6; AGH-154, HAT-50).
   */
  answerBetween?(input: KnowledgeAnswerInput, reader: ExecutionContext, partner: ExecutionContext, options?: { signal?: AbortSignal; persona?: AgentPersona }): Promise<KnowledgeAnswer & { withheld: boolean }>;
}
export const AUDIENCE_ANSWERS = token<AudienceAnswers>("knowledge.audience-answers", "answer from what everyone present in a shared place may read", "on-use");

export interface IndexingControls {
  modules(context: ExecutionContext): IndexingModule[];
  inspect(target: IndexingTarget, context: ExecutionContext): Promise<IndexingState>;
  change(target: IndexingTarget, enabled: boolean, version: number, context: ExecutionContext): Promise<IndexingState>;
}
export const INDEXING_CONTROLS = token<IndexingControls>("knowledge.indexing-controls", "the organization's controls for knowledge indexing");

/** Cross-module port allowing M.4 sandbox replays and decision audits to query bitemporal knowledge at a fixed `knownAt` time (BP68 U.8). */
export interface BitemporalKnowledgeQuery {
  query: string;
  /** Include related, currently readable sources when checking conflicts at the requested time. */
  expandEntities?: boolean;
  asOf?: number;
  knownAt: number;
  limit?: number;
}

export interface BitemporalKnowledgePort {
  searchAsKnown(context: ExecutionContext, input: BitemporalKnowledgeQuery): Promise<{
    passages: KnowledgePassage[];
    facts: BitemporalFact[];
    conflicts: KnowledgeConflict[];
  }>;
  /**
   * "Knowledge before models" check triggered by user feedback citing `out_of_date` or `missing_sources` (BP69 X.4).
   * Inspects Part U valid-time staleness and open conflicts for the cited sources and raises one deduplicated P2
   * review attention item for the KG3 entity type owner / knowledge administrators strictly honoring U.4 / ADR 0081 ACLs.
   */
  flagSourceReview?(
    workspace: string,
    input: {
      sourceKeys: string[];
      reason: "out_of_date" | "missing_sources";
      skillId?: string;
      taskId?: string;
      feedbackId: string;
    },
  ): Promise<{ checked: number; conflictsFound: number; notified: number }>;
  /** Records or supersedes a bitemporal fact backed by a source resource (BP68 / BP84). */
  recordFact?(context: ExecutionContext, input: FactRecordInput): Promise<FactRecordResult>;
}

export const BITEMPORAL_KNOWLEDGE_PORT = token<BitemporalKnowledgePort>(
  "knowledge.bitemporal",
  "queries bitemporal knowledge as of a valid time and knownAt record timestamp for sandbox replays and decision audits",
  "on-use",
);

/** Cross-module port so user erasure (SR-D.3 / BP68 U.6) physically removes EVERY bitemporal version of facts about or attributed to that person. */
export interface KnowledgeErasurePort {
  erasePerson(context: ExecutionContext, userId: string, options?: { reason?: string }): Promise<{
    userId: string;
    factsDeleted: number;
    relationsDeleted: number;
    conflictsCleaned: number;
    exclusionsDeleted: number;
    erasedAt: number;
  }>;
}

export const KNOWLEDGE_ERASURE_PORT = token<KnowledgeErasurePort>(
  "knowledge.erasure",
  "physically deletes every bitemporal version of knowledge facts about or attributed to an erased person",
  "on-use",
);
