import { createHash } from "node:crypto";
import { AddCommentMutation, DeleteCommentMutation } from "@univerjs/thread-comment";
import { SetRangeValuesMutation } from "@univerjs/sheets";
import { parseProtocolChangeset } from "@univerjs-pro/collaboration";
import type { UnitLoadData, UnitLoadDataWithBlocks, UniverCollabService } from "@univerjs-pro/collaboration-service";
import type { ISheetBlock } from "@univerjs/protocol";
import type { SourcePassage } from "@open-workspace/core/knowledge";
import type { ChartRows } from "./knowledge-sheet.ts";

type Bounds = Pick<ISheetBlock, "startRow" | "endRow">;
type Projection = { charts: Map<string, string>; comments: Map<string, string>; rows: ChartRows };
type Baseline = { snapshot: number; blocks: Map<string, Bounds>; projected: Map<string, Projection> };
type Position = { sheetId: string; row: number; column: number };

const chartMutations = new Set([
  "sheet.mutation.insert-chart", "sheet.mutation.remove-chart", "sheet.mutation.move-chart",
  "sheet.mutation.chart-replace-config", "sheet.mutation.chart-update-config", "sheet.mutation.chart-update-source",
  "sheet.mutation.set-sheet-chart-metadata",
]);

export function sheetProjection(passages: SourcePassage[], rows: ChartRows): Projection {
  const charts = new Map<string, string>(), comments = new Map<string, string>();
  for (const passage of passages) {
    if (passage.field !== "chart" && passage.field !== "comment") continue;
    const hashes = passage.field === "chart" ? charts : comments;
    hashes.set(passage.key, createHash("sha256").update(passage.text).digest("hex"));
  }
  return { charts, comments, rows };
}

export const threadMutation = (id: string) => id === AddCommentMutation.id || id === DeleteCommentMutation.id;

/** Only an unbroken tail of value edits can reuse the last verified anchor locations. */
export function unchangedLocations(from: number, loaded: UnitLoadData) {
  if (from < loaded.snapshot.rev || from > loaded.targetRevision || loaded.changesets.length > 100) return false;
  let revision = from;
  for (const record of loaded.changesets) {
    if (record.revision <= from) continue;
    if (record.revision !== ++revision) return false;
    for (const change of parseProtocolChangeset(record).mutations) {
      if (change.id !== SetRangeValuesMutation.id) return false;
    }
  }
  return revision === loaded.targetRevision;
}

/** The SDK already loads the tail of the newest snapshot. Never fetch or replay a second, older changeset range. */
function affected(id: string, from: number, loaded: UnitLoadData) {
  const cells = new Map<string, Position>();
  let chartsChanged = false;
  let revision = loaded.snapshot.rev;
  if (from < revision || loaded.changesets.length > 100) return;
  for (const record of loaded.changesets) {
    if (record.revision !== ++revision) return;
    for (const change of parseProtocolChangeset(record).mutations) {
      // The canonical reader checks these against the committed anchors and the current thread rows.
      if (threadMutation(change.id)) continue;
      if (chartMutations.has(change.id)) {
        if (revision > from) chartsChanged = true;
        continue;
      }
      // Replay can also see mutations before the checkpoint. Moves may need a block outside the selected rows.
      if (change.id !== SetRangeValuesMutation.id) return;
      const p = change.params as { unitId?: string; subUnitId?: string; cellValue?: Record<string, Record<string, unknown>> };
      if (p?.unitId !== id || !p.subUnitId || !p.cellValue || typeof p.cellValue !== "object") return;
      for (const [row, cols] of Object.entries(p.cellValue)) {
        if (!/^\d+$/.test(row) || !Number.isSafeInteger(+row) || !cols || typeof cols !== "object") return;
        for (const col of Object.keys(cols)) {
          if (!/^\d+$/.test(col) || !Number.isSafeInteger(+col)) return;
          const cell = cols[col] as { f?: string; si?: string; ref?: string } | null;
          if (cell?.f || cell?.si || cell?.ref) return;
          if (revision <= from) continue;
          cells.set(JSON.stringify([p.subUnitId, +row, +col]), { sheetId: p.subUnitId, row: +row, column: +col });
          if (cells.size > 10_000) return;
        }
      }
    }
  }
  if (revision === loaded.targetRevision) return { cells, chartsChanged };
}

/** Keep row bounds and passage fingerprints, never the workbook or its values. A cache miss uses the full reader. */
export function sheetBlockIndex() {
  const index = new Map<string, Baseline>();
  function key(workspace: string, id: string) { return JSON.stringify([workspace, id]); }
  return {
    loaded(workspace: string, id: string, loaded: UnitLoadDataWithBlocks) {
      const entry = key(workspace, id);
      if (index.get(entry)?.snapshot === loaded.snapshot.rev) return;
      index.set(entry, { snapshot: loaded.snapshot.rev, projected: new Map(), blocks: new Map(loaded.sheetBlocks.map(b => [b.id, { startRow: b.startRow, endRow: b.endRow }])) });
      if (index.size > 80) index.delete(index.keys().next().value!);
    },
    projected(workspace: string, id: string, version: string, projection: Projection) {
      const baseline = index.get(key(workspace, id));
      if (!baseline) return;
      baseline.projected.set(version, projection);
      if (baseline.projected.size > 32) baseline.projected.delete(baseline.projected.keys().next().value!);
    },
    async select(workspace: string, id: string, from: string, loaded: UnitLoadData,
      read: (block: string) => ReturnType<UniverCollabService["dbAdapter"]["getSheetBlock"]>) {
      const base = index.get(key(workspace, id)), book = loaded.snapshot.workbook;
      const previous = base?.projected.get(from);
      if (!book || !base || base.snapshot !== loaded.snapshot.rev || !previous) return;
      const changes = affected(id, Number(from.split(":")[0]), loaded);
      if (!changes) return;
      const rows = new Map<string, Set<number>>();
      for (const cell of changes.cells.values()) {
        let sheet = rows.get(cell.sheetId);
        if (!sheet) rows.set(cell.sheetId, sheet = new Set());
        sheet.add(cell.row);
      }
      // An ordinary value edit outside header rows leaves the entire chart projection intact.
      const refreshCharts = changes.chartsChanged || [...rows].some(([id, touched]) =>
        previous.rows.get(id)?.some(band => overlaps(touched, band)));
      const blockMeta: typeof book.blockMeta = {}, sheetBlocks: ISheetBlock[] = [];
      for (const [sheetId, original] of Object.entries(book.blockMeta)) {
        const requested = rows.get(sheetId), headers = refreshCharts ? previous.rows.get(sheetId) : undefined, selected: string[] = [];
        // A chart edit can point to a new sheet. Only ordinary edits can use the previous header directory.
        if (changes.chartsChanged || requested || headers) for (const id of original.blocks) {
          const bounds = base.blocks.get(id);
          if (!bounds) return;
          const header = headers?.some(band => band.startRow <= bounds.endRow && bounds.startRow <= band.endRow);
          if (changes.chartsChanged || header || requested && overlaps(requested, bounds)) {
            const block = await read(id);
            if (!block || block.id !== id || block.startRow !== bounds.startRow || block.endRow !== bounds.endRow) return;
            sheetBlocks.push(block);
            selected.push(id);
          }
        }
        blockMeta[sheetId] = { ...original, blocks: selected };
      }
      const data: UnitLoadDataWithBlocks = { ...loaded, snapshot: { ...loaded.snapshot, workbook: { ...book, blockMeta } }, sheetBlocks };
      return { data, cells: changes.cells.values(), previous, refreshCharts };
    },
  };
}

function overlaps(rows: Set<number>, bounds: Bounds) {
  for (const row of rows) if (bounds.startRow <= row && row <= bounds.endRow) return true;
  return false;
}
