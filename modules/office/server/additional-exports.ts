import { buffer } from "node:stream/consumers";
import { Readable } from "node:stream";
import { UniverInstanceType } from "@univerjs/core";
import { UniverType } from "@univerjs/protocol";
import { FileSource, type IUniverFileService } from "@univerjs-pro/collaboration-file-service";
import { ExchangeFormat, exportToBuffer, type ExchangeUnitDataMap } from "@univerjs-pro/exchange-node";
import type { PrintableUnit } from "@open-workspace/core/api";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Documents } from "@open-workspace/server-core/documents";
import type { Collaboration } from "./collaboration.ts";
import type { ConversionOptions } from "./conversions.ts";
import type { CoverClient } from "./covers/client.ts";
import { EXPORT_READS, UNIT_HINT } from "./embedded-parts.ts";
import { inlineBytes, partsToInline } from "./pictures.ts";
import { mediaTypes } from "./tools/export.ts";

const printers = new Map<UniverType, PrintableUnit>([
  [UniverType.UNIVER_DOC, "doc"], [UniverType.UNIVER_SHEET, "sheet"],
  [UniverType.UNIVER_SLIDE, "slide"], [UniverType.UNIVER_BOARD, "board"],
]);

/** Convert formats outside the Exchange SDK's dispatch in the same worker, with the same export post-processing. */
export function additionalExports(documents: Documents, collaboration: Collaboration, files: IUniverFileService, printPdf: CoverClient["printPdf"]): NonNullable<ConversionOptions["additionalExport"]> {
  return async (input, context, signal) => {
    const { unitID, type, format } = input;
    if (!unitID || input.jsonID) return;
    const board = type === UniverType.UNIVER_BOARD && format === "pptx";
    const sheet = type === UniverType.UNIVER_SHEET && format === "tsv";
    const base = type === UniverType.UNIVER_BASE && format === "tsv";
    const printer = format === "pdf" ? printers.get(type) : undefined;
    if (!board && !sheet && !base && !printer) return;
    const caller = { workspace: context.workspace, user: context.actor.id, context };
    if (!await documents.allowed(caller, unitID, "export")) {
      // Protected parts the caller does not pass are told by name, with how to ask for them (PP1).
      await documents.protect?.(caller, unitID, "export");
      throw new WorkspaceError("forbidden", "Exporting this document is not allowed.");
    }
    if (printer && !await documents.allowed(caller, unitID, "print")) {
      await documents.protect?.(caller, unitID, "download");
      throw new WorkspaceError("forbidden", "Printing this document is not allowed.");
    }
    const { kind, snapshot, revision } = await collaboration.read(caller, unitID);
    signal.throwIfAborted();
    let bytes: Buffer;
    if (printer && printer === (kind === "smartdoc" ? "doc" : kind)) {
      if (input.expectedRevision !== undefined && input.expectedRevision !== revision) {
        throw new WorkspaceError("conflict", "The document changed before printing. Request a new export.", { retryable: false });
      }
      // The isolated renderer has no Drive credentials. Carry the document's own pictures in this read copy only.
      const as = { userID: caller.user, customData: { context, [UNIT_HINT]: unitID, [EXPORT_READS]: unitID } };
      const pictures = new Set<string>();
      const size = await inlineBytes(snapshot, async name => {
        const record = await files.getFile(name, as);
        if (record?.source !== FileSource.UnitEmbedded || record.assign !== unitID) return undefined;
        pictures.add(name);
        return record.size;
      });
      // The renderer accepts 64 MiB of JSON, including the base64 expansion of repeated pictures.
      if (size > 48 * 1024 * 1024) throw new WorkspaceError("invalid_input", "This document has too many picture bytes to print.");
      await partsToInline(snapshot, async name => {
        signal.throwIfAborted();
        if (!pictures.has(name)) return undefined;
        const file = await files.openDownload({ fileID: name }, as);
        return { bytes: await buffer(file.content), mediaType: file.record.contentType };
      }, { requirePictures: true });
      bytes = await printPdf(printer, snapshot);
    } else if (board && kind === "board") {
      const data = snapshot as ExchangeUnitDataMap[UniverInstanceType.UNIVER_BOARD];
      bytes = await exportToBuffer(data, { type: UniverInstanceType.UNIVER_BOARD, format: ExchangeFormat.PPTX });
    } else if (sheet && kind === "sheet") {
      const data = snapshot as ExchangeUnitDataMap[UniverInstanceType.UNIVER_SHEET];
      const worksheetId = input.options?.sheet?.csv?.sheetId ?? data.sheetOrder[0];
      bytes = await exportToBuffer(data, { type: UniverInstanceType.UNIVER_SHEET, format: ExchangeFormat.TSV, csv: { worksheetId, delimiter: "tab" } });
    } else if (base && kind === "base") {
      const data = snapshot as ExchangeUnitDataMap[UniverInstanceType.UNIVER_BASE];
      const tableId = input.options?.base?.csv?.tableId ?? data.tableOrder[0];
      bytes = await exportToBuffer(data, { type: UniverInstanceType.UNIVER_BASE, format: ExchangeFormat.TSV, csv: { tableId, delimiter: "tab" } });
    } else {
      throw new WorkspaceError("invalid_input", "This file has a different document type.");
    }
    signal.throwIfAborted();
    const file = await files.createFile({
      name: `${unitID}.${format}`, source: FileSource.HttpExport, assign: caller.user,
      contentType: printer ? mediaTypes.pdf : board ? mediaTypes.pptx : mediaTypes.tsv, content: Readable.from([bytes]),
    }, { userID: caller.user, customData: { context } });
    return { fileID: file.fileID };
  };
}
