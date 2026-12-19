import type { CatalogEntry } from "@open-workspace/core/capability";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ResolvedContext, SheetAction } from "@open-workspace/copilot-contracts";

const column = (letters: string) => [...letters.toUpperCase()].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);

// A coordinate is not a target. Only bind the active sheet if the remaining
// words describe a direct read. Unknown names and qualifiers need normal selection.
function activeReference(text: string) {
  if (/\b(?:in|on|from)\s+(?!(?:the\s+)?(?:this|active|current|cell|range|row|column)\b)\p{L}/iu.test(text)) return false;
  const rest = text
    .replace(/\b(?:this|active|current)\s+(?:worksheet|sheet|spreadsheet|tab|table)\b/giu, " ")
    .replace(/\b(?:do not guess|use only data you read)\b/giu, "")
    .replace(/\b(?:please|read|show|display|get|give|tell|me|what|is|the|a|that|its|in|on|of|from|and|then|return|answer|only|exact|value|contents?|cell|label|first|last|rows?|column|entire|selected|range)\b/giu, "")
    .replace(/(?:\u5f53\u524d|\u8fd9\u5f20)(?:\u7535\u5b50|\u5de5\u4f5c)?\u8868\u683c?/gu, "")
    .replace(/\u8bf7|\u8bfb\u53d6?|\u663e\u793a|\u544a\u8bc9\u6211|\u5355\u5143\u683c|\u4e2d|\u7684|\u6570?\u503c|\u662f|\u4ec0\u4e48|\u591a\u5c11|\u53ea|\u56de\u7b54|\u8fd4\u56de|\u6570\u5b57/gu, "");
  return /^[\s.,?\u3002\uff0c\uff1f]*$/u.test(rest);
}

/** Restrict source-only answers to direct lookups on the active worksheet. */
export function sheetLookup(prompt: string) {
  if (/\b(?:summari[sz]e|explain|format|multiply|divide|sum|average|count|analy[sz]e|calculate|compare|write|update|create|export|send|edit|change|formula|translate)\b|\u6c42\u548c|\u8ba1\u7b97|\u5206\u6790|\u4fee\u6539|\u5199\u5165|\u516c\u5f0f/iu.test(prompt)) return;

  const bare = prompt.replace(/\$?[A-Z]+\$?\d+\s*:\s*\$?[A-Z]+\$?\d+/gi, "");
  const cells = [...bare.matchAll(/(?<![\w])\$?([a-z]{1,3})\$?([1-9]\d*)(?![\w])/gi)];
  if (cells.length && /\b(?:value|cell|label|contents?|read|show)\b|\u5355\u5143\u683c|\u8bfb|\u503c/iu.test(prompt)) {
    if (!activeReference(bare.replace(/\$?[a-z]{1,3}\$?[1-9]\d*/gi, " "))) return;
    const keys = new Set(cells.map(([, col, row]) => col.toUpperCase() + row));
    if (keys.size !== 1) return;
    const [, col, row] = cells[0];
    return { row: Number(row), column: column(col) };
  }

  const coordinates = /\u7b2c([1-9]\d*|[\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341])\u884c\u7b2c([1-9]\d*|[\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341])\u5217/u.exec(prompt);
  if (coordinates && /\u6570\u503c|\u7684\u503c/u.test(prompt) && prompt.split("\u7b2c").length === 3) {
    if (!activeReference(prompt.replace(coordinates[0], " "))) return;
    const ordinal = (part: string) => Number(part) || "\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341".indexOf(part) + 1;
    return { row: ordinal(coordinates[1]), column: ordinal(coordinates[2]) };
  }
  if (!/^(?:please\s+)?(?:read|show|display|list)\s+(?:the\s+)?(?:rows|values|cells|data)(?:\s+(?:in|of|from)\s+(?:(?:this|the|my)\s+)?(?:sheet|table|spreadsheet))?[.!? ]*$|^(?:\u8bf7)?(?:\u8bfb\u53d6|\u663e\u793a|\u5217\u51fa)(?:\u5f53\u524d|\u8fd9\u5f20)?\u8868\u683c?(?:\u4e2d|\u7684)?(?:\u6570\u636e|\u6240\u6709\u884c)?[\u3002\uff01]?$/iu.test(prompt.trim())) return;
  return "rows" as const;
}

function renderCell(value: unknown, limit: number) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const answer = /[\\[\]<>`~\n]/.test(text) ? "~~~\n" + JSON.stringify(text).replaceAll("~", "\\u007e") + "\n~~~" : text;
  if (answer.length <= limit && text.trim()) return answer;
  return;
}

/** Render a direct read from the authorized snapshot. Never ask a model to
 * reconstruct values from a handle, a truncated preview or another sheet. */
export function sheetReadback(prompt: string, output: unknown, limit: number): string | null | undefined {
  if (!output || typeof output !== "object") return;
  const { range, values, note } = output as { range?: string; values?: unknown[][]; note?: string };
  const start = /^([a-z]+)([1-9]\d*)(?::[a-z]+[1-9]\d*)?$/i.exec(range ?? "");
  if (note || !start || !Array.isArray(values) || !values.length || !values.every(Array.isArray)) return;
  const lookup = sheetLookup(prompt);
  if (!lookup) return;
  const first = Number(start[2]);
  if (lookup !== "rows") {
    const value = values[lookup.row - first]?.[lookup.column - column(start[1])];
    // A verified blank needs no re-read. Missing coordinates still need a matching range.
    if (value === undefined || value === null) return value;
    return renderCell(value, limit);
  }
  const { sheet, sheets } = output as { sheet?: string; sheets?: { name: string; rows: number; columns: number }[] };
  const dimensions = Array.isArray(sheets) && sheets.find(item => item.name === sheet);
  if (!dimensions || first !== 1 || column(start[1]) !== 1 || values.length < dimensions.rows
    || values.some(row => row.length < dimensions.columns)) return;
  // JSON quoting prevents cell values from injecting Markdown or line breaks.
  // Refer to an identical earlier value by coordinate rather than clipping it.
  const seen = new Map<string, { row: number; column: number }>();
  const rows: string[] = [];
  let length = "~~~json\n[\n\n]\n~~~".length;
  for (const [index, row] of values.entries()) {
    const cells = row.map((value, offset) => {
      if (typeof value !== "string" || value.length < 100) return value;
      const prior = seen.get(value);
      if (prior) return { sameAs: prior };
      seen.set(value, { row: first + index, column: column(start[1]) + offset });
      return value;
    });
    const line = JSON.stringify({ row: first + index, values: cells }).replaceAll("~", "\\u007e");
    length += line.length + (rows.length ? 2 : 0);
    if (length > limit) return;
    rows.push(line);
  }
  return "~~~json\n[\n" + rows.join(",\n") + "\n]\n~~~";
}

/** Office marks a partial row read with a note. A complete view must also fit the assistant's own text limit. */
export function selectedSheetResult(output: unknown, limit: number) {
  const partial = output && typeof output === "object" && "note" in output && typeof output.note === "string" && output.note.length > 0;
  if (!partial) {
    const text = JSON.stringify(output ?? null);
    if (text.length <= limit) return { text, isError: false };
  }
  return { text: "The requested cells exceed the worksheet assistant’s read limit. Select a smaller range and use Explain the selected cells.", isError: true, incompleteSource: true as const };
}

/** Give the model only the checked native selection and the matching read operation. */
export function selectedSheet(action: SheetAction, context?: ResolvedContext) {
  const selected = context?.selection as { sheet?: unknown; sheetId?: unknown; range?: unknown } | undefined;
  const sheet = selected?.sheet;
  const sheetId = selected?.sheetId;
  const range = action === "explainSelection" ? selected?.range : undefined;
  const ref = context?.resources[0]?.ref;
  if (context?.providerId !== "office.sheet" || context.moduleId !== "office" || context.resources.length !== 1 ||
      ref?.type !== "drive.file" || typeof sheet !== "string" || !sheet.trim() || typeof sheetId !== "string" || !sheetId ||
      (action === "explainSelection" && (typeof range !== "string" || !range.trim()))) {
    throw new WorkspaceError("forbidden", "Select cells on a readable worksheet before using this action.");
  }
  const source = context.contentRefs.find(source => source.capability === "office.sheet.read" && source.resource.workspace === ref.workspace &&
    source.resource.id === ref.id && source.resource.type === ref.type && source.input.id === ref.id && source.input.sheet === sheet && source.input.sheetId === sheetId && source.input.range === range);
  if (!source) throw new WorkspaceError("forbidden", "The worksheet selection is no longer available.");
  const input = { id: ref.id, sheet, sheetId, ...(typeof range === "string" && { range }), includeSheets: false };
  context.selection = { sheet, sheetId, ...(typeof range === "string" && { range }) };
  context.viewState = { activeSheet: sheet };
  context.contentRefs = [{ ...source, description: range ? "The selected cells" : "The active worksheet", input }];
  return {
    allows(entry: CatalogEntry) { return entry.id === "office.sheet.read"; },
    check(id: string, given: Record<string, unknown>) {
      if (id !== "office.sheet.read" || given.id !== ref.id || given.sheet !== sheet || given.range !== range ||
          (given.sheetId !== undefined && given.sheetId !== sheetId) || given.includeSheets === true) {
        throw new WorkspaceError("forbidden", "This action can read only its selected worksheet or cell range.");
      }
      return input;
    },
  };
}

/** Only a literal, unqualified single-cell request names both coordinates and file.
 * Named sheets, calculations and references to the current selection have other rules. */
export function namedCell(prompt: string) {
  const request = /^(?:please\s+)?(?:what is in|read|show|get)\s+(?:cell\s+)?([a-z]{1,3}[1-9]\d{0,6})\s+(?:of|in|from) (?:the )?(?:spreadsheet|workbook|sheet) (?:with )?id[ :=]+([\w-]+)[?.!,]\s*(?:read it and )?(?:return|give|show) only (?:its|the|that cell's) (?:exact )?value[.!]?$/i.exec(prompt.trim());
  if (request) return { id: request[2], cell: request[1].toUpperCase() };
}

export function namedCellResult(request: { id: string; cell: string }, args: unknown, text: string, limit: number) {
  const input = args as Record<string, unknown>;
  const matches = (range: unknown) => typeof range === "string" &&
    (range.toUpperCase() === request.cell || range.toUpperCase() === request.cell + ":" + request.cell);
  if (input?.id !== request.id || !matches(input.range) || Object.keys(input).some(key => !["id", "range", "includeSheets"].includes(key))) return;
  let row: Record<string, unknown>;
  try { row = JSON.parse(text); } catch { return; }
  if (!row || row.note || row.error || row.isError || row.failed || row.next || row.truncated || row.source || row.injectionFlagged
    || (row.id !== undefined && row.id !== request.id) || (row.range !== undefined && !matches(row.range))) return;
  const values = row.values;
  if (!Array.isArray(values) || values.length !== 1 || !Array.isArray(values[0]) || values[0].length !== 1) return;
  const value = values[0][0];
  if (typeof value === "string" || typeof value === "boolean" || Number.isFinite(value)) return renderCell(value, limit);
}
