import {
  CellValueType,
  type ICellData,
  type IDocumentBody,
  type IDocumentData,
  type IWorkbookData,
} from "@univerjs/core";
import { ErrorCode, UnitAction } from "@univerjs/protocol";
import {
  anchorQuoteOf,
  findQuoteInText,
  resolvePinnedAnchor,
  type AnchorResolutionResult,
  type AnchorUnavailableReason,
  type PinnedAnchor,
} from "@open-workspace/core/anchors";
import type { FileVersionsAndApprovals } from "@open-workspace/core/drive-approvals";
import { FILE_RESOURCE_TYPE } from "@open-workspace/core/files";
import {
  knowledgeCapabilities,
  normalizeAnchorQuote,
  type KnowledgePassage,
  type KnowledgeSearchPage,
  type PassageAnchor,
  type PassageAnchorQuote,
} from "@open-workspace/core/knowledge";
import { documentRoute } from "@open-workspace/core/navigation";
import { isOfficeMentionId, officeMentionAnchorOf, officeMentionCapabilities, type OfficeMentions } from "@open-workspace/core/office-mention";
import { mentionSpans } from "./mention-text";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { translate, type Locale } from "@open-workspace/client-core/i18n";
import { readCommentId, readCommentTarget } from "./link-target";
import {
  fetchHistoricalSnapshot,
  mountHistoricalSnapshotOverlay,
  type HistoricalSnapshotPayload,
  type MountedHistoricalSnapshot,
  type SnapshotFocusHint,
} from "./historical-snapshot";
import type { EditorSession } from "./session";

const COMMENT_RESOURCES: Record<string, string> = {
  sheet: "SHEET_UNIVER_THREAD_COMMENT_PLUGIN",
  doc: "DOC_UNIVER_THREAD_COMMENT_PLUGIN",
  smartdoc: "DOC_UNIVER_THREAD_COMMENT_PLUGIN",
  slide: "SLIDE_UNIVER_THREAD_COMMENT_PLUGIN",
  base: "BASE_UNIVER_THREAD_COMMENT_PLUGIN",
  board: "BOARD_UNIVER_THREAD_COMMENT_PLUGIN",
};

const NATIVE_REVISION_RE = /^(?:collab:|rev:)?(\d+)(?::[0-9a-f]{64})?$/;
const COLLAB_NOTE_RE = /\bcollab:(\d+)\b/;
const A1_RANGE_RE = /^[A-Z]+\d+(?::[A-Z]+\d+)?$/i;
const FULL_TEXT_EXACT_MATCH_BONUS = 1_000;

interface SavedCommentReply {
  id?: string;
  threadId?: string;
  text?: IDocumentBody;
}

interface SavedCommentThread extends SavedCommentReply {
  ref?: string;
  parentId?: string;
  children?: SavedCommentReply[];
}

interface AnchoredThreadEntry {
  subUnitId: string;
  threadId: string;
  commentId: string;
  ref: string;
  inlineComments: { commentId: string; text: string }[];
}

type MovedTarget =
  | { kind: "comment"; anchor: Extract<PassageAnchor, { kind: "comment" }>; ref?: string; text: string; score: number }
  | { kind: "cell"; anchor: Extract<PassageAnchor, { kind: "cell" }>; text: string; score: number }
  | { kind: "paragraph"; anchor: Extract<PassageAnchor, { kind: "paragraph" }>; rawStart: number; rawEnd: number; text: string; score: number }
  | { kind: "passage"; passage: KnowledgePassage; ref?: string; score: number };

function plainText(input: string): string {
  return input.replace(/[\u0000-\u0008\u000b-\u001f]/gu, " ").trim();
}

function parseCommentBody(content: string): string {
  try {
    const body = JSON.parse(content) as unknown;
    if (typeof body === "string") return body;
    if (typeof body === "number" || typeof body === "boolean") return content;
    if (body && typeof body === "object") {
      const record = body as { dataStream?: unknown; body?: { dataStream?: unknown } };
      if (typeof record.dataStream === "string") return record.dataStream;
      if (typeof record.body?.dataStream === "string") return record.body.dataStream;
    }
    return "";
  } catch {
    return content;
  }
}

function cellTextOf(cell?: ICellData): string | undefined {
  if (typeof cell?.p?.body?.dataStream === "string") return cell.p.body.dataStream;
  if (cell?.v == null) return undefined;
  return cell.t === CellValueType.BOOLEAN ? String(Boolean(Number(cell.v))) : String(cell.v);
}

function errorCodeOf(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function isDeniedError(error: unknown): boolean {
  const code = errorCodeOf(error);
  return code === "forbidden" || code === "unauthenticated" || code === "unauthorized";
}

function extractSavedResource<T>(snapshot: unknown, name: string): T | undefined {
  const resources = (snapshot as { resources?: { name?: string; data?: string }[] } | undefined)?.resources;
  if (!Array.isArray(resources)) return undefined;
  const raw = resources.find((entry) => entry?.name === name)?.data;
  if (typeof raw !== "string" || !raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

function visibleSheetIdsOf(snapshot: unknown): Set<string> | undefined {
  const book = snapshot as IWorkbookData | undefined;
  if (!book?.sheets || !Array.isArray(book.sheetOrder)) return undefined;
  const visible = new Set<string>();
  for (const id of book.sheetOrder) {
    const sheet = book.sheets[id];
    if (sheet && !sheet.hidden) visible.add(id);
  }
  return visible;
}

function anchoredThreadsFromSnapshot(kind: string, snapshot: unknown): AnchoredThreadEntry[] {
  const resourceName = COMMENT_RESOURCES[kind];
  if (!resourceName) return [];
  const data = extractSavedResource<Record<string, SavedCommentThread[]>>(snapshot, resourceName);
  if (!data || typeof data !== "object") return [];
  const visibleSheets = kind === "sheet" ? visibleSheetIdsOf(snapshot) : undefined;
  const entries: AnchoredThreadEntry[] = [];
  for (const [subUnitId, threads] of Object.entries(data)) {
    if (!Array.isArray(threads)) continue;
    if (visibleSheets && !visibleSheets.has(subUnitId)) continue;
    for (const thread of threads) {
      if (!thread || typeof thread.threadId !== "string" || !thread.threadId || typeof thread.id !== "string" || thread.parentId) continue;
      const inlineComments: { commentId: string; text: string }[] = [];
      for (const item of [thread, ...(thread.children ?? [])]) {
        if (item?.id && typeof item.text?.dataStream === "string") {
          const text = plainText(item.text.dataStream);
          if (text) inlineComments.push({ commentId: item.id, text });
        }
      }
      entries.push({
        subUnitId: subUnitId || String((snapshot as { id?: string } | undefined)?.id ?? ""),
        threadId: thread.threadId,
        commentId: thread.id,
        ref: typeof thread.ref === "string" ? thread.ref : "",
        inlineComments,
      });
    }
  }
  return entries;
}

function readEditorSnapshot(session: EditorSession): unknown {
  try {
    return session.save();
  } catch {
    return undefined;
  }
}

class ReadDeniedError extends Error {
  constructor() {
    super("no longer readable");
  }
}

/**
 * Checks caller's live current rights against the collaboration authz route BEFORE inspecting
 * existence, quote matches, or version history (E.8 rights-first, fail-closed on denial or error).
 */
async function checkLiveRights(
  file: string,
  hasCollaboration: boolean,
  signal?: AbortSignal,
): Promise<{ canRead: boolean; canReadHistory: boolean }> {
  if (!hasCollaboration) return { canRead: true, canReadHistory: false };
  try {
    const response = await fetch(`${window.location.origin}/universer-api/authz/-/object/-/batch_allowed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
      signal,
      body: JSON.stringify({
        requests: [{ unitID: file, objectID: file, actions: [UnitAction.View, UnitAction.ViewHistory] }],
      }),
    });
    if (response.status === 401 || response.status === 403 || !response.ok) {
      return { canRead: false, canReadHistory: false };
    }
    const body = await response.json().catch(() => undefined) as {
      error?: { code?: number };
      objectActions?: { actions?: { action?: number; allowed?: boolean }[] }[];
    } | undefined;
    if (!body || (typeof body.error?.code === "number" && body.error.code !== ErrorCode.OK)) {
      return { canRead: false, canReadHistory: false };
    }
    const actions = body.objectActions?.[0]?.actions ?? [];
    const allowed = (action: UnitAction) => actions.find((entry) => entry.action === action)?.allowed === true;
    const canRead = allowed(UnitAction.View);
    return { canRead, canReadHistory: canRead && allowed(UnitAction.ViewHistory) };
  } catch {
    return { canRead: false, canReadHistory: false };
  }
}

async function fetchLiveCollabComments(
  file: string,
  threadIds: readonly string[],
  signal?: AbortSignal,
): Promise<Map<string, { replyId: string; text: string }[]>> {
  const result = new Map<string, { replyId: string; text: string }[]>();
  if (!threadIds.length) return result;
  const params = new URLSearchParams();
  for (const threadId of threadIds) params.append("threadId", threadId);
  try {
    const response = await fetch(
      `${window.location.origin}/universer-api/comment/unit/${encodeURIComponent(file)}/list?${params.toString()}`,
      { cache: "no-store", signal },
    );
    if (response.status === 401 || response.status === 403) throw new ReadDeniedError();
    if (!response.ok) return result;
    const body = await response.json().catch(() => undefined) as {
      comments?: Record<string, { replies?: { replyId?: string; content?: string }[] }>;
    } | undefined;
    for (const [threadId, thread] of Object.entries(body?.comments ?? {})) {
      const items: { replyId: string; text: string }[] = [];
      for (const reply of thread?.replies ?? []) {
        if (!reply?.replyId || typeof reply.content !== "string") continue;
        const text = plainText(parseCommentBody(reply.content));
        if (text) items.push({ replyId: reply.replyId, text });
      }
      if (items.length) result.set(threadId, items);
    }
  } catch (error) {
    if (error instanceof ReadDeniedError) throw error;
    // Fall back to inline snapshot comments or authorized knowledge search.
  }
  return result;
}

function focusSheetCellRef(session: EditorSession, file: string, sheetId: string, ref: string | undefined): boolean {
  if (!ref || !A1_RANGE_RE.test(ref.trim())) return false;
  try {
    const workbook = session.api.getWorkbook(file);
    const sheet = workbook?.getSheetBySheetId(sheetId);
    if (!workbook || !sheet || sheet.isSheetHidden()) return false;
    workbook.setActiveSheet(sheet);
    const range = sheet.getRange(ref.trim());
    range.activate();
    try {
      sheet.scrollToCell(range.getRow(), range.getColumn(), 0);
    } catch {
      // Univer's render/scroll service may still be initializing right after mount; the selection is already active.
    }
    return true;
  } catch {
    return false;
  }
}

function focusSheetCell(session: EditorSession, file: string, sheetId: string, row: number, column: number): boolean {
  try {
    const workbook = session.api.getWorkbook(file);
    const sheet = workbook?.getSheetBySheetId(sheetId);
    if (!workbook || !sheet || sheet.isSheetHidden()) return false;
    if (row < 0 || column < 0 || row >= sheet.getMaxRows() || column >= sheet.getMaxColumns()) return false;
    workbook.setActiveSheet(sheet);
    sheet.getRange(row, column, 1, 1).activate();
    try {
      sheet.scrollToCell(row, column, 0);
    } catch {
      // Univer's render/scroll service may still be initializing right after mount; the selection is already active.
    }
    return true;
  } catch {
    return false;
  }
}

async function safeFocusPassage(
  session: EditorSession,
  kind: string,
  file: string,
  passage: KnowledgePassage,
): Promise<boolean> {
  if (kind === "sheet" && passage.anchor.kind === "cell") {
    if (focusSheetCell(session, file, passage.anchor.sheetId, passage.anchor.row, passage.anchor.column)) {
      return true;
    }
  }
  try {
    return Boolean(await session.focusPassage?.(passage));
  } catch {
    return false;
  }
}

function normalizeDocStreamWithOffsets(stream: string): { text: string; offsets: number[] } {
  let text = "";
  const offsets: number[] = [];
  for (let i = 0; i < stream.length; i++) {
    const start = i;
    const code = stream.charCodeAt(i);
    if (code === 13) {
      // Collapse `\r\n` to `\n` while preserving exact source UTF-16 indices.
      if (stream.charCodeAt(i + 1) === 10) i++;
      text += "\n";
      offsets.push(start);
    } else if (code <= 8 || (code >= 11 && code <= 31)) {
      text += " ";
      offsets.push(start);
    } else {
      text += stream[i];
      offsets.push(start);
    }
  }
  return { text, offsets };
}

async function searchLiveCommentByQuote(
  session: EditorSession,
  file: string,
  kind: string,
  quote: PassageAnchorQuote,
  snapshot: unknown,
  hasCollaboration: boolean,
  signal?: AbortSignal,
): Promise<Extract<MovedTarget, { kind: "comment" }> | undefined> {
  const anchored = anchoredThreadsFromSnapshot(kind, snapshot);
  if (!anchored.length) return undefined;
  const remoteBodies = hasCollaboration
    ? await fetchLiveCollabComments(file, anchored.map((entry) => entry.threadId), signal)
    : new Map<string, { replyId: string; text: string }[]>();

  let best: Extract<MovedTarget, { kind: "comment" }> | undefined;
  for (const entry of anchored) {
    const candidates = remoteBodies.get(entry.threadId)
      ?? entry.inlineComments.map((item) => ({ replyId: item.commentId, text: item.text }));
    for (const candidate of candidates) {
      const match = findQuoteInText(candidate.text, quote);
      if (!match) continue;
      const score = match.score + (candidate.text === quote.exact ? FULL_TEXT_EXACT_MATCH_BONUS : 0);
      if (!best || score > best.score) {
        best = {
          kind: "comment",
          anchor: {
            kind: "comment",
            subUnitId: entry.subUnitId,
            threadId: entry.threadId,
            commentId: candidate.replyId,
            quote,
          },
          ref: entry.ref || undefined,
          text: candidate.text,
          score,
        };
      }
    }
  }
  return best;
}

function searchLiveSheetCellByQuote(
  snapshot: unknown,
  quote: PassageAnchorQuote,
): Extract<MovedTarget, { kind: "cell" }> | undefined {
  const book = snapshot as IWorkbookData | undefined;
  if (!book?.sheets || !Array.isArray(book.sheetOrder)) return undefined;
  let best: Extract<MovedTarget, { kind: "cell" }> | undefined;
  for (const sheetId of book.sheetOrder) {
    const sheet = book.sheets[sheetId];
    if (!sheet || sheet.hidden || !sheet.cellData) continue;
    for (const [rowKey, rowCells] of Object.entries(sheet.cellData)) {
      const row = Number(rowKey);
      if (!Number.isSafeInteger(row) || row < 0 || !rowCells) continue;
      for (const [colKey, rawCell] of Object.entries(rowCells)) {
        const column = Number(colKey);
        const cell = rawCell as ICellData | null | undefined;
        if (!Number.isSafeInteger(column) || column < 0 || !cell) continue;
        const candidates = [cellTextOf(cell), typeof cell.f === "string" ? cell.f : undefined];
        for (const raw of candidates) {
          if (!raw) continue;
          const text = plainText(raw);
          const match = findQuoteInText(text, quote);
          if (!match) continue;
          const score = match.score + (text === quote.exact ? FULL_TEXT_EXACT_MATCH_BONUS : 0);
          if (!best || score > best.score) {
            best = {
              kind: "cell",
              anchor: { kind: "cell", sheetId, row, column, quote },
              text,
              score,
            };
          }
        }
      }
    }
  }
  return best;
}

function searchLiveDocParagraphByQuote(
  snapshot: unknown,
  quote: PassageAnchorQuote,
): Extract<MovedTarget, { kind: "paragraph" }> | undefined {
  const doc = snapshot as IDocumentData | undefined;
  if (!doc) return undefined;
  const segments: { segmentId?: string; stream?: string }[] = [
    { stream: doc.body?.dataStream },
    ...Object.entries(doc.headers ?? {}).map(([segmentId, seg]) => ({ segmentId, stream: seg?.body?.dataStream })),
    ...Object.entries(doc.footers ?? {}).map(([segmentId, seg]) => ({ segmentId, stream: seg?.body?.dataStream })),
  ];
  let best: Extract<MovedTarget, { kind: "paragraph" }> | undefined;
  for (const segment of segments) {
    if (typeof segment.stream !== "string" || !segment.stream) continue;
    const { text, offsets } = normalizeDocStreamWithOffsets(segment.stream);
    const match = findQuoteInText(text, quote);
    if (!match || match.start >= offsets.length) continue;
    const rawStart = offsets[match.start];
    const lastIdx = Math.min(offsets.length - 1, Math.max(match.start, match.end - 1));
    const rawEnd = offsets[lastIdx] + 1;
    if (!best || match.score > best.score) {
      best = {
        kind: "paragraph",
        anchor: {
          kind: "paragraph",
          start: rawStart,
          ...(segment.segmentId ? { segmentId: segment.segmentId } : {}),
          quote,
        },
        rawStart,
        rawEnd,
        text: segment.stream.slice(rawStart, rawEnd),
        score: match.score,
      };
    }
  }
  return best;
}

async function searchIndexedFilePassagesByQuote(
  file: string,
  kind: string,
  quote: PassageAnchorQuote,
  snapshot: unknown,
  preferredKind?: string,
): Promise<Extract<MovedTarget, { kind: "passage" }> | undefined> {
  const query = quote.exact.trim().slice(0, 200);
  if (!query) return undefined;
  try {
    const page = await callCapability<KnowledgeSearchPage>(knowledgeCapabilities.search.id, {
      query,
      ranking: "keyword",
      limit: 20,
      ...(preferredKind === "comment" ? { field: "comment" } : {}),
    });
    const anchored = anchoredThreadsFromSnapshot(kind, snapshot);
    const refByThread = new Map(anchored.map((entry) => [`${entry.subUnitId}:${entry.threadId}`, entry.ref]));
    let best: Extract<MovedTarget, { kind: "passage" }> | undefined;
    for (const passage of page.passages) {
      if (passage.resource.type !== FILE_RESOURCE_TYPE || passage.resource.id !== file) continue;
      const match = findQuoteInText(passage.text, quote);
      if (!match) continue;
      const ref = passage.anchor.kind === "comment"
        ? refByThread.get(`${passage.anchor.subUnitId}:${passage.anchor.threadId}`)
        : undefined;
      const score = match.score + (passage.text === quote.exact ? FULL_TEXT_EXACT_MATCH_BONUS : 0);
      if (!best || score > best.score) {
        best = { kind: "passage", passage, ref, score };
      }
    }
    return best;
  } catch (error) {
    if (isDeniedError(error)) throw new ReadDeniedError();
    return undefined;
  }
}

async function searchMovedQuoteTarget(
  session: EditorSession,
  file: string,
  kind: string,
  quote: PassageAnchorQuote,
  hasCollaboration: boolean,
  preferredKind?: string,
  signal?: AbortSignal,
): Promise<MovedTarget | undefined> {
  const snapshot = readEditorSnapshot(session);
  const tryComments = () => searchLiveCommentByQuote(session, file, kind, quote, snapshot, hasCollaboration, signal);
  const tryCells = () => (kind === "sheet" ? searchLiveSheetCellByQuote(snapshot, quote) : undefined);
  const tryParagraphs = () => (kind === "doc" || kind === "smartdoc" ? searchLiveDocParagraphByQuote(snapshot, quote) : undefined);

  if (preferredKind === "comment") {
    const comment = await tryComments();
    if (comment) return comment;
  } else if (preferredKind === "cell") {
    const cell = tryCells();
    if (cell) return cell;
  } else if (preferredKind === "paragraph") {
    const para = tryParagraphs();
    if (para) return para;
  }

  const comment = preferredKind !== "comment" ? await tryComments() : undefined;
  if (comment) return comment;
  const cell = preferredKind !== "cell" ? tryCells() : undefined;
  if (cell) return cell;
  const para = preferredKind !== "paragraph" ? tryParagraphs() : undefined;
  if (para) return para;

  if (signal?.aborted) return undefined;
  return searchIndexedFilePassagesByQuote(file, kind, quote, snapshot, preferredKind);
}

function parseNativeRevisionToken(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const match = NATIVE_REVISION_RE.exec(value.trim());
  if (!match) return undefined;
  const parsed = Number(match[1]);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed >= 1_000_000_000_000) return undefined;
  return parsed;
}

async function resolveRetainedHistoricalSnapshot(
  file: string,
  pinnedRevision: string | undefined,
  canRead: boolean,
  canReadHistory: boolean,
  hasHistoryViewer: boolean,
  docVersionParam?: string,
  nativeRevParam?: string,
  signal?: AbortSignal,
): Promise<{ retained: boolean; snapshot?: HistoricalSnapshotPayload }> {
  if (!canRead || !hasHistoryViewer || (!pinnedRevision && !docVersionParam && !nativeRevParam)) {
    return { retained: false };
  }

  let driveVersionMatched = false;
  let resolvedDocVersion = docVersionParam && /^\d+$/.test(docVersionParam) ? Number(docVersionParam) : undefined;
  let resolvedNative = parseNativeRevisionToken(nativeRevParam) ?? parseNativeRevisionToken(pinnedRevision);

  try {
    const info = await callCapability<FileVersionsAndApprovals>("drive.file.versions", { id: file });
    const versions = info?.versions ?? [];
    for (const version of versions) {
      const candidates = [version.id, String(version.versionNumber), String(version.contentRevision)];
      const noteRev = version.note ? COLLAB_NOTE_RE.exec(version.note)?.[1] : undefined;
      if (noteRev) candidates.push(`collab:${noteRev}`, noteRev);
      if (
        (pinnedRevision && candidates.includes(pinnedRevision))
        || (docVersionParam && candidates.includes(docVersionParam))
        || (resolvedNative !== undefined && noteRev && Number(noteRev) === resolvedNative)
      ) {
        driveVersionMatched = true;
        resolvedDocVersion ??= version.versionNumber;
        if (resolvedNative === undefined && noteRev) resolvedNative = Number(noteRev);
        break;
      }
    }
  } catch (error) {
    if (isDeniedError(error)) throw new ReadDeniedError();
    // Approvals/version metadata may be absent in minimal module sets; fall back to snapshot/history checks.
  }

  if (signal?.aborted) return { retained: false };

  // Prefer the read-only snapshot materializer (works for live-authorized `viewer`s as well as editors, ADR 0117).
  if (resolvedNative !== undefined || resolvedDocVersion !== undefined || driveVersionMatched) {
    const snapshot = await fetchHistoricalSnapshot({
      id: file,
      ...(pinnedRevision ? { revision: pinnedRevision } : {}),
      ...(resolvedNative !== undefined ? { nativeRevision: resolvedNative } : {}),
      ...(resolvedDocVersion !== undefined ? { docVersion: resolvedDocVersion } : {}),
    });
    if (signal?.aborted) return { retained: false };
    if (snapshot) return { retained: true, snapshot };
  }

  if (!canReadHistory) return { retained: false };

  try {
    const response = await fetch(
      `${window.location.origin}/universer-api/history/${encodeURIComponent(file)}/list?length=50`,
      { cache: "no-store", signal },
    );
    if (response.status === 401 || response.status === 403) return { retained: false };
    if (!response.ok) return { retained: false };
    const body = await response.json().catch(() => undefined) as {
      entities?: {
        datas?: Record<string, { startRevision?: number; endRevision?: number; revision?: number }>;
      };
    } | undefined;
    const revisions: number[] = [];
    for (const entry of Object.values(body?.entities?.datas ?? {})) {
      if (typeof entry?.startRevision === "number" && Number.isFinite(entry.startRevision)) {
        revisions.push(entry.startRevision);
      }
      if (typeof entry?.endRevision === "number" && Number.isFinite(entry.endRevision)) {
        revisions.push(entry.endRevision);
      }
      if (typeof entry?.revision === "number" && Number.isFinite(entry.revision)) {
        revisions.push(entry.revision);
      }
    }
    if (!revisions.length) return { retained: false };

    const minRev = Math.min(...revisions);
    const maxRev = Math.max(...revisions);
    if (resolvedNative !== undefined) {
      const lowerBound = minRev <= 2 ? 0 : minRev;
      return { retained: revisions.includes(resolvedNative) || (resolvedNative >= lowerBound && resolvedNative <= maxRev) };
    }
    return { retained: driveVersionMatched };
  } catch {
    return { retained: false };
  }
}

async function openCommentTarget(
  session: EditorSession,
  kind: string,
  file: string,
  subUnitId: string,
  threadId: string,
  ref?: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const opened = await session.commands.openComment?.(kind, file, subUnitId, threadId, async (liveRef) => {
    if (signal?.aborted) return false;
    if (kind === "sheet") {
      const cell = liveRef || ref;
      if (cell && A1_RANGE_RE.test(cell.trim())) return focusSheetCellRef(session, file, subUnitId, cell);
      const workbook = session.api.getWorkbook(file);
      const sheet = workbook?.getSheetBySheetId(subUnitId);
      if (!workbook || !sheet || sheet.isSheetHidden()) return false;
      workbook.setActiveSheet(sheet);
    }
    // The slide panel only renders the current page, even with its filter set to all.
    if (kind === "slide" && !await session.focusLinkTarget?.({ slide: subUnitId })) return false;
    if (kind === "base") {
      if (!session.api.getBase(file)?.getTableById(subUnitId)) return false;
      const ui = session.api.getBaseUI();
      if (ui.getActiveTableId() !== subUnitId) await ui.activateTable(subUnitId);
    }
    return !signal?.aborted;
  }, signal).catch(() => false);
  return Boolean(opened);
}

async function focusMovedTarget(
  session: EditorSession,
  kind: string,
  file: string,
  target: MovedTarget,
  revision: string,
): Promise<boolean> {
  if (target.kind === "comment") {
    const opened = await openCommentTarget(session, kind, file, target.anchor.subUnitId, target.anchor.threadId, target.ref);
    if (opened) return true;
    if (kind === "sheet" && target.ref) {
      return focusSheetCellRef(session, file, target.anchor.subUnitId, target.ref);
    }
    return false;
  }
  if (target.kind === "cell") {
    if (focusSheetCell(session, file, target.anchor.sheetId, target.anchor.row, target.anchor.column)) {
      return true;
    }
    return safeFocusPassage(session, kind, file, {
      id: "reanchored-cell",
      resource: { workspace: "default", type: FILE_RESOURCE_TYPE, id: file },
      revision,
      anchor: target.anchor,
      language: "und",
      text: target.text,
      updatedAt: Date.now(),
    });
  }
  if (target.kind === "paragraph") {
    const sel = target.anchor.segmentId
      ? `doc:${target.anchor.segmentId}:${target.rawStart}-${target.rawEnd}`
      : `doc:${target.rawStart}-${target.rawEnd}`;
    try {
      if (session.focusSelectionAnchor && await Promise.resolve(session.focusSelectionAnchor(sel))) {
        return true;
      }
    } catch {
      // Fall through to passage-level focusing if selection anchor throws during mount.
    }
    return safeFocusPassage(session, kind, file, {
      id: "reanchored-paragraph",
      resource: { workspace: "default", type: FILE_RESOURCE_TYPE, id: file },
      revision,
      anchor: target.anchor,
      language: "und",
      text: target.text,
      updatedAt: Date.now(),
    });
  }
  const { passage } = target;
  if (passage.anchor.kind === "comment") {
    return openCommentTarget(session, kind, file, passage.anchor.subUnitId, passage.anchor.threadId, target.ref);
  }
  return await safeFocusPassage(session, kind, file, passage) || passage.anchor.kind === "file";
}

function unavailableMessageId(reason: AnchorUnavailableReason | undefined): string {
  switch (reason) {
    case "deleted":
      return "office.sourceLocationUnavailable.deleted";
    case "unreadable":
      return "office.sourceLocationUnavailable.unreadable";
    case "version_not_retained":
      return "office.sourceLocationUnavailable.versionNotRetained";
    default:
      return "office.sourceLocationUnavailable";
  }
}

function renderStatusBanner(
  container: HTMLElement,
  locale: Locale,
  result: Pick<AnchorResolutionResult, "status" | "reason">,
): HTMLElement {
  const status = document.createElement("div");
  status.className = "editor-toast";
  status.setAttribute("role", "status");
  status.dataset.anchorStatus = result.status;
  if (result.reason) status.dataset.anchorReason = result.reason;
  const messageId = result.status === "moved"
    ? "office.passageMoved"
    : result.status === "changed_readonly"
      ? "office.passageChangedSince"
      : unavailableMessageId(result.reason);
  status.textContent = translate(messageId, locale);
  container.insertAdjacentElement("afterend", status);
  return status;
}

async function waitForHistoryOpener(
  session: EditorSession,
  stillActive: () => boolean,
  scheduleDelay: (ms: number) => Promise<void>,
  timeoutMs = 4_000,
): Promise<(() => unknown) | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (stillActive()) {
    const open = session.collaboration?.history;
    if (open) return open;
    if (Date.now() >= deadline) return undefined;
    await scheduleDelay(50);
  }
  return undefined;
}

/**
 * Resolves pinned passage/evidence links against the live Office editor following E.8's 4-step order
 * under the caller's live current rights:
 *   1. Pinned revision === current revision -> open exact cell/comment/paragraph;
 *   2. Revision changed -> re-anchor via quote across current comments/cells/paragraphs ("This passage moved.");
 *   3. Not found / deleted -> open retained pinned revision read-only ("This passage has changed since.");
 *   4. Otherwise show "The source location is unavailable." with exact reason (deleted, no longer readable, version not retained).
 */
export function watchPassage(container: HTMLElement, session: EditorSession, file: string, kind: string, locale: Locale) {
  let ticket = 0;
  let disposed = false;
  let status: HTMLElement | undefined;
  let activeSnapshot: MountedHistoricalSnapshot | undefined;
  let activeController: AbortController | undefined;
  const activeTimers = new Set<{ id: ReturnType<typeof setTimeout>; resolve: () => void }>();

  const isAlive = (request: number) => !disposed && request === ticket;

  function clearPendingTimers() {
    for (const entry of activeTimers) {
      clearTimeout(entry.id);
      entry.resolve();
    }
    activeTimers.clear();
  }

  function scheduleDelay(ms: number): Promise<void> {
    if (disposed) return Promise.resolve();
    return new Promise((resolve) => {
      const entry = {
        id: setTimeout(() => {
          activeTimers.delete(entry);
          resolve();
        }, ms),
        resolve,
      };
      activeTimers.add(entry);
    });
  }

  // The SDK activates a thread by its root. The cited reply can be below the fold in its own scroll area.
  async function revealComment(request: number, threadId: string, commentId: string) {
    const selector = '[id^="PANEL-' + CSS.escape(file) + '-"][data-comment-thread-id="' + CSS.escape(threadId) +
      '"] [data-comment-id="' + CSS.escape(commentId) + '"]';
    for (let attempt = 0; attempt < 40 && isAlive(request); attempt++) {
      const row = container.ownerDocument.querySelector<HTMLElement>(selector);
      if (row?.getClientRects().length) {
        row.scrollIntoView({ block: "nearest", inline: "nearest" });
        row.dataset.replyHighlight = "true";
        await scheduleDelay(1600);
        delete row.dataset.replyHighlight;
        return;
      }
      await scheduleDelay(50);
    }
  }

  // Stable mention ids survive edits. Resolve against the current document, never the old cursor position.
  async function focusMention(search: URLSearchParams, request: number) {
    const focus = (anchor: PassageAnchor) => safeFocusPassage(session, kind, file, {
      id: "mention", resource: { workspace: "default", type: FILE_RESOURCE_TYPE, id: file },
      revision: "", anchor, language: "und", text: "", updatedAt: Date.now(),
    });
    const baseField = search.get("baseField");
    if (baseField && kind === "base") {
      const key: unknown = JSON.parse(baseField);
      if (Array.isArray(key) && key.length === 3 && key.every(part => isOfficeMentionId(part))) {
        if (!session.api.getBase(file)?.getTableById(key[0])?.getFieldById(key[2])) return false;
        return focus({ kind: "baseRecord", tableId: key[0], recordId: key[1] });
      }
      return false;
    }
    const id = search.get("mentionId");
    if (!isOfficeMentionId(id)) return false;
    if (kind === "doc" || kind === "smartdoc") {
      const doc = readEditorSnapshot(session) as IDocumentData | undefined;
      const segments = { "": doc, ...doc?.headers, ...doc?.footers };
      for (const [segment, data] of Object.entries(segments)) {
        const span = mentionSpans(data?.body, id)[0];
        if (span) return session.focusSelectionAnchor?.(`doc:${segment ? segment + ":" : ""}${span.start}-${span.end}`);
      }
    }
    const page = await callCapability<OfficeMentions>(officeMentionCapabilities.list, { id: file });
    if (!isAlive(request)) return false;
    const hit = page.mentions.find(item => item.place !== "comment" && officeMentionAnchorOf(item.anchor)?.mentionId === id);
    if (kind === "sheet" && hit?.sheetId && hit.cell) return focusSheetCellRef(session, file, hit.sheetId, hit.cell);
    if (!hit?.elementId) return false;
    if (session.focusMentionShape) return session.focusMentionShape(hit.elementId, hit.sheetId);
    if (!hit.pageId) return false;
    if (kind === "board") return focus({ kind: "boardElement", pageId: hit.pageId, elementId: hit.elementId });
    return session.focusSelectionAnchor?.(`slide:${hit.pageId}:${hit.elementId}`);
  }

  async function follow() {
    if (disposed) return;
    const request = ++ticket;
    activeController?.abort();
    clearPendingTimers();
    const controller = new AbortController();
    activeController = controller;
    status?.remove();
    status = undefined;
    activeSnapshot?.dispose();
    activeSnapshot = undefined;
    const [path, query = ""] = location.hash.slice(1).split("?", 2);
    const search = new URLSearchParams(query);
    if (path !== documentRoute(file)) return;
    if (search.has("mentionId") || search.has("baseField")) {
      const opened = await focusMention(search, request).catch(() => false);
      if (!isAlive(request)) return;
      if (!opened) {
        status = renderStatusBanner(container, locale, { status: "unavailable", reason: "not_found" });
      } else {
        const located = document.createElement("div");
        located.className = "editor-toast";
        located.setAttribute("role", "status");
        located.textContent = translate("office.mention.located", locale);
        container.insertAdjacentElement("afterend", located);
        status = located;
        void scheduleDelay(3000).then(() => located.remove());
      }
      return;
    }
    const selectionAnchor = search.get("anchor");
    if (selectionAnchor && session.focusSelectionAnchor) {
      await Promise.resolve(session.focusSelectionAnchor(selectionAnchor)).catch(() => false);
      return;
    }
    // MP1 (AGH-138): "Open in Docs / Sheets / Slides" passes `?slide=<id>` or `?range=<A1>` (with optional `&sheet=<id>`).
    const slideParam = search.get("slide")?.trim();
    if (slideParam && session.focusSelectionAnchor) {
      await Promise.resolve(session.focusSelectionAnchor(`slide:${slideParam}`)).catch(() => false);
      return;
    }
    const rangeParam = search.get("range")?.trim();
    if (rangeParam) {
      const sheetParam = search.get("sheet")?.trim();
      if (sheetParam && kind === "sheet") {
        const workbook = (session as unknown as { workbook?: { getSheetBySheetId?(id: string): { isSheetHidden?(): boolean; getSheetName?(): string } | null | undefined } }).workbook;
        const targetSheet = workbook?.getSheetBySheetId?.(sheetParam);
        const sheetName = targetSheet && !targetSheet.isSheetHidden?.() ? targetSheet.getSheetName?.() : undefined;
        if (sheetName && session.focusSelectionAnchor) {
          await Promise.resolve(session.focusSelectionAnchor(`${sheetName}!${rangeParam}`)).catch(() => false);
          return;
        }
      }
      if (session.focusSelectionAnchor) {
        await Promise.resolve(session.focusSelectionAnchor(rangeParam)).catch(() => false);
        return;
      }
    }

    const id = search.get("passage") ?? undefined;
    const revision = search.get("revision") ?? undefined;
    const rawQuote = search.get("quote") ?? undefined;
    const prefix = search.get("prefix") ?? undefined;
    const suffix = search.get("suffix") ?? undefined;
    const anchorKindHint = search.get("anchorKind") ?? undefined;
    const docVersionParam = search.get("docVersion") ?? undefined;
    const nativeRevParam = search.get("nativeRevision") ?? undefined;
    const viewSnapshot = search.get("viewSnapshot") === "1";

    const comment = readCommentTarget(search);
    const commentId = comment?.commentId ?? readCommentId(search);
    const parseIntParam = (key: string) => {
      const raw = search.get(key);
      return raw !== null && /^\d+$/.test(raw) ? Number(raw) : undefined;
    };
    const focusHint: SnapshotFocusHint = {
      ...(search.get("sheet") ? { sheetId: search.get("sheet")! } : {}),
      ...(parseIntParam("row") !== undefined ? { row: parseIntParam("row") } : {}),
      ...(parseIntParam("col") !== undefined ? { column: parseIntParam("col") } : {}),
      ...(parseIntParam("startRow") !== undefined ? { startRow: parseIntParam("startRow") } : {}),
      ...(parseIntParam("endRow") !== undefined ? { endRow: parseIntParam("endRow") } : {}),
      ...(parseIntParam("startCol") !== undefined ? { startColumn: parseIntParam("startCol") } : {}),
      ...(parseIntParam("endCol") !== undefined ? { endColumn: parseIntParam("endCol") } : {}),
      ...(parseIntParam("start") !== undefined ? { start: parseIntParam("start") } : {}),
      ...(search.get("segment") ? { segmentId: search.get("segment")! } : {}),
      ...(search.get("slide") ? { slideId: search.get("slide")! } : {}),
      ...(rawQuote ? { quoteExact: rawQuote } : {}),
    };

    if (!comment && !commentId && !id && !revision && !rawQuote && !docVersionParam && !nativeRevParam && !viewSnapshot) return;

    const urlQuote = normalizeAnchorQuote(
      rawQuote ? { exact: rawQuote, ...(prefix ? { prefix } : {}), ...(suffix ? { suffix } : {}) } : undefined,
    );
    const hasCollaboration = Boolean(session.collaboration);

    // Step 0 (E.8 rights-first, fail-closed): verify live current read permission BEFORE existence, quote, or history checks.
    const rights = await checkLiveRights(file, hasCollaboration, controller.signal);
    if (!isAlive(request)) return;
    if (!rights.canRead) {
      status = renderStatusBanner(container, locale, { status: "unavailable", reason: "unreadable" });
      return;
    }

    if (comment || commentId) {
      const target = comment ?? await session.commands.threadOfComment?.(file, commentId!, controller.signal).catch(() => undefined);
      if (!isAlive(request)) return;
      const opened = target && await openCommentTarget(session, kind, file, target.subUnitId, target.threadId, undefined, controller.signal);
      if (opened && target && commentId) void revealComment(request, target.threadId, commentId);
      if (isAlive(request) && !opened) {
        status = renderStatusBanner(container, locale, { status: "unavailable", reason: "not_found" });
      }
      return;
    }

    // Direct historical snapshot view (e.g. clicking "View version" in File Approvals or a pinned Goal/Report snapshot).
    if (viewSnapshot && kind !== "pdf") {
      const resolved = await resolveRetainedHistoricalSnapshot(
        file,
        revision,
        rights.canRead,
        rights.canReadHistory,
        hasCollaboration,
        docVersionParam,
        nativeRevParam,
        controller.signal,
      );
      if (!isAlive(request)) return;
      if (resolved.snapshot) {
        const openHistory = rights.canReadHistory
          ? await waitForHistoryOpener(session, () => isAlive(request), scheduleDelay, 1_500)
          : undefined;
        if (!isAlive(request)) return;
        try {
          activeSnapshot = await mountHistoricalSnapshotOverlay({
            container,
            fileId: file,
            kind,
            locale,
            payload: resolved.snapshot,
            focus: focusHint,
            ...(openHistory ? { onOpenEditHistory: () => { void Promise.resolve(openHistory()); } } : {}),
          });
          return;
        } catch {
          // Fall through to unavailable banner if read-only mount fails.
        }
      }
      status = renderStatusBanner(container, locale, { status: "unavailable", reason: "version_not_retained" });
      return;
    }

    let fetchedPassage: KnowledgePassage | undefined;
    let movedTarget: MovedTarget | undefined;
    let retainedSnapshot: HistoricalSnapshotPayload | undefined;

    const initialAnchor: PassageAnchor = anchorKindHint === "comment"
      ? { kind: "comment", subUnitId: file, threadId: id ?? "pinned", commentId: id ?? "pinned", ...(urlQuote ? { quote: urlQuote } : {}) }
      : anchorKindHint === "cell"
        ? { kind: "cell", sheetId: file, row: 0, column: 0, ...(urlQuote ? { quote: urlQuote } : {}) }
        : anchorKindHint === "paragraph"
          ? { kind: "paragraph", start: 0, ...(urlQuote ? { quote: urlQuote } : {}) }
          : { kind: "file" };

    const pinned: PinnedAnchor = {
      resource: { workspace: "default", type: FILE_RESOURCE_TYPE, id: file },
      anchor: initialAnchor,
      ...(revision ? { revision } : {}),
    };

    const result = await resolvePinnedAnchor(pinned, {
      canRead: () => rights.canRead,
      async inspect() {
        try {
          let passageDenied = false;
          if (id) {
            try {
              const candidate = await callCapability<KnowledgePassage>(knowledgeCapabilities.get.id, { id });
              if (!isAlive(request)) return { exists: false, readable: true };
              if (candidate.id === id && candidate.resource.type === FILE_RESOURCE_TYPE && candidate.resource.id === file) {
                fetchedPassage = candidate;
              }
            } catch (error) {
              if (isDeniedError(error)) passageDenied = true;
            }
          }
          if (passageDenied) return { exists: false, readable: false };
          if (!isAlive(request)) return { exists: false, readable: true };

          const isSameRevision = Boolean(fetchedPassage && (!revision || fetchedPassage.revision === revision));
          // Never reuse the current revision's mutated quote as a pinned quote when the revision has changed.
          const effectiveQuote = urlQuote ?? (isSameRevision && fetchedPassage ? anchorQuoteOf(fetchedPassage.anchor) : undefined);
          const preferredKind = anchorKindHint ?? fetchedPassage?.anchor.kind;

          // Step 1: exact match when pinned revision equals current revision (or unpinned exact passage read).
          if (isSameRevision && fetchedPassage) {
            return {
              exists: true,
              readable: true,
              currentRevision: fetchedPassage.revision,
              structuralMatch: true,
              ...(effectiveQuote ? { textAtPinned: effectiveQuote.exact } : {}),
            };
          }

          // Step 2: revision changed or passage missing -> search quote in live comments, cells, and paragraphs.
          if (effectiveQuote) {
            movedTarget = await searchMovedQuoteTarget(
              session,
              file,
              kind,
              effectiveQuote,
              hasCollaboration,
              preferredKind,
              controller.signal,
            );
            if (!isAlive(request)) return { exists: false, readable: true };
            if (movedTarget) {
              const movedAnchor = movedTarget.kind === "passage" ? movedTarget.passage.anchor : movedTarget.anchor;
              return {
                exists: true,
                readable: true,
                ...(fetchedPassage?.revision ? { currentRevision: fetchedPassage.revision } : {}),
                structuralMatch: false,
                movedAnchor,
              };
            }
          }

          // Step 3: not found in live revision -> check if pinned historical revision is retained for read-only view.
          const retention = await resolveRetainedHistoricalSnapshot(
            file,
            revision,
            rights.canRead,
            rights.canReadHistory,
            hasCollaboration && kind !== "pdf",
            docVersionParam,
            nativeRevParam,
            controller.signal,
          );
          retainedSnapshot = retention.snapshot;
          if (!isAlive(request)) return { exists: false, readable: true };
          return {
            exists: true,
            readable: true,
            ...(fetchedPassage?.revision ? { currentRevision: fetchedPassage.revision } : {}),
            structuralMatch: false,
            pinnedRevisionRetained: retention.retained,
          };
        } catch (error) {
          if (error instanceof ReadDeniedError || isDeniedError(error)) {
            return { exists: false, readable: false };
          }
          throw error;
        }
      },
    });

    if (!isAlive(request)) return;

    if (result.status === "exact" && fetchedPassage) {
      const { anchor } = fetchedPassage;
      const opened = anchor.kind === "comment"
        ? await openCommentTarget(session, kind, file, anchor.subUnitId, anchor.threadId, undefined, controller.signal)
        : await safeFocusPassage(session, kind, file, fetchedPassage);
      if (!isAlive(request)) return;
      if (opened && anchor.kind === "comment" && anchor.commentId) void revealComment(request, anchor.threadId, anchor.commentId);
      if (opened || anchor.kind === "file") return;
      status = renderStatusBanner(container, locale, { status: "unavailable", reason: "not_found" });
      return;
    }

    if (result.status === "moved" && movedTarget) {
      const focused = await focusMovedTarget(session, kind, file, movedTarget, result.currentRevision ?? revision ?? "current");
      if (!isAlive(request)) return;
      if (focused) {
        status = renderStatusBanner(container, locale, result);
        return;
      }
      status = renderStatusBanner(container, locale, { status: "unavailable", reason: "not_found" });
      return;
    }

    if (result.status === "changed_readonly") {
      let openedHistorical = false;
      const openHistory = rights.canReadHistory
        ? await waitForHistoryOpener(session, () => isAlive(request), scheduleDelay, anchorKindHint === "comment" ? 4_000 : 1_500)
        : undefined;
      if (!isAlive(request)) return;
      // For non-comment anchors or view-only readers without Edit History access, mount the exact materialized read-only snapshot directly.
      if (retainedSnapshot && (anchorKindHint !== "comment" || !rights.canReadHistory)) {
        try {
          activeSnapshot = await mountHistoricalSnapshotOverlay({
            container,
            fileId: file,
            kind,
            locale,
            payload: retainedSnapshot,
            focus: focusHint,
            ...(openHistory ? { onOpenEditHistory: () => { void Promise.resolve(openHistory()); } } : {}),
          });
          openedHistorical = true;
        } catch {
          openedHistorical = false;
        }
      }
      if (!openedHistorical && openHistory) {
        try {
          const outcome = await Promise.resolve(openHistory());
          openedHistorical = outcome !== false;
        } catch {
          openedHistorical = false;
        }
      }
      if (!isAlive(request)) return;
      status = renderStatusBanner(
        container,
        locale,
        openedHistorical ? result : { status: "unavailable", reason: "version_not_retained" },
      );
      return;
    }

    if (!isAlive(request)) return;
    status = renderStatusBanner(container, locale, result);
  }

  const change = () => {
    if (!disposed) void follow();
  };
  window.addEventListener("hashchange", change);
  change();
  return () => {
    disposed = true;
    ticket++;
    activeController?.abort();
    activeController = undefined;
    clearPendingTimers();
    window.removeEventListener("hashchange", change);
    status?.remove();
    status = undefined;
    activeSnapshot?.dispose();
    activeSnapshot = undefined;
  };
}
