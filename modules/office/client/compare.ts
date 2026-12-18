import type { DraftDifference } from "@open-workspace/client-core/editor/session";
import type { OfficeKind } from "./kinds";

/*
 * What differs between a file and a person's draft of it (EN1, ENT-001), read from the two snapshots as the editors save
 * them, for the person to compare before they choose what to keep. Sheets are compared cell by cell, by the sheet's name
 * and the cell's address; documents paragraph by paragraph. The snapshot is the SDK's data; nothing here runs the SDK,
 * so the comparison costs no editor and works on a draft read back from the server.
 */

interface Cell { v?: unknown; t?: number; f?: string; si?: string; s?: unknown; p?: { body?: { dataStream?: string } } }
interface Sheet { name?: string; cellData?: Record<string, Record<string, Cell | null> | null> }
interface Workbook { sheets?: Record<string, Sheet>; sheetOrder?: string[] }
interface TextRun { st: number; ed: number; ts?: Record<string, unknown>; [key: string]: unknown }
interface ParagraphEntry { startIndex: number; [key: string]: unknown }
interface SectionBreakEntry { startIndex: number; [key: string]: unknown }
interface DocumentBody {
  dataStream?: string;
  paragraphs?: ParagraphEntry[];
  sectionBreaks?: SectionBreakEntry[];
  textRuns?: TextRun[];
  [key: string]: unknown;
}
interface Document { body?: DocumentBody }

interface ParsedParagraph {
  text: string;
  start: number;
  end: number;
  entry?: ParagraphEntry;
}

function parseDocParagraphs(doc: Document): ParsedParagraph[] {
  const raw = doc.body?.dataStream ?? "";
  if (!raw) return [];
  const trimmed = raw.replace(/\r?\n$/, "");
  const texts = trimmed.split("\r");
  const entriesByIndex = new Map<number, ParagraphEntry>();
  for (const p of doc.body?.paragraphs ?? []) {
    entriesByIndex.set(p.startIndex, p);
  }
  const parsed: ParsedParagraph[] = [];
  let cursor = 0;
  for (const text of texts) {
    const end = cursor + text.length;
    parsed.push({ text, start: cursor, end, entry: entriesByIndex.get(end) });
    cursor = end + 1;
  }
  return parsed;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A column's letters, as a spreadsheet names it: 0 is A, 26 is AA. */
export function columnName(index: number) {
  let name = "";
  for (let rest = index + 1; rest > 0; rest = Math.floor((rest - 1) / 26)) name = String.fromCharCode(65 + ((rest - 1) % 26)) + name;
  return name;
}

/** What a cell shows a person comparing: its formula when it has one, its text, or its value. */
function shown(cell: Cell | null | undefined) {
  if (!cell) return "";
  if (cell.f) return cell.f;
  const rich = cell.p?.body?.dataStream;
  if (typeof rich === "string") return rich.replace(/\r?\n$/, "").replace(/\r/g, "\n");
  return cell.v === undefined || cell.v === null ? "" : String(cell.v);
}

function compareSheets(theirs: Workbook, mine: Workbook, limit: number): DraftDifference[] {
  const differences: DraftDifference[] = [];
  const sheets = (book: Workbook) => isObject(book.sheets) ? book.sheets : {};
  const order = [...new Set([...(mine.sheetOrder ?? []), ...(theirs.sheetOrder ?? []), ...Object.keys(sheets(mine)), ...Object.keys(sheets(theirs))])];
  for (const id of order) {
    const left = sheets(theirs)[id];
    const right = sheets(mine)[id];
    const name = right?.name ?? left?.name ?? id;
    const rows = new Set([...Object.keys(left?.cellData ?? {}), ...Object.keys(right?.cellData ?? {})].map(Number));
    for (const row of [...rows].sort((a, b) => a - b)) {
      const leftRow = left?.cellData?.[row] ?? {};
      const rightRow = right?.cellData?.[row] ?? {};
      const columns = new Set([...Object.keys(leftRow ?? {}), ...Object.keys(rightRow ?? {})].map(Number));
      for (const column of [...columns].sort((a, b) => a - b)) {
        const before = shown(leftRow?.[column]);
        const after = shown(rightRow?.[column]);
        if (before === after) continue;
        differences.push({ place: `${name}!${columnName(column)}${row + 1}`, theirs: before, mine: after });
        if (differences.length >= limit) return differences;
      }
    }
  }
  return differences;
}

function compareDocuments(theirs: Document, mine: Document, limit: number): DraftDifference[] {
  // A document's text is one stream; a paragraph ends with \r, and the stream with \r\n.
  const paragraphs = (document: Document) => (document.body?.dataStream ?? "").replace(/\r?\n$/, "").split("\r");
  const left = paragraphs(theirs);
  const right = paragraphs(mine);
  const differences: DraftDifference[] = [];
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const before = left[index] ?? "";
    const after = right[index] ?? "";
    if (before === after) continue;
    differences.push({ place: `¶ ${index + 1}`, theirs: before, mine: after });
    if (differences.length >= limit) break;
  }
  return differences;
}

/** The comparison of a kind of file, for the kinds whose content compares as cells or text; others have none. */
export function comparisonOf(kind: OfficeKind): ((theirs: unknown, mine: unknown, limit: number) => DraftDifference[]) | undefined {
  if (kind === "sheet") return (theirs, mine, limit) => compareSheets(isObject(theirs) ? theirs as Workbook : {}, isObject(mine) ? mine as Workbook : {}, limit);
  if (kind === "doc" || kind === "smartdoc") return (theirs, mine, limit) => compareDocuments(isObject(theirs) ? theirs as Document : {}, isObject(mine) ? mine as Document : {}, limit);
  return undefined;
}

/** A proposed merge has no committed formula results. Compare expressions on both sides so an
 * old cached number is neither displayed as the proposal nor counted as a content change.
 * Leave the original saved and submittable snapshots intact. */
export function draftFormulaView(snapshot: unknown): Workbook | undefined {
  if (!isObject(snapshot)) return;
  const book = snapshot as Workbook;
  let sheets: Workbook["sheets"];
  for (const [id, sheet] of Object.entries(book.sheets ?? {})) {
    let data: Sheet["cellData"];
    for (const [row, cells] of Object.entries(sheet.cellData ?? {})) {
      if (!cells) continue;
      for (const [col, cell] of Object.entries(cells)) {
        if (!cell?.f && !cell?.si) continue;
        data ??= { ...sheet.cellData };
        if (data[row] === cells) data[row] = { ...cells };
        const expression = { ...cell };
        delete expression.v;
        delete expression.t;
        data[row]![col] = expression;
      }
    }
    if (data) {
      sheets ??= { ...book.sheets };
      sheets[id] = { ...sheet, cellData: data };
    }
  }
  return sheets && { ...book, sheets };
}

/** Only offer partial rejection when the value writer in server/tools/restore.ts can reproduce the edit. */
export function canSelectDraftChanges(kind: OfficeKind, theirs: unknown, mine: unknown): boolean {
  if (!isObject(theirs) || !isObject(mine)) return false;
  if (kind === "doc" || kind === "smartdoc") {
    // The paragraph writer rebases text runs, but cannot reposition other embedded ranges or sections.
    return [theirs, mine].every(snapshot => {
      const body = (snapshot as Document).body;
      if (!body?.dataStream || (body.sectionBreaks?.length ?? 0) > 1) return false;
      return Object.entries(body).every(([key, value]) =>
        ["dataStream", "paragraphs", "sectionBreaks", "textRuns"].includes(key) || !Array.isArray(value) || !value.length);
    });
  }
  if (kind !== "sheet") return false;
  const left = (theirs as Workbook).sheets ?? {};
  const right = (mine as Workbook).sheets ?? {};
  const ids = Object.keys(left);
  if (!ids.length || ids.length !== Object.keys(right).length) return false;
  return ids.every(id => {
    if (!right[id] || left[id].name !== right[id].name) return false;
    for (const sheet of [left[id], right[id]]) {
      for (const [row, cells] of Object.entries(sheet.cellData ?? {})) {
        if (Number(row) >= 5000) return false;
        for (const [column, cell] of Object.entries(cells ?? {})) {
          if (Number(column) >= 200 || cell?.p || cell?.si) return false;
          if (typeof cell?.v === "string" && cell.v.startsWith("=")) return false;
          // setValues cannot restore a rejected style alongside a value.
          const before = left[id].cellData?.[row]?.[column];
          const after = right[id].cellData?.[row]?.[column];
          if ((before?.s ?? null) !== (after?.s ?? null) && shown(before) !== shown(after)) return false;
        }
      }
    }
    return true;
  });
}

function columnIndex(letters: string): number {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

/**
 * Builds a selective snapshot from `theirs` (current main) and `mine` (proposed draft),
 * reverting any difference whose `place` is in `rejectedPlaces` back to `theirs`.
 */
export function buildSelectiveSnapshot(
  kind: OfficeKind,
  theirs: unknown,
  mine: unknown,
  rejectedPlaces: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  if (!rejectedPlaces.size || !isObject(mine)) return undefined;
  const cloned = structuredClone(mine) as Record<string, unknown>;
  if (kind === "sheet") {
    const beforeBook = isObject(theirs) ? (theirs as Workbook) : {};
    const afterBook = cloned as Workbook;
    const beforeSheets = isObject(beforeBook.sheets) ? beforeBook.sheets : {};
    const afterSheets = isObject(afterBook.sheets) ? afterBook.sheets : {};
    const sheetByName = new Map<string, string>();
    for (const [id, sheet] of Object.entries(afterSheets)) {
      sheetByName.set(sheet?.name ?? id, id);
    }
    for (const [id, sheet] of Object.entries(beforeSheets)) {
      const name = sheet?.name ?? id;
      if (!sheetByName.has(name)) sheetByName.set(name, id);
    }
    for (const place of rejectedPlaces) {
      const bang = place.lastIndexOf("!");
      if (bang <= 0) continue;
      const sheetName = place.slice(0, bang);
      const cellRef = place.slice(bang + 1);
      const match = /^([A-Z]+)(\d+)$/.exec(cellRef);
      if (!match) continue;
      const col = columnIndex(match[1]);
      const row = Number(match[2]) - 1;
      const sheetId = sheetByName.get(sheetName);
      if (!sheetId) continue;
      const targetSheet = afterSheets[sheetId];
      if (!targetSheet) continue;
      const beforeCell = beforeSheets[sheetId]?.cellData?.[row]?.[col];
      targetSheet.cellData ??= {};
      targetSheet.cellData[row] ??= {};
      if (beforeCell === undefined || beforeCell === null) {
        delete targetSheet.cellData[row]![col];
      } else {
        targetSheet.cellData[row]![col] = structuredClone(beforeCell);
      }
    }
    return cloned;
  }
  if (kind === "doc" || kind === "smartdoc") {
    const beforeDoc = isObject(theirs) ? (theirs as Document) : {};
    const afterDoc = cloned as Document;
    const left = parseDocParagraphs(beforeDoc);
    const right = parseDocParagraphs(afterDoc);
    const beforeRuns = Array.isArray(beforeDoc.body?.textRuns) ? beforeDoc.body!.textRuns! : [];
    const afterRuns = Array.isArray(afterDoc.body?.textRuns) ? afterDoc.body!.textRuns! : [];
    const hasTextRuns = Array.isArray(beforeDoc.body?.textRuns) || Array.isArray(afterDoc.body?.textRuns);

    const chosen: { text: string; source: "before" | "after"; parsed?: ParsedParagraph }[] = [];
    const total = Math.max(left.length, right.length);
    for (let i = 0; i < total; i++) {
      const place = `¶ ${i + 1}`;
      const rejected = rejectedPlaces.has(place);
      if (rejected && i >= left.length) continue;
      if (rejected) {
        chosen.push({ text: left[i]?.text ?? "", source: "before", parsed: left[i] });
      } else {
        chosen.push({ text: right[i]?.text ?? "", source: "after", parsed: right[i] });
      }
    }
    if (chosen.length === 0) {
      chosen.push({ text: "", source: "before" });
    }

    if (afterDoc.body && typeof afterDoc.body === "object") {
      const mergedStream = `${chosen.map((c) => c.text).join("\r")}\r\n`;
      const newParagraphs: ParagraphEntry[] = [];
      const newRuns: TextRun[] = [];
      let dstCursor = 0;
      for (const item of chosen) {
        const dstStart = dstCursor;
        const dstEnd = dstStart + item.text.length;
        newParagraphs.push(
          item.parsed?.entry
            ? { ...structuredClone(item.parsed.entry), startIndex: dstEnd }
            : { startIndex: dstEnd },
        );
        if (hasTextRuns && item.parsed) {
          const srcStart = item.parsed.start;
          const srcEnd = item.parsed.end;
          const srcRuns = item.source === "before" ? beforeRuns : afterRuns;
          const sliced: TextRun[] = [];
          for (const run of srcRuns) {
            const overlapSt = Math.max(run.st, srcStart);
            const overlapEd = Math.min(run.ed, srcEnd);
            if (overlapEd > overlapSt) {
              sliced.push({
                ...structuredClone(run),
                st: dstStart + (overlapSt - srcStart),
                ed: dstStart + (overlapEd - srcStart),
              });
            }
          }
          sliced.sort((a, b) => a.st - b.st || a.ed - b.ed);
          newRuns.push(...sliced);
        }
        dstCursor = dstEnd + 1;
      }

      afterDoc.body.dataStream = mergedStream;
      afterDoc.body.paragraphs = newParagraphs;
      const firstSectionBreak = Array.isArray(afterDoc.body.sectionBreaks) && afterDoc.body.sectionBreaks.length > 0
        ? structuredClone(afterDoc.body.sectionBreaks[0]!)
        : undefined;
      afterDoc.body.sectionBreaks = [
        firstSectionBreak
          ? { ...firstSectionBreak, startIndex: mergedStream.length - 1 }
          : { startIndex: mergedStream.length - 1 },
      ];
      if (hasTextRuns) {
        afterDoc.body.textRuns = newRuns;
      }
    }
    return cloned;
  }
  return undefined;
}
