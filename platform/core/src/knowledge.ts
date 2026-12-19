import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "./capability.ts";
import type { EffectiveSetting, ServiceDisplay } from "./configuration.ts";
import type { ExecutionContext } from "./context.ts";
import type { ResourceRef } from "./resource.ts";

/** Maximum characters retained for `prefix` and `suffix` context on a text-bearing anchor quote (E.8, E.10). */
export const QUOTE_CONTEXT_MAX_CHARS = 32;

/**
 * Exact excerpt and surrounding context (at most 32 characters on each side) for re-anchoring
 * text-bearing passages when an underlying document, message, mail, or transcript changes (E.8, E.10).
 */
export interface PassageAnchorQuote {
  exact: string;
  prefix?: string;
  suffix?: string;
}

/** All 19 canonical `PassageAnchor` kinds across workspace resources, mail, calls, tasks, outside records, and decisions (E.8). */
export const PASSAGE_ANCHOR_KINDS = [
  "file",
  "paragraph",
  "cell",
  "range",
  "chart",
  "comment",
  "baseRecord",
  "boardElement",
  "page",
  "source",
  "slide",
  "message",
  "minutes",
  "mailPart",
  "transcriptSegment",
  "calendarEvent",
  "task",
  "outsideRecord",
  "decision",
] as const;
export type PassageAnchorKind = (typeof PASSAGE_ANCHOR_KINDS)[number];

/** The 7 text-bearing `PassageAnchor` kinds that carry an optional `quote` for text re-anchoring (E.8). */
export const TEXT_BEARING_ANCHOR_KINDS = [
  "paragraph",
  "cell",
  "comment",
  "message",
  "mailPart",
  "transcriptSegment",
  "minutes",
] as const;
export type TextBearingAnchorKind = (typeof TEXT_BEARING_ANCHOR_KINDS)[number];

/**
 * A location inside a particular revision. Document offsets use UTF-16; rows and columns start at zero. A message is
 * found in its conversation, and in its thread when it is a reply: `thread` is the thread's root message.
 */
export type PassageAnchor =
  | { kind: "file" }
  | { kind: "paragraph"; start: number; segmentId?: string; quote?: PassageAnchorQuote }
  | { kind: "cell"; sheetId: string; row: number; column: number; quote?: PassageAnchorQuote }
  | { kind: "range"; sheetId: string; startRow: number; endRow: number; startColumn: number; endColumn: number }
  | { kind: "chart"; sheetId: string; chartId: string }
  | { kind: "comment"; subUnitId: string; threadId: string; commentId: string; quote?: PassageAnchorQuote }
  | { kind: "baseRecord"; tableId: string; recordId: string }
  | { kind: "boardElement"; pageId?: string; elementId: string }
  | { kind: "page"; page: number }
  | { kind: "source"; href: string }
  | { kind: "slide"; slideId: string; elementId?: string }
  | { kind: "message"; conversation: string; thread?: string; quote?: PassageAnchorQuote }
  | { kind: "minutes"; item: number; revision: number; segmentId: string; startMs: number; endMs: number; href: string; quote?: PassageAnchorQuote }
  | { kind: "mailPart"; mailboxId: string; messageId: string; mimePart: string; startOffset: number; quote?: PassageAnchorQuote }
  | { kind: "transcriptSegment"; callId: string; transcriptRevision: string; segmentId: string; startMs: number; endMs: number; quote?: PassageAnchorQuote }
  | { kind: "calendarEvent"; calendarId: string; eventId: string; occurrence?: string }
  | { kind: "task"; listId: string; taskId: string }
  | { kind: "outsideRecord"; connectionId: string; recordId: string; field?: string }
  | { kind: "decision"; decisionId: string; optionId?: string; version?: number };

export type TextBearingPassageAnchor = Extract<PassageAnchor, { kind: TextBearingAnchorKind }>;

export function isTextBearingAnchorKind(kind: unknown): kind is TextBearingAnchorKind {
  return typeof kind === "string" && (TEXT_BEARING_ANCHOR_KINDS as readonly string[]).includes(kind);
}

function sliceStartCodePoints(text: string, maxCodePoints: number): string {
  const chars = [...text];
  return chars.length <= maxCodePoints ? text : chars.slice(0, maxCodePoints).join("");
}

function sliceEndCodePoints(text: string, maxCodePoints: number): string {
  const chars = [...text];
  return chars.length <= maxCodePoints ? text : chars.slice(-maxCodePoints).join("");
}

/**
 * Normalizes a `PassageAnchorQuote` so `prefix` retains at most the trailing 32 Unicode code points before `exact`
 * and `suffix` retains at most the leading 32 Unicode code points after `exact` without splitting surrogate pairs.
 * Returns `undefined` when `exact` is missing or whitespace-only.
 */
export function normalizeAnchorQuote(quote: PassageAnchorQuote | undefined): PassageAnchorQuote | undefined {
  if (!quote || typeof quote.exact !== "string" || quote.exact.trim().length === 0) {
    return undefined;
  }
  const exact = sliceStartCodePoints(quote.exact, 4000);
  const prefix = typeof quote.prefix === "string" && quote.prefix.length > 0
    ? sliceEndCodePoints(quote.prefix, QUOTE_CONTEXT_MAX_CHARS)
    : undefined;
  const suffix = typeof quote.suffix === "string" && quote.suffix.length > 0
    ? sliceStartCodePoints(quote.suffix, QUOTE_CONTEXT_MAX_CHARS)
    : undefined;
  return {
    exact,
    ...(prefix !== undefined && prefix.length > 0 ? { prefix } : {}),
    ...(suffix !== undefined && suffix.length > 0 ? { suffix } : {}),
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNonNegInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && Number.isSafeInteger(value) && value >= 0;
}

function isPosInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && Number.isSafeInteger(value) && value >= 1;
}

function hasOnlyKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) return false;
  }
  return true;
}

function withinQuoteContextBound(text: string): boolean {
  return [...text].length <= QUOTE_CONTEXT_MAX_CHARS;
}

export function isPassageAnchorQuote(value: unknown): value is PassageAnchorQuote {
  if (!isPlainRecord(value)) return false;
  if (!hasOnlyKeys(value, ["exact", "prefix", "suffix"])) return false;
  if (typeof value.exact !== "string" || value.exact.trim().length === 0 || [...value.exact].length > 4000) {
    return false;
  }
  if (value.prefix !== undefined && (typeof value.prefix !== "string" || !withinQuoteContextBound(value.prefix))) {
    return false;
  }
  if (value.suffix !== undefined && (typeof value.suffix !== "string" || !withinQuoteContextBound(value.suffix))) {
    return false;
  }
  return true;
}

function isOptionalQuote(value: unknown): boolean {
  return value === undefined || isPassageAnchorQuote(value);
}

/** Runtime validator matching `passageAnchorSchema` and numeric/relational invariants across all 19 `PassageAnchor` kinds (E.8). */
export function isPassageAnchor(value: unknown): value is PassageAnchor {
  if (!isPlainRecord(value) || typeof value.kind !== "string") return false;
  switch (value.kind) {
    case "file":
      return hasOnlyKeys(value, ["kind"]);
    case "paragraph":
      return hasOnlyKeys(value, ["kind", "start", "segmentId", "quote"])
        && isNonNegInt(value.start)
        && (value.segmentId === undefined || isNonEmptyString(value.segmentId))
        && isOptionalQuote(value.quote);
    case "cell":
      return hasOnlyKeys(value, ["kind", "sheetId", "row", "column", "quote"])
        && isNonEmptyString(value.sheetId)
        && isNonNegInt(value.row)
        && isNonNegInt(value.column)
        && isOptionalQuote(value.quote);
    case "range":
      return hasOnlyKeys(value, ["kind", "sheetId", "startRow", "endRow", "startColumn", "endColumn"])
        && isNonEmptyString(value.sheetId)
        && isNonNegInt(value.startRow)
        && isNonNegInt(value.endRow)
        && isNonNegInt(value.startColumn)
        && isNonNegInt(value.endColumn)
        && value.endRow >= value.startRow
        && value.endColumn >= value.startColumn;
    case "chart":
      return hasOnlyKeys(value, ["kind", "sheetId", "chartId"])
        && isNonEmptyString(value.sheetId)
        && isNonEmptyString(value.chartId);
    case "comment":
      return hasOnlyKeys(value, ["kind", "subUnitId", "threadId", "commentId", "quote"])
        && isNonEmptyString(value.subUnitId)
        && isNonEmptyString(value.threadId)
        && isNonEmptyString(value.commentId)
        && isOptionalQuote(value.quote);
    case "baseRecord":
      return hasOnlyKeys(value, ["kind", "tableId", "recordId"])
        && isNonEmptyString(value.tableId)
        && isNonEmptyString(value.recordId);
    case "boardElement":
      return hasOnlyKeys(value, ["kind", "pageId", "elementId"])
        && (value.pageId === undefined || isNonEmptyString(value.pageId))
        && isNonEmptyString(value.elementId);
    case "page":
      return hasOnlyKeys(value, ["kind", "page"]) && isPosInt(value.page);
    case "source":
      return hasOnlyKeys(value, ["kind", "href"])
        && typeof value.href === "string"
        && /^#\/[a-zA-Z0-9]/.test(value.href);
    case "slide":
      return hasOnlyKeys(value, ["kind", "slideId", "elementId"])
        && isNonEmptyString(value.slideId)
        && (value.elementId === undefined || isNonEmptyString(value.elementId));
    case "message":
      return hasOnlyKeys(value, ["kind", "conversation", "thread", "quote"])
        && isNonEmptyString(value.conversation)
        && (value.thread === undefined || isNonEmptyString(value.thread))
        && isOptionalQuote(value.quote);
    case "minutes":
      return hasOnlyKeys(value, ["kind", "item", "revision", "segmentId", "startMs", "endMs", "href", "quote"])
        && isNonNegInt(value.item)
        && isNonNegInt(value.revision)
        && isNonEmptyString(value.segmentId)
        && isNonNegInt(value.startMs)
        && isNonNegInt(value.endMs)
        && value.endMs >= value.startMs
        && typeof value.href === "string"
        && /^#\/meet\/minutes\//.test(value.href)
        && isOptionalQuote(value.quote);
    case "mailPart":
      return hasOnlyKeys(value, ["kind", "mailboxId", "messageId", "mimePart", "startOffset", "quote"])
        && isNonEmptyString(value.mailboxId)
        && isNonEmptyString(value.messageId)
        && isNonEmptyString(value.mimePart)
        && isNonNegInt(value.startOffset)
        && isOptionalQuote(value.quote);
    case "transcriptSegment":
      return hasOnlyKeys(value, ["kind", "callId", "transcriptRevision", "segmentId", "startMs", "endMs", "quote"])
        && isNonEmptyString(value.callId)
        && isNonEmptyString(value.transcriptRevision)
        && isNonEmptyString(value.segmentId)
        && isNonNegInt(value.startMs)
        && isNonNegInt(value.endMs)
        && value.endMs >= value.startMs
        && isOptionalQuote(value.quote);
    case "calendarEvent":
      return hasOnlyKeys(value, ["kind", "calendarId", "eventId", "occurrence"])
        && isNonEmptyString(value.calendarId)
        && isNonEmptyString(value.eventId)
        && (value.occurrence === undefined || isNonEmptyString(value.occurrence));
    case "task":
      return hasOnlyKeys(value, ["kind", "listId", "taskId"])
        && isNonEmptyString(value.listId)
        && isNonEmptyString(value.taskId);
    case "outsideRecord":
      return hasOnlyKeys(value, ["kind", "connectionId", "recordId", "field"])
        && isNonEmptyString(value.connectionId)
        && isNonEmptyString(value.recordId)
        && (value.field === undefined || isNonEmptyString(value.field));
    case "decision":
      return hasOnlyKeys(value, ["kind", "decisionId", "optionId", "version"])
        && isNonEmptyString(value.decisionId)
        && (value.optionId === undefined || isNonEmptyString(value.optionId))
        && (value.version === undefined || isPosInt(value.version));
    default:
      return false;
  }
}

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

/** Source-owned, revision-bound relations. Only the source can attest them. */
export interface PassageLink {
  subject: string;
  relation: string;
  inverse?: boolean;
  target: { type: string; principal: string } | { type: string; resource: ResourceRef };
}

export interface PassageSnapshot {
  /** Empty means retract any links from the previous projection. */
  links?: PassageLink[];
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
  readableRevisions(context: ExecutionContext, resources: readonly ResourceRef[], mode?: "candidate", entityType?: string): Promise<readonly (string | undefined)[]>;
}

export interface KnowledgePassage extends Omit<SourcePassage, "key"> {
  /** Retaining a document version does not authorize replay of this passage. */
  currentOnly?: true;
  id: string;
  resource: ResourceRef;
  revision: string;
  updatedAt: number;
  /** Document version identifier when serving bitemporal historical passages (BP68 U.1). */
  documentVersion?: string;
  /** Valid-time start of this document version in epoch ms. */
  versionValidFrom?: number;
  /** Valid-time exclusive end of this document version in epoch ms, or null if open-ended. */
  versionValidTo?: number | null;
}

/** ISO-8601 date/timestamp string or epoch milliseconds for bitemporal valid-time (`asOf`) or record-time (`knownAt`) queries. */
export type TemporalPoint = string | number;

export interface KnowledgeFilters {
  /** Keyword search can display sources without waiting for a model connection. */
  ranking?: "keyword" | "hybrid";
  module?: string;
  type?: string;
  place?: ResourceRef;
  /** Only passages of an entity of the graph: of the resource it is, and of the sources that state a fact about it. */
  entity?: string;
  /** An ontology type, including a published organization type. */
  entityType?: string;
  /** Request up to ten additional sources connected by one visible relation. */
  expandEntities?: boolean;
  field?: PassageField;
  person?: string;
  /** Source time, in epoch milliseconds: inclusive start and exclusive end. */
  from?: number;
  to?: number;
  /** Valid-time query point (ISO-8601 string or epoch ms): what was true at this time (BP68 U.3). */
  asOf?: TemporalPoint;
  /** Record-time query point (ISO-8601 string or epoch ms): what the workspace knew at this time (BP68 U.3). */
  knownAt?: TemporalPoint;
}

export interface MissingHistoricalVersion {
  resource: ResourceRef;
  asOf: number;
  reason: string;
}

export interface BitemporalFactSource {
  resource: ResourceRef;
  module: string;
  origin: "module" | "model";
  confidence?: number;
  quote?: string;
  passage?: { id: string; anchor: PassageAnchor; revision?: string };
}

export interface BitemporalFact {
  id: string;
  factKey: string;
  subjectId: string;
  subjectType: string;
  predicate: string;
  objectId?: string;
  objectType?: string;
  value?: string;
  valueJson?: unknown;
  relationId?: string;
  validFrom: number;
  validTo: number | null;
  recordedAt: number;
  supersededAt: number | null;
  sourceTime?: number;
  extracted: boolean;
  confidence?: number;
  conflictGroupId?: string;
  inConflict: boolean;
  sources: BitemporalFactSource[];
}

export interface KnowledgeConflict {
  id: string;
  factKey: string;
  entityId: string;
  entityType: string;
  predicate: string;
  status: "open" | "resolved";
  factIds: string[];
  facts: BitemporalFact[];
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

export interface FactRecordInput {
  factKey?: string;
  subject: { id?: string; type: string; name?: string; resource?: ResourceRef; principal?: string };
  predicate: string;
  value?: string;
  valueJson?: unknown;
  object?: { id?: string; type: string; name?: string; resource?: ResourceRef; principal?: string };
  source: ResourceRef;
  sourceModule?: string;
  mode?: "assert" | "supersede_valid" | "correct" | "retract";
  supersedesFactId?: string;
  validFrom?: TemporalPoint;
  validTo?: TemporalPoint | null;
  sourceTime?: TemporalPoint;
  extracted?: boolean;
  confidence?: number;
  quote?: string;
  text?: string;
  principalId?: string;
}

export interface FactRecordResult {
  fact: BitemporalFact;
  conflict?: KnowledgeConflict;
}

export interface FactsListInput {
  factKey?: string;
  subjectId?: string;
  subjectType?: string;
  predicate?: string;
  query?: string;
  asOf?: TemporalPoint;
  knownAt?: TemporalPoint;
  inConflictOnly?: boolean;
  limit?: number;
}

export interface FactsListResult {
  facts: BitemporalFact[];
  conflicts: KnowledgeConflict[];
}

export interface FactHistoryInput {
  factKey?: string;
  factId?: string;
  subjectId?: string;
  predicate?: string;
}

export interface FactHistoryResult {
  factKey: string;
  versions: BitemporalFact[];
}

export interface ConflictListInput {
  status?: "open" | "resolved" | "all";
  entityType?: string;
  assignedToMe?: boolean;
  limit?: number;
}

export interface ConflictListResult {
  conflicts: KnowledgeConflict[];
}

export interface ConflictResolveInput {
  id: string;
  winningFactId?: string;
  resolvedValue?: string;
  validFrom?: TemporalPoint;
  validTo?: TemporalPoint | null;
  note?: string;
}

export interface ConflictResolveResult {
  conflict: KnowledgeConflict;
  winningFact?: BitemporalFact;
}

export interface KnowledgePersonEraseInput {
  userId?: string;
  reason?: string;
}

export interface KnowledgePersonEraseResult {
  userId: string;
  factsDeleted: number;
  relationsDeleted: number;
  conflictsCleaned: number;
  exclusionsDeleted: number;
  erasedAt: number;
}

export interface KnowledgeSearchInput extends KnowledgeFilters {
  query: string;
  cursor?: string;
  limit?: number;
}

export interface OntologyRelatedClue {
  passage: KnowledgePassage;
  viaEntity: { id: string; type: string; name?: string };
  relation: string;
}

export interface KnowledgeSearchPage {
  passages: KnowledgePassage[];
  relatedClues?: OntologyRelatedClue[];
  nextCursor?: string;
  /** A transiently unavailable installed product can be retried. Private or unconfigured sources are never listed. */
  unavailableModules?: string[];
  /** Matching readable bitemporal facts when querying bitemporally or when conflicts exist. */
  facts?: BitemporalFact[];
  /** Readable open conflicts matching the query results. */
  conflicts?: KnowledgeConflict[];
  /** Readable documents whose historical version covering `asOf` is no longer retained. */
  missingHistoricalVersions?: MissingHistoricalVersion[];
}
export interface PassageGetInput { id: string }

const nonempty = { type: "string", minLength: 1 } as const;
const offset = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)) =>
  ({ type: "object" as const, properties, required, additionalProperties: false });
const resource = object({
  workspace: nonempty, type: nonempty, id: nonempty, source: object({ connection: nonempty, id: nonempty }),
}, ["workspace", "type", "id"]);

const anchorId = { type: "string", minLength: 1, pattern: "\\S" } as const;

export const passageAnchorQuoteSchema: JsonSchema = object({
  exact: { type: "string", minLength: 1, maxLength: 4000, pattern: "\\S" },
  prefix: { type: "string", maxLength: QUOTE_CONTEXT_MAX_CHARS },
  suffix: { type: "string", maxLength: QUOTE_CONTEXT_MAX_CHARS },
}, ["exact"]);

export const passageAnchorSchema: JsonSchema = { oneOf: [
  object({ kind: { const: "file" } }),
  object({ kind: { const: "paragraph" }, start: offset, segmentId: anchorId, quote: passageAnchorQuoteSchema }, ["kind", "start"]),
  object({ kind: { const: "cell" }, sheetId: anchorId, row: offset, column: offset, quote: passageAnchorQuoteSchema }, ["kind", "sheetId", "row", "column"]),
  object({ kind: { const: "range" }, sheetId: anchorId, startRow: offset, endRow: offset, startColumn: offset, endColumn: offset }),
  object({ kind: { const: "chart" }, sheetId: anchorId, chartId: anchorId }),
  object({ kind: { const: "comment" }, subUnitId: anchorId, threadId: anchorId, commentId: anchorId, quote: passageAnchorQuoteSchema }, ["kind", "subUnitId", "threadId", "commentId"]),
  object({ kind: { const: "baseRecord" }, tableId: anchorId, recordId: anchorId }),
  object({ kind: { const: "boardElement" }, pageId: anchorId, elementId: anchorId }, ["kind", "elementId"]),
  object({ kind: { const: "page" }, page: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER } }),
  object({ kind: { const: "source" }, href: { type: "string", pattern: "^#/[a-zA-Z0-9]" } }),
  object({ kind: { const: "slide" }, slideId: anchorId, elementId: anchorId }, ["kind", "slideId"]),
  object({ kind: { const: "message" }, conversation: anchorId, thread: anchorId, quote: passageAnchorQuoteSchema }, ["kind", "conversation"]),
  object({ kind: { const: "minutes" }, item: offset, revision: offset, segmentId: anchorId, startMs: offset, endMs: offset, href: { type: "string", pattern: "^#/meet/minutes/" }, quote: passageAnchorQuoteSchema }, ["kind", "item", "revision", "segmentId", "startMs", "endMs", "href"]),
  object({ kind: { const: "mailPart" }, mailboxId: anchorId, messageId: anchorId, mimePart: anchorId, startOffset: offset, quote: passageAnchorQuoteSchema }, ["kind", "mailboxId", "messageId", "mimePart", "startOffset"]),
  object({ kind: { const: "transcriptSegment" }, callId: anchorId, transcriptRevision: anchorId, segmentId: anchorId, startMs: offset, endMs: offset, quote: passageAnchorQuoteSchema }, ["kind", "callId", "transcriptRevision", "segmentId", "startMs", "endMs"]),
  object({ kind: { const: "calendarEvent" }, calendarId: anchorId, eventId: anchorId, occurrence: anchorId }, ["kind", "calendarId", "eventId"]),
  object({ kind: { const: "task" }, listId: anchorId, taskId: anchorId }),
  object({ kind: { const: "outsideRecord" }, connectionId: anchorId, recordId: anchorId, field: anchorId }, ["kind", "connectionId", "recordId"]),
  object({ kind: { const: "decision" }, decisionId: anchorId, optionId: anchorId, version: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER } }, ["kind", "decisionId"]),
] };

const temporalPoint: JsonSchema = {
  oneOf: [
    { type: "string", minLength: 4, maxLength: 64 },
    { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
  ],
};
const nullableOffset: JsonSchema = { oneOf: [offset, { type: "null" }] };
const nullableTemporalPoint: JsonSchema = { oneOf: [{ type: "string", minLength: 4, maxLength: 64 }, offset, { type: "null" }] };

export const knowledgePassageSchema = object({
  id: nonempty, resource, anchor: passageAnchorSchema, revision: nonempty, language: nonempty, text: nonempty, updatedAt: offset,
  field: { enum: passageFields }, people: { type: "array", items: nonempty }, currentOnly: { const: true },
  documentVersion: nonempty, versionValidFrom: offset, versionValidTo: nullableOffset,
}, ["id", "resource", "anchor", "revision", "language", "text", "updatedAt"]);

const missingHistoricalVersionSchema = object({
  resource, asOf: offset, reason: nonempty,
});

const bitemporalFactSourceSchema = object({
  resource, module: nonempty, origin: { type: "string", enum: ["module", "model"] },
  confidence: { type: "number", minimum: 0, maximum: 1 },
  quote: { type: "string" },
  passage: object({ id: nonempty, anchor: passageAnchorSchema, revision: nonempty }, ["id", "anchor"]),
}, ["resource", "module", "origin"]);

export const bitemporalFactSchema = object({
  id: nonempty, factKey: nonempty, subjectId: nonempty, subjectType: nonempty, predicate: nonempty,
  objectId: nonempty, objectType: nonempty, value: { type: "string" }, valueJson: { description: "Optional structured JSON fact value." },
  relationId: nonempty, validFrom: offset, validTo: nullableOffset, recordedAt: offset, supersededAt: nullableOffset,
  sourceTime: offset, extracted: { type: "boolean" }, confidence: { type: "number", minimum: 0, maximum: 1 },
  conflictGroupId: nonempty, inConflict: { type: "boolean" },
  sources: { type: "array", items: bitemporalFactSourceSchema },
}, ["id", "factKey", "subjectId", "subjectType", "predicate", "validFrom", "validTo", "recordedAt", "supersededAt", "extracted", "inConflict", "sources"]);

export const knowledgeConflictSchema = object({
  id: nonempty, factKey: nonempty, entityId: nonempty, entityType: nonempty, predicate: nonempty,
  status: { enum: ["open", "resolved"] }, factIds: { type: "array", items: nonempty },
  facts: { type: "array", items: bitemporalFactSchema }, overlapStart: offset, overlapEnd: nullableOffset,
  assignedToOwnerId: nonempty, resolvedWinningFactId: nonempty, resolvedBy: nonempty, resolvedAt: offset,
  resolutionNote: { type: "string" }, createdAt: offset, updatedAt: offset,
}, ["id", "factKey", "entityId", "entityType", "predicate", "status", "factIds", "facts", "overlapStart", "overlapEnd", "createdAt", "updatedAt"]);

const query = {
  version: 1, module: "knowledge", kind: "query", effect: "none", execution: "inline", idempotent: true,
  requires: { scopes: ["read"] }, channels: ["http", "mcp", "cli", "automation"],
} as const;

const filters = {
  module: nonempty, type: nonempty, place: resource, field: { enum: passageFields }, ranking: { enum: ["keyword", "hybrid"] },
  person: { ...nonempty, description: "Source-confirmed user ID or email address." }, from: offset, to: offset,
  entity: { ...nonempty, description: "An entity ID from knowledge.entity.get. Limits results to its resource and supporting sources." },
  entityType: { ...nonempty, maxLength: 128, description: "Limit passages to a visible ontology type, such as Policy or org.contract." },
  expandEntities: { type: "boolean", description: "Include relatedClues from one visible graph hop on the first page. Off by default." },
  asOf: { ...temporalPoint, description: "Optional valid-time query point (ISO-8601 date/time or epoch ms): return passages and facts true at this time." },
  knownAt: { ...temporalPoint, description: "Optional record-time query point (ISO-8601 date/time or epoch ms): return only facts and passages known to the workspace at this time." },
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
    description: "Search currently readable passages with revisions and locations. Use entityType for a type or expandEntities for related evidence. Historical asOf and knownAt searches check current access.",
    input: object({ query: { ...nonempty, maxLength: 2000 }, ...filters,
      limit: { type: "integer", minimum: 1, maximum: 100 }, cursor: nonempty }, ["query"]),
    output: object({ passages: { type: "array", items: knowledgePassageSchema }, nextCursor: nonempty,
      relatedClues: { type: "array", maxItems: 10, items: object({ passage: knowledgePassageSchema,
        viaEntity: object({ id: nonempty, type: nonempty, name: nonempty }, ["id", "type"]), relation: nonempty }) },
      unavailableModules: { type: "array", items: nonempty },
      facts: { type: "array", items: bitemporalFactSchema },
      conflicts: { type: "array", items: knowledgeConflictSchema },
      missingHistoricalVersions: { type: "array", items: missingHistoricalVersionSchema } }, ["passages"]),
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
  observation?: { status: string; seenAt: string };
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
export interface EntityReference { id?: string; type?: string; resource?: ResourceRef; principal?: string; asOf?: TemporalPoint; knownAt?: TemporalPoint }
export interface EntitySearchInput { query: string; type?: string; limit?: number; asOf?: TemporalPoint; knownAt?: TemporalPoint }
export interface EntitySearchResult { entities: KnowledgeEntity[] }
export interface EntityRelatedInput extends EntityReference { relations?: string[]; depth?: number; limit?: number; cursor?: string }
export interface EntityNeighbourhood {
  entity: KnowledgeEntity;
  /** The relations reached, nearest first; each end is `entity` or one of `entities`. */
  relations: KnowledgeRelation[];
  entities: KnowledgeEntity[];
  nextCursor?: string;
}

/** An administrator binds a record type within one connection. No record fields are copied. */
export interface OutsideType {
  connectionId: string;
  recordType: string;
}

export interface BusinessVocabulary {
  aliases?: string[];
  states?: string[];
  watchStates?: string[];
  outside?: OutsideType;
}

export interface DescribedType extends BusinessVocabulary {
  lifecycle?: string[];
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
export interface OntologyMapping extends BusinessVocabulary {
  id: string; kind: "type" | "relation"; source: string; description: string;
  fields?: { name: string; source: typeof mappedKnowledgeFields[number] }[];
  /** An optional exact source topic for a narrow organization type. */
  topic?: string;
  /** Optional user ID of the entity type's owner/manager who reviews conflicting facts (KG3 / BP68 U.5). */
  ownerId?: string;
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
  /** Installed products that could not be searched for this answer. Retry to include them. */
  unavailableModules?: string[];
  /** True when currently readable sources assert conflicting values for a relevant fact over overlapping valid time. */
  inConflict?: boolean;
  /** Readable conflicting facts with their respective sources when `inConflict` is true. */
  conflictingFacts?: BitemporalFact[];
  /** Readable documents whose historical version covering `asOf` is no longer retained. */
  missingHistoricalVersions?: MissingHistoricalVersion[];
  /** Resolved valid-time query point in epoch ms when bitemporal filtering was requested. */
  asOf?: number;
  /** Resolved record-time query point in epoch ms when bitemporal filtering was requested. */
  knownAt?: number;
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
  observation: object({ status: nonempty, seenAt: nonempty }),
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
  asOf: { ...temporalPoint, description: "Optional valid-time query point (ISO-8601 string or epoch ms) for bitemporal graph queries." },
  knownAt: { ...temporalPoint, description: "Optional record-time query point (ISO-8601 string or epoch ms) for bitemporal graph queries." },
};
const words = { type: "array", items: nonempty };
const displaySchema = object({ name: nonempty, translations: { type: "object", additionalProperties: { type: "string" } } }, ["name"]);
const vocabulary = {
  aliases: { type: "array", maxItems: 16, items: { ...nonempty, maxLength: 120 } },
  states: { type: "array", maxItems: 32, items: { ...nonempty, maxLength: 80 } },
  watchStates: { type: "array", maxItems: 32, items: { ...nonempty, maxLength: 80 } },
  outside: object({ connectionId: { ...nonempty, maxLength: 256 }, recordType: { ...nonempty, maxLength: 120 } }),
};
const typeSchema = object({
  ...vocabulary, lifecycle: words,
  id: nonempty, module: nonempty, moduleDisplay: displaySchema, description: nonempty, sameAs: nonempty, kindOf: nonempty,
  properties: { type: "array", items: object({ id: nonempty, description: nonempty, sameAs: nonempty }, ["id", "description"]) }, resources: words,
}, ["id", "module", "description", "properties", "resources"]);
const relationTypeSchema = object({
  id: nonempty, module: nonempty, moduleDisplay: displaySchema, description: nonempty, sameAs: nonempty, inverseOf: nonempty, from: words, to: words, events: words,
}, ["id", "module", "description", "events"]);

const mappingField = object({ name: { ...nonempty, pattern: "^[a-z][a-zA-Z0-9]{0,47}$" }, source: { enum: mappedKnowledgeFields } });
const mappingSchema = object({
  ...vocabulary,
  id: { ...nonempty, pattern: "^org\\.[A-Za-z][A-Za-z0-9]{0,47}$" }, kind: { enum: ["type", "relation"] }, source: { ...nonempty, maxLength: 120 },
  description: { ...nonempty, maxLength: 400 }, topic: { ...nonempty, maxLength: 120 }, fields: { type: "array", maxItems: 16, items: mappingField },
  ownerId: { ...nonempty, maxLength: 128, description: "Optional user ID of the entity type's owner who reviews knowledge conflicts." },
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
/** Model use for forward-only decision evidence extraction across workspace sources (BP92; Z.17 E.7, E.16). */
export const knowledgeEvidenceExtractUse = "knowledge.evidence_extract";
export const knowledgeEvidenceExtractionFeature = "knowledge.evidenceExtraction";

export const EVIDENCE_EXTRACTION_SOURCE_KINDS = [
  "office_comment",
  "chat_message",
  "mail",
  "transcript_segment",
  "minutes",
] as const;
export type EvidenceExtractionSourceKind = (typeof EVIDENCE_EXTRACTION_SOURCE_KINDS)[number];

export const EVIDENCE_EXTRACTION_RUN_STATUSES = [
  "completed",
  "skipped_no_model",
  "skipped_disabled",
  "skipped_historical",
  "failed",
] as const;
export type EvidenceExtractionRunStatus = (typeof EVIDENCE_EXTRACTION_RUN_STATUSES)[number];

export const EVIDENCE_EXTRACTION_CAPABILITIES = {
  configure: "knowledge.extraction.evidence.configure",
  status: "knowledge.extraction.evidence.status",
  run: "knowledge.extraction.evidence.run",
  inbox: "projects.extraction.inbox",
} as const;

export const EVIDENCE_EXTRACTION_EVENTS = {
  configured: "knowledge.extraction.evidence.configured",
  completed: "knowledge.extraction.evidence.completed",
  batched: "projects.extraction.batched",
} as const;

export interface GraphContextInput {
  query?: string;
  entity?: string;
  type?: string;
  starter?: string;
}
export interface GraphContext {
  types: string[];
  events: string[];
  reads: string[];
  actions: string[];
  entities: KnowledgeEntity[];
  relations: KnowledgeRelation[];
  risks: { reason: "overdue" | "watchState" | "openFollowThrough"; entity: string; resource: ResourceRef }[];
  /** Counts cover the returned sample only. */
  sample: { entities: number; relations: number; risks: number; truncated: boolean };
}

export const knowledgeGraphCapabilities = {
  context: {
    ...query, id: "knowledge.graph.context", openWorld: false, acts: [...readOntology, { act: "read", resource: "knowledge.entity" }],
    description: "Explore a business object by entity ID or short search phrase. Returns a bounded sample of readable relationships, cited risks, and candidate events, reads and actions. Confirm observed statuses at the source before acting. Never interpret sample counts as totals.",
    input: object({ query: { ...nonempty, maxLength: 4096 }, entity: nonempty, type: nonempty, starter: nonempty }, []),
    output: object({
      types: words, events: words, reads: words, actions: words,
      entities: { type: "array", items: knowledgeEntitySchema }, relations: { type: "array", items: knowledgeRelationSchema },
      risks: { type: "array", items: object({ reason: { enum: ["overdue", "watchState", "openFollowThrough"] }, entity: nonempty, resource }) },
      sample: object({ entities: offset, relations: offset, risks: offset, truncated: { type: "boolean" } }),
    }),
  },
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
    description: "Finds entities of the knowledge graph by the words of the resources they are, such as a file's name or a message's text, among what the caller may currently read, best match first, optionally of one type and at a bitemporal point (`asOf`/`knownAt`). People are found with the organization's directory and read here by knowledge.entity.get with type Person and their id.",
    input: object({ query: { ...nonempty, maxLength: 2000 }, type: nonempty, limit: { type: "integer", minimum: 1, maximum: 50 },
      asOf: { ...temporalPoint, description: "Optional valid-time query point (ISO-8601 string or epoch ms)." },
      knownAt: { ...temporalPoint, description: "Optional record-time query point (ISO-8601 string or epoch ms)." } }, ["query"]),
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
    description: "Answers a question from the passages the caller may currently read (optionally at valid-time `asOf` and record-time `knownAt`), citing both conflicting values and sources when unresolved conflicts exist, and explicitly reporting unretained historical document versions instead of silently substituting the current version.",
    input: object({ question: { ...nonempty, maxLength: 2000 }, ...filters, evidence: answerEvidence,
      limit: { type: "integer", minimum: 1, maximum: 20, description: "The most passages handed to the model. Default 8." } }, ["question"]),
    output: object({
      found: { type: "boolean" }, answer: { type: "string" }, sources: { type: "array", items: knowledgePassageSchema },
      unavailableModules: { type: "array", items: nonempty },
      inConflict: { type: "boolean" }, conflictingFacts: { type: "array", items: bitemporalFactSchema },
      missingHistoricalVersions: { type: "array", items: missingHistoricalVersionSchema },
      asOf: offset, knownAt: offset,
    }, ["found", "sources"]),
  },
} satisfies Record<string, CapabilityDefinition>;

const factSubjectSchema = object({
  id: nonempty, type: nonempty, name: { type: "string" }, resource, principal: nonempty,
}, ["type"]);

export const knowledgeBitemporalCapabilities = {
  recordFact: {
    id: "knowledge.fact.record",
    version: 1, module: "knowledge", kind: "command", effect: "write", execution: "inline", idempotent: false, openWorld: false, audited: true,
    requires: { scopes: ["read", "write"] }, channels: ["http", "mcp", "cli", "automation"],
    acts: [{ act: "edit", resource: "knowledge.entity" }],
    description: "Records, updates valid time for, corrects without overwriting, or retracts a bitemporal knowledge fact backed by a readable workspace source. Detects overlapping valid-time conflicts between distinct sources without dropping either value.",
    input: object({
      factKey: { ...nonempty, maxLength: 256, description: "Optional canonical key for the logical fact (defaults to subjectType:subjectId:predicate)." },
      subject: factSubjectSchema,
      predicate: { ...nonempty, maxLength: 120, description: "Attribute or relation predicate asserted about the subject." },
      value: { type: "string", maxLength: 4000, description: "Human-readable value asserted for the fact." },
      valueJson: { description: "Optional structured JSON value for the fact." },
      object: factSubjectSchema,
      source: { ...resource, description: "Workspace source resource backing this assertion; caller must currently have read access." },
      sourceModule: { ...nonempty, maxLength: 80, description: "Optional module declaring the source resource." },
      mode: { enum: ["assert", "supersede_valid", "correct", "retract"], description: "Assertion mode: assert (conflict-checking), supersede_valid (policy change), correct (closes prior record time), or retract (closes valid time)." },
      supersedesFactId: { ...nonempty, description: "Optional specific fact version ID to supersede when correcting." },
      validFrom: { ...temporalPoint, description: "Optional valid-time start (ISO-8601 string or epoch ms); derived from text/source time when omitted." },
      validTo: { ...nullableTemporalPoint, description: "Optional valid-time exclusive end (ISO-8601 string, epoch ms, or null for open-ended)." },
      sourceTime: { ...temporalPoint, description: "Optional source timestamp in ISO-8601 or epoch ms." },
      extracted: { type: "boolean", description: "True when extracted by a model rather than declared directly by a module." },
      confidence: { type: "number", minimum: 0, maximum: 1, description: "Optional extraction confidence between 0 and 1." },
      quote: { type: "string", maxLength: 2000, description: "Optional verbatim excerpt from the backing source." },
      text: { type: "string", maxLength: 8000, description: "Optional source passage text used to derive explicit temporal expressions when validFrom is omitted." },
      principalId: { ...nonempty, maxLength: 128, description: "Optional principal user ID associated with this fact for erasure compliance." },
    }, ["subject", "predicate", "source"]),
    output: object({ fact: bitemporalFactSchema, conflict: knowledgeConflictSchema }, ["fact"]),
  },
  listFacts: {
    ...query, id: "knowledge.facts.list", openWorld: false, audited: true,
    acts: [{ act: "read", resource: "knowledge.entity" }],
    description: "Lists bitemporal knowledge facts matching optional subject, predicate, factKey, or query filters at valid-time `asOf` and record-time `knownAt`, strictly filtered by the caller's current access to each fact's source.",
    input: object({
      factKey: nonempty, subjectId: nonempty, subjectType: nonempty, predicate: nonempty,
      query: { type: "string", maxLength: 500 },
      asOf: { ...temporalPoint, description: "Optional valid-time query point (ISO-8601 string or epoch ms)." },
      knownAt: { ...temporalPoint, description: "Optional record-time query point (ISO-8601 string or epoch ms)." },
      inConflictOnly: { type: "boolean" },
      limit: { type: "integer", minimum: 1, maximum: 200 },
    }, []),
    output: object({ facts: { type: "array", items: bitemporalFactSchema }, conflicts: { type: "array", items: knowledgeConflictSchema } }),
  },
  factHistory: {
    ...query, id: "knowledge.fact.history", openWorld: false, audited: true,
    acts: [{ act: "read", resource: "knowledge.entity" }],
    description: "Returns every bitemporal version of a knowledge fact with valid-time and record-time intervals, values, extraction provenance, and conflict flags, strictly filtered by the caller's current access to each version's sources.",
    input: object({
      factKey: { ...nonempty, maxLength: 256, description: "Canonical fact key identifying the logical fact." },
      factId: { ...nonempty, description: "Optional specific fact version ID whose logical fact history to retrieve." },
      subjectId: { ...nonempty, description: "Optional subject entity ID paired with predicate." },
      predicate: { ...nonempty, description: "Optional predicate paired with subjectId." },
    }, []),
    output: object({ factKey: { type: "string" }, versions: { type: "array", items: bitemporalFactSchema } }),
  },
  listConflicts: {
    ...query, id: "knowledge.conflict.list", openWorld: false,
    acts: [{ act: "read", resource: "knowledge.conflict" }],
    description: "Lists detected knowledge conflicts where multiple sources assert differing values over overlapping valid time, showing only candidate facts whose backing sources the caller may currently read.",
    input: object({
      status: { enum: ["open", "resolved", "all"] },
      entityType: nonempty,
      assignedToMe: { type: "boolean" },
      limit: { type: "integer", minimum: 1, maximum: 200 },
    }, []),
    output: object({ conflicts: { type: "array", items: knowledgeConflictSchema } }),
  },
  resolveConflict: {
    id: "knowledge.conflict.resolve",
    version: 1, module: "knowledge", kind: "command", effect: "write", execution: "inline", idempotent: false, openWorld: false, audited: true,
    requires: { scopes: ["read", "write"] }, channels: ["http", "mcp", "cli"],
    leftOut: { automation: "Resolving conflicting knowledge facts requires a human entity type owner or knowledge administrator decision." },
    acts: [{ act: "edit", resource: "knowledge.conflict" }],
    description: "Resolves an open knowledge conflict as the entity type's owner or a knowledge administrator by selecting the winning fact or recording a reconciled value, closing superseded record intervals without overwriting history.",
    input: object({
      id: { ...nonempty, description: "Identifier of the open knowledge conflict to resolve." },
      winningFactId: { ...nonempty, description: "Optional fact version ID to accept as authoritative, closing conflicting alternatives in record time." },
      resolvedValue: { type: "string", maxLength: 4000, description: "Optional replacement value recorded as a new fact version superseding all conflicting candidates." },
      validFrom: { ...temporalPoint, description: "Optional valid-time start for a replacement value." },
      validTo: { ...nullableTemporalPoint, description: "Optional valid-time exclusive end for a replacement value." },
      note: { type: "string", maxLength: 1000, description: "Optional resolution rationale stored on the resolved conflict." },
    }, ["id"]),
    output: object({ conflict: knowledgeConflictSchema, winningFact: bitemporalFactSchema }, ["conflict"]),
  },
  erasePerson: {
    id: "knowledge.person.erase",
    version: 1, module: "knowledge", kind: "command", effect: "destructive", execution: "inline", idempotent: true, openWorld: false, audited: true,
    requires: { scopes: ["write"] }, channels: ["http", "cli"],
    leftOut: {
      mcp: "Personal knowledge erasure is an explicit compliance request made by the person or an administrator over HTTP or CLI.",
      automation: "Personal knowledge erasure is an explicit compliance request rather than an automated flow step.",
    },
    acts: [{ act: "delete", resource: "knowledge.entity" }],
    description: "Physically deletes every bitemporal version of knowledge facts, relations, exclusions, and orphaned conflicts about or attributed to a person (erasure wins over history) and records a content-free erasure audit entry.",
    input: object({
      userId: { ...nonempty, maxLength: 128, description: "Optional user ID to erase; defaults to the caller, or any member when called by a knowledge or organization administrator." },
      reason: { type: "string", maxLength: 500, description: "Optional compliance erasure reason recorded in the audit log." },
    }, []),
    output: object({
      userId: nonempty, factsDeleted: offset, relationsDeleted: offset, conflictsCleaned: offset, exclusionsDeleted: offset, erasedAt: offset,
    }),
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
  credential: "knowledge.ocrCredential", maxMiB: "knowledge.uploadTextMaxMiB", mode: "knowledge.ocrMode", tier: "knowledge.ocrLocalTier" };

/** Only installations that have never chosen a mode inherit the old remote switch. A reset stays off. */
export function knowledgeOcrMode(mode: EffectiveSetting, version: number, legacyEnabled: boolean) {
  if (!version && mode.source === "default" && legacyEnabled) return "remote";
  return mode.value === "remote" || mode.value === "local" ? mode.value : "off";
}

export const knowledgeOcrTest = { ...query, id: "knowledge.ocr.test", kind: "query", openWorld: true, administrative: true,
  channels: ["http", "cli"], leftOut: administrationLeftOut, acts: [{ act: "read", resource: "knowledge.source", reaches: ["outside"] }],
  description: "Test the selected OCR service for this organization without sending a workspace file.",
  input: object({}), output: object({ state: { enum: ["ready", "not_configured", "unavailable"] } }),
} satisfies CapabilityDefinition;
export const searchBackendSettings = { enabled: "knowledge.openSearchEnabled", address: "knowledge.openSearchUrl", region: "knowledge.openSearchRegion",
  user: "knowledge.openSearchUser", password: "knowledge.openSearchCredential" };
export interface LocalSearchStatus {
  state: "active" | "catching_up" | "fallback_database";
  docs: number;
  lag: number;
  diskBytes: number;
}
export interface KnowledgeSearchBackend { enabled: boolean; configured: boolean; current: boolean; local?: LocalSearchStatus }
export const knowledgeBackendCapabilities = {
  status: { ...query, id: "knowledge.searchbackend.status", openWorld: false, acts: [{ act: "read", resource: "knowledge.source" }],
    description: "Show an organization administrator whether the approved optional OpenSearch ranking service is configured and synchronized. Returns no endpoint or credential.",
    input: object({}), output: object({ enabled: { type: "boolean" }, configured: { type: "boolean" }, current: { type: "boolean" },
      local: object({ state: { enum: ["active", "catching_up", "fallback_database"] }, docs: offset, lag: offset, diskBytes: offset }) }, ["enabled", "configured", "current"]) },
  rebuild: { ...query, id: "knowledge.search.rebuild", kind: "command", effect: "write", openWorld: false, audited: true,
    idempotent: false, requires: { scopes: ["write"] }, acts: [{ act: "edit", resource: "knowledge.source" }],
    description: "Rebuild the local keyword index for the administrator's organization. Searches continue from the database or a current OpenSearch index.",
    input: object({}), output: object({ queued: { type: "boolean" } }) },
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
