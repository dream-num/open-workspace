import { UniverInstanceType } from "@univerjs/core";
import { ToolInputError } from "./define.ts";

/*
 * A document of the editors as an Office file, made by the SDK's converter (@univerjs-pro/exchange-node) from the
 * document's newest content, as the editors' File › Download does. The formats are the ones the converter writes for
 * each kind: a spreadsheet as Excel or CSV, a document as Word, a presentation or a whiteboard as PowerPoint, a smart
 * table as Excel or CSV.
 */

export class ExportError extends ToolInputError {}

export const formats = ["xlsx", "csv", "tsv", "docx", "pptx"] as const;
export type Format = (typeof formats)[number];

/** The formats of each kind of file, the first being what it is exported as unless another is asked for. */
const byKind: Record<string, { type: UniverInstanceType; formats: Format[] }> = {
  sheet: { type: UniverInstanceType.UNIVER_SHEET, formats: ["xlsx", "csv", "tsv"] },
  doc: { type: UniverInstanceType.UNIVER_DOC, formats: ["docx"] },
  smartdoc: { type: UniverInstanceType.UNIVER_DOC, formats: ["docx"] },
  slide: { type: UniverInstanceType.UNIVER_SLIDE, formats: ["pptx"] },
  board: { type: UniverInstanceType.UNIVER_BOARD, formats: ["pptx"] },
  base: { type: UniverInstanceType.UNIVER_BASE, formats: ["xlsx", "csv", "tsv"] },
};
export const exportable = Object.keys(byKind);

export const mediaTypes: Record<Format, string> = {
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

/** The format a kind of file is exported as: the one asked for, when the kind has it. */
export function formatOf(kind: string, name: string, asked: string | undefined): Format {
  const known = byKind[kind];
  if (!known) throw new ExportError(`${name} is a ${kind} file, which has no Office format to export to.`);
  const format = (asked ?? known.formats[0]) as Format;
  if (!known.formats.includes(format)) throw new ExportError(`A ${kind} file is exported as ${known.formats.join(" or ")}.`);
  return format;
}

/** Which sheet or table a CSV holds: the one named, or the first. */
function csvOf(kind: string, snapshot: Record<string, unknown>, part: string | undefined, format: "csv" | "tsv") {
  const delimiter = format === "csv" ? "comma" : "tab";
  if (kind === "sheet") {
    const sheets = (snapshot.sheets ?? {}) as Record<string, { name?: string }>;
    const order = (snapshot.sheetOrder ?? Object.keys(sheets)) as string[];
    const id = part === undefined ? order[0] : order.find((each) => sheets[each]?.name === part || each === part);
    if (!id) throw new ExportError(`There is no sheet named "${part}". The sheets are: ${order.map((each) => sheets[each]?.name ?? each).join(", ")}.`);
    return { worksheetId: id, delimiter };
  }
  const tables = (snapshot.tables ?? {}) as Record<string, { name?: string }>;
  const order = (snapshot.tableOrder ?? Object.keys(tables)) as string[];
  const id = part === undefined ? order[0] : order.find((each) => tables[each]?.name === part || each === part);
  if (!id) throw new ExportError(`There is no table named "${part}". The tables are: ${order.map((each) => tables[each]?.name ?? each).join(", ")}.`);
  return { tableId: id, delimiter };
}

/** The file's content converted to `format`. `part` names the sheet or table a CSV holds. */
export async function exportContent(kind: string, snapshot: unknown, format: Format, part?: string): Promise<Uint8Array> {
  const known = byKind[kind];
  if (!known) throw new ExportError(`A ${kind} file has no Office format to export to.`);
  if (!snapshot || typeof snapshot !== "object") throw new ExportError("The file has no content yet: open it once, or write in it, before exporting it.");
  const { exportToBuffer } = await import("@univerjs-pro/exchange-node");
  const options = format === "csv" || format === "tsv"
    ? { type: known.type, format, csv: csvOf(kind, snapshot as Record<string, unknown>, part, format) }
    : { type: known.type, format };
  // The options are checked above against what each kind takes; the converter's own types tie the two by a map.
  return new Uint8Array(await exportToBuffer(snapshot as never, options as never));
}
