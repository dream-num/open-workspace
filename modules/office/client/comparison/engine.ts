// Adapted from dream-num/univer-workspace a4e6419, integrations/univer/unit-comparison.ts
// (Apache-2.0). Both inputs are already permission-checked and decoded by their owner.
import { generateRandomId, UniverInstanceType } from "@univerjs/core";
import type { IBoardData } from "@univerjs-pro/boards";
import { BasesUnitComparisonAdapter } from "@univerjs-pro/bases-history";
import { BoardsUnitComparisonAdapter } from "@univerjs-pro/boards-history";
import { DocsUnitComparisonAdapter } from "@univerjs-pro/docs-history";
import { SheetsUnitComparisonAdapter } from "@univerjs-pro/sheets-history";
import { SlidesUnitComparisonAdapter } from "@univerjs-pro/slides-history";
import {
  createUnitComparisonEngine, UnitComparisonDetailLevel, UnitComparisonFidelity,
  type IPreparedUnitComparison, type IUnitComparisonItem, type IUnitComparisonProductContext, type IUnitComparisonResult,
} from "@univerjs-pro/edit-history";
import type { UnitComparisonViewerValue } from "./viewer";

const comparisonEngine = createUnitComparisonEngine([
  new DocsUnitComparisonAdapter(), new SheetsUnitComparisonAdapter(), new SlidesUnitComparisonAdapter(),
  new BasesUnitComparisonAdapter(), new BoardsUnitComparisonAdapter(),
]);

const types = {
  doc: UniverInstanceType.UNIVER_DOC, smartdoc: UniverInstanceType.UNIVER_DOC,
  sheet: UniverInstanceType.UNIVER_SHEET, slide: UniverInstanceType.UNIVER_SLIDE,
  board: UniverInstanceType.UNIVER_BOARD, base: UniverInstanceType.UNIVER_BASE,
} as const;

export interface ComparisonInput {
  fileId: string;
  kind: string;
  name: string;
  left: { revision?: number; unitData: unknown };
  right: { revision?: number; unitData: unknown };
  formulaPreview?: boolean;
  history?: { commonBaseRevision: number; leftChangesets: readonly unknown[]; rightChangesets: readonly unknown[] };
}

export function comparisonType(kind: string) {
  return Object.hasOwn(types, kind) ? types[kind as keyof typeof types] : undefined;
}

export function compareUnits({ fileId, kind, name, left, right, history }: ComparisonInput) {
  const type = comparisonType(kind);
  if (!type || !left.unitData || !right.unitData) throw new Error("Invalid comparison input");
  const prepared = comparisonEngine.prepare({
    comparisonId: generateRandomId(20), unitId: fileId, unitName: name, type,
    fidelity: history ? UnitComparisonFidelity.HISTORY : UnitComparisonFidelity.SNAPSHOT,
    stale: false, leftData: left.unitData, rightData: right.unitData, ...history,
  });
  const result = completeComparisonResult(prepared);
  if (type === UniverInstanceType.UNIVER_BOARD) {
    for (const item of result.items) {
      if (item.entityType !== "board-element") continue;
      const label = boardLabel(right.unitData as IBoardData, item) ?? boardLabel(left.unitData as IBoardData, item);
      if (label) Object.assign(item, { title: label, displayName: label });
    }
  }
  return result;
}

// The SDK's generic shape names (e.g. foldedCorner) do not identify a note for the reader.
function boardLabel(data: IBoardData, item: IUnitComparisonItem) {
  const pageId = item.parentStableId ?? item.scope?.stableId ?? data.pageOrder?.[0];
  const element = (data.pages ?? data.slides)?.[pageId]?.elements?.[item.stableId];
  const shape = element?.type === "shape" ? element.shapeData?.shapeText : undefined;
  const body = element?.type === "text" ? element.textData?.body
    : shape && typeof shape === "object" && "dataModel" in shape ? shape.dataModel?.doc?.body : undefined;
  return body?.dataStream?.replace(/[\u001e\u001f]/g, "").trim().replace(/\s+/g, " ") || undefined;
}

function completeComparisonResult(
  prepared: IPreparedUnitComparison,
) {
  const items: Array<
    IUnitComparisonItem & { readonly title: string; readonly details: readonly [] }
  > = [];
  let offset = 0;
  let first: IUnitComparisonResult | undefined;
  do {
    const page = comparisonEngine.query(prepared, {
      detail: UnitComparisonDetailLevel.FULL,
      offset,
      limit: 1_000,
    });
    first ??= page;
    items.push(
      ...page.items.map((item) => ({
        ...item,
        title: item.displayName ?? item.stableId,
        details: [] as const,
      })),
    );
    offset += page.items.length;
    if (!page.page.hasMore) break;
    if (page.items.length === 0) {
      throw new Error("Unit comparison returned an incomplete page.");
    }
  } while (true);

  if (!first) {
    throw new Error("Unit comparison did not return a result.");
  }
  return {
    ...first,
    page: {
      offset: 0,
      limit: items.length,
      matched: first.page.matched,
      hasMore: false,
    },
    items,
    productContext: viewerProductContext(
      prepared.metadata.type,
      prepared.adapterResult.productContext,
      prepared.adapterResult.items,
    ),
  };
}

function viewerProductContext(
  type: UniverInstanceType,
  context: IUnitComparisonProductContext | undefined,
  items: readonly IUnitComparisonItem[],
): UnitComparisonViewerValue["result"]["productContext"] {
  if (type === UniverInstanceType.UNIVER_SHEET) {
    return {
      kind: "sheet",
      sheets:
        context?.type === UniverInstanceType.UNIVER_SHEET
          ? context.sheets.map((sheet) => ({
              id: sheet.sheetId,
              name: sheet.name,
              status: sheetStatus(
                items,
                sheet.sheetId,
                sheet.changeCount
              ),
              changeCount: sheet.changeCount,
              rows: sheet.rows,
              columns: sheet.columns,
            }))
          : [],
    };
  }
  if (type === UniverInstanceType.UNIVER_DOC) {
    const alignment =
      context?.type === UniverInstanceType.UNIVER_DOC
        ? context.paragraphAlignment
        : [];
    const itemByStableId = new Map(
      items
        .filter((item) => item.entityType === "paragraph")
        .map((item) => [
          JSON.stringify([item.parentStableId, item.stableId]),
          item,
        ]),
    );
    const rows = alignment.map((row, index) => {
      const parent = row.segmentPath
        ? `${row.segmentPath[0]}:${row.segmentPath[1]}`
        : undefined;
      const item = itemByStableId.get(
        JSON.stringify([parent, row.stableId]),
      );
      return {
        id: `paragraph:${parent ?? "body"}:${row.stableId}:${index}`,
        stableId: row.stableId,
        kind: item?.kind ?? "equal" as const,
        moved: item?.moved ?? false,
        leftIndex: row.leftPosition,
        rightIndex: row.rightPosition,
        leftNativeStableId: row.leftNativeStableId,
        rightNativeStableId: row.rightNativeStableId,
        ...(row.segmentPath ? { segmentPath: row.segmentPath } : {}),
      };
    });
    return {
      kind: "doc",
      paragraphAlignment: {
        total: rows.length,
        rows,
        page: {
          offset: 0,
          limit: rows.length,
          matched: rows.length,
          hasMore: false,
        },
      },
    };
  }
  if (type === UniverInstanceType.UNIVER_SLIDE) return { kind: "slide" };
  if (type === UniverInstanceType.UNIVER_BASE) {
    return { kind: "base", visualProjection: "raw-table-data" };
  }
  return { kind: "board" };
}

function sheetStatus(
  items: readonly IUnitComparisonItem[],
  sheetId: string,
  changeCount: number,
): "delete" | "insert" | "update" | "unchanged" {
  const worksheet = items.find(
    (item) =>
      item.entityType === "worksheet" && item.stableId === sheetId,
  );
  return worksheet?.kind ?? (changeCount > 0 ? "update" : "unchanged");
}
