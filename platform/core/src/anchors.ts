import type { JsonSchema } from "./capability.ts";
import { FILE_RESOURCE_TYPE } from "./files.ts";
import {
  isPassageAnchor,
  normalizeAnchorQuote,
  passageAnchorSchema,
  QUOTE_CONTEXT_MAX_CHARS,
  type PassageAnchor,
  type PassageAnchorQuote,
} from "./knowledge.ts";
import { conversationRoute, documentRoute, isInternalRoute } from "./navigation.ts";
import { resourceRefSchema, type ResourceRef } from "./resource.ts";

/*
 * Pinned anchors, W3C Web Annotation selector mapping (E.10), anchor resolution contracts (E.8),
 * and the E.12 unmigrated citation shapes inventory.
 *
 * Pure types, schemas, and deterministic helpers shared by page, server, and CLI with zero Node-only imports.
 */

/** W3C Web Annotation Data Model JSON-LD context URI (E.10). */
export const WEB_ANNOTATION_CONTEXT = "http://www.w3.org/ns/anno.jsonld";
/** RFC 8118 PDF fragment identifier profile (`page=<n>`, E.10). */
export const RFC8118_PDF_CONFORMS_TO = "http://tools.ietf.org/rfc/rfc8118";
/** W3C Media Fragments URI 1.0 profile (`t=<startSec>,<endSec>`, E.10). */
export const W3C_MEDIA_FRAGS_CONFORMS_TO = "http://www.w3.org/TR/media-frags/";
/**
 * RFC 7111 `text/csv` fragment identifier profile (`cell=<row>,<col>` / `cell=<r1>,<c1>-<r2>,<c2>`).
 * Borrowed by Open Workspace for multi-sheet spreadsheet cell/range selectors with an explicit note
 * that spreadsheets have no dedicated W3C Web Annotation selector and RFC 7111 syntax is borrowed (E.10).
 */
export const RFC7111_CSV_CONFORMS_TO = "http://tools.ietf.org/rfc/rfc7111";
/** Explicit E.10 note attached to spreadsheet `cell` and `range` `FragmentSelector` mappings. */
export const RFC_7111_BORROWED_NOTE =
  "Spreadsheets have no W3C Web Annotation selector; RFC 7111 text/csv 1-based cell/range fragment syntax is borrowed.";
/** Open Workspace structured fragment profile for workspace-native targets without a dedicated IETF/W3C fragment RFC. */
export const OPEN_WORKSPACE_FRAGMENT_CONFORMS_TO = "https://open-workspace.dev/ns/anchor-fragment/v1";

export interface WebAnnotationTextPositionSelector {
  type: "TextPositionSelector";
  start: number;
  end: number;
}

export interface WebAnnotationTextQuoteSelector {
  type: "TextQuoteSelector";
  exact: string;
  prefix?: string;
  suffix?: string;
}

export interface WebAnnotationFragmentSelector {
  type: "FragmentSelector";
  value: string;
  conformsTo?: string;
  /** Optional specification note, e.g. documenting RFC 7111 borrowed syntax for multi-sheet spreadsheets. */
  note?: string;
}

export type WebAnnotationSelector =
  | WebAnnotationTextPositionSelector
  | WebAnnotationTextQuoteSelector
  | WebAnnotationFragmentSelector;

export interface WebAnnotationTimeState {
  type: "TimeState";
  sourceDate?: string;
  revision?: string;
}

export interface WebAnnotationSpecificResource {
  type: "SpecificResource";
  source: string;
  revision?: string;
  state?: WebAnnotationTimeState;
  selector?: WebAnnotationSelector | WebAnnotationSelector[];
}

export type WebAnnotationTarget = string | WebAnnotationSpecificResource;

/** A workspace resource pinned to an exact `PassageAnchor` and optional source revision (E.8). */
export interface PinnedAnchor {
  resource: ResourceRef;
  anchor: PassageAnchor;
  /** Pinned revision or version identifier seen when the evidence or material was recorded. */
  revision?: string;
}

export const ANCHOR_RESOLUTION_STATUSES = [
  "exact",
  "moved",
  "changed_readonly",
  "unavailable",
] as const;
export type AnchorResolutionStatus = (typeof ANCHOR_RESOLUTION_STATUSES)[number];

export const ANCHOR_UNAVAILABLE_REASONS = [
  "deleted",
  "unreadable",
  "version_not_retained",
  "not_found",
] as const;
export type AnchorUnavailableReason = (typeof ANCHOR_UNAVAILABLE_REASONS)[number];

export interface AnchorResolutionResult {
  status: AnchorResolutionStatus;
  pinned: PinnedAnchor;
  /** Current or historical anchor to navigate to when `status` is `exact`, `moved`, or `changed_readonly`. */
  resolvedAnchor?: PassageAnchor;
  /** Revision inspected or matched by the resolver. */
  resolvedRevision?: string;
  /** Current live revision of the underlying resource when readable. */
  currentRevision?: string;
  /** Matched text excerpt when resolved against text-bearing content. */
  matchedText?: string;
  /** Machine-readable reason when `status === "unavailable"` (canonical E.8 field). */
  reason?: AnchorUnavailableReason;
  /** Alias of `reason` kept identically populated when `status === "unavailable"`. */
  unavailableReason?: AnchorUnavailableReason;
  /** Optional human-readable note explaining movement, read-only fallback, or unavailability. */
  message?: string;
}

/** Live inspection output provided by a resource module hook under the caller's current ACLs. */
export interface AnchorTargetInspection {
  exists: boolean;
  readable: boolean;
  currentRevision?: string;
  /** Verbatim text found at the pinned location in the current revision, if still present. */
  textAtPinned?: string;
  /** Full current text (or container text) for quote-based re-anchoring when offsets drifted. */
  currentText?: string;
  /** Whether a non-text or structural target (cell, slide, chart, baseRecord, calendarEvent, etc.) still exists. */
  structuralMatch?: boolean;
  /** Optional re-anchored location computed by a domain-specific resolver when the target moved. */
  movedAnchor?: PassageAnchor;
  /** Whether the pinned historical revision is still retained and readable as read-only fallback. */
  pinnedRevisionRetained?: boolean;
  /** Excerpt from the pinned historical revision when retained. */
  pinnedRevisionText?: string;
}

export interface AnchorResolutionHooks {
  /**
   * Rights-first live ACL check executed BEFORE any existence check, quote search, or historical fallback (E.8).
   * When provided and returning `false`, `resolvePinnedAnchor` immediately returns
   * `{ status: "unavailable", reason: "unreadable" }` without calling `isDeleted` or `inspect`.
   */
  canRead?(pinned: PinnedAnchor): Promise<boolean> | boolean;
  /**
   * Optional live deletion check executed only after `canRead` allows access.
   * When `true` and no retained pinned revision exists, resolution returns `{ status: "unavailable", reason: "deleted" }`.
   */
  isDeleted?(pinned: PinnedAnchor): Promise<boolean> | boolean;
  /**
   * Inspects the target resource under the caller's current read permissions.
   * Must enforce live ACLs before returning any text or revision metadata.
   */
  inspect(pinned: PinnedAnchor): Promise<AnchorTargetInspection>;
}

/** E.12 Unmigrated Citation Shapes Inventory entry tracked until every module migrates onto unified contracts. */
export interface LegacyCitationShapeEntry {
  readonly name: string;
  readonly path: string;
  readonly targetContract: "PinnedAnchor" | "EvidenceProvenance" | "EvidenceItem";
  readonly notes: string;
}

/**
 * Exact 10 pre-BP85 citation and provenance shapes named in Z.17 E.12.
 * BP86's CI check verifies this inventory only shrinks as existing modules migrate.
 */
export const LEGACY_CITATION_SHAPES: readonly LegacyCitationShapeEntry[] = [
  {
    name: "PendingChangeProvenance",
    path: "platform/core/src/pending-changes.ts",
    targetContract: "EvidenceProvenance",
    notes: "BP60 pending-change provenance metadata",
  },
  {
    name: "PlaceMemoryProvenance",
    path: "platform/core/src/place-memory.ts",
    targetContract: "EvidenceProvenance",
    notes: "Place memory write provenance metadata",
  },
  {
    name: "OutsideConnectionCitation",
    path: "platform/core/src/outside-connections.ts",
    targetContract: "PinnedAnchor",
    notes: "BP66 outside connection read citation",
  },
  {
    name: "ResearchCitation",
    path: "platform/core/src/outside-connections.ts",
    targetContract: "PinnedAnchor",
    notes: "Copilot research report citation",
  },
  {
    name: "CallSourceCitation",
    path: "platform/core/src/call-agent.ts",
    targetContract: "PinnedAnchor",
    notes: "Live call agent answer source citation",
  },
  {
    name: "NotebookCitation",
    path: "platform/core/src/knowledge.ts",
    targetContract: "PinnedAnchor",
    notes: "BP35 research notebook inline citation",
  },
  {
    name: "PdfCitation",
    path: "platform/core/src/drive-ai.ts",
    targetContract: "PinnedAnchor",
    notes: "Drive PDF ask/summarize page citation",
  },
  {
    name: "PassageEvidence",
    path: "platform/core/src/call-artifacts.ts",
    targetContract: "EvidenceProvenance",
    notes: "ASR transcript segment recognizer evidence",
  },
  {
    name: "AttentionEvidence",
    path: "platform/core/src/attention.ts",
    targetContract: "EvidenceItem",
    notes: "BP62 Detail Panel evidence row",
  },
  {
    name: "IncidentEvidenceItem",
    path: "platform/core/src/aiops.ts",
    targetContract: "EvidenceItem",
    notes: "BP63 AIOps correlated incident evidence row",
  },
] as const;

// Runtime JSON Schemas

export const webAnnotationSelectorSchema: JsonSchema = {
  oneOf: [
    {
      type: "object",
      additionalProperties: false,
      required: ["type", "start", "end"],
      properties: {
        type: { const: "TextPositionSelector" },
        start: { type: "integer", minimum: 0 },
        end: { type: "integer", minimum: 0 },
      },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["type", "exact"],
      properties: {
        type: { const: "TextQuoteSelector" },
        exact: { type: "string", minLength: 1, maxLength: 4000 },
        prefix: { type: "string", maxLength: 32 },
        suffix: { type: "string", maxLength: 32 },
      },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["type", "value"],
      properties: {
        type: { const: "FragmentSelector" },
        value: { type: "string", minLength: 1 },
        conformsTo: { type: "string", minLength: 1 },
        note: { type: "string" },
      },
    },
  ],
};

export const webAnnotationSpecificResourceSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["type", "source"],
  properties: {
    type: { const: "SpecificResource" },
    source: { type: "string", minLength: 1 },
    revision: { type: "string", minLength: 1, maxLength: 200 },
    state: {
      type: "object",
      additionalProperties: false,
      required: ["type"],
      properties: {
        type: { const: "TimeState" },
        sourceDate: { type: "string" },
        revision: { type: "string", minLength: 1, maxLength: 200 },
      },
    },
    selector: {
      oneOf: [
        webAnnotationSelectorSchema,
        { type: "array", minItems: 1, items: webAnnotationSelectorSchema },
      ],
    },
  },
};

export const webAnnotationTargetSchema: JsonSchema = {
  oneOf: [
    { type: "string", minLength: 1 },
    webAnnotationSpecificResourceSchema,
  ],
};

export const pinnedAnchorSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["resource", "anchor"],
  properties: {
    resource: resourceRefSchema,
    anchor: passageAnchorSchema,
    revision: { type: "string", minLength: 1, maxLength: 200 },
  },
};

export const anchorResolutionResultSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["status", "pinned"],
  properties: {
    status: { type: "string", enum: [...ANCHOR_RESOLUTION_STATUSES] },
    pinned: pinnedAnchorSchema,
    resolvedAnchor: passageAnchorSchema,
    resolvedRevision: { type: "string", minLength: 1, maxLength: 200 },
    currentRevision: { type: "string", minLength: 1, maxLength: 200 },
    matchedText: { type: "string" },
    reason: { type: "string", enum: [...ANCHOR_UNAVAILABLE_REASONS] },
    unavailableReason: { type: "string", enum: [...ANCHOR_UNAVAILABLE_REASONS] },
    message: { type: "string" },
  },
};

// Pure helpers

const RESOURCE_TYPE_PATTERN = /^[a-z][a-z0-9]*\.[a-z][a-zA-Z0-9]*$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isResourceRefValue(value: unknown): value is ResourceRef {
  if (!isPlainRecord(value)) return false;
  for (const key of Object.keys(value)) {
    if (key !== "workspace" && key !== "type" && key !== "id" && key !== "source") return false;
  }
  if (typeof value.workspace !== "string" || value.workspace.length > 200) return false;
  if (typeof value.type !== "string" || !RESOURCE_TYPE_PATTERN.test(value.type)) return false;
  if (typeof value.id !== "string" || value.id.length === 0 || value.id.length > 200) return false;
  if (value.source !== undefined) {
    if (!isPlainRecord(value.source)) return false;
    for (const key of Object.keys(value.source)) {
      if (key !== "connection" && key !== "id") return false;
    }
    if (typeof value.source.connection !== "string" || typeof value.source.id !== "string") return false;
  }
  return true;
}

/** Runtime validator matching `pinnedAnchorSchema`. */
export function isPinnedAnchor(value: unknown): value is PinnedAnchor {
  if (!isPlainRecord(value)) return false;
  for (const key of Object.keys(value)) {
    if (key !== "resource" && key !== "anchor" && key !== "revision") return false;
  }
  if (!isResourceRefValue(value.resource)) return false;
  if (!isPassageAnchor(value.anchor)) return false;
  if (value.revision !== undefined && (typeof value.revision !== "string" || value.revision.length === 0 || value.revision.length > 200)) {
    return false;
  }
  return true;
}

function toTextQuoteSelector(quote?: PassageAnchorQuote): WebAnnotationTextQuoteSelector | undefined {
  const normalized = normalizeAnchorQuote(quote);
  if (!normalized) return undefined;
  return {
    type: "TextQuoteSelector",
    exact: normalized.exact,
    ...(normalized.prefix !== undefined ? { prefix: normalized.prefix } : {}),
    ...(normalized.suffix !== undefined ? { suffix: normalized.suffix } : {}),
  };
}

function formatMediaSeconds(ms: number): string {
  const seconds = Math.max(0, ms) / 1000;
  return Number.isInteger(seconds) ? String(seconds) : Number(seconds.toFixed(3)).toString();
}

function buildSpecificResource(
  source: string,
  selectors: WebAnnotationSelector[],
  revision?: string,
): WebAnnotationSpecificResource {
  const target: WebAnnotationSpecificResource = {
    type: "SpecificResource",
    source,
    ...(revision ? { revision, state: { type: "TimeState", revision } } : {}),
  };
  if (selectors.length === 1) {
    target.selector = selectors[0];
  } else if (selectors.length > 1) {
    target.selector = selectors;
  }
  return target;
}

/**
 * Projects any of the 19 `PassageAnchor` kinds into a W3C Web Annotation `SpecificResource` target (E.10).
 * Uses RFC 8118 for PDF pages, W3C Media Fragments for audio/video/transcript spans, borrowed RFC 7111
 * cell/range syntax (with an explicit sheet note) for spreadsheets, and W3C `TextPositionSelector` /
 * `TextQuoteSelector` for text-bearing anchors.
 */
export function toWebAnnotationTarget(
  resourceUri: string,
  anchor: PassageAnchor,
  revision?: string,
): WebAnnotationTarget {
  // E.10: Whole-resource targets (`file` and `source`) map to the resource IRI itself with no
  // sub-resource selector (or a `SpecificResource` with `TimeState` and no `selector` when pinned to a revision).
  if (anchor.kind === "file" || anchor.kind === "source") {
    return revision ? buildSpecificResource(resourceUri, [], revision) : resourceUri;
  }

  const selectors: WebAnnotationSelector[] = [];
  let targetSource = resourceUri;

  switch (anchor.kind) {
    case "paragraph": {
      const quoteSel = toTextQuoteSelector(anchor.quote);
      const start = Math.max(0, Math.floor(anchor.start));
      const end = Math.max(start, start + (quoteSel ? quoteSel.exact.length : 0));
      selectors.push({
        type: "TextPositionSelector",
        start,
        end,
      });
      if (anchor.segmentId) {
        selectors.push({
          type: "FragmentSelector",
          value: `segment=${encodeURIComponent(anchor.segmentId)}`,
          conformsTo: OPEN_WORKSPACE_FRAGMENT_CONFORMS_TO,
        });
      }
      if (quoteSel) selectors.push(quoteSel);
      break;
    }
    case "cell": {
      targetSource = `${resourceUri}#sheet=${encodeURIComponent(anchor.sheetId)}`;
      const row1 = anchor.row + 1;
      const col1 = anchor.column + 1;
      selectors.push({
        type: "FragmentSelector",
        value: `cell=${row1},${col1}`,
        conformsTo: RFC7111_CSV_CONFORMS_TO,
        note: RFC_7111_BORROWED_NOTE,
      });
      const quoteSel = toTextQuoteSelector(anchor.quote);
      if (quoteSel) selectors.push(quoteSel);
      break;
    }
    case "range": {
      targetSource = `${resourceUri}#sheet=${encodeURIComponent(anchor.sheetId)}`;
      const r1 = anchor.startRow + 1;
      const c1 = anchor.startColumn + 1;
      const r2 = anchor.endRow + 1;
      const c2 = anchor.endColumn + 1;
      selectors.push({
        type: "FragmentSelector",
        value: `cell=${r1},${c1}-${r2},${c2}`,
        conformsTo: RFC7111_CSV_CONFORMS_TO,
        note: RFC_7111_BORROWED_NOTE,
      });
      break;
    }
    case "chart":
      selectors.push({
        type: "FragmentSelector",
        value: `chart=${encodeURIComponent(anchor.sheetId)}/${encodeURIComponent(anchor.chartId)}`,
        conformsTo: OPEN_WORKSPACE_FRAGMENT_CONFORMS_TO,
      });
      break;
    case "comment": {
      selectors.push({
        type: "FragmentSelector",
        value: `comment=${encodeURIComponent(anchor.subUnitId)}/${encodeURIComponent(anchor.threadId)}/${encodeURIComponent(anchor.commentId)}`,
        conformsTo: OPEN_WORKSPACE_FRAGMENT_CONFORMS_TO,
      });
      const quoteSel = toTextQuoteSelector(anchor.quote);
      if (quoteSel) selectors.push(quoteSel);
      break;
    }
    case "baseRecord":
      selectors.push({
        type: "FragmentSelector",
        value: `baseRecord=${encodeURIComponent(anchor.tableId)}/${encodeURIComponent(anchor.recordId)}`,
        conformsTo: OPEN_WORKSPACE_FRAGMENT_CONFORMS_TO,
      });
      break;
    case "boardElement":
      selectors.push({
        type: "FragmentSelector",
        value: `boardElement=${anchor.pageId ? `${encodeURIComponent(anchor.pageId)}/` : ""}${encodeURIComponent(anchor.elementId)}`,
        conformsTo: OPEN_WORKSPACE_FRAGMENT_CONFORMS_TO,
      });
      break;
    case "page":
      selectors.push({
        type: "FragmentSelector",
        value: `page=${anchor.page}`,
        conformsTo: RFC8118_PDF_CONFORMS_TO,
      });
      break;
    case "slide":
      selectors.push({
        type: "FragmentSelector",
        value: `slide=${encodeURIComponent(anchor.slideId)}${anchor.elementId ? `/${encodeURIComponent(anchor.elementId)}` : ""}`,
        conformsTo: OPEN_WORKSPACE_FRAGMENT_CONFORMS_TO,
      });
      break;
    case "message": {
      selectors.push({
        type: "FragmentSelector",
        value: `conversation=${encodeURIComponent(anchor.conversation)}${anchor.thread ? `&thread=${encodeURIComponent(anchor.thread)}` : ""}`,
        conformsTo: OPEN_WORKSPACE_FRAGMENT_CONFORMS_TO,
      });
      const quoteSel = toTextQuoteSelector(anchor.quote);
      if (quoteSel) selectors.push(quoteSel);
      break;
    }
    case "minutes": {
      selectors.push({
        type: "FragmentSelector",
        value: `t=${formatMediaSeconds(anchor.startMs)},${formatMediaSeconds(anchor.endMs)}`,
        conformsTo: W3C_MEDIA_FRAGS_CONFORMS_TO,
      });
      const quoteSel = toTextQuoteSelector(anchor.quote);
      if (quoteSel) selectors.push(quoteSel);
      break;
    }
    case "mailPart": {
      const quoteSel = toTextQuoteSelector(anchor.quote);
      const start = Math.max(0, Math.floor(anchor.startOffset));
      const end = Math.max(start, start + (quoteSel ? quoteSel.exact.length : 0));
      selectors.push({
        type: "TextPositionSelector",
        start,
        end,
      });
      selectors.push({
        type: "FragmentSelector",
        value: `mailPart=${encodeURIComponent(anchor.mailboxId)}/${encodeURIComponent(anchor.messageId)}/${encodeURIComponent(anchor.mimePart)}`,
        conformsTo: OPEN_WORKSPACE_FRAGMENT_CONFORMS_TO,
      });
      if (quoteSel) selectors.push(quoteSel);
      break;
    }
    case "transcriptSegment": {
      selectors.push({
        type: "FragmentSelector",
        value: `t=${formatMediaSeconds(anchor.startMs)},${formatMediaSeconds(anchor.endMs)}`,
        conformsTo: W3C_MEDIA_FRAGS_CONFORMS_TO,
      });
      const quoteSel = toTextQuoteSelector(anchor.quote);
      if (quoteSel) selectors.push(quoteSel);
      break;
    }
    case "calendarEvent":
      selectors.push({
        type: "FragmentSelector",
        value: `calendarEvent=${encodeURIComponent(anchor.calendarId)}/${encodeURIComponent(anchor.eventId)}${anchor.occurrence ? `/${encodeURIComponent(anchor.occurrence)}` : ""}`,
        conformsTo: OPEN_WORKSPACE_FRAGMENT_CONFORMS_TO,
      });
      break;
    case "task":
      selectors.push({
        type: "FragmentSelector",
        value: `task=${encodeURIComponent(anchor.listId)}/${encodeURIComponent(anchor.taskId)}`,
        conformsTo: OPEN_WORKSPACE_FRAGMENT_CONFORMS_TO,
      });
      break;
    case "outsideRecord":
      selectors.push({
        type: "FragmentSelector",
        value: `outsideRecord=${encodeURIComponent(anchor.connectionId)}/${encodeURIComponent(anchor.recordId)}${anchor.field ? `#${encodeURIComponent(anchor.field)}` : ""}`,
        conformsTo: OPEN_WORKSPACE_FRAGMENT_CONFORMS_TO,
      });
      break;
    case "decision":
      selectors.push({
        type: "FragmentSelector",
        value: `decision=${encodeURIComponent(anchor.decisionId)}${anchor.optionId ? `/option/${encodeURIComponent(anchor.optionId)}` : ""}${anchor.version !== undefined ? `/v${anchor.version}` : ""}`,
        conformsTo: OPEN_WORKSPACE_FRAGMENT_CONFORMS_TO,
      });
      break;
    default: {
      const _exhaustive: never = anchor;
      return _exhaustive;
    }
  }

  return buildSpecificResource(targetSource, selectors, revision);
}

/** A match returned by `findQuoteInText` with UTF-16 offsets and disambiguation score (E.8). */
export interface QuoteMatch {
  start: number;
  end: number;
  exact: string;
  score: number;
}

/** Extracts and normalizes the optional `quote` on any text-bearing `PassageAnchor` kind. */
export function anchorQuoteOf(anchor: PassageAnchor): PassageAnchorQuote | undefined {
  switch (anchor.kind) {
    case "paragraph":
    case "cell":
    case "comment":
    case "message":
    case "mailPart":
    case "transcriptSegment":
    case "minutes":
      return normalizeAnchorQuote(anchor.quote);
    default:
      return undefined;
  }
}

/** Maximum candidate occurrences scored during partial-context quote disambiguation (E.8). */
export const MAX_QUOTE_CANDIDATES = 256;

const normalizeLineEndings = (value: string) => value.replace(/\r\n|\r/gu, "\n");

function scoreQuoteContext(
  text: string,
  idx: number,
  exactLength: number,
  prefixPoints: readonly string[],
  prefixUnitBound: number,
  suffixPoints: readonly string[],
  suffixUnitBound: number,
): number {
  let score = 0;
  if (prefixPoints.length > 0) {
    const before = Array.from(normalizeLineEndings(text.slice(Math.max(0, idx - prefixUnitBound), idx)));
    const limit = Math.min(before.length, prefixPoints.length);
    let matched = 0;
    while (matched < limit && before[before.length - 1 - matched] === prefixPoints[prefixPoints.length - 1 - matched]) {
      matched++;
    }
    score += matched;
    if (matched === prefixPoints.length) score += prefixPoints.length;
  }
  if (suffixPoints.length > 0) {
    const afterStart = idx + exactLength;
    const after = Array.from(normalizeLineEndings(text.slice(afterStart, afterStart + suffixUnitBound)));
    const limit = Math.min(after.length, suffixPoints.length);
    let matched = 0;
    while (matched < limit && after[matched] === suffixPoints[matched]) {
      matched++;
    }
    score += matched;
    if (matched === suffixPoints.length) score += suffixPoints.length;
  }
  return score;
}

/**
 * Pure quote-search helper for E.8 re-anchoring. Locates `quote.exact` in `text`, disambiguating
 * repeated occurrences by scoring adjacent `prefix` and `suffix` context (up to 32 code points each)
 * in O(1) space with CRLF/CR normalization, Unicode code-point comparison, fast full-context scan,
 * early exit on maximum context score, and a strict `MAX_QUOTE_CANDIDATES` cap on partial-context scoring.
 */
export function findQuoteInText(text: string, quote: PassageAnchorQuote | undefined): QuoteMatch | undefined {
  const normalized = normalizeAnchorQuote(quote);
  if (!normalized || !text) return undefined;

  const normPrefix = normalized.prefix ? normalizeLineEndings(normalized.prefix) : "";
  const normSuffix = normalized.suffix ? normalizeLineEndings(normalized.suffix) : "";
  if (!normPrefix && !normSuffix) {
    const first = text.indexOf(normalized.exact);
    if (first === -1) return undefined;
    return {
      start: first,
      end: first + normalized.exact.length,
      exact: normalized.exact,
      score: 0,
    };
  }

  const prefixPoints = normPrefix ? Array.from(normPrefix) : [];
  const suffixPoints = normSuffix ? Array.from(normSuffix) : [];
  const maxPossibleScore = prefixPoints.length * 2 + suffixPoints.length * 2;

  // Fast path: locate a verbatim `prefix + exact + suffix` match in a single native scan.
  const fullNeedle = `${normPrefix}${normalized.exact}${normSuffix}`;
  const fullIdx = text.indexOf(fullNeedle);
  if (fullIdx !== -1) {
    const start = fullIdx + normPrefix.length;
    return {
      start,
      end: start + normalized.exact.length,
      exact: normalized.exact,
      score: maxPossibleScore,
    };
  }

  // Bound local context slices to 2x length (covering worst-case `\n` -> `\r\n` expansion).
  const prefixUnitBound = normPrefix.length * 2;
  const suffixUnitBound = normSuffix.length * 2;

  let bestIndex = -1;
  let bestScore = -1;
  let inspected = 0;
  let cursor = 0;
  while (cursor <= text.length && inspected < MAX_QUOTE_CANDIDATES) {
    const idx = text.indexOf(normalized.exact, cursor);
    if (idx === -1) break;
    inspected++;
    const score = scoreQuoteContext(
      text,
      idx,
      normalized.exact.length,
      prefixPoints,
      prefixUnitBound,
      suffixPoints,
      suffixUnitBound,
    );
    if (score > bestScore) {
      bestScore = score;
      bestIndex = idx;
      if (bestScore === maxPossibleScore) break;
    }
    cursor = idx + 1;
  }

  if (bestIndex === -1) return undefined;
  return {
    start: bestIndex,
    end: bestIndex + normalized.exact.length,
    exact: normalized.exact,
    score: bestScore,
  };
}

function locateQuoteOffset(text: string, quote: PassageAnchorQuote): number | undefined {
  return findQuoteInText(text, quote)?.start;
}

function unavailableResult(
  pinned: PinnedAnchor,
  reason: AnchorUnavailableReason,
  message: string,
  currentRevision?: string,
): AnchorResolutionResult {
  return {
    status: "unavailable",
    pinned,
    ...(currentRevision !== undefined ? { currentRevision } : {}),
    reason,
    unavailableReason: reason,
    message,
  };
}

/**
 * Resolves a `PinnedAnchor` against live resource inspection hooks under the caller's permissions (E.8).
 * Enforces `hooks.canRead` (and `inspection.readable`) FIRST before any existence check, quote search,
 * or read-only historical revision fallback, then distinguishes `exact`, `moved`, `changed_readonly`,
 * and `unavailable` (`unreadable`, `deleted`, `version_not_retained`, `not_found`).
 */
export async function resolvePinnedAnchor(
  pinned: PinnedAnchor,
  hooks: AnchorResolutionHooks,
): Promise<AnchorResolutionResult> {
  // Step 0 (E.8 rights-first): NEVER disclose existence, moved offsets, or historical revisions to unauthorized callers.
  let canReadVerified = false;
  if (hooks.canRead) {
    const allowed = await hooks.canRead(pinned);
    if (!allowed) {
      return unavailableResult(
        pinned,
        "unreadable",
        "You do not currently have permission to read the pinned source.",
      );
    }
    canReadVerified = true;
  }

  // Only invoke `isDeleted` pre-inspect when `canRead` already authorized the caller; otherwise verify `inspection.readable` first.
  let deletedByHook: boolean | undefined;
  if (canReadVerified && hooks.isDeleted) {
    deletedByHook = await hooks.isDeleted(pinned);
    if (deletedByHook === true && !pinned.revision) {
      return unavailableResult(pinned, "deleted", "The pinned source no longer exists.");
    }
  }

  const inspection = await hooks.inspect(pinned);
  // Always evaluate readability before existence to prevent existence/deletion side-channel leaks.
  if (!inspection.readable) {
    return unavailableResult(
      pinned,
      "unreadable",
      "You do not currently have permission to read the pinned source.",
    );
  }

  if (!canReadVerified && hooks.isDeleted) {
    deletedByHook = await hooks.isDeleted(pinned);
  }

  const isDeleted = deletedByHook === true || !inspection.exists;
  if (isDeleted) {
    if (pinned.revision && inspection.pinnedRevisionRetained) {
      return {
        status: "changed_readonly",
        pinned,
        resolvedAnchor: pinned.anchor,
        resolvedRevision: pinned.revision,
        ...(inspection.currentRevision !== undefined ? { currentRevision: inspection.currentRevision } : {}),
        ...(inspection.pinnedRevisionText !== undefined ? { matchedText: inspection.pinnedRevisionText } : {}),
        message: "The source was deleted; showing the retained pinned historical revision read-only.",
      };
    }
    return unavailableResult(pinned, "deleted", "The pinned source no longer exists.");
  }

  // Step 1: exact location / revision match.
  const quote = anchorQuoteOf(pinned.anchor);
  const sameRevision = Boolean(
    pinned.revision && inspection.currentRevision && pinned.revision === inspection.currentRevision,
  );
  const textMismatch = quote !== undefined
    && inspection.textAtPinned !== undefined
    && inspection.textAtPinned !== quote.exact;
  const exactTextMatch = quote !== undefined
    && inspection.textAtPinned !== undefined
    && inspection.textAtPinned === quote.exact;

  if (
    inspection.structuralMatch !== false
    && !textMismatch
    && (
      exactTextMatch
      || (sameRevision && (quote === undefined || inspection.textAtPinned === undefined))
      || (quote === undefined && inspection.structuralMatch === true)
    )
  ) {
    return {
      status: "exact",
      pinned,
      resolvedAnchor: pinned.anchor,
      resolvedRevision: inspection.currentRevision ?? pinned.revision,
      ...(inspection.currentRevision !== undefined ? { currentRevision: inspection.currentRevision } : {}),
      ...(inspection.textAtPinned !== undefined ? { matchedText: inspection.textAtPinned } : {}),
    };
  }

  // Step 2: moved / quote-based re-anchoring.
  if (inspection.movedAnchor) {
    return {
      status: "moved",
      pinned,
      resolvedAnchor: inspection.movedAnchor,
      resolvedRevision: inspection.currentRevision ?? pinned.revision,
      ...(inspection.currentRevision !== undefined ? { currentRevision: inspection.currentRevision } : {}),
      ...(quote ? { matchedText: quote.exact } : {}),
      message: "The pinned passage moved in a newer revision and was re-anchored.",
    };
  }

  if (quote && typeof inspection.currentText === "string") {
    const offset = locateQuoteOffset(inspection.currentText, quote);
    if (offset !== undefined) {
      let resolvedAnchor: PassageAnchor = pinned.anchor;
      if (pinned.anchor.kind === "paragraph") {
        resolvedAnchor = { ...pinned.anchor, start: offset, quote };
      } else if (pinned.anchor.kind === "mailPart") {
        resolvedAnchor = { ...pinned.anchor, startOffset: offset, quote };
      }
      return {
        status: "moved",
        pinned,
        resolvedAnchor,
        resolvedRevision: inspection.currentRevision ?? pinned.revision,
        ...(inspection.currentRevision !== undefined ? { currentRevision: inspection.currentRevision } : {}),
        matchedText: quote.exact,
        message: "The pinned quote was located at a new offset in the current revision.",
      };
    }
  }

  // Step 3: changed source -> read-only historical revision fallback or version_not_retained.
  if (pinned.revision) {
    if (inspection.pinnedRevisionRetained) {
      return {
        status: "changed_readonly",
        pinned,
        resolvedAnchor: pinned.anchor,
        resolvedRevision: pinned.revision,
        ...(inspection.currentRevision !== undefined ? { currentRevision: inspection.currentRevision } : {}),
        ...(inspection.pinnedRevisionText !== undefined ? { matchedText: inspection.pinnedRevisionText } : {}),
        message: "The current revision changed; showing the pinned historical revision read-only.",
      };
    }
    if (inspection.pinnedRevisionRetained === false) {
      return unavailableResult(
        pinned,
        "version_not_retained",
        "The pinned historical revision is no longer retained.",
        inspection.currentRevision,
      );
    }
  }

  return unavailableResult(
    pinned,
    "not_found",
    "The pinned location could not be found in the current source.",
    inspection.currentRevision,
  );
}

const URL_QUOTE_EXACT_MAX_CHARS = 240;

function capAnchorUrlQuote(quote: PassageAnchorQuote | undefined): PassageAnchorQuote | undefined {
  const normalized = normalizeAnchorQuote(quote);
  if (!normalized) return undefined;
  const chars = [...normalized.exact];
  if (chars.length <= URL_QUOTE_EXACT_MAX_CHARS) return normalized;
  const exact = chars.slice(0, URL_QUOTE_EXACT_MAX_CHARS).join("");
  const trailing = chars.slice(URL_QUOTE_EXACT_MAX_CHARS, URL_QUOTE_EXACT_MAX_CHARS + QUOTE_CONTEXT_MAX_CHARS).join("");
  return normalizeAnchorQuote({
    exact,
    ...(normalized.prefix ? { prefix: normalized.prefix } : {}),
    ...(trailing ? { suffix: trailing } : normalized.suffix ? { suffix: normalized.suffix } : {}),
  });
}

function appendQuoteParams(params: URLSearchParams, quote: PassageAnchorQuote | undefined): boolean {
  const capped = capAnchorUrlQuote(quote);
  if (!capped) return false;
  params.set("quote", capped.exact);
  if (capped.prefix) params.set("prefix", capped.prefix);
  if (capped.suffix) params.set("suffix", capped.suffix);
  return true;
}

/**
 * Canonical internal hash URL for any workspace `PassageAnchor` + `ResourceRef` pair (Z.17 E.8, E.9).
 * Matches module-level navigation routes for Mail (`mailPart`), Meet (`transcriptSegment`),
 * Calendar (`calendarEvent`), Tasks (`task`), Chat (`message`), Minutes (`minutes`), Decisions (`decision`),
 * and Office/Drive files (`drive.file`, preserving bounded `?quote=` context for re-anchoring).
 */
export function passageAnchorHref(
  resource: ResourceRef,
  anchor: PassageAnchor,
  options?: {
    passageId?: string;
    revision?: string;
    nativeRevision?: number | string;
    docVersion?: number | string;
    viewSnapshot?: boolean;
  },
): string | undefined {
  const passageId = options?.passageId?.trim() || undefined;
  const revision = options?.revision?.trim() || undefined;
  const nativeRevision = options?.nativeRevision !== undefined ? String(options.nativeRevision).trim() || undefined : undefined;
  const docVersion = options?.docVersion !== undefined ? String(options.docVersion).trim() || undefined : undefined;

  if (anchor.kind === "minutes" || anchor.kind === "source") {
    return anchor.href.startsWith("#") && isInternalRoute(anchor.href.slice(1)) ? anchor.href : undefined;
  }
  if (anchor.kind === "message") {
    return "#" + conversationRoute(anchor.conversation, anchor.thread, resource.id);
  }
  if (anchor.kind === "mailPart") {
    const params = new URLSearchParams();
    if (anchor.mailboxId) params.set("mailbox", anchor.mailboxId);
    params.set("part", anchor.mimePart);
    params.set("offset", String(Math.max(0, Math.floor(anchor.startOffset))));
    appendQuoteParams(params, anchor.quote);
    if (revision) params.set("revision", revision);
    return `#/mail/message/${encodeURIComponent(anchor.messageId)}?${params.toString()}`;
  }
  if (anchor.kind === "transcriptSegment") {
    const transcriptId = resource.type === "transcription.transcript" && resource.id.trim() ? resource.id.trim() : undefined;
    const params = new URLSearchParams();
    if (transcriptId) {
      params.set("segment", anchor.segmentId);
      params.set("callId", anchor.callId);
    }
    params.set("startMs", String(Math.max(0, Math.round(anchor.startMs))));
    params.set("endMs", String(Math.max(Math.round(anchor.startMs), Math.round(anchor.endMs))));
    appendQuoteParams(params, anchor.quote);
    if (passageId) params.set("passage", passageId);
    if (transcriptId) {
      return `#/meet/transcript/${encodeURIComponent(transcriptId)}/${encodeURIComponent(anchor.transcriptRevision)}?${params.toString()}`;
    }
    return `#/meet/transcript-anchor/${encodeURIComponent(anchor.callId)}/${encodeURIComponent(anchor.transcriptRevision)}/${encodeURIComponent(anchor.segmentId)}?${params.toString()}`;
  }
  if (anchor.kind === "calendarEvent") {
    const occ = anchor.occurrence?.trim();
    const date = occ && /^\d{4}-\d{2}-\d{2}/.test(occ) ? occ.slice(0, 10) : undefined;
    const params = new URLSearchParams();
    params.set("event", anchor.eventId);
    params.set("calendar", anchor.calendarId);
    if (anchor.occurrence) {
      params.set("occurrence", anchor.occurrence);
      params.set("start", anchor.occurrence);
    }
    if (passageId) params.set("passage", passageId);
    params.set("anchor", "1");
    const base = date ? `#/calendar/day/${date}` : "#/calendar";
    return `${base}?${params.toString()}`;
  }
  if (anchor.kind === "task") {
    const params = new URLSearchParams();
    params.set("list", anchor.listId);
    params.set("anchor", "1");
    if (passageId) params.set("passage", passageId);
    return `#/calendar/tasks/item/${encodeURIComponent(anchor.taskId)}?${params.toString()}`;
  }
  if (anchor.kind === "decision") {
    return `#/decisions/${encodeURIComponent(anchor.decisionId)}`;
  }
  if (anchor.kind === "outsideRecord") {
    const params = new URLSearchParams();
    params.set("connection", anchor.connectionId);
    params.set("record", anchor.recordId);
    if (anchor.field) params.set("field", anchor.field);
    if (passageId) params.set("passage", passageId);
    if (revision) params.set("revision", revision);
    params.set("anchor", "1");
    return `#/flows/external-ref?${params.toString()}`;
  }
  if (resource.type === FILE_RESOURCE_TYPE) {
    const params = new URLSearchParams();
    if (passageId) params.set("passage", passageId);
    if (revision) params.set("revision", revision);
    const derivedNative = nativeRevision
      ?? (revision && /^collab:(\d+)/.exec(revision)?.[1])
      ?? (revision && /^rev:(\d+)$/.exec(revision)?.[1])
      ?? undefined;
    if (derivedNative) params.set("nativeRevision", derivedNative);
    if (docVersion) params.set("docVersion", docVersion);
    if (options?.viewSnapshot) params.set("viewSnapshot", "1");
    const hasQuote = appendQuoteParams(params, anchorQuoteOf(anchor));
    if (hasQuote) {
      params.set("anchorKind", anchor.kind);
    }
    if (!passageId) {
      if (!hasQuote && anchor.kind !== "file") {
        params.set("anchorKind", anchor.kind);
      }
      if (anchor.kind === "cell") {
        params.set("sheet", anchor.sheetId);
        params.set("row", String(anchor.row));
        params.set("col", String(anchor.column));
      } else if (anchor.kind === "range") {
        params.set("sheet", anchor.sheetId);
        params.set("startRow", String(anchor.startRow));
        params.set("endRow", String(anchor.endRow));
        params.set("startCol", String(anchor.startColumn));
        params.set("endCol", String(anchor.endColumn));
      } else if (anchor.kind === "paragraph") {
        if (anchor.start > 0) params.set("start", String(anchor.start));
        if (anchor.segmentId) params.set("segment", anchor.segmentId);
      } else if (anchor.kind === "comment") {
        params.set("subUnit", anchor.subUnitId);
        params.set("thread", anchor.threadId);
        if (anchor.commentId) params.set("comment", anchor.commentId);
      } else if (anchor.kind === "slide") {
        params.set("slide", anchor.slideId);
      } else if (anchor.kind === "page") {
        params.set("page", String(anchor.page));
      } else if (anchor.kind === "baseRecord") {
        params.set("table", anchor.tableId);
        params.set("record", anchor.recordId);
      }
    }
    const query = params.toString();
    return "#" + documentRoute(resource.id) + (query ? `?${query}` : "");
  }
  return undefined;
}
