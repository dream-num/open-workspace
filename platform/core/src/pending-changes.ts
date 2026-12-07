import type { JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/*
 * Unified Pending Changes & Prompt-Injection Defense contracts (BP60; Part N, N.1–N.8; revising AP5).
 *
 * Pure types, constants, JSON schemas, deterministic server-computed fact extractors, mandatory high-impact
 * detail-review gate evaluation, and provenance priority capping. Shared by page and server with no Node-only imports.
 */

export const DRIVE_FILE_TARGET_KIND = "drive.file";
export const PENDING_CHANGE_RESOURCE = "copilot.pending_change";

export const PENDING_CHANGES_OWN_REQUESTS_SETTING = "copilot.pendingChanges.ownRequests";
export const PENDING_CHANGES_AUTONOMOUS_SETTING = "copilot.pendingChanges.autonomous";
export const PENDING_CHANGES_DELETE_CELLS_SETTING = "copilot.pendingChanges.detailDeleteCells";
export const PENDING_CHANGES_DELETE_PARAGRAPHS_SETTING = "copilot.pendingChanges.detailDeleteParagraphs";
export const WORKTREE_STALE_RESYNC_DAYS_SETTING = "office.worktree.staleResyncDays";
export const WORKTREE_STALE_DISCARD_DAYS_SETTING = "office.worktree.staleDiscardDays";

/** Ordered strictest-first so configuration narrowing (`within`) only allows tightening `"direct"` -> `"pending"`. */
export const pendingChangeModes = ["pending", "direct"] as const;
export type PendingChangeMode = (typeof pendingChangeModes)[number];

export const DEFAULT_DETAIL_DELETE_CELLS = 50;
export const DEFAULT_DETAIL_DELETE_PARAGRAPHS = 10;
/** Published VCS/PR staleness defaults (7 days re-sync & reminder; 30 days stale draft expiry). */
export const DEFAULT_WORKTREE_STALE_RESYNC_DAYS = 7;
export const DEFAULT_WORKTREE_STALE_DISCARD_DAYS = 30;

export const pendingChangeStatuses = ["pending", "changes_requested", "confirmed", "discarded", "expired"] as const;
export type PendingChangeStatus = (typeof pendingChangeStatuses)[number];

export const pendingChangeTriggerKinds = ["person", "schedule", "routine", "flow", "content"] as const;
export type PendingChangeTriggerKind = (typeof pendingChangeTriggerKinds)[number];

export const pendingChangePriorities = ["P0", "P1", "P2", "P3"] as const;
export type PendingChangePriority = (typeof pendingChangePriorities)[number];

export const pendingChangeDecisionLabelKinds = [
  "detail_confirm",
  "card_confirm",
  "preference_pair",
  "multi_turn",
  "negative",
  "expired",
] as const;
export type PendingChangeDecisionLabelKind = (typeof pendingChangeDecisionLabelKinds)[number];

export const pendingChangeDecisionWeights = ["highest", "high", "medium", "low"] as const;
export type PendingChangeDecisionWeight = (typeof pendingChangeDecisionWeights)[number];

export const promptInjectionFlagStatuses = ["flagged", "cleared"] as const;
export type PromptInjectionFlagStatus = (typeof promptInjectionFlagStatuses)[number];

export const pendingChangeCapabilities = {
  list: "copilot.pendingchange.list",
  get: "copilot.pendingchange.get",
  markOpened: "copilot.pendingchange.markopened",
  confirm: "copilot.pendingchange.confirm",
  requestChanges: "copilot.pendingchange.requestchanges",
  discard: "copilot.pendingchange.discard",
  undo: "copilot.pendingchange.undo",
  injectionList: "copilot.injection.list",
  injectionClear: "copilot.injection.clear",
} as const;

export interface PendingChangeProvenance {
  triggerKind: PendingChangeTriggerKind;
  sourceKind?: string;
  sourceId?: string;
  sourceLabel?: string;
  outsideOrg: boolean;
  suggestedByContent: boolean;
  modelId?: string;
  provider?: string;
}

export interface PendingChangeComputedFacts {
  kind: "document" | "request";
  documentKind?: string;
  cellsChanged?: number;
  cellsAdded?: number;
  cellsRemoved?: number;
  rowsChanged?: number;
  rowsAdded?: number;
  rowsRemoved?: number;
  paragraphsChanged?: number;
  paragraphsAdded?: number;
  paragraphsRemoved?: number;
  slidesChanged?: number;
  slidesAdded?: number;
  slidesRemoved?: number;
  sheetsDeleted?: number;
  sheetsAdded?: number;
  sheetsTouched?: string[];
  tablesDeleted?: number;
  formulasChanged?: number;
  capability?: string;
  recipients?: string[];
  outsideRecipients?: string[];
  outsideOrg?: boolean;
  amounts?: string[];
  affectedPeopleCount?: number;
  reachesExternal?: boolean;
  irreversible?: boolean;
  summaryLines: string[];
}

export interface PendingChangeDecisionLabel {
  kind: PendingChangeDecisionLabelKind;
  weight: PendingChangeDecisionWeight;
  sampledForReview?: boolean;
  comparisonOpened?: boolean;
  detailOpened?: boolean;
  changesRequestedCount?: number;
  recordedAt: number;
  /** Workspace clock when the decision's knowledge state was evaluated (Part N.6 / U.8). */
  knownAt?: number;
}

export interface PendingChangeShownSnapshot {
  summary: string;
  computedFacts: PendingChangeComputedFacts;
  provenance: PendingChangeProvenance;
  requiresDetailReview: boolean;
  requireDetailReasons: string[];
  canUndo: boolean;
  sensitivityLabels?: string[];
  targetLabel?: string;
  capturedAt: number;
  /** Workspace clock when the proposal was evaluated against workspace knowledge (Part N.6 / U.8). */
  knownAt?: number;
}

export interface PendingChangeView {
  id: string;
  workspaceId: string;
  ownerUserId: string;
  worktreeId?: string;
  requestId?: string;
  targetKind: string;
  targetId: string;
  targetLabel?: string;
  summary: string;
  priority: PendingChangePriority;
  computedFacts: PendingChangeComputedFacts;
  provenance: PendingChangeProvenance;
  requiresDetailReview: boolean;
  requireDetailReasons: string[];
  detailOpenedAt?: number;
  comparisonOpenedAt?: number;
  canUndo: boolean;
  status: PendingChangeStatus;
  shownSnapshot: PendingChangeShownSnapshot;
  fingerprint: string;
  decisionLabel?: PendingChangeDecisionLabel;
  storageBytes: number;
  lastSyncedAt?: number;
  remindedAt?: number;
  discardedAt?: number;
  confirmedAt?: number;
  undoneAt?: number;
  changesRequestedNote?: string;
  changesRequestedCount: number;
  editedBeforeConfirm: boolean;
  siblingWorktreeCount?: number;
  siblingConflict?: boolean;
  conflictMessage?: string;
  modelId?: string;
  provider?: string;
  /** Workspace clock when this decision/proposal's knowledge state was evaluated (Part N.6 / U.8). */
  knownAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface DirectSecretaryEditView {
  id: string;
  fileId: string;
  fileKind: string;
  fileName?: string;
  agentId?: string;
  agentName?: string;
  capability: string;
  beforeRevision: number;
  afterRevision: number;
  attributedAs: string;
  canUndo: boolean;
  undoneAt?: number;
  createdAt: number;
}

export interface PromptInjectionFlagView {
  id: string;
  workspaceId: string;
  sourceKind: string;
  sourceId: string;
  outsideOrg: boolean;
  matchedRules: string[];
  excerptRedacted: string;
  status: PromptInjectionFlagStatus;
  flaggedAt: number;
  clearedBy?: string;
  clearedAt?: number;
  clearReason?: string;
}

export interface WorktreeStorageSummary {
  totalBytes: number;
  activeCount: number;
  staleCount: number;
  byOwner: { userId: string; bytes: number; count: number }[];
  byDrive?: { driveId: string; name?: string; bytes: number; count: number }[];
}

export const pendingChangeProvenanceSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["triggerKind", "outsideOrg", "suggestedByContent"],
  properties: {
    triggerKind: { type: "string", enum: [...pendingChangeTriggerKinds], description: "What initiated this change: person, schedule, routine, flow, or content." },
    sourceKind: { type: "string", description: "Optional triggering source type such as mail.message, chat.message, drive.file, or web." },
    sourceId: { type: "string", description: "Identifier of the triggering source when present." },
    sourceLabel: { type: "string", description: "Human-readable label for the triggering source." },
    outsideOrg: { type: "boolean", description: "True when the triggering source came from outside the organization." },
    suggestedByContent: { type: "boolean", description: "True when the proposal was triggered by reading external or untrusted content." },
    modelId: { type: "string", description: "Model identifier that produced the proposed change when known." },
    provider: { type: "string", description: "Model provider identifier that produced the proposed change when known." },
  },
};

export const pendingChangeComputedFactsSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "summaryLines"],
  properties: {
    kind: { type: "string", enum: ["document", "request"], description: "Whether these facts describe a document diff or a non-document request." },
    documentKind: { type: "string", description: "Office document kind such as sheet, doc, smartdoc, slide, base, or board." },
    cellsChanged: { type: "integer", minimum: 0 },
    cellsAdded: { type: "integer", minimum: 0 },
    cellsRemoved: { type: "integer", minimum: 0 },
    rowsChanged: { type: "integer", minimum: 0 },
    rowsAdded: { type: "integer", minimum: 0 },
    rowsRemoved: { type: "integer", minimum: 0 },
    paragraphsChanged: { type: "integer", minimum: 0 },
    paragraphsAdded: { type: "integer", minimum: 0 },
    paragraphsRemoved: { type: "integer", minimum: 0 },
    slidesChanged: { type: "integer", minimum: 0 },
    slidesAdded: { type: "integer", minimum: 0 },
    slidesRemoved: { type: "integer", minimum: 0 },
    sheetsDeleted: { type: "integer", minimum: 0 },
    sheetsAdded: { type: "integer", minimum: 0 },
    sheetsTouched: { type: "array", items: { type: "string" } },
    tablesDeleted: { type: "integer", minimum: 0 },
    formulasChanged: { type: "integer", minimum: 0 },
    capability: { type: "string", description: "Target capability id for a non-document request." },
    recipients: { type: "array", items: { type: "string" }, description: "Resolved recipients when the action reaches people." },
    outsideRecipients: { type: "array", items: { type: "string" }, description: "Recipients outside the organization's verified domains." },
    outsideOrg: { type: "boolean", description: "True when the action reaches outside the organization." },
    amounts: { type: "array", items: { type: "string" }, description: "Monetary amounts detected in the request." },
    affectedPeopleCount: { type: "integer", minimum: 0, description: "Number of people affected by the proposed action." },
    reachesExternal: { type: "boolean", description: "True when the proposed action leaves the workspace or organization." },
    irreversible: { type: "boolean", description: "True when the action cannot be undone after confirmation." },
    summaryLines: { type: "array", items: { type: "string" }, description: "System-computed factual bullet lines shown on the card and details view." },
  },
};

export const pendingChangeDecisionLabelSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "weight", "recordedAt"],
  properties: {
    kind: { type: "string", enum: [...pendingChangeDecisionLabelKinds], description: "Training signal category produced by the human decision." },
    weight: { type: "string", enum: [...pendingChangeDecisionWeights], description: "Signal weight for learning data: highest, high, medium, or low." },
    sampledForReview: { type: "boolean", description: "True when a card-only confirmation was selected for sampled human verification." },
    comparisonOpened: { type: "boolean", description: "True when the person opened the side-by-side comparison before deciding." },
    detailOpened: { type: "boolean", description: "True when the person opened the details view before deciding." },
    changesRequestedCount: { type: "integer", minimum: 0, description: "How many revision turns occurred before confirmation." },
    recordedAt: { type: "number", description: "Timestamp in milliseconds when the decision label was recorded." },
    knownAt: { type: "number", description: "Workspace clock timestamp in milliseconds representing what the workspace knew when the decision was evaluated." },
  },
};

export const pendingChangeShownSnapshotSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "computedFacts", "provenance", "requiresDetailReview", "requireDetailReasons", "canUndo", "capturedAt"],
  properties: {
    summary: { type: "string" },
    computedFacts: pendingChangeComputedFactsSchema,
    provenance: pendingChangeProvenanceSchema,
    requiresDetailReview: { type: "boolean" },
    requireDetailReasons: { type: "array", items: { type: "string" } },
    canUndo: { type: "boolean" },
    sensitivityLabels: { type: "array", items: { type: "string" } },
    targetLabel: { type: "string" },
    capturedAt: { type: "number" },
    knownAt: { type: "number" },
  },
};

export const pendingChangeViewSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id", "workspaceId", "ownerUserId", "targetKind", "targetId", "summary", "priority",
    "computedFacts", "provenance", "requiresDetailReview", "requireDetailReasons",
    "canUndo", "status", "shownSnapshot", "fingerprint", "storageBytes",
    "changesRequestedCount", "editedBeforeConfirm", "createdAt", "updatedAt",
  ],
  properties: {
    id: { type: "string" },
    workspaceId: { type: "string" },
    ownerUserId: { type: "string" },
    worktreeId: { type: "string" },
    requestId: { type: "string" },
    targetKind: { type: "string" },
    targetId: { type: "string" },
    targetLabel: { type: "string" },
    summary: { type: "string" },
    priority: { type: "string", enum: [...pendingChangePriorities] },
    computedFacts: pendingChangeComputedFactsSchema,
    provenance: pendingChangeProvenanceSchema,
    requiresDetailReview: { type: "boolean" },
    requireDetailReasons: { type: "array", items: { type: "string" } },
    detailOpenedAt: { type: "number" },
    comparisonOpenedAt: { type: "number" },
    canUndo: { type: "boolean" },
    status: { type: "string", enum: [...pendingChangeStatuses] },
    shownSnapshot: pendingChangeShownSnapshotSchema,
    fingerprint: { type: "string" },
    decisionLabel: pendingChangeDecisionLabelSchema,
    storageBytes: { type: "integer", minimum: 0 },
    lastSyncedAt: { type: "number" },
    remindedAt: { type: "number" },
    discardedAt: { type: "number" },
    confirmedAt: { type: "number" },
    undoneAt: { type: "number" },
    changesRequestedNote: { type: "string" },
    changesRequestedCount: { type: "integer", minimum: 0 },
    editedBeforeConfirm: { type: "boolean" },
    siblingWorktreeCount: { type: "integer", minimum: 0 },
    siblingConflict: { type: "boolean" },
    conflictMessage: { type: "string" },
    modelId: { type: "string" },
    provider: { type: "string" },
    knownAt: { type: "number" },
    createdAt: { type: "number" },
    updatedAt: { type: "number" },
  },
};

export const directSecretaryEditViewSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "fileId", "fileKind", "capability", "beforeRevision", "afterRevision", "attributedAs", "canUndo", "createdAt"],
  properties: {
    id: { type: "string" },
    fileId: { type: "string" },
    fileKind: { type: "string" },
    fileName: { type: "string" },
    agentId: { type: "string" },
    agentName: { type: "string" },
    capability: { type: "string" },
    beforeRevision: { type: "integer", minimum: 0 },
    afterRevision: { type: "integer", minimum: 0 },
    attributedAs: { type: "string" },
    canUndo: { type: "boolean" },
    undoneAt: { type: "number" },
    createdAt: { type: "number" },
  },
};

export const promptInjectionFlagViewSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "workspaceId", "sourceKind", "sourceId", "outsideOrg", "matchedRules", "excerptRedacted", "status", "flaggedAt"],
  properties: {
    id: { type: "string" },
    workspaceId: { type: "string" },
    sourceKind: { type: "string" },
    sourceId: { type: "string" },
    outsideOrg: { type: "boolean" },
    matchedRules: { type: "array", items: { type: "string" } },
    excerptRedacted: { type: "string" },
    status: { type: "string", enum: [...promptInjectionFlagStatuses] },
    flaggedAt: { type: "number" },
    clearedBy: { type: "string" },
    clearedAt: { type: "number" },
    clearReason: { type: "string" },
  },
};

export const worktreeStorageSummarySchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["totalBytes", "activeCount", "staleCount", "byOwner"],
  properties: {
    totalBytes: { type: "integer", minimum: 0, description: "Total serialized bytes held by active worktrees in the organization." },
    activeCount: { type: "integer", minimum: 0, description: "Number of active (written or submitted) worktrees." },
    staleCount: { type: "integer", minimum: 0, description: "Number of active worktrees past the staleness reminder threshold." },
    byOwner: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["userId", "bytes", "count"],
        properties: {
          userId: { type: "string" },
          bytes: { type: "integer", minimum: 0 },
          count: { type: "integer", minimum: 0 },
        },
      },
      description: "Active worktree bytes and count attributed to each personal document owner.",
    },
    byDrive: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["driveId", "bytes", "count"],
        properties: {
          driveId: { type: "string" },
          name: { type: "string" },
          bytes: { type: "integer", minimum: 0 },
          count: { type: "integer", minimum: 0 },
        },
      },
      description: "Active worktree bytes and count attributed to each shared drive.",
    },
  },
};

export const pendingChangeEvents: EventDefinition[] = [
  {
    type: "copilot.pendingchange.created",
    version: 1,
    resource: "copilot.pending_change",
    description: "An agent worktree or confirmation request created a unified pending change awaiting human review.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["id", "targetKind", "targetId", "priority", "requiresDetailReview", "outsideOrg"],
      properties: {
        id: { type: "string" },
        worktreeId: { type: "string" },
        requestId: { type: "string" },
        targetKind: { type: "string" },
        targetId: { type: "string" },
        priority: { type: "string", enum: [...pendingChangePriorities] },
        requiresDetailReview: { type: "boolean" },
        outsideOrg: { type: "boolean" },
      },
    },
  },
  {
    type: "copilot.pendingchange.updated",
    version: 1,
    resource: "copilot.pending_change",
    description: "A pending change's computed facts, detail-opened state, or staleness synchronization metadata changed.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["id", "status"],
      properties: {
        id: { type: "string" },
        status: { type: "string", enum: [...pendingChangeStatuses] },
        reason: { type: "string" },
      },
    },
  },
  {
    type: "copilot.pendingchange.confirmed",
    version: 1,
    resource: "copilot.pending_change",
    description: "A person confirmed a pending change, merging its worktree or approving its underlying confirmation request and recording its decision label.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["id", "targetKind", "targetId", "decisionLabelKind", "decisionLabelWeight"],
      properties: {
        id: { type: "string" },
        worktreeId: { type: "string" },
        requestId: { type: "string" },
        targetKind: { type: "string" },
        targetId: { type: "string" },
        decisionLabelKind: { type: "string", enum: [...pendingChangeDecisionLabelKinds] },
        decisionLabelWeight: { type: "string", enum: [...pendingChangeDecisionWeights] },
      },
    },
  },
  {
    type: "copilot.pendingchange.changesrequested",
    version: 1,
    resource: "copilot.pending_change",
    description: "A person asked the agent for revisions on a pending change, keeping the same worktree open for the next draft.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["id", "targetKind", "targetId", "changesRequestedCount"],
      properties: {
        id: { type: "string" },
        worktreeId: { type: "string" },
        targetKind: { type: "string" },
        targetId: { type: "string" },
        changesRequestedCount: { type: "integer", minimum: 1 },
      },
    },
  },
  {
    type: "copilot.pendingchange.discarded",
    version: 1,
    resource: "copilot.pending_change",
    description: "A pending change was discarded or expired without applying to the target resource.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["id", "status", "targetKind", "targetId"],
      properties: {
        id: { type: "string" },
        status: { type: "string", enum: ["discarded", "expired"] },
        targetKind: { type: "string" },
        targetId: { type: "string" },
      },
    },
  },
  {
    type: "copilot.pendingchange.undone",
    version: 1,
    resource: "copilot.pending_change",
    description: "A person undid a reversible confirmed pending change or direct secretary document edit in one step.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["id", "kind", "targetId"],
      properties: {
        id: { type: "string" },
        kind: { type: "string", enum: ["pending_change", "direct_edit"] },
        targetId: { type: "string" },
        revision: { type: "integer", minimum: 0 },
      },
    },
  },
  {
    type: "copilot.injection.flagged",
    version: 1,
    resource: "copilot.injection_flag",
    description: "The ingestion-time prompt-injection detector flagged an untrusted content source and blocked automated proposals from it until human review.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["id", "sourceKind", "sourceId", "outsideOrg", "matchedRules"],
      properties: {
        id: { type: "string" },
        sourceKind: { type: "string" },
        sourceId: { type: "string" },
        outsideOrg: { type: "boolean" },
        matchedRules: { type: "array", items: { type: "string" } },
      },
    },
  },
  {
    type: "copilot.injection.cleared",
    version: 1,
    resource: "copilot.injection_flag",
    description: "A human administrator reviewed and cleared a prompt-injection flag on a content source.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["id", "sourceKind", "sourceId", "clearedBy"],
      properties: {
        id: { type: "string" },
        sourceKind: { type: "string" },
        sourceId: { type: "string" },
        clearedBy: { type: "string" },
      },
    },
  },
];

/** Deterministic UTF-8 byte length of any JSON-serializable snapshot (safe on both browser and Node). */
export function snapshotByteLength(snapshot: unknown): number {
  if (snapshot === undefined || snapshot === null) return 0;
  const text = typeof snapshot === "string" ? snapshot : JSON.stringify(snapshot);
  return new TextEncoder().encode(text).byteLength;
}

type CellLike = { v?: unknown; f?: string; p?: { body?: { dataStream?: string } } };
type SheetLike = { name?: string; cellData?: Record<string, Record<string, CellLike | null | undefined>> };
type WorkbookLike = { sheets?: Record<string, SheetLike> };

function cellValueKey(cell: CellLike | null | undefined): { present: boolean; key: string; formula: string } {
  if (!cell || typeof cell !== "object") return { present: false, key: "", formula: "" };
  const formula = typeof cell.f === "string" ? cell.f : "";
  const rich = typeof cell.p?.body?.dataStream === "string" ? cell.p.body.dataStream.replace(/\r?\n$/, "") : "";
  const raw = cell.v !== undefined && cell.v !== null && cell.v !== "" ? String(cell.v) : "";
  const present = formula.length > 0 || raw.length > 0 || rich.length > 0;
  return { present, key: JSON.stringify([raw, formula, rich]), formula };
}

function countSheetCells(sheet: SheetLike | undefined): { count: number; rows: number } {
  if (!sheet?.cellData) return { count: 0, rows: 0 };
  let count = 0;
  let rows = 0;
  for (const rowMap of Object.values(sheet.cellData)) {
    if (!rowMap || typeof rowMap !== "object") continue;
    let rowHasCell = false;
    for (const cell of Object.values(rowMap)) {
      if (cellValueKey(cell).present) {
        count += 1;
        rowHasCell = true;
      }
    }
    if (rowHasCell) rows += 1;
  }
  return { count, rows };
}

function extractDocParagraphs(snapshot: unknown): { paragraphs: string[]; tables: number } {
  if (!snapshot || typeof snapshot !== "object") return { paragraphs: [], tables: 0 };
  const doc = snapshot as { body?: { dataStream?: string; tables?: unknown[] }; tableSource?: Record<string, unknown> };
  const stream = typeof doc.body?.dataStream === "string" ? doc.body.dataStream : "";
  const cleaned = stream.replace(/\n$/, "");
  const paragraphs = cleaned
    ? cleaned.split("\r").map((line) => line.replace(/[\u001a\u001b\u001c\u001d]/g, "").trim()).filter((line) => line.length > 0)
    : [];
  const tableCount = Array.isArray(doc.body?.tables)
    ? doc.body!.tables.length
    : (doc.tableSource && typeof doc.tableSource === "object" ? Object.keys(doc.tableSource).length : 0);
  return { paragraphs, tables: tableCount };
}

function plural(n: number, singular: string, pluralWord = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : pluralWord}`;
}

/**
 * Deterministically computes factual change metrics between two Univer document snapshots on the server.
 * Never relies on LLM summaries — these numbers gate high-impact review and are shown directly to humans.
 */
export function computeDocumentFacts(kind: string, beforeSnapshot: unknown, afterSnapshot: unknown): PendingChangeComputedFacts {
  if (kind === "sheet") {
    const beforeSheets = ((beforeSnapshot as WorkbookLike | undefined)?.sheets ?? {}) as Record<string, SheetLike>;
    const afterSheets = ((afterSnapshot as WorkbookLike | undefined)?.sheets ?? {}) as Record<string, SheetLike>;
    const allIds = new Set([...Object.keys(beforeSheets), ...Object.keys(afterSheets)]);
    let cellsChanged = 0;
    let cellsAdded = 0;
    let cellsRemoved = 0;
    let rowsChanged = 0;
    let rowsAdded = 0;
    let rowsRemoved = 0;
    let sheetsDeleted = 0;
    let sheetsAdded = 0;
    let formulasChanged = 0;
    const sheetsTouched: string[] = [];

    for (const sheetId of allIds) {
      const prev = beforeSheets[sheetId];
      const next = afterSheets[sheetId];
      const label = next?.name ?? prev?.name ?? sheetId;
      if (prev && !next) {
        sheetsDeleted += 1;
        sheetsTouched.push(label);
        const lost = countSheetCells(prev);
        cellsRemoved += lost.count;
        rowsRemoved += lost.rows;
        continue;
      }
      if (!prev && next) {
        sheetsAdded += 1;
        sheetsTouched.push(label);
        const gained = countSheetCells(next);
        cellsAdded += gained.count;
        rowsAdded += gained.rows;
        continue;
      }
      if (!prev || !next) continue;
      const prevRows = prev.cellData ?? {};
      const nextRows = next.cellData ?? {};
      const rowKeys = new Set([...Object.keys(prevRows), ...Object.keys(nextRows)]);
      let touched = prev.name !== next.name;
      for (const r of rowKeys) {
        const pRow = prevRows[r] ?? {};
        const nRow = nextRows[r] ?? {};
        const colKeys = new Set([...Object.keys(pRow), ...Object.keys(nRow)]);
        let pRowHad = false;
        let nRowHad = false;
        let rowMutated = false;
        for (const c of colKeys) {
          const pCell = cellValueKey(pRow[c]);
          const nCell = cellValueKey(nRow[c]);
          if (pCell.present) pRowHad = true;
          if (nCell.present) nRowHad = true;
          if (pCell.key === nCell.key) continue;
          touched = true;
          rowMutated = true;
          if (!pCell.present && nCell.present) cellsAdded += 1;
          else if (pCell.present && !nCell.present) cellsRemoved += 1;
          else cellsChanged += 1;
          if (pCell.formula !== nCell.formula) formulasChanged += 1;
        }
        if (rowMutated) {
          if (!pRowHad && nRowHad) rowsAdded += 1;
          else if (pRowHad && !nRowHad) rowsRemoved += 1;
          else rowsChanged += 1;
        }
      }
      if (touched) sheetsTouched.push(label);
    }

    const summaryLines: string[] = [];
    if (sheetsDeleted > 0) summaryLines.push(`${plural(sheetsDeleted, "sheet")} removed`);
    if (sheetsAdded > 0) summaryLines.push(`${plural(sheetsAdded, "sheet")} added`);
    if (cellsChanged > 0) summaryLines.push(`${plural(cellsChanged, "cell")} changed`);
    if (cellsAdded > 0) summaryLines.push(`${plural(cellsAdded, "cell")} added`);
    if (cellsRemoved > 0) summaryLines.push(`${plural(cellsRemoved, "cell")} removed`);
    if (formulasChanged > 0) summaryLines.push(`${plural(formulasChanged, "formula")} changed`);
    if (sheetsTouched.length > 0) summaryLines.push(`Sheets touched: ${sheetsTouched.join(", ")}`);
    if (!summaryLines.length) summaryLines.push("Formatting or metadata updated");

    return {
      kind: "document",
      documentKind: kind,
      cellsChanged,
      cellsAdded,
      cellsRemoved,
      rowsChanged,
      rowsAdded,
      rowsRemoved,
      sheetsDeleted,
      sheetsAdded,
      sheetsTouched,
      formulasChanged,
      summaryLines,
    };
  }

  if (kind === "doc" || kind === "smartdoc") {
    const before = extractDocParagraphs(beforeSnapshot);
    const after = extractDocParagraphs(afterSnapshot);
    const beforeCounts = new Map<string, number>();
    for (const p of before.paragraphs) beforeCounts.set(p, (beforeCounts.get(p) ?? 0) + 1);
    const afterCounts = new Map<string, number>();
    for (const p of after.paragraphs) afterCounts.set(p, (afterCounts.get(p) ?? 0) + 1);
    let unmatchedBefore = 0;
    let unmatchedAfter = 0;
    for (const [text, count] of beforeCounts) {
      const kept = afterCounts.get(text) ?? 0;
      if (count > kept) unmatchedBefore += count - kept;
    }
    for (const [text, count] of afterCounts) {
      const prev = beforeCounts.get(text) ?? 0;
      if (count > prev) unmatchedAfter += count - prev;
    }
    const paragraphsChanged = Math.min(unmatchedBefore, unmatchedAfter);
    const paragraphsRemoved = Math.max(0, unmatchedBefore - paragraphsChanged);
    const paragraphsAdded = Math.max(0, unmatchedAfter - paragraphsChanged);
    const tablesDeleted = Math.max(0, before.tables - after.tables);

    const summaryLines: string[] = [];
    if (tablesDeleted > 0) summaryLines.push(`${plural(tablesDeleted, "table")} removed`);
    if (paragraphsRemoved > 0) summaryLines.push(`${plural(paragraphsRemoved, "paragraph")} removed`);
    if (paragraphsAdded > 0) summaryLines.push(`${plural(paragraphsAdded, "paragraph")} added`);
    if (paragraphsChanged > 0) summaryLines.push(`${plural(paragraphsChanged, "paragraph")} changed`);
    if (!summaryLines.length) summaryLines.push("Document formatting updated");

    return {
      kind: "document",
      documentKind: kind,
      paragraphsChanged,
      paragraphsAdded,
      paragraphsRemoved,
      tablesDeleted,
      summaryLines,
    };
  }

  if (kind === "slide") {
    const beforePages = ((beforeSnapshot as { pages?: Record<string, unknown> } | undefined)?.pages ?? {}) as Record<string, unknown>;
    const afterPages = ((afterSnapshot as { pages?: Record<string, unknown> } | undefined)?.pages ?? {}) as Record<string, unknown>;
    const allIds = new Set([...Object.keys(beforePages), ...Object.keys(afterPages)]);
    let slidesAdded = 0;
    let slidesRemoved = 0;
    let slidesChanged = 0;
    for (const pageId of allIds) {
      const prev = beforePages[pageId];
      const next = afterPages[pageId];
      if (prev && !next) slidesRemoved += 1;
      else if (!prev && next) slidesAdded += 1;
      else if (JSON.stringify(prev) !== JSON.stringify(next)) slidesChanged += 1;
    }
    const summaryLines: string[] = [];
    if (slidesRemoved > 0) summaryLines.push(`${plural(slidesRemoved, "slide")} removed`);
    if (slidesAdded > 0) summaryLines.push(`${plural(slidesAdded, "slide")} added`);
    if (slidesChanged > 0) summaryLines.push(`${plural(slidesChanged, "slide")} changed`);
    if (!summaryLines.length) summaryLines.push("Presentation updated");

    return {
      kind: "document",
      documentKind: kind,
      slidesAdded,
      slidesRemoved,
      slidesChanged,
      summaryLines,
    };
  }

  if (kind === "base") {
    type BaseTableLike = { id?: string; name?: string; records?: Record<string, unknown> };
    type BaseLike = { tables?: Record<string, BaseTableLike> };
    const beforeTables = ((beforeSnapshot as BaseLike | undefined)?.tables ?? {}) as Record<string, BaseTableLike>;
    const afterTables = ((afterSnapshot as BaseLike | undefined)?.tables ?? {}) as Record<string, BaseTableLike>;
    let tablesDeleted = 0;
    let rowsAdded = 0;
    let rowsRemoved = 0;
    let rowsChanged = 0;
    const touchedNames: string[] = [];

    const allTableIds = new Set([...Object.keys(beforeTables), ...Object.keys(afterTables)]);
    for (const tableId of allTableIds) {
      const prev = beforeTables[tableId];
      const next = afterTables[tableId];
      const prevRecs = prev?.records ?? {};
      const nextRecs = next?.records ?? {};
      const label = next?.name ?? prev?.name ?? tableId;
      if (prev && !next) {
        tablesDeleted += 1;
        rowsRemoved += Object.keys(prevRecs).length;
        touchedNames.push(label);
        continue;
      }
      if (!prev && next) {
        rowsAdded += Object.keys(nextRecs).length;
        touchedNames.push(label);
        continue;
      }
      let tableDirty = false;
      const allRecIds = new Set([...Object.keys(prevRecs), ...Object.keys(nextRecs)]);
      for (const recId of allRecIds) {
        const prevRec = prevRecs[recId];
        const nextRec = nextRecs[recId];
        if (prevRec === undefined && nextRec !== undefined) {
          rowsAdded += 1;
          tableDirty = true;
        } else if (prevRec !== undefined && nextRec === undefined) {
          rowsRemoved += 1;
          tableDirty = true;
        } else if (JSON.stringify(prevRec) !== JSON.stringify(nextRec)) {
          rowsChanged += 1;
          tableDirty = true;
        }
      }
      if (tableDirty) touchedNames.push(label);
    }

    const summaryLines: string[] = [];
    if (tablesDeleted > 0) summaryLines.push(`${plural(tablesDeleted, "table")} removed`);
    if (rowsRemoved > 0) summaryLines.push(`${plural(rowsRemoved, "row")} removed`);
    if (rowsAdded > 0) summaryLines.push(`${plural(rowsAdded, "row")} added`);
    if (rowsChanged > 0) summaryLines.push(`${plural(rowsChanged, "row")} changed`);
    if (touchedNames.length > 0) summaryLines.push(`Tables touched: ${touchedNames.slice(0, 5).join(", ")}`);
    if (!summaryLines.length) summaryLines.push("Smart table updated");

    return {
      kind: "document",
      documentKind: kind,
      tablesDeleted,
      rowsAdded,
      rowsRemoved,
      rowsChanged,
      summaryLines,
    };
  }

  const beforeStr = JSON.stringify(beforeSnapshot ?? null);
  const afterStr = JSON.stringify(afterSnapshot ?? null);
  const changed = beforeStr === afterStr ? 0 : 1;
  return {
    kind: "document",
    documentKind: kind,
    cellsChanged: changed,
    summaryLines: changed ? [`${kind} content updated`] : ["No content changes detected"],
  };
}

const EMAIL_PATTERN = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const AMOUNT_PATTERN = /(?:[$€£¥]\s?\d[\d,]*(?:\.\d{1,2})?|\b(?:USD|EUR|GBP|JPY|CNY)\s?\d[\d,]*(?:\.\d{1,2})?)/gi;

const IRREVERSIBLE_CAPABILITY_PATTERNS = [
  /^mail\.(message|draft)\.(send|reply|forward)$/,
  /^chat\.(external|target)\./,
  /^automation\.webhook\./,
  /\.send_external$/,
  /\.delete$/,
  /^drive\.file\.delete$/,
];

function collectStrings(value: unknown, target: string[], depth = 0): void {
  if (depth > 5 || value === null || value === undefined) return;
  if (typeof value === "string") {
    target.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, target, depth + 1);
    return;
  }
  if (typeof value === "object") {
    for (const entry of Object.values(value as Record<string, unknown>)) collectStrings(entry, target, depth + 1);
  }
}

/**
 * Deterministically computes facts for a non-document confirmation request (mail send, external share, webhook, etc.).
 */
export function computeRequestFacts(input: {
  capability?: string;
  effect?: string;
  shown?: Record<string, unknown>;
  input?: Record<string, unknown>;
  organizationDomains?: readonly string[];
}): PendingChangeComputedFacts {
  const recipients = new Set<string>();
  const rawSources = [input.shown, input.input].filter((v): v is Record<string, unknown> => Boolean(v && typeof v === "object"));
  const recipientKeys = ["to", "cc", "bcc", "recipients", "recipient", "email", "emails", "attendees", "guests", "target", "shareWith", "address", "addresses", "subject"];
  for (const obj of rawSources) {
    for (const key of recipientKeys) {
      const value = obj[key];
      if (!value) continue;
      const strings: string[] = [];
      collectStrings(value, strings);
      for (const s of strings) {
        const matches = s.match(EMAIL_PATTERN);
        if (matches) for (const email of matches) recipients.add(email.toLowerCase());
      }
    }
  }

  const senderKeys = new Set(["mailbox", "from", "sender", "replyTo", "account"]);
  const allStrings: string[] = [];
  const recipientFallbackStrings: string[] = [];
  for (const obj of rawSources) {
    collectStrings(obj, allStrings);
    for (const [k, v] of Object.entries(obj)) {
      if (!senderKeys.has(k)) collectStrings(v, recipientFallbackStrings);
    }
  }
  const amountSet = new Set<string>();
  for (const s of allStrings) {
    const found = s.match(AMOUNT_PATTERN);
    if (found) for (const m of found) amountSet.add(m.trim());
  }
  for (const s of recipientFallbackStrings) {
    const emails = s.match(EMAIL_PATTERN);
    if (emails) for (const e of emails) recipients.add(e.toLowerCase());
  }

  const orgDomains = new Set((input.organizationDomains ?? []).map((d) => d.trim().toLowerCase()).filter(Boolean));
  const recipientList = [...recipients];
  const outsideRecipients = recipientList.filter((email) => {
    const domain = email.split("@")[1]?.toLowerCase() ?? "";
    if (!domain) return false;
    if (orgDomains.size === 0) return true;
    return !orgDomains.has(domain);
  });

  const explicitOutside = rawSources.some((obj) => obj.outsideOrg === true || obj.external === true || obj.audience === "anyone" || obj.public === true);
  const reachesExternal = input.effect === "external" || explicitOutside || outsideRecipients.length > 0;
  const irreversible = input.effect === "external"
    || input.effect === "destructive"
    || (input.capability ? IRREVERSIBLE_CAPABILITY_PATTERNS.some((re) => re.test(input.capability!)) : false);
  const amounts = [...amountSet];
  const affectedPeopleCount = recipientList.length;

  const summaryLines: string[] = [];
  if (recipientList.length > 0) summaryLines.push(`Recipients: ${recipientList.slice(0, 5).join(", ")}${recipientList.length > 5 ? ` (+${recipientList.length - 5} more)` : ""}`);
  if (reachesExternal) summaryLines.push(outsideRecipients.length > 0 ? `Reaches outside organization (${outsideRecipients.join(", ")})` : "Reaches outside organization");
  if (amounts.length > 0) summaryLines.push(`Amounts: ${amounts.slice(0, 5).join(", ")}`);
  if (affectedPeopleCount > 0) summaryLines.push(`Affects ${plural(affectedPeopleCount, "person", "people")}`);
  if (irreversible) summaryLines.push("Cannot be undone once confirmed");
  if (!summaryLines.length && input.capability) summaryLines.push(`Action: ${input.capability}`);

  return {
    kind: "request",
    ...(input.capability ? { capability: input.capability } : {}),
    ...(recipientList.length ? { recipients: recipientList } : {}),
    ...(outsideRecipients.length ? { outsideRecipients } : {}),
    outsideOrg: reachesExternal,
    ...(amounts.length ? { amounts } : {}),
    affectedPeopleCount,
    reachesExternal,
    irreversible,
    summaryLines,
  };
}

/**
 * Evaluates the mandatory high-impact detail-review gate (Part N.4 & N.5).
 * When `requiresDetailReview` is true, card-only confirmation MUST be refused until the person opens details.
 */
export function evaluateDetailReviewGate(input: {
  facts: PendingChangeComputedFacts;
  provenance: PendingChangeProvenance;
  sensitivityLabels?: readonly { labelId: string; name?: string; restricted?: boolean }[];
  thresholds?: { detailDeleteCells?: number; detailDeleteParagraphs?: number };
}): { requiresDetailReview: boolean; reasons: string[] } {
  const cellLimit = input.thresholds?.detailDeleteCells ?? DEFAULT_DETAIL_DELETE_CELLS;
  const paragraphLimit = input.thresholds?.detailDeleteParagraphs ?? DEFAULT_DETAIL_DELETE_PARAGRAPHS;
  const reasons: string[] = [];
  const { facts, provenance } = input;

  if ((facts.sheetsDeleted ?? 0) > 0) {
    reasons.push(`Deletes ${plural(facts.sheetsDeleted!, "sheet")}`);
  }
  if ((facts.slidesRemoved ?? 0) > 0) {
    reasons.push(`Deletes ${plural(facts.slidesRemoved!, "slide")}`);
  }
  if ((facts.tablesDeleted ?? 0) > 0) {
    reasons.push(`Deletes ${plural(facts.tablesDeleted!, "table")}`);
  }
  if ((facts.cellsRemoved ?? 0) > cellLimit) {
    reasons.push(`Removes ${facts.cellsRemoved} cells (threshold: ${cellLimit})`);
  }
  if ((facts.paragraphsRemoved ?? 0) > paragraphLimit) {
    reasons.push(`Removes ${facts.paragraphsRemoved} paragraphs (threshold: ${paragraphLimit})`);
  }
  if (facts.reachesExternal || facts.outsideOrg || (facts.outsideRecipients?.length ?? 0) > 0) {
    reasons.push("Reaches outside the organization");
  }
  if (input.sensitivityLabels && input.sensitivityLabels.length > 0) {
    const names = input.sensitivityLabels.map((l) => l.name ?? l.labelId).join(", ");
    reasons.push(`Document carries a sensitivity label (${names})`);
  }
  if (provenance.outsideOrg) {
    reasons.push("Suggested by content from outside the organization");
  }

  return { requiresDetailReview: reasons.length > 0, reasons };
}

/**
 * Enforces Part N.5 invariant: anything originating from outside the organization NEVER raises a P0/P1 (capped at P2 or lower).
 */
export function capPriorityForProvenance(priority: PendingChangePriority, provenance: PendingChangeProvenance): PendingChangePriority {
  if (provenance.outsideOrg) {
    if (priority === "P0" || priority === "P1") return "P2";
  }
  return priority;
}
