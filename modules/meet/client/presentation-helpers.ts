import type { FileCapabilities } from "@open-workspace/core/access";
import {
  activePresentationPageId,
  type PresentableKind,
  type PresentationEffectiveRights,
  type PresentationViewState,
} from "@open-workspace/core/call-presentation";
import type { PresentationDeckState } from "@open-workspace/client-core/editor/session";

/** Converts a 0-based spreadsheet column index into A1 column letters (0 -> "A", 25 -> "Z", 26 -> "AA"). */
export function columnToLetters(col: number): string {
  let n = Math.max(0, Math.floor(col));
  let out = "";
  do {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return out;
}

/** Formats 0-based (row, column) into an A1 cell address such as "C12". */
export function cellAddress(row: number, col: number): string {
  return `${columnToLetters(col)}${Math.max(0, Math.floor(row)) + 1}`;
}

/** Extracts the presenter's current spreadsheet cell/range and active sheet id from presentation view state. */
export function presenterSheetPosition(
  view: PresentationViewState | undefined,
): { cell: string; range: string; sheetId?: string } | undefined {
  if (!view) return undefined;
  const activeSheet = activePresentationPageId("sheet", view);
  const scrollRange = view.operations["sheet.operation.scroll-to-range"]?.params.range as
    | { startRow?: number; startColumn?: number; endRow?: number; endColumn?: number }
    | undefined;
  if (scrollRange && typeof scrollRange.startRow === "number" && typeof scrollRange.startColumn === "number") {
    const start = cellAddress(scrollRange.startRow, scrollRange.startColumn);
    const endRow = typeof scrollRange.endRow === "number" ? scrollRange.endRow : scrollRange.startRow;
    const endCol = typeof scrollRange.endColumn === "number" ? scrollRange.endColumn : scrollRange.startColumn;
    const end = cellAddress(endRow, endCol);
    return {
      cell: start,
      range: start === end ? start : `${start}:${end}`,
      ...(activeSheet ? { sheetId: activeSheet } : {}),
    };
  }
  const scroll = view.operations["sheet.operation.set-scroll"]?.params as
    | { sheetId?: string; sheetViewStartRow?: number; sheetViewStartColumn?: number }
    | undefined;
  if (scroll && typeof scroll.sheetViewStartRow === "number" && typeof scroll.sheetViewStartColumn === "number") {
    const cell = cellAddress(scroll.sheetViewStartRow, scroll.sheetViewStartColumn);
    const sheetId = typeof scroll.sheetId === "string" && scroll.sheetId ? scroll.sheetId : activeSheet;
    return { cell, range: cell, ...(sheetId ? { sheetId } : {}) };
  }
  return undefined;
}

/** Resolves the presenter's 1-based slide number from the presentation view state and deck metadata. */
export function presenterSlideNumber(
  view: PresentationViewState | undefined,
  deck: PresentationDeckState | undefined,
): number | undefined {
  if (!deck || !deck.slides.length) return undefined;
  const slideId = activePresentationPageId("slide", view);
  if (!slideId) return undefined;
  const index = deck.slides.findIndex((slide) => slide.id === slideId);
  return index >= 0 ? index + 1 : undefined;
}

/** Builds the `#/file/<id>` hash URL for "Open in Docs / Sheets / Slides", preserving the presenter's position when known. */
export function openInEditorHash(
  fileId: string,
  kind: PresentableKind,
  view: PresentationViewState | undefined,
): string {
  const base = `#/file/${encodeURIComponent(fileId)}`;
  if (kind === "slide") {
    const slideId = activePresentationPageId("slide", view);
    return slideId ? `${base}?slide=${encodeURIComponent(slideId)}` : base;
  }
  if (kind === "sheet") {
    const pos = presenterSheetPosition(view);
    if (!pos) return base;
    const params = new URLSearchParams();
    params.set("range", pos.range);
    if (pos.sheetId) params.set("sheet", pos.sheetId);
    return `${base}?${params.toString()}`;
  }
  return base;
}

/** Intersects server-computed `PresentationEffectiveRights` with the caller's Drive file capabilities (never raising rights). */
export function intersectFollowerCapabilities(
  effectiveRights: PresentationEffectiveRights | undefined,
  driveCaps?: FileCapabilities,
): FileCapabilities {
  if (!effectiveRights || effectiveRights.access === "temporary") {
    return {
      canRead: true, canComment: false, canEdit: false, canCreateChild: false,
      canMove: false, canTrash: false, canDelete: false,
      canSeeAccess: false, canShare: false, canManageAccess: false,
      canCopy: false, canDuplicate: false, canPrint: false, canDownload: false, canExport: false,
      canReadHistory: false,
    };
  }
  const has = (flag: boolean | undefined) => (driveCaps ? Boolean(flag) : true);
  return {
    canRead: true,
    canEdit: Boolean(effectiveRights.canEdit && has(driveCaps?.canEdit)),
    canComment: Boolean(effectiveRights.canComment && has(driveCaps?.canComment)),
    canCreateChild: false,
    canMove: false,
    canTrash: false,
    canDelete: false,
    canSeeAccess: Boolean(driveCaps?.canSeeAccess),
    canShare: Boolean(driveCaps?.canShare),
    canManageAccess: Boolean(driveCaps?.canManageAccess),
    canCopy: Boolean(effectiveRights.canCopy && has(driveCaps?.canCopy)),
    canDuplicate: Boolean(effectiveRights.canDownload && has(driveCaps?.canDuplicate)),
    canPrint: Boolean(effectiveRights.canPrint && has(driveCaps?.canPrint)),
    canDownload: Boolean(effectiveRights.canDownload && has(driveCaps?.canDownload)),
    canExport: Boolean(effectiveRights.canDownload && has(driveCaps?.canExport)),
    canReadHistory: Boolean(effectiveRights.canViewHistory && has(driveCaps?.canReadHistory)),
  };
}

/** Preserve recency and duplicate names within each rank. Selecting a file always needs a click. */
export function matchingFiles<T extends { name: string }>(files: T[], query: string): T[] {
  const normalize = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]+/gu, "");
  const wanted = normalize(query);
  if (!wanted) return files;
  const exact: T[] = [], partial: T[] = [];
  for (const file of files) {
    const name = normalize(file.name);
    if (name === wanted) exact.push(file);
    else if (name.includes(wanted)) partial.push(file);
  }
  return [...exact, ...partial];
}
