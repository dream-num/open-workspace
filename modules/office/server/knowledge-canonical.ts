import { createHash } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { IWorkbookData } from "@univerjs/core";
import type { ICommentDatabaseAdapter, CommentRecord } from "@univerjs-pro/collaboration-comment-service";
import type { UnitLoadDataWithBlocks, UnitRecord, UniverCollabService } from "@univerjs-pro/collaboration-service";
import { UniverType } from "@univerjs/protocol";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { SourcePassage } from "@open-workspace/core/knowledge";
import type { CanonicalPassages } from "@open-workspace/server-core/knowledge";
import { addPassage, officePassages, quoteForText, sourceLanguage } from "./knowledge.ts";
import { commentLocations, visibleSheets } from "./knowledge-comments.ts";
import { sheetProjection, sheetBlockIndex, unchangedLocations } from "./knowledge-sheet-blocks.ts";
import { discardResults, replaySheetValues } from "./knowledge-sheet-replay.ts";
import { indexCell, indexCharts, type SheetDependencies } from "./knowledge-sheet.ts";
import type { CollaborationStorage } from "./storage.ts";
import { officeEvents } from "./tools/events.ts";

const db = { userID: "workspace", request: {}, customData: { trusted: true } };
const stale = () => new WorkspaceError("precondition_failed", "The main document changed. Read its current passage.");
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const revision = (head: number, rows: readonly CommentRecord[], threads?: Map<string, string>) =>
  rows.length ? head + ":" + digest(rows.map(r =>
    [threads?.get(r.threadID), r.threadID, r.replyID, r.generation, r.content, r.solved])) : String(head);

function commentText(content: string) {
  // The SDK comment API stores a document body as JSON; ordinary text also occurs on imported threads.
  try {
    const body = JSON.parse(content);
    if (typeof body === "string") return body;
    if (typeof body === "number" || typeof body === "boolean") return content;
    if (typeof body?.dataStream === "string") return body.dataStream;
    if (typeof body?.body?.dataStream === "string") return body.body.dataStream;
  } catch { return content; }
}

export function officeCanonicalPassages(service: UniverCollabService, comments: ICommentDatabaseAdapter,
  dataOf: (type: UniverType, loaded: UnitLoadDataWithBlocks) => Promise<unknown>,
  fileHeads?: CollaborationStorage["fileHeads"]): CanonicalPassages & { threadRevision(workspace: string, file: string, thread: string): Promise<string | undefined> } {
  // Keep only the committed thread locations, keyed by native revision. A full search page can share the same files.
  const cached = new Map<string, { head: number; threads: Map<string, string> }>();
  const sheets = sheetBlockIndex();
  async function sheetData(at: UnitLoadDataWithBlocks, cellsOnly = false) {
    const replayed = await replaySheetValues(at, cellsOnly);
    if (replayed) return replayed;
    const book = await dataOf(UniverType.UNIVER_SHEET, at) as IWorkbookData;
    if (at.changesets.length) discardResults(book);
    return book;
  }
  async function load(unit: UnitRecord) {
    const at = await service.getUnitLoadDataWithBlocks({ unitID: unit.unitID, type: unit.type, revision: unit.headRevision }, db);
    if (at.targetRevision !== unit.headRevision) throw stale();
    if (unit.type === UniverType.UNIVER_SHEET) sheets.loaded(String(unit.metadata.workspace), unit.unitID, at);
    return unit.type === UniverType.UNIVER_SHEET ? sheetData(at) : dataOf(unit.type, at);
  }
  async function state(workspace: string, id: string) {
    const unit = await service.dbAdapter.getUnit(db, id);
    if (!unit || unit.metadata.file !== true || unit.metadata.workspace !== workspace || typeof unit.metadata.kind !== "string") return;
    const request = { unitID: id, threadIDs: [] };
    const rows = await comments.listThreads(request, { ...db, request });
    const key = JSON.stringify([workspace, id]);
    const previous = cached.get(key);
    let threads = previous?.head === unit.headRevision ? previous.threads : undefined;
    let snapshot: unknown;
    if (rows.length && !threads) {
      if (previous && unit.type === UniverType.UNIVER_SHEET && previous.head < unit.headRevision) {
        const latest = await service.getUnitLoadData({ unitID: id, type: unit.type, revision: unit.headRevision }, db);
        if (latest.targetRevision === unit.headRevision && unchangedLocations(previous.head, latest)) threads = previous.threads;
      }
      if (!threads) {
        snapshot = await load(unit);
        threads = new Map(commentLocations(unit.metadata.kind, snapshot).map(({ subUnitId, thread }) => [thread.threadId, subUnitId]));
      }
      cached.set(key, { head: unit.headRevision, threads });
      if (cached.size > 100) cached.delete(cached.keys().next().value!);
    }
    // A new thread may already exist in the SDK store while only a private worktree has its anchor.
    const anchored = rows.filter(row => threads?.has(row.threadID));
    return { unit, kind: unit.metadata.kind, snapshot, threads, rows: anchored, version: revision(unit.headRevision, anchored, threads) };
  }
  // Concurrent writes each check the document revision before and after committing. Read the
  // anchored rows once per batch. Close the batch BEFORE the read starts so a later commit
  // cannot reuse a snapshot that predates it. Content reads still verify their own revision.
  const pending = new Map<string, ReturnType<typeof state>>();
  function queuedState(workspace: string, file: string) {
    const key = JSON.stringify([workspace, file]);
    const queued = pending.get(key);
    if (queued) return queued;
    const batch = nextTurn().then(() => {
      pending.delete(key);
      return state(workspace, file);
    });
    pending.set(key, batch);
    return batch;
  }
  async function current(resource: ResourceRef, expected: string) {
    const source = await state(resource.workspace, resource.id);
    if (!source || source.version !== expected) throw stale();
    const snapshot = source.snapshot ?? await load(source.unit);
    return { ...source, snapshot };
  }
  function appendComments(passages: SourcePassage[], language: string, rows: CommentRecord[], threads?: Map<string, string>) {
    const add = addPassage(passages, language);
    for (const row of rows) {
      const subUnitId = threads?.get(row.threadID);
      if (!subUnitId) continue;
      const text = commentText(row.content);
      const quote = quoteForText(text);
      add({ kind: "comment", subUnitId, threadId: row.threadID, commentId: row.replyID, ...(quote ? { quote } : {}) }, text, "comment");
    }
  }
  return {
    events: [officeEvents.committed.type, officeEvents.commentsChanged.type],
    async threadRevision(workspace, file, thread) {
      const source = await queuedState(workspace, file);
      if (source?.threads?.has(thread)) return source.version;
    },
    async revisions(workspace, ids) {
      const versions = new Map<string, string>();
      const unique = [...new Set(ids)];
      const heads = fileHeads && unique.length > 1 ? await fileHeads(workspace, unique) : undefined;
      for (const id of unique) {
        if (heads) {
          const head = heads.get(id);
          if (!head) continue;
          if (!head.comments) {
            versions.set(id, String(head.revision));
            continue;
          }
        }
        const source = await queuedState(workspace, id);
        if (source) versions.set(id, source.version);
      }
      return versions;
    },
    async read(resource, expected) {
      const { kind, snapshot, threads, rows } = await current(resource, expected);
      const dependencies: SheetDependencies = { rows: new Map() };
      const passages = officePassages(kind, snapshot, false, dependencies);
      appendComments(passages, sourceLanguage((snapshot as IWorkbookData).locale), rows, threads);
      if (kind === "sheet" && !dependencies.requiresFullRead) {
        sheets.projected(resource.workspace, resource.id, expected, sheetProjection(passages, dependencies.rows));
      }
      return passages;
    },
    async changes(resource, from, to) {
      const [start, beforeComments] = from.split(":"), [end, afterComments] = to.split(":");
      if (!/^\d+$/.test(start) || !/^\d+$/.test(end) || from === to || +end < +start || +end - +start > 100) return;
      const unit = await service.dbAdapter.getUnit(db, resource.id);
      if (!unit || unit.type !== UniverType.UNIVER_SHEET || unit.metadata.workspace !== resource.workspace || unit.metadata.file !== true || unit.headRevision !== +end) return;
      // A newer persisted snapshot supersedes the old checkpoint. The full reader loads only that snapshot and its tail.
      const latest = await service.getUnitLoadData({ unitID: resource.id, type: unit.type, revision: +end }, db);
      const source = await state(resource.workspace, resource.id);
      if (latest.targetRevision !== +end || source?.version !== to) return;
      const selected = await sheets.select(resource.workspace, resource.id, from, latest,
        block => service.dbAdapter.getSheetBlock(db, resource.id, block));
      if (!selected) return;
      const book = await sheetData(selected.data, true);
      const visible = visibleSheets(book);
      const passages: SourcePassage[] = [], keys: string[] = [];
      const add = addPassage(passages, sourceLanguage(book.locale));
      for (const cell of selected.cells) {
        const anchor = { kind: "cell" as const, ...cell };
        keys.push(JSON.stringify(anchor), JSON.stringify([anchor, "formula"]));
        const sheet = visible.get(cell.sheetId);
        if (sheet) indexCell(cell.sheetId, cell.row, cell.column, sheet.cellData?.[cell.row]?.[cell.column], add);
      }
      const projection = { ...selected.previous };
      const update = (kind: "charts" | "comments", entries: SourcePassage[]) => {
        const previous = selected.previous[kind];
        const current = sheetProjection(entries, projection.rows)[kind];
        for (const entry of entries) {
          if (previous.get(entry.key) === current.get(entry.key)) continue;
          keys.push(entry.key);
          passages.push(entry);
        }
        for (const key of previous.keys()) if (!current.has(key)) keys.push(key);
        projection[kind] = current;
      };
      if (selected.refreshCharts) {
        const charts: SourcePassage[] = [];
        projection.rows = new Map();
        indexCharts(book, addPassage(charts, sourceLanguage(book.locale)), projection.rows);
        update("charts", charts);
      }
      if (beforeComments !== afterComments) {
        const replies: SourcePassage[] = [];
        appendComments(replies, sourceLanguage(book.locale), source.rows, source.threads);
        update("comments", replies);
      }
      sheets.projected(resource.workspace, resource.id, to, projection);
      return { keys, passages };
    },
  };
}
