import type { FlowDocument } from "./index.ts";

export function isSheetRangeEvent(type: unknown) {
  return type === "office.sheet.range.edited" || type === "office.sheet.range.changed";
}

export const isOfficeSource = (type: unknown) => isSheetRangeEvent(type) || type === "office.worktree.updated";

export interface SheetWatch { file: string; sheet: string; address?: string; name?: string }
export interface Rectangle { startRow: number; endRow: number; startColumn: number; endColumn: number }
export interface SheetChange { id: string; sheetId: string; revision: number; ranges: Rectangle[]; namedRangeIds: string[] }

/** Store the same committed worksheet subscription from the editor and from a draft. */
export function withSheetWatch(definition: FlowDocument, type: string, { file, sheet, name, address }: Partial<SheetWatch>): FlowDocument {
  return {
    ...definition, document: { ...definition.document, metadata: { ...definition.document.metadata, sheetRange: { ...(name && { name }), ...(address && { address }) } } },
    schedule: { on: { one: { with: { type, subject: file ?? "", data: { sheetId: sheet ?? "" } } } } },
  };
}

/** Physical A1 box, a whole column or a span of columns. A defined name is resolved by Office at commit time. */
export function sheetRectangle(address: string): Rectangle | undefined {
  const input = address.trim().toUpperCase();
  const rows = /^\$?([1-9]\d*):\$?([1-9]\d*)$/.exec(input);
  if (rows) {
    const startRow = Number(rows[1]) - 1, endRow = Number(rows[2]) - 1;
    if (Number.isSafeInteger(startRow) && Number.isSafeInteger(endRow) && startRow <= endRow)
      return { startRow, endRow, startColumn: 0, endColumn: Number.MAX_SAFE_INTEGER };
    return;
  }
  const pair = /^\$?([A-Z]+)(?:\$?([1-9]\d*))?(?::\$?([A-Z]+)(?:\$?([1-9]\d*))?)?$/.exec(input);
  if (!pair || (pair[3] && Boolean(pair[2]) !== Boolean(pair[4]))) return;
  const column = (letters: string) => [...letters].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0) - 1;
  const startColumn = column(pair[1]), endColumn = column(pair[3] ?? pair[1]);
  const startRow = pair[2] ? Number(pair[2]) - 1 : 0;
  const endRow = pair[2] ? Number(pair[4] ?? pair[2]) - 1 : Number.MAX_SAFE_INTEGER;
  if (![startRow, endRow, startColumn, endColumn].every(Number.isSafeInteger) || startRow > endRow || startColumn > endColumn) return;
  return { startRow, endRow, startColumn, endColumn };
}

export function sheetWatch(definition: FlowDocument): SheetWatch | undefined {
  const filter = definition.schedule?.on?.one?.with;
  if (!filter || !isSheetRangeEvent(filter.type)) return;
  const { address, name } = (definition.document.metadata?.sheetRange ?? {}) as Partial<SheetWatch>;
  const sheet = (filter.data as { sheetId?: unknown } | undefined)?.sheetId;
  return { file: typeof filter.subject === "string" ? filter.subject : "", sheet: typeof sheet === "string" ? sheet : "",
    ...(typeof address === "string" && { address }), ...(typeof name === "string" && { name }) };
}

export function matchesSheet(watch: SheetWatch, change: SheetChange): boolean {
  if (watch.file !== change.id || watch.sheet !== change.sheetId || !Number.isSafeInteger(change.revision)) return false;
  if (watch.name) return !watch.address && Array.isArray(change.namedRangeIds) && change.namedRangeIds.includes(watch.name);
  const rect = watch.address && sheetRectangle(watch.address);
  return Boolean(rect && Array.isArray(change.ranges) && change.ranges.some((area) => area && area.startRow <= rect.endRow && area.endRow >= rect.startRow &&
    area.startColumn <= rect.endColumn && area.endColumn >= rect.startColumn));
}
