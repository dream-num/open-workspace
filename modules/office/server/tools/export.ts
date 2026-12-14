import type { ExchangeExportOptions } from "@univerjs-pro/collaboration-exchange-service";
import { ToolInputError } from "./define.ts";

/*
 * A document of the editors as an Office file, made by the SDK's converter (@univerjs-pro/exchange-node) from the
 * document's newest content, as the editors' File › Download does. The formats are the ones the converter writes for
 * each kind: a spreadsheet as Excel or CSV, a document as Word, a presentation or a whiteboard as PowerPoint, a smart
 * table as Excel or CSV. The browser renderer also prints all but smart tables to PDF.
 */

export class ExportError extends ToolInputError {}

export const formats = ["xlsx", "csv", "tsv", "docx", "pptx", "pdf"] as const;
export type Format = (typeof formats)[number];

/** The formats of each kind of file, the first being what it is exported as unless another is asked for. */
const byKind: Record<string, Format[]> = {
  sheet: ["xlsx", "csv", "tsv", "pdf"],
  doc: ["docx", "pdf"],
  smartdoc: ["docx", "pdf"],
  slide: ["pptx", "pdf"],
  board: ["pptx", "pdf"],
  base: ["xlsx", "csv", "tsv"],
};
export const exportable = Object.keys(byKind);

export const mediaTypes: Record<Format, string> = {
  pdf: "application/pdf",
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
  const format = (asked ?? known[0]) as Format;
  if (!known.includes(format)) throw new ExportError(`A ${kind} file is exported as ${known.join(" or ")}.`);
  return format;
}

/** Resolves a named CSV part to the unit id understood by the SDK's Exchange Service. */
export function csvOptions(kind: string, snapshot: Record<string, unknown>, part?: string): ExchangeExportOptions {
  const spreadsheet = kind === "sheet";
  const entries = (spreadsheet ? snapshot.sheets : snapshot.tables) as Record<string, { name?: string }> | undefined;
  const order = ((spreadsheet ? snapshot.sheetOrder : snapshot.tableOrder) ?? Object.keys(entries ?? {})) as string[];
  const id = part === undefined ? order[0] : order.find((each) => entries?.[each]?.name === part || each === part);
  if (!id) {
    const noun = spreadsheet ? "sheet" : "table";
    throw new ExportError(`There is no ${noun} named "${part}". The ${noun}s are: ${order.map((each) => entries?.[each]?.name ?? each).join(", ")}.`);
  }
  return spreadsheet ? { sheet: { csv: { sheetId: id } } } : { base: { csv: { tableId: id } } };
}
