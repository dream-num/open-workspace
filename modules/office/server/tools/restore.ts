import { CellValueType, type CellValue, type IDocumentData } from "@univerjs/core";
import type { ExecutionContext } from "@open-workspace/core/context";
import { fileLockRefusalMessage } from "@open-workspace/core/drive-approvals";
import { WorkspaceError } from "@open-workspace/core/errors";
import { contentRevision, type WorkspaceFile } from "@open-workspace/core/files";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Collaboration } from "../collaboration.ts";
import { kinds } from "./define.ts";
import { openDocument, previewOf as docPreview, replaceContent } from "./docs.ts";
import { keepResources, withUniver } from "./headless.ts";
import { ofUnit, recorded } from "./session.ts";
import { openWorkbook, previewOf as sheetPreview } from "./sheets.ts";

/*
 * Applies a saved snapshot back onto a document (for 1-step undo of direct secretary edits or confirmed
 * worktree merges) or onto an active worktree (for editing a draft before confirmation) using genuine
 * Univer Facade mutations routed through collaboration/worktree OT.
 */

type CellLike = { v?: unknown; f?: string; t?: number };
type SheetLike = { id?: string; name?: string; cellData?: Record<string, Record<string, CellLike | null | undefined>> };
type WorkbookLike = { sheets?: Record<string, SheetLike> };

function sheetBounds(sheet: SheetLike | undefined): { rows: number; cols: number } {
  if (!sheet?.cellData) return { rows: 0, cols: 0 };
  let maxRow = -1;
  let maxCol = -1;
  for (const [rKey, rowMap] of Object.entries(sheet.cellData)) {
    const r = Number(rKey);
    if (!Number.isInteger(r) || r < 0 || !rowMap) continue;
    for (const [cKey, cell] of Object.entries(rowMap)) {
      const c = Number(cKey);
      if (!Number.isInteger(c) || c < 0 || !cell) continue;
      if (cell.v !== undefined && cell.v !== null && cell.v !== "" || (typeof cell.f === "string" && cell.f.length > 0)) {
        if (r > maxRow) maxRow = r;
        if (c > maxCol) maxCol = c;
      }
    }
  }
  return { rows: maxRow + 1, cols: maxCol + 1 };
}

function targetGrid(sheet: SheetLike | undefined, rows: number, cols: number): (CellValue | null)[][] {
  const grid: (CellValue | null)[][] = [];
  for (let r = 0; r < rows; r++) {
    const line: (CellValue | null)[] = [];
    const rowMap = sheet?.cellData?.[String(r)];
    for (let c = 0; c < cols; c++) {
      const cell = rowMap?.[String(c)];
      if (!cell) {
        line.push(null);
      } else if (typeof cell.f === "string" && cell.f.length > 0) {
        line.push(cell.f);
      } else if (cell.v === undefined || cell.v === null) {
        line.push(null);
      } else if (cell.t === CellValueType.BOOLEAN) {
        line.push(Boolean(Number(cell.v)));
      } else {
        line.push(cell.v as CellValue);
      }
    }
    grid.push(line);
  }
  return grid;
}

export async function recordSnapshotApplyMutations(
  license: string,
  file: Pick<WorkspaceFile, "id" | "kind" | "name">,
  currentSnapshot: unknown,
  targetSnapshot: unknown,
) {
  if (file.kind === "sheet") {
    return withUniver(license, { id: file.id, type: kinds.sheet }, async (api) => {
      const workbook = openWorkbook(api, file.id, file.name, currentSnapshot);
      const currentSnap = workbook.save() as unknown as WorkbookLike;
      const targetSnap = (targetSnapshot ?? {}) as WorkbookLike;
      const targetSheets = Object.values(targetSnap.sheets ?? {});
      const { mutations } = await recorded(api, async () => {
        if (targetSheets.length > 0) {
          // Ensure every target sheet exists by name.
          for (const targetSheet of targetSheets) {
            const name = targetSheet.name || "Sheet1";
            if (!workbook.getSheetByName(name)) {
              workbook.insertSheet(name);
            }
          }
          // Remove extra sheets that do not exist in targetSnapshot (always keeping >= 1 sheet).
          const targetNames = new Set(targetSheets.map((s) => s.name || "Sheet1"));
          for (const existing of [...workbook.getSheets()]) {
            if (!targetNames.has(existing.getSheetName()) && workbook.getSheets().length > 1) {
              workbook.deleteSheet(existing);
            }
          }
          // Overwrite every target sheet's bounding box so added cells are cleared and changed/removed cells restored.
          for (const targetSheet of targetSheets) {
            const name = targetSheet.name || "Sheet1";
            const ws = workbook.getSheetByName(name);
            if (!ws) continue;
            const currentSheetEntry = Object.values(currentSnap.sheets ?? {}).find((s) => s.name === name);
            const curBounds = sheetBounds(currentSheetEntry);
            const tgtBounds = sheetBounds(targetSheet);
            const rows = Math.max(curBounds.rows, tgtBounds.rows, ws.getLastRow() + 1, 1);
            const cols = Math.max(curBounds.cols, tgtBounds.cols, ws.getLastColumn() + 1, 1);
            const safeRows = Math.min(rows, 5000);
            const safeCols = Math.min(cols, 200);
            if (safeRows > ws.getMaxRows()) ws.setRowCount(safeRows);
            if (safeCols > ws.getMaxColumns()) ws.setColumnCount(safeCols);
            ws.getRange(0, 0, safeRows, safeCols).setValues(targetGrid(targetSheet, safeRows, safeCols) as CellValue[][]);
          }
          await api.getFormula().onCalculationResultApplied(20_000);
        }
      });
      return {
        mutations: ofUnit(mutations, file.id),
        savedSnapshot: keepResources(workbook.save(), currentSnapshot),
        preview: sheetPreview(workbook),
      };
    });
  }

  if (file.kind === "doc" || file.kind === "smartdoc") {
    return withUniver(license, { id: file.id, type: kinds.doc }, async (api) => {
      const document = openDocument(api, file.id, file.name, currentSnapshot);
      const { mutations } = await recorded(api, async () => {
        await replaceContent(api, document, (targetSnapshot ?? { body: { dataStream: "\r\n" } }) as IDocumentData);
      });
      const saved = keepResources(document.save(), currentSnapshot);
      return {
        mutations: ofUnit(mutations, file.id),
        savedSnapshot: saved,
        preview: docPreview(saved),
      };
    });
  }

  return { mutations: [], savedSnapshot: targetSnapshot, preview: "" };
}

export async function restoreSnapshotToMain(options: {
  documents: Documents;
  collaboration: Collaboration | undefined;
  license: string;
  context: ExecutionContext;
  fileId: string;
  snapshot: unknown;
  reason: string;
  expectedCurrentRevision?: number;
}): Promise<{ revision: number }> {
  const { documents, collaboration, license, context, fileId, snapshot, reason, expectedCurrentRevision } = options;
  const caller = callerOf(context);
  const file = await documents.find(caller, fileId);
  if (!file) throw new WorkspaceError("not_found", "There is no file with that id.");
  if (!await documents.allowed(caller, file.id, "edit")) {
    throw new WorkspaceError("forbidden", "Undoing this change requires edit access to the document.");
  }
  const lock = await documents.lockState?.(caller.workspace, file.id);
  if (lock?.locked) {
    throw new WorkspaceError("conflict", fileLockRefusalMessage(lock), {
      detail: { reason: "file_locked", lockReason: lock.lockReason ?? "manual", ...(lock.lockedForApprovalId ? { approvalId: lock.lockedForApprovalId } : {}) },
      retryable: false,
    });
  }

  if (collaboration && (file.kind === "sheet" || file.kind === "doc" || file.kind === "smartdoc")) {
    const { snapshot: currentSnapshot, revision } = await collaboration.read(caller, file.id);
    if (expectedCurrentRevision !== undefined && revision !== expectedCurrentRevision) {
      throw new WorkspaceError(
        "conflict",
        `This document has newer edits since that change (revision ${revision}, expected ${expectedCurrentRevision}). Open version history to restore an earlier version safely without overwriting newer work.`,
        { detail: { reason: "newer_edits_present", currentRevision: revision, expectedRevision: expectedCurrentRevision }, retryable: false },
      );
    }
    const { mutations } = await recordSnapshotApplyMutations(license, file, currentSnapshot, snapshot);
    if (!mutations.length) return { revision };
    const nextRevision = await collaboration.submit(caller, file.id, mutations, revision, {
      capability: reason,
      kind: file.kind,
      expectedRevision: revision,
    });
    await documents.onExternalEdit?.(caller, file.id, nextRevision);
    return { revision: nextRevision };
  }

  const { revision } = await documents.read(caller, file.id);
  if (expectedCurrentRevision !== undefined && revision !== expectedCurrentRevision) {
    throw new WorkspaceError(
      "conflict",
      `This document has newer edits since that change (revision ${revision}, expected ${expectedCurrentRevision}). Open version history to restore an earlier version safely without overwriting newer work.`,
      { detail: { reason: "newer_edits_present", currentRevision: revision, expectedRevision: expectedCurrentRevision }, retryable: false },
    );
  }
  const saved = await documents.save(caller, file.id, { snapshot, preview: "" }, revision);
  return { revision: contentRevision(saved) };
}
