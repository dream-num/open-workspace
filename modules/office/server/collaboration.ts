import { portableSnapshot } from "@open-workspace/core/files";
import { randomUUID } from "node:crypto";
import { DocumentFlavor, getBasesEmptySnapshot, getDocsEmptySnapshot, LocaleType, type IDocumentData, type IMutationInfo, type IWorkbookData } from "@univerjs/core";
import {
  parseChangesetToProtocol, transformSnapshotToBaseData, transformSnapshotToBoardData, transformSnapshotToDocumentData,
  transformSnapshotToPdfData, transformSnapshotToSlideData, transformSnapshotToWorkbookData,
} from "@univerjs-pro/collaboration";
import type { UniverCollabEndpoint } from "@univerjs-pro/collaboration-endpoint";
import {
  CollabError, isCommentOnlyChangeset, UnitSnapshotMaterializer, type CreateUnitFromDataInput, type CustomData, type UniverCollabService,
} from "@univerjs-pro/collaboration-service";
import type { UniverCommentService } from "@univerjs-pro/collaboration-comment-service";
import {
  DefaultHistoryPolicy,
  type HistoryRecord,
  type IHistoryDatabaseAdapter,
  type IHistoryPolicy,
  type UniverHistoryService,
} from "@univerjs-pro/collaboration-history-service";
import { getBoardsEmptySnapshot } from "@univerjs-pro/boards";
import { getPdfsEmptySnapshot, type IPdfUnitData } from "@univerjs-pro/pdfs";
import { getSlidesEmptySnapshot, PageElementTypeEnum, PlaceholderTypeEnum, type ISlideData } from "@univerjs-pro/slides";
import { ErrorCode, UnitAction, UniverType, type IChangeset } from "@univerjs/protocol";
import { AddCommentMutation } from "@univerjs/thread-comment";
import type { Action, FileCapabilities } from "@open-workspace/core/access";
import type { ExecutionContext } from "@open-workspace/core/context";
import { fileLockRefusalMessage } from "@open-workspace/core/drive-approvals";
import { WorkspaceError } from "@open-workspace/core/errors";
import { agentCall, type AgentAccounts } from "@open-workspace/server-core/agents";
import type { EmojiCatalog } from "@open-workspace/server-core/emoji";
import type { AiDisclosurePort } from "@open-workspace/server-core/ai-disclosure";
import { reviewHeld, type DocumentReview } from "@open-workspace/server-core/document-review";
import type { Caller, Documents } from "@open-workspace/server-core/documents";
import { isPresentableKind } from "@open-workspace/core/call-presentation";
import type { CallPresentations, PresentationCollab, PresentationPageContent } from "@open-workspace/server-core/call-presentations";
import { mergeBaseRecordLocks, type BaseRecordLocks } from "@open-workspace/server-core/office-tables";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { collectJson1Leaves, type Json1Leaf } from "./base-operations.ts";
import { collaborationAuthorId, parseDelegatedAuthorId, peopleOf } from "./people.ts";
import { officeParts, paramsOf, REVERT, type OfficeParts } from "./parts.ts";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { ServiceAccounts } from "@open-workspace/server-core/service-accounts";
import { token } from "@open-workspace/server-core/module";
import type { ToolChange, toolChanges } from "./tool-changes.ts";
import { presentationExportSource } from "./presentation-export.ts";
import { rebindSnapshotUnitId } from "./snapshot-unit.ts";
import { visibleSheets, visibleSlides } from "./knowledge-comments.ts";
import { indexPdf } from "./knowledge-pdf.ts";
import { slideElementText } from "./slide-text.ts";
import { formulaMentionProblem, partialTextProblem } from "./mentions.ts";

/*
 * The documents of the editors on the Univer Server SDK's collaboration (W8; DOC-01 to DOC-05). A file of an
 * editor's kind is a collaboration unit with the file's id: the browsers, the document tools and the conversions
 * all change it through the service, which orders, transforms, deduplicates and persists each change before it
 * confirms it. Who may do what is the workspace's answer, asked again on every read, every change, every comment and
 * every version listed (docs/design/permissions.md, section 7); people whose access ends are put out of the
 * document within seconds. Drive keeps a copy of each document's newest content, written here after changes, for
 * what reads files there: covers, downloads, previews.
 */

/** The unit type of each kind of file the editors make. */
export const unitTypes: Record<string, UniverType> = {
  sheet: UniverType.UNIVER_SHEET, doc: UniverType.UNIVER_DOC, smartdoc: UniverType.UNIVER_DOC, slide: UniverType.UNIVER_SLIDE,
  base: UniverType.UNIVER_BASE, board: UniverType.UNIVER_BOARD, pdf: UniverType.UNIVER_PDF,
};

/** What a unit made for a Drive file records about it. */
interface FileUnit { file: true; workspace: string; kind: string }
export const isFileUnit = (metadata: Record<string, unknown> | undefined): metadata is Record<string, unknown> & FileUnit =>
  metadata?.file === true && typeof metadata.workspace === "string";

/** What other modules do with the documents through collaboration. */
export interface Collaboration {
  /**
   * The unit of a file, made from the content Drive keeps when there is none yet; for a file with no content, from
   * `initial` when the caller may edit, else empty. Answers the unit's type and newest revision.
   */
  open(caller: Caller, id: string, initial?: unknown): Promise<{ type: UniverType; revision: number; presentedSlides?: ISlideData }>;
  /** The newest content of a file, in the shape its editor saves, and its revision. Needs `read`. */
  read(caller: Caller, id: string): Promise<{ snapshot: unknown; revision: number; kind: string }>;
  /**
   * Reads a retained historical revision of a file read-only for any caller who currently holds live `read`
   * permission (`viewer` included, ADR 0081 & ADR 0117). Never alters the live document.
   */
  readAtRevision?(caller: Caller, id: string, targetRevision: number): Promise<{ snapshot: unknown; revision: number; currentRevision: number; kind: string }>;
  /**
   * A change a program made, as the mutations it ran: submitted as one changeset by the caller, as any participant's
   * change is. The service transforms it over what others confirmed since `baseRevision`. Answers the new revision.
   */
  submit(caller: Caller, id: string, mutations: IMutationInfo[], baseRevision: number, change?: ToolChange | { submissionId: string }): Promise<number>;
  /** A prepared private checklist mutation must pass its source, destination and exact revision at the final database write. */
  submitChecklist?(caller: Caller, id: string, mutations: IMutationInfo[], baseRevision: number, rows: string[][],
    guard: (write: () => Promise<void>) => Promise<boolean>): Promise<number>;
  /** The documents' protected parts, kept by the authorization service (PP1, parts.ts). Absent without it. */
  parts?: OfficeParts;
}

export const COLLABORATION = token<Collaboration>("office.collaboration", "the documents of the editors, through the collaboration service");

/** The workspace's action each of Univer's unit actions needs. */
const actionOf = (action: UnitAction): Action => {
  switch (action) {
    case UnitAction.View: case UnitAction.ViewFilter: case UnitAction.ViemRwHgtClWdt: case UnitAction.SelectProtectedCells: case UnitAction.SelectUnProtectedCells:
      return "read";
    case UnitAction.Comment: return "comment";
    case UnitAction.Copy: return "copy";
    case UnitAction.Print: return "print";
    case UnitAction.Duplicate: return "duplicate";
    case UnitAction.Export: return "export";
    case UnitAction.Share: return "share";
    case UnitAction.ManageCollaborator: return "manage_access";
    case UnitAction.Delete: return "delete";
    case UnitAction.IHistory: case UnitAction.ViewHistory: return "read_history";
    case UnitAction.RecoverHistory: return "restore_version";
    // Making a protected part inside the document (decision 0095); changing one is that part's own line (parts.ts).
    case UnitAction.CreatePermissionObject: return "protect";
    // Everything else changes the content: cells, sheets, styles, objects, protected parts.
    default: return "edit";
  }
};
/** What a read-only view allows of what the caller may do: looking, copying and printing, never a change or a comment. */
const viewable = new Set<Action>(["read", "copy", "print"]);
const capabilityFor: Partial<Record<Action, keyof FileCapabilities>> = {
  read: "canRead", comment: "canComment", copy: "canCopy", print: "canPrint", duplicate: "canDuplicate", export: "canExport",
  share: "canShare", manage_access: "canManageAccess", delete: "canDelete", read_history: "canReadHistory", restore_version: "canReadHistory",
  edit: "canEdit", protect: "canProtect",
};

export interface CollaborationOptions {
  toolChanges?: ReturnType<typeof toolChanges>;
  service: UniverCollabService;
  endpoint: UniverCollabEndpoint;
  history: UniverHistoryService;
  comments: UniverCommentService;
  documents: Documents | undefined;
  memberships: Memberships | undefined;
  /** Names a service account where one is in a document, marked as an app (people.ts). */
  serviceAccounts?: ServiceAccounts;
  /** Resolves personal Workspace Agent accounts in Univer Edit History and comments (ADR 0117). */
  agentAccounts?: () => AgentAccounts | undefined;
  runtime: ConstructorParameters<typeof UnitSnapshotMaterializer>[0];
  /** How long after the last change of a document its copy in Drive is written. */
  mirrorDelayMs?: number;
  /** Called after non-comment content changes commit so subscribers watching edits on the file are notified. */
  onContentEdited?: (context: ExecutionContext, file: string, revision: number) => Promise<void>;
  /**
   * Whether a change of this caller to this file's content is held for review (AP5, review/holds.ts). Asked for
   * every change to a file's main document, whichever way it came: an editor's session, a tool, a task.
   */
  reviewHolds?: DocumentReview["holds"];
  /** How often open sessions are checked against the workspace's answer. */
  recheckMs?: number;
  /**
   * The pipeline, for a session that is not its person's own: an app's or a task's (a delegation), a service
   * account's, an agent's. Each call of such a session is decided as a program's call on a route is (AGP-070):
   * reading as `drive.file.read`, changing or commenting as `drive.file.update`, by the policy, the person's access
   * and the grant's item for that act on that file as they stand now; `admit` records the call, `admits` only asks,
   * for the sessions checked again while they stay. Absent, such a session is refused.
   */
  pipeline?: SessionPipeline;
  /** Active call presentations for temporary view-only access (MA4; AGH-131). */
  presentations?: () => CallPresentations | undefined;
  /** Authoritative locked Base record IDs from Forms (BP56 C.3). */
  baseRecordLocks?: () => BaseRecordLocks | undefined;
  /** Authoritative locked Base record IDs from Approvals reporting sync (BP55 B.6). */
  approvalRecordLocks?: () => BaseRecordLocks | undefined;
  /** Optional organization-branded initial snapshot builder for newly opened blank documents (BP30, DOCM-003). */
  brandedBlank?: (workspace: string, kind: string, id: string, name: string) => Promise<unknown | undefined>;
  /** BP65 (W.1/W.2): clears inline AI text marks on human edits and logs AI-authored document comments. */
  aiDisclosure?: () => AiDisclosurePort | undefined;
  emojiCatalog?: () => EmojiCatalog | undefined;
  /** Records a protection changed inside a document in the audit, as the capability it stands for (PP1). */
  recordPart?(context: ExecutionContext, capability: string, part: string, outcome: "done" | WorkspaceError["code"]): Promise<void>;
  /**
   * The authorization service, for the documents' protected parts (PP1, decision 0095): the SDK's permission routes are
   * answered from it and every change is checked against the parts it touches. Without it nothing can be protected.
   */
  authorization?: Authorization;
  /**
   * Keeps the pictures a document's first content carries inline, as an import makes them, as parts of its file
   * (OD2), changing the content in place before its unit is made; answers how many it moved. For a caller who may edit.
   */
  inlinePictures?: (caller: Caller, id: string, snapshot: unknown) => Promise<number>;
  log(error: unknown): void;
}

/** How a session that is not its person's own is decided by the pipeline (`CollaborationOptions.pipeline`). */
export interface SessionPipeline {
  admit(context: ExecutionContext, capability: string, input: Record<string, unknown>): Promise<void>;
  admits(context: ExecutionContext, capability: string, input: Record<string, unknown>): Promise<boolean>;
}

/** The capability a session's call on a file's main document stands for, by what it does. */
const standsFor = (action: Action) => action === "read" || action === "read_history" ? "drive.file.read" : "drive.file.update";

/** The caller a request's context names, as the transport put it there. */
const contextIn = (customData: CustomData | undefined) => customData?.context as ExecutionContext | undefined;
const callerOf = (context: ExecutionContext): Caller => ({ workspace: context.workspace, user: context.actor.id, context });
/** On each SDK commit attempt, a reviewed replacement still belongs to the revision its author saw. */
export async function reviewedRevision(context: { customData: CustomData; expectedHeadRevision: number }, next: () => Promise<void>) {
  const expected = context.customData.reviewedRevision;
  if (expected !== undefined && expected !== context.expectedHeadRevision) throw new CollabError("REVISION_MISMATCH", "The reviewed revision changed.", { retryable: false });
  await next();
}

const denied = (message: string) => new CollabError("PERMISSION_DENIED", message);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Checks whether replacing a `config.options` array is strictly additive: every existing option
 * (by exact string or unique `id` + identical `name`, `color`, and full object shape) is preserved
 * unchanged and `nextOptions` introduces no duplicate option IDs.
 */
function isStrictlyAdditiveOptionsArray(prevOptions: unknown, nextOptions: unknown): boolean {
  if (!Array.isArray(prevOptions) || !Array.isArray(nextOptions)) return false;
  if (nextOptions.length < prevOptions.length) return false;
  const nextById = new Map<string, Record<string, unknown>>();
  for (const cand of nextOptions) {
    if (typeof cand === "string") continue;
    if (!isPlainObject(cand) || typeof cand.id !== "string" || cand.id.length === 0) return false;
    if (nextById.has(cand.id)) return false;
    nextById.set(cand.id, cand);
  }
  for (const prevOpt of prevOptions) {
    if (typeof prevOpt === "string") {
      if (!nextOptions.includes(prevOpt)) return false;
      continue;
    }
    if (!isPlainObject(prevOpt) || typeof prevOpt.id !== "string") return false;
    const matched = nextById.get(prevOpt.id);
    if (!matched) return false;
    if (matched.name !== prevOpt.name || matched.color !== prevOpt.color || stableJson(matched) !== stableJson(prevOpt)) {
      return false;
    }
  }
  return true;
}

/**
 * Checks whether a `["tables", tableId, "fields", fieldId, "config"]` replacement is a strictly additive
 * `config.options` append (used when `allowOther: true` submits a new choice on a form whose table already
 * has locked records): every non-`options` key must be identical, and `options` must be strictly additive.
 */
function isStrictlyAdditiveConfigOptions(comp: Record<string, unknown>): boolean {
  const keys = Object.keys(comp);
  if (keys.length !== 2 || !("r" in comp) || !("i" in comp)) return false;
  if (!isPlainObject(comp.r) || !isPlainObject(comp.i)) return false;
  const prev = comp.r;
  const next = comp.i;
  const prevNonOpt = Object.keys(prev).filter((k) => k !== "options").sort();
  const nextNonOpt = Object.keys(next).filter((k) => k !== "options").sort();
  if (prevNonOpt.length !== nextNonOpt.length) return false;
  for (let idx = 0; idx < prevNonOpt.length; idx += 1) {
    const k = prevNonOpt[idx];
    if (k !== nextNonOpt[idx] || stableJson(prev[k]) !== stableJson(next[k])) return false;
  }
  return isStrictlyAdditiveOptionsArray(prev.options, next.options);
}

function parseJson1Op(mutation: { data?: string; params?: unknown }): { ok: true; op: unknown } | { ok: false } {
  if (typeof mutation.data === "string") {
    try {
      const parsed = JSON.parse(mutation.data) as { op?: unknown } | null;
      if (!parsed || typeof parsed !== "object" || !("op" in parsed)) return { ok: false };
      return { ok: true, op: parsed.op };
    } catch {
      return { ok: false };
    }
  }
  if (mutation.params && typeof mutation.params === "object" && "op" in (mutation.params as Record<string, unknown>)) {
    return { ok: true, op: (mutation.params as { op?: unknown }).op };
  }
  return { ok: false };
}

/**
 * Structurally checks (after JSON decoding, so unicode escapes like `\u0044` cannot bypass detection)
 * whether any Base JSON1 mutation touches `tables.<tableId>.cellData`.
 */
function mutationsTouchCellData(mutations: readonly { id?: string; data?: string; params?: unknown }[]): boolean {
  for (const mutation of mutations) {
    if ((mutation.id ?? "").toLowerCase() !== "base.mutation.apply-base-json1") continue;
    const parsed = parseJson1Op(mutation);
    if (!parsed.ok || parsed.op === null) continue;
    const leaves: Json1Leaf[] = [];
    if (!collectJson1Leaves(parsed.op, [], leaves)) continue;
    if (leaves.some((leaf) => leaf.path.length >= 3 && String(leaf.path[0]) === "tables" && String(leaf.path[2]) === "cellData")) {
      return true;
    }
  }
  return false;
}

function lockedCellRowsFromSnapshot(
  snapshot: unknown,
  lockedByTable: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const tables = isPlainObject(snapshot) && isPlainObject(snapshot.tables)
    ? snapshot.tables as Record<string, unknown>
    : undefined;
  for (const [tableId, lockedSet] of lockedByTable) {
    const rowIndices = new Set<string>();
    const table = tables && isPlainObject(tables[tableId]) ? tables[tableId] as Record<string, unknown> : undefined;
    if (table) {
      if (Array.isArray(table.recordOrder)) {
        for (let idx = 0; idx < table.recordOrder.length; idx += 1) {
          if (lockedSet.has(String(table.recordOrder[idx]))) rowIndices.add(String(idx));
        }
      }
      if (isPlainObject(table.rowIndex)) {
        for (const recId of lockedSet) {
          const idx = table.rowIndex[recId];
          if (idx !== undefined && idx !== null) rowIndices.add(String(idx));
        }
      }
      if (isPlainObject(table.rowId)) {
        for (const [rowIdx, recId] of Object.entries(table.rowId)) {
          if (lockedSet.has(String(recId))) rowIndices.add(String(rowIdx));
        }
      }
    }
    out.set(tableId, rowIndices);
  }
  return out;
}

/**
 * Structurally checks whether any Base collaboration mutation attempts to edit/delete a locked form response
 * record, delete/change fields or schema on a table containing locked records, delete a locked table, or
 * perform raw/piggybacked `cellData` or index edits targeting locked rows.
 *
 * Fails closed on unparseable or unrecognized non-permission Base mutations while allowing edits/inserts to
 * unlocked records (even if their text values happen to mention a locked record's 6-character ID) and strictly
 * additive `config.options` appends for `allowOther` choice fields.
 */
export function changesetTouchesLockedBaseRecords(
  mutations: readonly { id?: string; data?: string; params?: unknown }[],
  lockedByTable: ReadonlyMap<string, ReadonlySet<string>>,
  lockedCellRowsByTable?: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  if (lockedByTable.size === 0 || !mutations.length) return false;
  for (const mutation of mutations) {
    const mid = (mutation.id ?? "").toLowerCase();
    if (mid === "base.mutation.set-permission-rule" || mid === "base.mutation.set-permission-rules" || mid.includes("permission")) {
      continue;
    }
    if (mid !== "base.mutation.apply-base-json1") {
      // Fail closed on any unrecognized non-permission edit mutation targeting a Base with locked records.
      return true;
    }

    const parsed = parseJson1Op(mutation);
    if (!parsed.ok) return true;
    const { op } = parsed;

    if (op === null) continue;
    const leaves: Json1Leaf[] = [];
    if (!collectJson1Leaves(op, [], leaves)) return true;

    const touchedUnlockedRecords = new Map<string, Set<string>>();
    const touchedCellDataRows = new Map<string, Set<string>>();
    const pickedRecordOrderSlots = new Map<string, Set<number>>();
    const droppedRecordOrderSlots = new Map<string, Set<number>>();

    for (const { path, op: comp } of leaves) {
      if (path.length === 0) return true;
      const rootKey = String(path[0]);

      if (rootKey === "tableOrder") {
        if (path.length === 1) return true;
        if (typeof comp.r === "string" && lockedByTable.has(comp.r)) return true;
        if (comp.p !== undefined) return true;
        continue;
      }

      if (rootKey !== "tables") continue;
      if (path.length === 1) return true;

      const tableId = String(path[1]);
      const lockedSet = lockedByTable.get(tableId);
      if (!lockedSet || lockedSet.size === 0) continue;

      // Removing or replacing the entire locked table (`["tables", tableId, { r: ... }]`).
      if (path.length === 2) return true;

      const section = String(path[2]);
      if (section === "fieldOrder") {
        if (path.length === 3) return true;
        if (comp.r !== undefined || comp.p !== undefined || comp.d !== undefined) return true;
        continue;
      }

      if (section === "fields") {
        if (path.length === 3) return true;
        // Allow strictly additive insertion of a brand-new field OR strictly additive `config.options` append
        // (preserving all non-options config keys and all existing options unchanged for `allowOther: true`),
        // and refuse deleting, renaming, retyping, or removing/editing existing options on a locked table.
        const keys = Object.keys(comp);
        const isPureNewFieldInsert = path.length === 4 && keys.length === 1 && keys[0] === "i";
        const isAdditiveConfigUpdate = path.length === 5 && String(path[4]) === "config" && isStrictlyAdditiveConfigOptions(comp);
        const isAdditiveOptionsArrayUpdate = path.length === 6
          && String(path[4]) === "config"
          && String(path[5]) === "options"
          && keys.length === 2
          && "r" in comp
          && "i" in comp
          && isStrictlyAdditiveOptionsArray(comp.r, comp.i);
        if (!isPureNewFieldInsert && !isAdditiveConfigUpdate && !isAdditiveOptionsArrayUpdate) return true;
        continue;
      }

      if (section === "primaryFieldId" || section === "rowIndex" || section === "rowId" || section === "colIndex" || section === "colId") {
        return true;
      }

      if (section === "records") {
        if (path.length === 3) return true;
        const recId = String(path[3]);
        if (lockedSet.has(recId)) return true;
        let set = touchedUnlockedRecords.get(tableId);
        if (!set) {
          set = new Set<string>();
          touchedUnlockedRecords.set(tableId, set);
        }
        set.add(recId);
        continue;
      }

      if (section === "recordOrder") {
        if (path.length === 3) return true;
        if (comp.r !== undefined) {
          if (typeof comp.r !== "string" || lockedSet.has(comp.r)) return true;
        }
        if (typeof comp.p === "number") {
          let set = pickedRecordOrderSlots.get(tableId);
          if (!set) {
            set = new Set<number>();
            pickedRecordOrderSlots.set(tableId, set);
          }
          set.add(comp.p);
        }
        if (typeof comp.d === "number") {
          let set = droppedRecordOrderSlots.get(tableId);
          if (!set) {
            set = new Set<number>();
            droppedRecordOrderSlots.set(tableId, set);
          }
          set.add(comp.d);
        }
        continue;
      }

      if (section === "cellData") {
        if (path.length < 4) return true;
        const rowKey = String(path[3]);
        const lockedRows = lockedCellRowsByTable?.get(tableId);
        if (lockedRows) {
          if (!/^(0|[1-9]\d*)$/.test(rowKey) || lockedRows.has(rowKey)) return true;
        }
        let set = touchedCellDataRows.get(tableId);
        if (!set) {
          set = new Set<string>();
          touchedCellDataRows.set(tableId, set);
        }
        set.add(rowKey);
        continue;
      }
    }

    // Reject raw `cellData` edits unless exclusively accompanying unlocked record mutations on the same table.
    for (const [tableId, cellRows] of touchedCellDataRows) {
      const unlocked = touchedUnlockedRecords.get(tableId);
      if (!unlocked || unlocked.size === 0 || cellRows.size > unlocked.size) return true;
    }

    // Reject JSON1 pick-without-drop removals from `recordOrder` on a locked table.
    for (const [tableId, picked] of pickedRecordOrderSlots) {
      const dropped = droppedRecordOrderSlots.get(tableId);
      for (const slot of picked) {
        if (!dropped?.has(slot)) return true;
      }
    }
  }
  return false;
}
/** Strictly view-only capabilities for a participant viewing a file presented in a call (AGH-131). */
const presentationViewCapabilities: FileCapabilities = {
  canRead: true, canComment: false, canEdit: false, canCreateChild: false,
  canMove: false, canTrash: false, canDelete: false,
  canSeeAccess: false, canShare: false, canManageAccess: false,
  canCopy: false, canDuplicate: false, canPrint: false, canDownload: false, canExport: false,
  canReadHistory: false,
};

export function setUpCollaboration(options: CollaborationOptions) {
  const { service, endpoint, history, comments, documents, memberships, log } = options;
  const people = peopleOf(memberships, options.serviceAccounts, options.agentAccounts);
  const materializer = new UnitSnapshotMaterializer(options.runtime);
  const database = service.dbAdapter;
  const dbContext = (customData: CustomData = {}) => ({ userID: "workspace", customData, request: {} });

  /** The unit of a Drive file, or `undefined` for one the SDK made for itself, such as a conversion's. */
  async function unitOf(unitID: string) {
    const unit = await database.getUnit(dbContext(), unitID);
    return unit ? { unit, file: isFileUnit(unit.metadata) ? unit.metadata : undefined } : undefined;
  }

  /** Users who accessed a unit via a temporary call presentation grant, tracked for immediate eviction (AGH-131). */
  const temporaryViewers = new Map<string, Set<string>>();
  const recordTemporaryViewer = (unitID: string, userID: string) => {
    let set = temporaryViewers.get(unitID);
    if (!set) { set = new Set(); temporaryViewers.set(unitID, set); }
    set.add(userID);
  };
  const mayViewPresented = async (context: ExecutionContext | undefined, unitID: string) => {
    if (!context || agentCall(context)) return false;
    const provider = options.presentations?.();
    if (!provider) return false;
    if (!await provider.mayViewPresented(context, unitID)) return false;
    // EN2: protected files require an approved browser with a fresh proof even during a call presentation.
    if (documents?.protect) {
      try {
        await documents.protect(callerOf(context), unitID, "open");
      } catch {
        return false;
      }
    }
    recordTemporaryViewer(unitID, context.actor.id);
    return true;
  };

  /** Whether the context may do the action to the unit: the workspace's answer for a file, its maker's for the SDK's own. */
  async function may(context: ExecutionContext | undefined, unitID: string, action: Action, found: Awaited<ReturnType<typeof unitOf>>) {
    if (!found) {
      if (action !== "comment") return true; // The document service checks that the requested unit exists.
      // Drive can hold the file before its first editor has initialized the collaboration unit.
      if (!context || !documents) return false;
      const caller = callerOf(context);
      const file = await documents.find(caller, unitID);
      return Boolean(file && unitTypes[file.kind] !== undefined && await documents.allowed(caller, unitID, action));
    }
    if (!found.file) return Boolean(context) && found.unit.creatorID === context!.actor.id;
    if (!context || context.workspace !== found.file.workspace || !documents) return false;
    if (await documents.allowed(callerOf(context), unitID, action)) return true;
    // AGH-131: temporary view-only access during an active call presentation (never edit, comment, export or history).
    return action === "read" && found.unit.type !== UniverType.UNIVER_SLIDE && await mayViewPresented(context, unitID);
  }
  /** A document's content, the newest or at a revision, with changes put on it that are not committed yet. */
  async function contentAt(unitID: string, revision = 0, beyond: readonly IChangeset[] = []) {
    const found = await unitOf(unitID);
    if (!found) return undefined;
    const loaded = await service.getUnitLoadDataWithBlocks({ unitID, type: found.unit.type, revision }, { userID: "workspace", customData: { trusted: true } });
    const changesets = [...loaded.changesets, ...beyond.map((changeset) => ({ ...changeset, metadata: {} }))];
    return { data: await dataOf(found.unit.type, { ...loaded, changesets, targetRevision: loaded.targetRevision + beyond.length }), revision: loaded.targetRevision };
  }
  /** The documents' protected parts, decided by the authorization service (parts.ts). */
  const parts = options.authorization?.createPart ? officeParts({
    authorization: options.authorization, memberships,
    people: (workspace, ids, context) => people(workspace, ids, context?.localization),
    content: (unitID) => contentAt(unitID),
    revision: async (unitID) => (await unitOf(unitID))?.unit.headRevision,
    async unopened(workspace, unitID) {
      const entry = await documents?.entry(workspace, unitID);
      if (!documents || !entry || entry.importName || !Object.hasOwn(unitTypes, entry.kind)) return undefined;
      const by: Caller = { workspace, user: entry.owner ?? "workspace" };
      const data = (await documents.read(by, unitID).catch(() => undefined))?.snapshot;
      return data === undefined ? undefined : { data, open: () => collaboration.open(by, unitID) };
    },
    makerOf: async (workspace, unitID) => (await documents?.entry(workspace, unitID))?.owner,
    ownerOf: async (workspace, unitID) => { const entry = await documents?.entry(workspace, unitID); return entry?.sharedDriveId ? undefined : entry?.owner; },
    async submit(unitID, mutations, revision) {
      const found = await unitOf(unitID);
      if (!found) return;
      const memberID = `workspace:${randomUUID()}`;
      await service.submitChangeset({ changeset: parseChangesetToProtocol({ unitID, type: found.unit.type as never, baseRev: revision, revision: revision + 1, userID: "workspace", memberID, sid: memberID, reqId: 1, mutations }) },
        { userID: "workspace", memberID, customData: { trusted: true } });
    },
    mayFile: async (context, unitID, action) => may(context, unitID, action, await unitOf(unitID)),
    log, ...(options.recordPart ? { record: options.recordPart } : {}),
    // Everyone with the document open asks again about the parts that changed, each as themselves.
    changed: async (unitID, ids) => {
      for (const objectId of ids) {
        await endpoint.publishTrustedUnitEvent({ unitID, memberID: "workspace", userID: "workspace", eventID: "update_permission_obj", data: { updatePermissionObjEvent: { objectId, strategies: [] } } })
          .catch(log);
      }
    },
  }) : undefined;

  /**
   * Refuses a call the context may not make. One that came from outside, from a session or a request, of a context
   * that is not its person's own is decided by the pipeline as well, at each call: an app whose item was revoked
   * stops at its next call (AGP-071). The workspace's own calls were decided where they began: `trusted` ones by the
   * module itself, `admitted` ones, this port's reads and changes for a capability, by the pipeline that ran it.
   */
  async function require(customData: CustomData | undefined, unitID: string, action: Action, message: string) {
    const context = contextIn(customData);
    const found = await unitOf(unitID);
    if (!await may(context, unitID, action, found)) throw denied(message);
    if (context && !customData?.trusted && !customData?.admitted && agentCall(context) && (found?.file || (!found && action === "comment"))) {
      if (!options.pipeline) throw denied("A program works in a document through the workspace's capabilities, such as office.sheet.write.");
      await options.pipeline.admit(context, standsFor(action), { id: unitID }).catch((error: unknown) => {
        if (error instanceof WorkspaceError) throw denied(error.message);
        throw error;
      });
    }
  }

  /* ---- the service's own checks, on every way into it ---- */
  service.use("readUnitData", async (ctx, next) => {
    // Drive's copy is written by this module itself, after a change someone was allowed to make.
    if (!ctx.customData.trusted) await require(ctx.customData, ctx.request.unitID, "read", "You do not have access to this document.");
    await next();
  });
  service.use("submitChangeset", async (ctx, next) => {
    const { changeset } = ctx.request;
    // A change made only of comments needs commenting; anything else needs editing (DOC-05).
    const action = isCommentOnlyChangeset(changeset) ? "comment" : "edit";
    const context = contextIn(ctx.customData);
    await require(ctx.customData, changeset.unitID, action, action === "edit" ? "You can view this document but not change it." : "You cannot comment on this document.");
    // A mention is off inside a formula (MN2, decision 0094 point 4): a field forced into one is refused, from any way in.
    const problem = action === "edit" ? formulaMentionProblem(changeset.mutations ?? []) ?? partialTextProblem(changeset.mutations ?? []) : undefined;
    if (problem) throw new CollabError("INVALID_REQUEST", problem);
    // "Agent changes need review" (AGP-053): an agent's change to the content never reaches the main document, by
    // whatever way it came, a collaboration session opened with a delegation included. A comment is not content.
    if (action === "edit") {
      const unitInfo = await unitOf(changeset.unitID);
      if (unitInfo?.file && documents?.lockState) {
        const lock = await documents.lockState(unitInfo.file.workspace, changeset.unitID);
        if (lock?.locked) throw new CollabError("OT_CONFLICT", fileLockRefusalMessage(lock), { retryable: false });
      }
      if (unitInfo?.file?.kind === "base" && (options.baseRecordLocks || options.approvalRecordLocks)) {
        const effectiveLocks = ctx.customData.trustedReportingSync
          ? options.baseRecordLocks?.()
          : mergeBaseRecordLocks(options.baseRecordLocks ?? (() => undefined), options.approvalRecordLocks ?? (() => undefined));
        const lockedByTable = await effectiveLocks?.lockedRecordsByTable(unitInfo.file.workspace, changeset.unitID);
        if (lockedByTable && lockedByTable.size > 0) {
          const mutations = changeset.mutations ?? [];
          let lockedCellRowsByTable: Map<string, Set<string>> | undefined;
          if (mutationsTouchCellData(mutations)) {
            try {
              const loaded = await service.getUnitLoadDataWithBlocks(
                { unitID: changeset.unitID, type: unitInfo.unit.type, revision: 0 },
                { userID: "workspace", customData: { trusted: true } },
              );
              const snapshot = await dataOf(unitInfo.unit.type, loaded);
              lockedCellRowsByTable = lockedCellRowsFromSnapshot(snapshot, lockedByTable);
            } catch {
              throw denied("Locked form response or approval reporting records cannot be edited or deleted.");
            }
          }
          if (changesetTouchesLockedBaseRecords(mutations, lockedByTable, lockedCellRowsByTable)) {
            throw denied("Locked form response or approval reporting records cannot be edited or deleted.");
          }
        }
      }
      if (context && options.reviewHolds && unitInfo?.file) {
        // Where the organization offers no worktrees the rule refuses with its own reason, which the session is told.
        const held = await options.reviewHolds(context, changeset.unitID).catch((error: unknown) => {
          if (error instanceof WorkspaceError) throw denied(error.message);
          throw error;
        });
        if (held) throw denied(reviewHeld().message);
      }
      // AGH-136: tag collaborative edits made while the editor is participating in a meeting presenting this file.
      if (context && !ctx.customData.trusted && unitInfo?.file) {
        const meetingTitle = await options.presentations?.()?.activeMeetingTitle?.(
          context.workspace,
          context.actor.id,
          changeset.unitID,
        ).catch(() => undefined);
        if (meetingTitle) {
          ctx.customData.meetingEditNote = `Edited during ${meetingTitle}`;
        }
      }
    }
    // Old tabs expect the server to supply the mark. Accepting that request would lose the selection.
    if (changeset.type === UniverType.UNIVER_DOC) {
      for (const mutation of changeset.mutations) {
        if (mutation.id !== AddCommentMutation.id) continue;
        const input = paramsOf(mutation) as { deriveDocumentCommentAnchor?: boolean; workspaceDocAnchor?: boolean } | undefined;
        if (input?.deriveDocumentCommentAnchor || input?.workspaceDocAnchor) {
          throw new CollabError("INVALID_REQUEST", "Reload the document before commenting on selected text.");
        }
      }
    }
    await next();
    // BP65 (W.2): when a human person edits a document directly, clear active visual AI text marks while preserving provenance history.
    if (action === "edit" && context && !agentCall(context) && context.actor.kind === "person" && !ctx.customData.trusted) {
      void options.aiDisclosure?.()?.markTextEdited(context.workspace, changeset.unitID).catch(() => undefined);
    }
  });
  service.use("commitChangeset", reviewedRevision);
  // Every change made as somebody, from an editor, an agent, a program or a merged worktree, is checked against the
  // document's protected parts as it will be applied, for that somebody (PP1, decision 0095; parts-guard.ts).
  service.use("commitChangeset", async (ctx, next) => {
    const context = contextIn(ctx.customData);
    const { changeset, unit, expectedHeadRevision } = ctx;
    const reporting = ctx.customData.trustedReportingSync === true;
    if (reporting && (ctx.customData.admitted !== true || !context || !isFileUnit(unit.metadata) ||
        context.workspace !== unit.metadata.workspace || unit.type !== UniverType.UNIVER_BASE)) {
      throw denied("Approval reporting requires an admitted caller in the Base file's workspace.");
    }
    if (!parts || !context || !isFileUnit(unit.metadata) || isCommentOnlyChangeset(changeset)) return next();
    const mutations = changeset.mutations ?? [];
    const restored = mutations.find(({ id }) => id === REVERT);
    const at = async (revision: number, beyond: readonly IChangeset[] = []) => (await contentAt(unit.unitID, revision, beyond))?.data;
    await parts.change({
      context, workspace: unit.metadata.workspace, unitID: unit.unitID, type: unit.type, mutations, required: ctx.requiredUnitPermissions, recorded: !ctx.customData.admitted,
      trustedReportingSync: reporting,
      // Both are read the same way, with a change on top, so that only the change tells them apart.
      before: () => at(expectedHeadRevision, [{ ...changeset, mutations: [] }]),
      after: () => restored ? at(Number((paramsOf(restored) as { revision?: number } | undefined)?.revision)) : at(expectedHeadRevision, [changeset]),
    }, next);
  });
  service.use("createUnit", async (ctx, next) => {
    // Only this module makes the unit of a file. What the SDK makes for itself, a conversion's, is its maker's alone.
    if (!ctx.customData.trusted) {
      if (isFileUnit(ctx.unit.metadata)) throw denied("Documents are made through Drive.");
      ctx.unit.metadata.temporary = true;
    }
    await next();
  });
  const trustedOnly = async (ctx: { customData: CustomData }, next: () => Promise<void>) => {
    if (!ctx.customData.trusted) throw denied("Documents are deleted and recovered through Drive.");
    await next();
  };
  service.use("deleteUnits", trustedOnly);
  service.use("recoverUnits", trustedOnly);

  /**
   * What the context may do to a file's unit, in one answer: `undefined` when it may not read it. Someone in a
   * document is checked again against it, so any change of their rights reaches their editor.
   */
  async function rightsIn(context: ExecutionContext, unitID: string) {
    const found = await unitOf(unitID);
    if (!found?.file) return await may(context, unitID, "read", found) ? "unit" : undefined;
    if (context.workspace !== found.file.workspace || !documents) return undefined;
    // A session that is not its person's own stays while its grant still lets it read the file, asked unrecorded.
    if (agentCall(context) && !await options.pipeline?.admits(context, standsFor("read"), { id: unitID })) return undefined;
    const capabilities = await documents.capabilities(callerOf(context), unitID);
    if (capabilities?.canRead) return JSON.stringify(capabilities);
    if (found.unit.type !== UniverType.UNIVER_SLIDE && await mayViewPresented(context, unitID)) return "presented:view";
    return undefined;
  }

  /* ---- the realtime rooms: who is in which document, as whom ---- */
  const present = new Map<string, Map<string, { userID: string; context: ExecutionContext; rights: string }>>();
  endpoint.use("connect", async (ctx, next) => {
    const context = contextIn(ctx.session.customData);
    const [person] = context ? await people(context.workspace, [ctx.session.userID], context.localization) : [];
    ctx.member.name = person?.name ?? context?.actor.name ?? ctx.session.userID;
    if (person?.picture) ctx.member.avatar = person.picture;
    await next();
  });
  endpoint.use("joinUnit", async (ctx, next) => {
    const context = contextIn(ctx.session.customData);
    await require(ctx.session.customData, ctx.unitID, "read", "You do not have access to this document.");
    await next();
    const room = present.get(ctx.unitID) ?? new Map();
    present.set(ctx.unitID, room);
    room.set(ctx.session.memberID, { userID: ctx.session.userID, context: context!, rights: await rightsIn(context!, ctx.unitID) ?? "" });
  });
  endpoint.on("memberLeftUnit", ({ session, unitID }) => {
    present.get(unitID)?.delete(session.memberID);
    if (!present.get(unitID)?.size) present.delete(unitID);
  });

  /**
   * Checks everyone in an open document against the workspace's answer as it is now (AUTH-08): someone who may no
   * longer read it is put out, someone whose rights changed in any other way is told to ask again.
   */
  async function recheck() {
    const changed = new Set<string>();
    for (const [unitID, room] of present) {
      for (const [memberID, member] of room) {
        try {
          const rights = await rightsIn(member.context, unitID);
          if (!rights) {
            // Closing the session is the service's way to put one person out; their editor then finds the file gone.
            room.delete(memberID);
            await endpoint.evictSessions({ unitID, memberID });
            continue;
          }
          if (rights !== member.rights) {
            member.rights = rights;
            changed.add(unitID);
          }
        } catch (error) { log(error); }
      }
    }
    // A trusted event reaches everyone in the room but its origin, so the workspace is the origin: every editor
    // there asks again what it may do, and each gets its own answer. Its data is the protocol's message field.
    for (const unitID of changed) {
      const updatePermissionObjEvent = { objectId: unitID, strategies: [] };
      await endpoint.publishTrustedUnitEvent({ unitID, memberID: "workspace", userID: "workspace", eventID: "update_permission_obj", data: { updatePermissionObjEvent } })
        .catch(log);
    }
  }
  let checking = false;
  const sweep = setInterval(() => {
    if (checking) return;
    checking = true;
    void recheck().finally(() => { checking = false; });
  }, options.recheckMs ?? 2000);
  sweep.unref();

  /* ---- versions and comments, by the same answers ---- */
  const versions = async (ctx: { customData: CustomData; request: { unitID: string } }, next: () => Promise<void>) => {
    await require(ctx.customData, ctx.request.unitID, "read_history", "Seeing versions needs an editor's access.");
    await next();
  };
  history.use("getHistoryList", versions);
  history.use("listHistoryCreators", versions);
  history.use("getHistoryChangesets", versions);
  comments.use("listComments", async (ctx, next) => {
    const found = await unitOf(ctx.request.unitID);
    if (found?.file) {
      // AGH-131: temporary presentation view access never exposes document comment threads.
      const context = contextIn(ctx.customData);
      if (!context || context.workspace !== found.file.workspace || !documents
        || !await documents.allowed(callerOf(context), ctx.request.unitID, "read")) {
        throw denied("You do not have access to this document.");
      }
      if (!ctx.customData.trusted && !ctx.customData.admitted && agentCall(context)
        && !await options.pipeline?.admits(context, standsFor("read"), { id: ctx.request.unitID })) {
        throw denied("You do not have access to this document.");
      }
    } else {
      await require(ctx.customData, ctx.request.unitID, "read", "You do not have access to this document.");
    }
    await next();
  });
  const commenting = async (ctx: { customData: CustomData; request: { unitID: string; attachments?: readonly string[] } }, next: () => Promise<void>) => {
    await require(ctx.customData, ctx.request.unitID, "comment", "You cannot comment on this document.");
    const context = contextIn(ctx.customData);
    if (ctx.request.attachments?.length) {
      if (!documents || !context) throw denied("Attaching files requires access to Drive.");
      const caller = callerOf(context);
      for (const id of ctx.request.attachments) {
        const file = await documents.find(caller, id);
        if (!file || file.kind === "folder") throw denied("An attachment is unavailable in Drive.");
      }
    }
    await next();
    if (context && (agentCall(context) || context.actor.kind === "service")) {
      void options.aiDisclosure?.()?.recordDisclosure({
        workspace: context.workspace,
        resourceType: "drive.file",
        resourceId: ctx.request.unitID,
        contentKind: "interaction",
        modelUse: "office.comment",
        standards: [],
        humanEdited: false,
        sourceOrigin: "generated",
        explicitLabel: "AI",
      }).catch(() => undefined);
    }
  };
  const unicode = new RegExp("^\\p{RGI_Emoji}$", "v");
  comments.use("setCommentReaction", (ctx, next) => commenting(ctx, async () => {
    const { emoji, active } = ctx.request;
    // Removals remain possible after an organization withdraws an image or disables its catalog.
    if (active && !unicode.test(emoji) && !unicode.test(emoji + "\uFE0F")) {
      const context = contextIn(ctx.customData);
      if (!context || !await options.emojiCatalog?.()?.available(context.workspace, emoji)) {
        throw denied("This reaction is not available in this workspace.");
      }
    }
    await next();
  }));
  comments.use("addComment", commenting);
  comments.use("replyComment", commenting);
  comments.use("editComment", commenting);
  comments.use("setThreadSolved", commenting);
  comments.use("deleteComment", async (ctx, next) => {
    // One's own comment (or a comment left by one's own agent/delegated app), or anyone's for document managers.
    const authorId = ctx.target.authorUserID;
    let isOwn = authorId === ctx.userID;
    if (!isOwn && parseDelegatedAuthorId(authorId)?.userId === ctx.userID) {
      isOwn = true;
    }
    if (!isOwn) {
      const context = contextIn(ctx.customData);
      const agent = context ? await options.agentAccounts?.()?.of(context.workspace, authorId).catch(() => undefined) : undefined;
      if (agent && agent.person === ctx.userID) isOwn = true;
    }
    if (!isOwn) {
      await require(ctx.customData, ctx.request.unitID, "manage_access", "Only its author or a manager can delete a comment.");
    } else await require(ctx.customData, ctx.request.unitID, "comment", "You cannot comment on this document.");
    await next();
  });

  /* ---- the units of Drive's files ---- */
  function blank(kind: string, id: string, name: string): CreateUnitFromDataInput {
    switch (unitTypes[kind]) {
      case UniverType.UNIVER_SHEET:
        return { type: UniverType.UNIVER_SHEET, data: {
          id, rev: 1, name, appVersion: "", locale: LocaleType.EN_US, sheetOrder: ["sheet-1"], styles: {}, resources: [],
          sheets: { "sheet-1": { id: "sheet-1", name: "Sheet1", rowCount: 1000, columnCount: 26, cellData: {} } },
        } as IWorkbookData };
      // A smart doc is the SDK's modern, pageless format; a doc is paged.
      case UniverType.UNIVER_DOC: return { type: UniverType.UNIVER_DOC, data: {
        ...getDocsEmptySnapshot(id, LocaleType.EN_US, name, kind === "smartdoc" ? DocumentFlavor.MODERN : DocumentFlavor.TRADITIONAL), rev: 1, title: name,
      } };
      case UniverType.UNIVER_SLIDE: return { type: UniverType.UNIVER_SLIDE, data: { ...getSlidesEmptySnapshot(id, LocaleType.EN_US, name), rev: 1 } };
      case UniverType.UNIVER_BOARD: return { type: UniverType.UNIVER_BOARD, data: { ...getBoardsEmptySnapshot(id, name), rev: 1 } };
      case UniverType.UNIVER_BASE: return { type: UniverType.UNIVER_BASE, data: { ...getBasesEmptySnapshot(id), rev: 1, name } };
      case UniverType.UNIVER_PDF: return { type: UniverType.UNIVER_PDF, data: { ...getPdfsEmptySnapshot(id, name), rev: 1 } };
      default: throw new WorkspaceError("invalid_input", "This file is not a document of the editors.");
    }
  }

  async function fileFor(caller: Caller, id: string) {
    if (!documents) throw new WorkspaceError("not_configured", "Documents need the files module.");
    const file = await documents.find(caller, id);
    if (!file) throw new WorkspaceError("not_found", "There is no such file, or it has not been shared with you.");
    if (!(file.kind in unitTypes)) throw new WorkspaceError("invalid_input", `${file.name} is not a document of the editors.`);
    return file;
  }
  /**
   * A protected document's content reaches only an approved browser with a fresh proof (EN2, decision 0044): a program,
   * an agent or a tool is told why, before anything is read. The service's own checks hold it back too (`allowed`).
   */
  const protectedFor = (caller: Caller, id: string, use: "open" | "collaborate") => documents?.protect?.(caller, id, use);

  const opening = new Map<string, Promise<{ type: UniverType; revision: number }>>();
  const collaboration: Collaboration = {
    async open(caller, id, initial) {
      const existing = await unitOf(id);
      if (existing?.file && existing.file.workspace === caller.workspace && caller.context && !agentCall(caller.context)
        && await options.presentations?.()?.mayViewPresented(caller.context, id)) {
        // EN2: enforce protected-file browser approval on presented files too, re-throwing refusal.
        await protectedFor(caller, id, "open");
        const hasDriveRead = documents ? await documents.allowed(caller, id, "read").catch(() => false) : false;
        // The slide unit and its change history include speaker notes. A temporary viewer
        // gets only the current audience copy, never access to the collaboration room.
        if (!hasDriveRead && existing.unit.type === UniverType.UNIVER_SLIDE) {
          const type = existing.unit.type;
          const loaded = await service.getUnitLoadDataWithBlocks({ unitID: id, type, revision: 0 },
            { userID: caller.user, customData: { trusted: true } });
          const deck = await dataOf(type, loaded) as ISlideData;
          const presentedSlides = { ...deck, slides: Object.fromEntries(Object.entries(deck.slides).map(([key, page]) => {
            const { speakerNotes, ...visible } = page;
            return [key, visible];
          })) };
          if (!await mayViewPresented(caller.context, id)) throw new WorkspaceError("forbidden", "The presentation has ended.");
          return { type, revision: loaded.targetRevision, presentedSlides };
        }
        if (!hasDriveRead) recordTemporaryViewer(id, caller.user);
        return { type: existing.unit.type, revision: existing.unit.headRevision };
      }
      const file = await fileFor(caller, id);
      if (file.protected) await protectedFor(caller, id, "open");
      const found = await unitOf(id);
      if (found) {
        if (!found.file || found.file.workspace !== caller.workspace) throw new WorkspaceError("conflict", "This document's collaboration data belongs elsewhere.");
        return { type: found.unit.type, revision: found.unit.headRevision };
      }
      // Two browsers opening a new document at once make it once.
      const key = `${caller.workspace}\u0000${id}`;
      const pending = opening.get(key) ?? (async () => {
        // An upload opened with an editor is kept as it came until the page converts it and hands the result here.
        const stored = file.importName ? { snapshot: undefined } : await documents!.read(caller, id);
        const mayEdit = await documents!.allowed(caller, id, "edit");
        const lock = await documents?.lockState?.(caller.workspace, id);
        if (initial !== undefined && lock?.locked) {
          throw new WorkspaceError("conflict", fileLockRefusalMessage(lock), {
            detail: { reason: "file_locked", lockReason: lock.lockReason ?? "manual", ...(lock.lockedForApprovalId ? { approvalId: lock.lockedForApprovalId } : {}) },
            retryable: false,
          });
        }
        const effectiveInitial = lock?.locked ? undefined : initial;
        const branded = stored.snapshot === undefined && effectiveInitial === undefined && !file.importName
          ? await options.brandedBlank?.(caller.workspace, file.kind, id, file.name)
          : undefined;
        const given = stored.snapshot ?? (mayEdit ? effectiveInitial : undefined) ?? branded;
        if (file.importName && given === undefined) throw new WorkspaceError("precondition_failed", `${file.name} has not been converted yet. Someone who may edit it opens it once.`);
        // An imported document carries its pictures inline: they become the file's parts before its unit is made, so
        // that the document names them as the editors' own pictures are named (OD2). A refused picture stays inline.
        const moved = given !== undefined && mayEdit && options.inlinePictures
          ? await options.inlinePictures(caller, id, given).catch((error: unknown) => { log(error); return 0; }) : 0;
        // A copy's, an import's or a browser-only document's content brings protected parts that are not this file's:
        // each becomes one of its own before the document is made (PP1, parts.ts).
        const adopted = given !== undefined && parts ? await parts.adopt(caller.workspace, id, given, caller.user) : given;
        // Imports, copies and templates carry the converter or source's unit ID inside resources (charts, drawings, pivots).
        const reboundSnapshot = adopted !== undefined ? rebindSnapshotUnitId(adopted, id) : undefined;
        const made = reboundSnapshot === undefined ? blank(file.kind, id, file.name)
          : { type: unitTypes[file.kind], data: { ...(reboundSnapshot as object), id, rev: 1 } } as CreateUnitFromDataInput;
        const result = await service.createUnitFromData({ ...made, metadata: { file: true, workspace: caller.workspace, kind: file.kind } satisfies FileUnit },
          { userID: caller.user, customData: { trusted: true, context: caller.context } });
        // The first content of a file that had none is Drive's too. Lazily persisting a branded blank
        // template on first open must not bump versions or reset an existing pending approval.
        if (stored.snapshot === undefined && reboundSnapshot !== undefined) {
          await documents!.mirror(caller, id, { snapshot: reboundSnapshot, preview: previewOf(made.type, reboundSnapshot) }, result.headRevision, {
            skipVersionTracking: effectiveInitial === undefined,
          });
        } else if (moved || reboundSnapshot !== given) {
          // Drive's copy names the parts too, as the unit does, without counting as a change of the document.
          await documents!.mirror(caller, id, { snapshot: reboundSnapshot, preview: previewOf(made.type, reboundSnapshot) }, result.headRevision, { skipVersionTracking: true });
        }
        return { type: made.type, revision: result.headRevision };
      })().finally(() => opening.delete(key));
      opening.set(key, pending);
      return pending;
    },
    async read(caller, id) {
      const file = await fileFor(caller, id);
      if (file.protected) await protectedFor(caller, id, "collaborate");
      const { type } = await collaboration.open(caller, id);
      const loaded = await service.getUnitLoadDataWithBlocks({ unitID: id, type, revision: 0 }, { userID: caller.user, customData: { context: caller.context, admitted: true } });
      return { snapshot: await dataOf(type, loaded), revision: loaded.targetRevision, kind: file.kind };
    },
    async readAtRevision(caller, id, targetRevision) {
      if (!Number.isInteger(targetRevision) || targetRevision < 1) {
        throw new WorkspaceError("invalid_input", "Revision must be a positive integer.");
      }
      const file = await fileFor(caller, id);
      if (file.protected) await protectedFor(caller, id, "collaborate");
      const { type, revision: currentRevision } = await collaboration.open(caller, id);
      if (targetRevision > currentRevision) {
        throw new WorkspaceError("not_found", "The requested document revision does not exist.");
      }
      const loadContext = { userID: caller.user, customData: { context: caller.context, admitted: true } };
      let loaded = await service.getUnitLoadDataWithBlocks({ unitID: id, type, revision: targetRevision }, loadContext);
      if (loaded.targetRevision !== targetRevision && loaded.snapshot.rev <= targetRevision) {
        loaded = {
          ...loaded,
          targetRevision,
          changesets: loaded.changesets.filter((entry) => entry.revision <= targetRevision),
        };
      }
      if (loaded.targetRevision !== targetRevision) {
        throw new WorkspaceError("not_found", "The requested historical revision is no longer retained.");
      }
      return {
        snapshot: await dataOf(type, loaded),
        revision: loaded.targetRevision,
        currentRevision,
        kind: file.kind,
      };
    },
    async submit(caller, id, mutations, baseRevision, change) {
      if (!mutations.length) return baseRevision;
      if ((await fileFor(caller, id)).protected) await protectedFor(caller, id, "collaborate");
      const { type } = await collaboration.open(caller, id);
      const stable = change && "submissionId" in change ? change.submissionId : undefined;
      const notification = change && !("submissionId" in change) && caller.context
        ? await options.toolChanges?.prepare(caller.context, id, baseRevision, change)
        : undefined;
      // The SDK treats (unitID, sid, reqId) as one submission, including across process restarts.
      const operation = change && "operationId" in change ? change.operationId : undefined;
      const memberID = stable ?? notification?.sid ?? `program:${operation ?? randomUUID()}`;
      const authorUserId = collaborationAuthorId(caller);
      const changeset = parseChangesetToProtocol({
        unitID: id, type: type as never, baseRev: baseRevision, revision: baseRevision + 1, userID: authorUserId, memberID,
        sid: memberID, reqId: 1, mutations,
      });
      const commentOnly = isCommentOnlyChangeset(changeset);
      if (!commentOnly) {
        const lock = await documents?.lockState?.(caller.workspace, id);
        if (lock?.locked) {
          if (notification) await notification.cancel().catch(log);
          throw new WorkspaceError("conflict", fileLockRefusalMessage(lock), {
            detail: { reason: "file_locked", lockReason: lock.lockReason ?? "manual", ...(lock.lockedForApprovalId ? { approvalId: lock.lockedForApprovalId } : {}) },
            retryable: false,
          });
        }
      }
      const expectedRevision = change && "expectedRevision" in change ? change.expectedRevision : undefined;
      const trustedReportingSync = Boolean(change && "trustedReportingSync" in change && change.trustedReportingSync);
      const result = await service.submitChangeset({ changeset }, {
        userID: authorUserId,
        memberID,
        customData: {
          context: caller.context,
          admitted: true,
          reviewedRevision: expectedRevision,
          ...(authorUserId !== caller.user ? { historySegmentTag: `agent:${authorUserId}` } : {}),
          ...(!commentOnly ? { syncExternalEdit: true } : {}),
          ...(trustedReportingSync ? { trustedReportingSync: true } : {}),
        },
      });
      if (result.status === "rejected" || result.status === "retry") {
        if (notification) await notification.cancel().catch(log);
        if (result.error.code === "PERMISSION_DENIED") throw new WorkspaceError("forbidden", result.error.message);
        if (result.error.code === "INVALID_REQUEST") throw new WorkspaceError("invalid_input", result.error.message);
        throw new WorkspaceError("conflict", `The change could not be made: ${result.error.message}`);
      }
      // The SDK commitment already succeeded. The durable intent retries an unavailable outbox without editing twice.
      if (notification) await notification.publish(result.changeset.revision).catch(log);
      if (!commentOnly) await documents?.onExternalEdit?.(caller, id, result.changeset.revision);
      if (!commentOnly && caller.context && options.onContentEdited) await options.onContentEdited(caller.context, id, result.changeset.revision).catch(log);
      return result.changeset.revision;
    },
  };

  async function dataOf(type: UniverType, loaded: Awaited<ReturnType<UniverCollabService["getUnitLoadDataWithBlocks"]>>) {
    const { snapshot, sheetBlocks } = loaded.changesets.length ? await materializer.materializeSnapshot(loaded) : loaded;
    switch (type) {
      case UniverType.UNIVER_SHEET: return transformSnapshotToWorkbookData(snapshot, [...sheetBlocks]);
      case UniverType.UNIVER_DOC: return transformSnapshotToDocumentData(snapshot);
      case UniverType.UNIVER_SLIDE: return transformSnapshotToSlideData(snapshot);
      case UniverType.UNIVER_BOARD: return transformSnapshotToBoardData(snapshot);
      case UniverType.UNIVER_BASE: return transformSnapshotToBaseData(snapshot, [...sheetBlocks]);
      case UniverType.UNIVER_PDF: return transformSnapshotToPdfData(snapshot);
      default: throw new Error(`Unit type ${type} has no editor here.`);
    }
  }

  async function download(caller: Caller, id: string) {
    const file = await documents?.find(caller, id);
    if (!documents || !file || file.source || !Object.hasOwn(unitTypes, file.kind)) return undefined;
    if (!await documents.allowed(caller, id, "export")) return undefined;
    await documents.protect?.(caller, id, "export");
    const current = await unitOf(id);
    let snapshot: unknown;
    if (current) {
      if (current.file?.workspace !== caller.workspace || current.file.kind !== file.kind) return undefined;
      const loaded = await service.getUnitLoadDataWithBlocks({ unitID: id, type: current.unit.type, revision: 0 },
        { userID: caller.user, customData: { context: caller.context, admitted: true } });
      snapshot = await dataOf(current.unit.type, loaded);
    } else {
      // A preview cannot initialize an unopened template or convert an imported workbook on the sender's behalf.
      if (file.importName) return undefined;
      snapshot = (await documents.read(caller, id)).snapshot;
    }
    if (snapshot === undefined || snapshot === null || !await documents.allowed(caller, id, "export")) return undefined;
    return { name: `${file.name}.univer.json`, content: Buffer.from(portableSnapshot(file.kind, file.name, snapshot)) };
  }

  /* ---- Drive's copy of each document, a moment after its last change ---- */
  const waiting = new Map<string, { timer: NodeJS.Timeout; by: Caller; contentBy?: Caller; lastContentRevision?: number }>();
  const writing = new Set<Promise<void>>();
  async function mirror(unitID: string, by: Caller, lastContentRevision?: number) {
    const found = await unitOf(unitID);
    if (!found?.file || !documents) return;
    const loaded = await service.getUnitLoadDataWithBlocks({ unitID, type: found.unit.type, revision: 0 }, { userID: "workspace", customData: { trusted: true } });
    const snapshot = await dataOf(found.unit.type, loaded);
    await documents.mirror(by, unitID, { snapshot, preview: previewOf(found.unit.type, snapshot) }, lastContentRevision, {
      skipVersionTracking: lastContentRevision === undefined,
    });
  }
  service.on("changesetCommitted", ({ changeset, customData, userID, requiredUnitPermissions }) => {
    const context = contextIn(customData);
    const unitID = changeset.unitID;
    const commentOnly = isCommentOnlyChangeset(changeset) || (changeset.type === UniverType.UNIVER_DOC &&
      requiredUnitPermissions.length > 0 && requiredUnitPermissions.every((entry) => entry.action === UnitAction.Comment));
    const before = waiting.get(unitID);
    if (before) clearTimeout(before.timer);
    const by: Caller = context ? callerOf(context) : before?.by ?? { workspace: "", user: userID };
    const contentBy = !commentOnly ? by : before?.contentBy;
    const lastContentRevision = !commentOnly ? changeset.revision : before?.lastContentRevision;
    // Live collaborative content edits reset active approvals immediately (without waiting for the 1.2s mirror debounce),
    // while comment-only changesets never bump file versions, alter attribution, or reset approvals.
    if (!commentOnly && !customData?.syncExternalEdit && by.workspace && documents?.onExternalEdit) {
      const resetWork = documents.onExternalEdit(by, unitID, changeset.revision).catch(log).finally(() => writing.delete(resetWork));
      writing.add(resetWork);
    }
    if (!commentOnly && !customData?.syncExternalEdit && context && options.onContentEdited) {
      const editNotice = options.onContentEdited(context, unitID, changeset.revision).catch(log).finally(() => writing.delete(editNotice));
      writing.add(editNotice);
    }
    const mirrorBy = contentBy ?? by;
    const timer = setTimeout(() => {
      waiting.delete(unitID);
      if (!mirrorBy.workspace) return;
      const work = mirror(unitID, mirrorBy, lastContentRevision).catch(log).finally(() => writing.delete(work));
      writing.add(work);
    }, options.mirrorDelayMs ?? 1200);
    waiting.set(unitID, { timer, by, contentBy, lastContentRevision });
  });

  /** Answers Univer's question of what the caller may do in documents, for its own menus and shortcuts. */
  /**
   * What the caller may do in documents, for Univer's permission points. `viewing`: as in a read-only view of the
   * document, such as a reviewer's look at what merging a worktree would make of it (AP5), where nothing is changed
   * or commented and the rest follows the caller's access.
   */
  async function allowed(context: ExecutionContext, requests: { unitID: string; objectID: string; actions: UnitAction[] }[], viewing = false) {
    const known = new Map<string, FileCapabilities | undefined>();
    const capabilities = async (unitID: string) => {
      if (!known.has(unitID)) {
        const found = await unitOf(unitID);
        let answer = !found?.file || found.file.workspace !== context.workspace || !documents ? undefined
          : await documents.capabilities(callerOf(context), unitID);
        if (!answer?.canRead && found?.file && found.file.workspace === context.workspace && await mayViewPresented(context, unitID)) {
          answer = presentationViewCapabilities;
        }
        known.set(unitID, answer);
      }
      return known.get(unitID);
    };
    const objectActions: { unitID: string; objectID: string; actions: { action: UnitAction; allowed: boolean }[] }[] = [];
    // A protected part inside the document is answered as that part, never as the file (parts.ts).
    const onParts = new Map<string, { objectID: string; actions: UnitAction[] }[]>();
    for (const { unitID, objectID, actions } of requests) {
      if (parts && objectID && objectID !== unitID) {
        onParts.set(unitID, [...onParts.get(unitID) ?? [], { objectID, actions }]);
        continue;
      }
      const answer = await capabilities(unitID);
      objectActions.push({ unitID, objectID, actions: actions.map((action) => ({
        action, allowed: (!viewing || viewable.has(actionOf(action))) && Boolean(answer?.[capabilityFor[actionOf(action)] ?? "canEdit"]),
      })) });
    }
    for (const [unitID, asked] of onParts) {
      const answered = (await capabilities(unitID))?.canRead ? await parts!.answers(context, unitID, asked, viewing) : asked.map(({ objectID, actions }) => ({ objectID, actions: actions.map((action) => ({ action, allowed: false })) }));
      for (const entry of answered) objectActions.push({ unitID, ...entry });
    }
    // In the order asked, as the SDK pairs answers with its questions.
    const order = new Map(requests.map((request, index) => [`${request.unitID}\u0000${request.objectID}`, index]));
    objectActions.sort((left, right) => (order.get(`${left.unitID}\u0000${left.objectID}`) ?? 0) - (order.get(`${right.unitID}\u0000${right.objectID}`) ?? 0));
    return { error: { code: ErrorCode.OK, message: "" }, objectActions };
  }

  const presentationCollab: PresentationCollab = {
    async ensureUnit(caller, fileId) {
      const { revision } = await collaboration.open(caller, fileId);
      return { revision };
    },
    async publishOperation({ unitID, memberID, userID, presenter, operation }) {
      await endpoint.publishTrustedUnitEvent({
        unitID,
        memberID: memberID || "workspace",
        userID,
        eventID: "liveshare.operation",
        data: {
          liveShareOperation: {
            unitID,
            presenter,
            operations: {
              [operation.id]: {
                id: operation.id,
                params: JSON.stringify(operation.params),
              },
            },
          },
        },
      });
    },
    async evictUnauthorized(workspace, unitID, userIDs) {
      const room = present.get(unitID);
      if (room) {
        for (const [memberID, member] of [...room]) {
          if (userIDs && !userIDs.includes(member.userID)) continue;
          const rights = await rightsIn(member.context, unitID).catch(() => undefined);
          if (!rights) {
            room.delete(memberID);
            await endpoint.evictSessions({ unitID, memberID }).catch(log);
          }
        }
        if (!room.size) present.delete(unitID);
      }
      // Also evict by userID (covers multi-node rooms and sessions not in local `present`) when normal Drive read is absent.
      const tracked = temporaryViewers.get(unitID);
      const candidates = new Set<string>([...(userIDs ?? []), ...(userIDs ? [] : [...(tracked ?? [])])]);
      for (const userID of candidates) {
        const hasDriveRead = documents ? await documents.allowed({ workspace, user: userID }, unitID, "read").catch(() => false) : false;
        if (!hasDriveRead) {
          await endpoint.evictSessions({ unitID, userID }).catch(log);
          tracked?.delete(userID);
        }
      }
      if (tracked && !tracked.size) temporaryViewers.delete(unitID);
    },
    async readPages(caller, fileId) {
      const file = await fileFor(caller, fileId);
      if (file.protected) {
        throw new WorkspaceError("forbidden", "Protected files cannot be read by an AI agent for spoken narration.");
      }
      if (!isPresentableKind(file.kind)) return undefined;
      const { snapshot, kind } = await collaboration.read(caller, fileId);
      if (!isPresentableKind(kind)) return undefined;
      const pages = extractPresentationPages(kind, file.name, snapshot);
      return { fileId: file.id, name: file.name, kind, pages };
    },
  };

  if (parts) collaboration.parts = parts;
  return {
    collaboration, allowed, dataOf, download, presentationCollab, exportSource: presentationExportSource(service, materializer),
    async close() {
      clearInterval(sweep);
      for (const [unitID, { timer, by, contentBy, lastContentRevision }] of waiting) {
        clearTimeout(timer);
        const mirrorBy = contentBy ?? by;
        if (mirrorBy.workspace) writing.add(mirror(unitID, mirrorBy, lastContentRevision).catch(log));
      }
      waiting.clear();
      await Promise.all(writing);
      await materializer.dispose();
    },
  };
}

/**
 * Wraps the collaboration history adapter and policy so edits committed while the editor is in a running meeting
 * presenting the file start their own history segment annotated with `"Edited during <meeting title>"` in
 * `HistoryRecord.additionalFields` (AGH-136). Register BEFORE constructing `UniverHistoryService` so committed
 * changesets are tagged before the history indexer evaluates them.
 */
export function createMeetingHistoryWrapper(service: UniverCollabService, inner: IHistoryDatabaseAdapter): {
  dbAdapter: IHistoryDatabaseAdapter;
  policy: IHistoryPolicy;
} {
  const noteByRevision = new Map<string, string>();
  const noteBySegment = new Map<string, string | undefined>();
  const segmentTagByRevision = new Map<string, string>();
  const segmentTagBySegment = new Map<string, string | undefined>();
  const authorBySegment = new Map<string, string | undefined>();
  const keyOf = (unitID: string, revision: number) => `${unitID}\u0000${revision}`;

  const remember = <V>(map: Map<string, V>, key: string, value: V) => {
    map.set(key, value);
    if (map.size > 5000) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
  };

  service.on("changesetCommitted", ({ changeset, customData }) => {
    if (isCommentOnlyChangeset(changeset)) return;
    const revKey = keyOf(changeset.unitID, changeset.revision);
    const note = typeof customData?.meetingEditNote === "string" ? customData.meetingEditNote : undefined;
    if (note) remember(noteByRevision, revKey, note);
    const tag = typeof customData?.historySegmentTag === "string" ? customData.historySegmentTag : undefined;
    if (tag) remember(segmentTagByRevision, revKey, tag);
  });

  const basePolicy = new DefaultHistoryPolicy();
  const policy: IHistoryPolicy = {
    evaluate(input) {
      const base = basePolicy.evaluate(input);
      const revKey = keyOf(input.unitID, input.changeset.revision);
      const nextNote = noteByRevision.get(revKey);
      const nextTag = segmentTagByRevision.get(revKey);
      const nextAuthor = input.changeset.userID;
      const segKey = input.currentRecord ? keyOf(input.unitID, input.currentRecord.startRevision) : undefined;
      const prevNote = segKey ? noteBySegment.get(segKey) : undefined;
      const prevTag = segKey ? segmentTagBySegment.get(segKey) : undefined;
      const prevAuthor = segKey ? authorBySegment.get(segKey) : undefined;
      if (
        nextNote !== prevNote
        || nextTag !== prevTag
        || (prevAuthor !== undefined && prevAuthor !== nextAuthor)
      ) {
        return { startsNewHistory: true, forceNextHistory: base.forceNextHistory };
      }
      return base;
    },
  };

  const dbAdapter: IHistoryDatabaseAdapter = {
    async getLatestRecord(context, unitID) {
      const latest = await inner.getLatestRecord(context, unitID);
      if (latest) {
        const segKey = keyOf(unitID, latest.startRevision);
        remember(noteBySegment, segKey, latest.additionalFields);
        if (latest.userID) {
          remember(authorBySegment, segKey, latest.userID);
        }
      }
      return latest;
    },
    async appendRecord(context, record, options) {
      const revKey = keyOf(record.unitID, record.startRevision);
      const meetingNote = noteByRevision.get(revKey);
      const segmentTag = segmentTagByRevision.get(revKey);
      const annotated: HistoryRecord = meetingNote && !record.additionalFields
        ? { ...record, additionalFields: meetingNote }
        : record;
      const result = await inner.appendRecord(context, annotated, options);
      if (result.status === "appended" || result.status === "already-exists") {
        remember(noteBySegment, revKey, annotated.additionalFields);
        remember(segmentTagBySegment, revKey, segmentTag);
        if (annotated.userID) {
          remember(authorBySegment, revKey, annotated.userID);
        }
        if (result.status === "appended") {
          noteByRevision.delete(revKey);
          segmentTagByRevision.delete(revKey);
        }
      }
      return result;
    },
    listRecords: (context, unitID, options) => inner.listRecords(context, unitID, options),
    listCreators: (context, unitID, options) => inner.listCreators(context, unitID, options),
    ...(inner.dispose ? { dispose: () => inner.dispose!() } : {}),
  };

  return { dbAdapter, policy };
}

/** A few lines of a document's text for its card, as the editors write them. */
function previewOf(type: UniverType, snapshot: unknown): string {
  if (type === UniverType.UNIVER_SHEET) {
    const workbook = snapshot as IWorkbookData;
    const sheet = workbook.sheets?.[workbook.sheetOrder?.[0] ?? ""];
    const rows: string[] = [];
    for (let row = 0; row < 6; row++) {
      const cells: string[] = [];
      for (let column = 0; column < 5; column++) {
        const cell = sheet?.cellData?.[row]?.[column];
        cells.push(String(cell?.v ?? "").replace(/[\r\n\t]/g, " ").slice(0, 60));
      }
      rows.push(cells.join("\t"));
    }
    return rows.join("\n").replace(/[\t\n]+$/, "");
  }
  if (type === UniverType.UNIVER_DOC) return ((snapshot as { body?: { dataStream?: string } }).body?.dataStream ?? "").slice(0, 500).replace(/\r/g, "\n").trim();
  return "";
}

const SLIDE_TITLE_ROLES: string[] = [PlaceholderTypeEnum.Title, PlaceholderTypeEnum.CenterTitle];

/** Extracts ordered narratable slides, worksheets, document text, or PDF pages from a live Univer snapshot (AGH-133). */
function extractPresentationPages(
  kind: "slide" | "sheet" | "doc" | "smartdoc" | "pdf",
  fileName: string,
  snapshot: unknown,
): PresentationPageContent[] {
  if (!snapshot || typeof snapshot !== "object") return [];
  if (kind === "slide") {
    const deck = snapshot as ISlideData;
    const pages: PresentationPageContent[] = [];
    let number = 0;
    for (const [slideId, slide] of visibleSlides(deck)) {
      if (slide.skipped) continue;
      number++;
      let title: string | undefined;
      const parts: string[] = [];
      for (const elementId of slide.elementOrder ?? []) {
        const element = slide.elements?.[elementId];
        if (!element || element.visible === false) continue;
        const text = slideElementText(element)?.trim();
        if (!text) continue;
        if (!title && element.type === PageElementTypeEnum.Placeholder && SLIDE_TITLE_ROLES.includes(element.placeholder.type)) {
          title = text;
        }
        parts.push(text);
      }
      const notes = typeof slide.speakerNotes === "string" && slide.speakerNotes.trim() ? slide.speakerNotes.trim() : undefined;
      pages.push({
        id: slideId,
        number,
        ...(title ? { title } : {}),
        text: parts.join("\n").slice(0, 4000),
        ...(notes ? { notes: notes.slice(0, 4000) } : {}),
      });
    }
    return pages;
  }
  if (kind === "sheet") {
    const book = snapshot as IWorkbookData;
    const pages: PresentationPageContent[] = [];
    let number = 0;
    for (const [sheetId, sheet] of visibleSheets(book)) {
      number++;
      const rows: string[] = [];
      const rowKeys = Object.keys(sheet.cellData ?? {}).map(Number).filter(Number.isFinite).sort((a, b) => a - b).slice(0, 40);
      for (const r of rowKeys) {
        const rowObj = sheet.cellData?.[r];
        if (!rowObj) continue;
        const colKeys = Object.keys(rowObj).map(Number).filter(Number.isFinite).sort((a, b) => a - b).slice(0, 20);
        const cells = colKeys.map((c) => {
          const cell = rowObj[c];
          const val = cell?.p?.body?.dataStream ?? cell?.v;
          return val == null ? "" : String(val).replace(/[\r\n\t]+/g, " ").trim();
        }).filter(Boolean);
        if (cells.length) rows.push(cells.join(", "));
      }
      pages.push({
        id: sheetId,
        number,
        title: sheet.name || `Sheet ${number}`,
        text: rows.join("\n").slice(0, 4000),
      });
    }
    return pages;
  }
  if (kind === "doc" || kind === "smartdoc") {
    const doc = snapshot as IDocumentData;
    const raw = (doc.body?.dataStream ?? "")
      .replace(/\r/g, "\n")
      .replace(/[\u0000-\u0008\u000b-\u001f]/g, "")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .join("\n");
    return [{ id: "body", number: 1, title: fileName, text: raw.slice(0, 4000) }];
  }
  if (kind === "pdf") {
    const pdf = snapshot as IPdfUnitData;
    const byPage = new Map<number, string[]>();
    indexPdf(pdf, (anchor, text) => {
      if (anchor.kind !== "page" || !text?.trim()) return;
      const list = byPage.get(anchor.page) ?? [];
      list.push(text.trim());
      byPage.set(anchor.page, list);
    });
    const rawPages = pdf.document?.pages ?? [];
    const total = Math.max(rawPages.length, ...[0, ...byPage.keys()]);
    const pages: PresentationPageContent[] = [];
    for (let i = 0; i < total; i++) {
      const pageNum = i + 1;
      const pageId = rawPages[i]?.id ?? `page-${pageNum}`;
      pages.push({
        id: pageId,
        number: pageNum,
        title: `Page ${pageNum}`,
        text: (byPage.get(pageNum) ?? []).join("\n").slice(0, 4000),
      });
    }
    return pages;
  }
  return [];
}
