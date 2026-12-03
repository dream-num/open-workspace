import { parseProtocolChangeset } from "@univerjs-pro/collaboration";
import type { UnitLoadData, UnitLoadDataWithBlocks, UniverCollabService } from "@univerjs-pro/collaboration-service";
import type { ISheetBlock } from "@univerjs/protocol";
import type { SourcePassage } from "@open-workspace/core/knowledge";

type Bounds = Pick<ISheetBlock, "startRow" | "endRow">;
const overlaps = (rows: Set<number>, bounds: Bounds) => {
  for (const row of rows) if (bounds.startRow <= row && row <= bounds.endRow) return true;
  return false;
};
type Baseline = { snapshot: number; blocks: Map<string, Bounds>; projected: Set<string> };
export type Position = { sheetId: string; row: number; column: number };

/** The native block directory has opaque IDs. Remember row bounds obtained on a full read, never any cell data. */
export function sheetBlockIndex() {
  const index = new Map<string, Baseline>();
  function key(workspace: string, id: string) { return JSON.stringify([workspace, id]); }
  return {
    loaded(workspace: string, id: string, loaded: UnitLoadDataWithBlocks) {
      const entry = key(workspace, id);
      if (index.get(entry)?.snapshot === loaded.snapshot.rev) return;
      index.set(entry, { snapshot: loaded.snapshot.rev, projected: new Set(), blocks: new Map(loaded.sheetBlocks.map(b => [b.id, { startRow: b.startRow, endRow: b.endRow }])) });
      if (index.size > 80) index.delete(index.keys().next().value!);
    },
    projected(workspace: string, id: string, version: string, passages: SourcePassage[]) {
      const baseline = index.get(key(workspace, id));
      // A formula's displayed value or a chart's series text may depend on a different cell.
      if (!baseline || passages.some(p => p.field === "chart" || p.field === "formula")) return;
      baseline.projected.add(version);
      if (baseline.projected.size > 32) baseline.projected.delete(baseline.projected.values().next().value!);
    },
    async select(workspace: string, id: string, from: string, loaded: UnitLoadData, cells: Iterable<Position>,
      read: (block: string) => ReturnType<UniverCollabService["dbAdapter"]["getSheetBlock"]>): Promise<UnitLoadDataWithBlocks | undefined> {
      const base = index.get(key(workspace, id)), book = loaded.snapshot.workbook;
      if (!book || !base || base.snapshot !== loaded.snapshot.rev || !base.projected.has(from) || loaded.changesets.length > 100) return;
      const rows = new Map<string, Set<number>>();
      for (const cell of cells) {
        let sheet = rows.get(cell.sheetId);
        if (!sheet) rows.set(cell.sheetId, sheet = new Set());
        sheet.add(cell.row);
      }
      // The materializer may need changes older than the previous search checkpoint. A move or formula in that suffix
      // could read a block outside our rows. Let the normal full reader replay it with every block present.
      for (const saved of loaded.changesets) for (const mutation of parseProtocolChangeset(saved).mutations) {
        if (mutation.id !== "sheet.mutation.set-range-values") return;
        const values = (mutation.params as { cellValue?: Record<string, Record<string, { f?: string; si?: string } | null>> })?.cellValue;
        if (!values) return;
        for (const row of Object.values(values)) if (Object.values(row ?? {}).some(cell => cell?.f || cell?.si)) return;
      }
      const blockMeta: typeof book.blockMeta = {}, sheetBlocks: ISheetBlock[] = [];
      for (const [sheetId, original] of Object.entries(book.blockMeta)) {
        const requested = rows.get(sheetId), selected: string[] = [];
        if (requested) for (const id of original.blocks) {
          const bounds = base.blocks.get(id);
          if (!bounds) return;
          if (overlaps(requested, bounds)) {
            const block = await read(id);
            if (!block || block.id !== id || block.startRow !== bounds.startRow || block.endRow !== bounds.endRow) return;
            sheetBlocks.push(block);
            selected.push(id);
          }
        }
        blockMeta[sheetId] = { ...original, blocks: selected };
      }
      return { ...loaded, snapshot: { ...loaded.snapshot, workbook: { ...book, blockMeta } }, sheetBlocks };
    },
  };
}
