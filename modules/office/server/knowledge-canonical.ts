import { createHash } from "node:crypto";
import type { IWorkbookData } from "@univerjs/core";
import { parseProtocolChangeset } from "@univerjs-pro/collaboration";
import type { ICommentDatabaseAdapter, CommentRecord } from "@univerjs-pro/collaboration-comment-service";
import type { UnitLoadDataWithBlocks, UnitRecord, UniverCollabService } from "@univerjs-pro/collaboration-service";
import { UniverType } from "@univerjs/protocol";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { SourcePassage } from "@open-workspace/core/knowledge";
import type { CanonicalPassages } from "@open-workspace/server-core/knowledge";
import { addPassage, officePassages, sourceLanguage } from "./knowledge.ts";
import { commentLocations } from "./knowledge-comments.ts";
import { indexCell, sheetCharts } from "./knowledge-sheet.ts";
import { officeEvents } from "./tools/events.ts";

const db = { userID: "workspace", request: {}, customData: { trusted: true } };
const stale = () => new WorkspaceError("precondition_failed", "The main document changed. Read its current passage.");
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const revision = (head: number, rows: readonly CommentRecord[]) => rows.length ? head + ":" + digest(rows.map(r =>
  [r.threadID, r.replyID, r.generation, r.content, r.solved])) : String(head);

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
  dataOf: (type: UniverType, loaded: UnitLoadDataWithBlocks) => Promise<unknown>): CanonicalPassages & { threadRevision(workspace: string, file: string, thread: string): Promise<string | undefined> } {
  // Keep only the committed thread locations, keyed by native revision. A full search page can share the same files.
  const cached = new Map<string, { head: number; threads: Map<string, string> }>();
  async function load(unit: UnitRecord) {
    const at = await service.getUnitLoadDataWithBlocks({ unitID: unit.unitID, type: unit.type, revision: unit.headRevision }, db);
    if (at.targetRevision !== unit.headRevision) throw stale();
    return dataOf(unit.type, at);
  }
  async function state(workspace: string, id: string) {
    const unit = await service.dbAdapter.getUnit(db, id);
    if (!unit || unit.metadata.file !== true || unit.metadata.workspace !== workspace || typeof unit.metadata.kind !== "string") return;
    const request = { unitID: id, threadIDs: [] };
    const rows = await comments.listThreads(request, { ...db, request });
    const key = JSON.stringify([workspace, id]);
    let threads = cached.get(key)?.head === unit.headRevision ? cached.get(key)?.threads : undefined;
    let snapshot: unknown;
    if (rows.length && !threads) {
      snapshot = await load(unit);
      threads = new Map(commentLocations(unit.metadata.kind, snapshot).map(({ subUnitId, thread }) => [thread.threadId, subUnitId]));
      cached.set(key, { head: unit.headRevision, threads });
      if (cached.size > 100) cached.delete(cached.keys().next().value!);
    }
    // A new thread may already exist in the SDK store while only a private worktree has its anchor.
    const anchored = rows.filter(row => threads?.has(row.threadID));
    return { unit, kind: unit.metadata.kind, snapshot, threads, rows: anchored, version: revision(unit.headRevision, anchored) };
  }
  async function current(resource: ResourceRef, expected: string) {
    const source = await state(resource.workspace, resource.id);
    if (!source || source.version !== expected) throw stale();
    const snapshot = source.snapshot ?? await load(source.unit);
    return { ...source, snapshot };
  }
  return {
    events: [officeEvents.committed.type, officeEvents.commentsChanged.type],
    async threadRevision(workspace, file, thread) {
      const source = await state(workspace, file);
      if (source?.threads?.has(thread)) return source.version;
    },
    async revisions(workspace, ids) {
      const versions = new Map<string, string>();
      for (const id of new Set(ids)) {
        const source = await state(workspace, id);
        if (source) versions.set(id, source.version);
      }
      return versions;
    },
    async read(resource, expected) {
      const { kind, snapshot, threads, rows } = await current(resource, expected);
      const passages = officePassages(kind, snapshot, false);
      const add = addPassage(passages, sourceLanguage((snapshot as IWorkbookData).locale));
      for (const row of rows) {
        const subUnitId = threads?.get(row.threadID);
        if (subUnitId) add({ kind: "comment", subUnitId, threadId: row.threadID, commentId: row.replyID }, commentText(row.content), "comment");
      }
      return passages;
    },
    async changes(resource, from, to) {
      const [start, beforeComments] = from.split(":"), [end, afterComments] = to.split(":");
      if (!/^\d+$/.test(start) || !/^\d+$/.test(end) || beforeComments !== afterComments || +end <= +start || +end - +start > 100) return;
      const unit = await service.dbAdapter.getUnit(db, resource.id);
      if (!unit || unit.type !== UniverType.UNIVER_SHEET || unit.metadata.workspace !== resource.workspace || unit.metadata.file !== true || unit.headRevision !== +end) return;
      const records = await service.dbAdapter.getChangesets(db, resource.id, { from: +start, to: +end });
      if (!records || records.length !== +end - +start) return;
      const cells = new Map<string, { sheetId: string; row: number; column: number }>();
      for (let i = 0; i < records.length; i++) {
        if (records[i].revision !== +start + i + 1) return;
        for (const change of parseProtocolChangeset(records[i]).mutations) {
          if (change.id !== "sheet.mutation.set-range-values") return;
          const p = change.params as { unitId?: string; subUnitId?: string; cellValue?: Record<string, Record<string, unknown>> };
          if (p?.unitId !== resource.id || !p.subUnitId || !p.cellValue || typeof p.cellValue !== "object") return;
          for (const [row, cols] of Object.entries(p.cellValue)) {
            if (!/^\d+$/.test(row) || !cols || typeof cols !== "object") return;
            for (const col of Object.keys(cols)) {
              if (!/^\d+$/.test(col) || !Number.isSafeInteger(+col) || !Number.isSafeInteger(+row) || cells.size >= 10_000) return;
              cells.set(JSON.stringify([p.subUnitId, +row, +col]), { sheetId: p.subUnitId, row: +row, column: +col });
            }
          }
        }
      }
      const { snapshot } = await current(resource, to), book = snapshot as IWorkbookData;
      // A chart's series caption can come from another cell. Rebuild its projection with the sheet when one exists.
      if (Object.values(sheetCharts(book)).some(charts => Array.isArray(charts) && charts.length)) return;
      const passages: SourcePassage[] = [], keys: string[] = [];
      const add = addPassage(passages, sourceLanguage(book.locale));
      for (const cell of cells.values()) {
        const anchor = { kind: "cell" as const, ...cell };
        keys.push(JSON.stringify(anchor), JSON.stringify([anchor, "formula"]));
        const sheet = book.sheets?.[cell.sheetId];
        if (sheet && !sheet.hidden) indexCell(cell.sheetId, cell.row, cell.column, sheet.cellData?.[cell.row]?.[cell.column], add);
      }
      return { keys, passages };
    },
  };
}
