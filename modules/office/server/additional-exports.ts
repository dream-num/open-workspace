import { Readable } from "node:stream";
import { UniverInstanceType } from "@univerjs/core";
import { UniverType } from "@univerjs/protocol";
import { FileSource, type IUniverFileService } from "@univerjs-pro/collaboration-file-service";
import { ExchangeFormat, exportToBuffer, type ExchangeUnitDataMap } from "@univerjs-pro/exchange-node";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Documents } from "@open-workspace/server-core/documents";
import type { Collaboration } from "./collaboration.ts";
import type { ConversionOptions } from "./conversions.ts";
import { mediaTypes } from "./tools/export.ts";

/** Exchange Service 1.5 does not dispatch Board/PowerPoint or tab-separated values.
 * Convert these current Drive units with the same underlying SDK inside the exchange worker. */
export function additionalExports(documents: Documents, collaboration: Collaboration, files: IUniverFileService): NonNullable<ConversionOptions["additionalExport"]> {
  return async (input, context, signal) => {
    const { unitID, type, format } = input;
    if (!unitID || input.jsonID) return;
    const board = type === UniverType.UNIVER_BOARD && format === "pptx";
    const sheet = type === UniverType.UNIVER_SHEET && format === "tsv";
    const base = type === UniverType.UNIVER_BASE && format === "tsv";
    if (!board && !sheet && !base) return;
    const caller = { workspace: context.workspace, user: context.actor.id, context };
    if (!await documents.allowed(caller, unitID, "export")) {
      // Protected parts the caller does not pass are told by name, with how to ask for them (PP1).
      await documents.protect?.(caller, unitID, "export");
      throw new WorkspaceError("forbidden", "Exporting this document is not allowed.");
    }
    const { kind, snapshot } = await collaboration.read(caller, unitID);
    signal.throwIfAborted();
    let bytes: Buffer;
    if (board && kind === "board") {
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
      contentType: board ? mediaTypes.pptx : mediaTypes.tsv, content: Readable.from([bytes]),
    }, { userID: caller.user, customData: { context } });
    return { fileID: file.fileID };
  };
}
