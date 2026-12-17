import { DataStreamTreeTokenType, DrawingTypeEnum, ImageSourceType, PositionedObjectLayoutType, UniverInstanceType, type IDocumentData } from "@univerjs/core";
import { ExchangeFormat, FormulaCalculationMode, importBuffer } from "@univerjs-pro/exchange-node";
import { readArchiveSafely } from "@open-workspace/server-core/export-import/zip";
import type { SourcePassage } from "@open-workspace/core/knowledge";
import type { OfficeUploadPassages, RecognizeOfficeImage } from "@open-workspace/server-core/knowledge";
import { officePassages } from "./knowledge.ts";
import { officeFormatFor } from "./office-format.ts";

/** Only scan an image-only body. A floating shape can obscure text in the underlying pixels. */
async function scannedDocument(doc: IDocumentData, recognize: RecognizeOfficeImage) {
  const body = doc.body, blocks = body?.customBlocks;
  if (!body || !blocks?.length || blocks.length > 8) return [];
  const images: { start: number; source: string }[] = [];
  for (const { startIndex, blockId } of blocks) {
    const drawing = doc.drawings?.[blockId];
    if (!drawing || body.dataStream[startIndex] !== DataStreamTreeTokenType.CUSTOM_BLOCK ||
      drawing.drawingType !== DrawingTypeEnum.DRAWING_IMAGE || drawing.layoutType !== PositionedObjectLayoutType.INLINE ||
      drawing.hidden || drawing.behindDoc || drawing.groupId || "crop" in drawing || "srcRect" in drawing ||
      !("imageSourceType" in drawing) || drawing.imageSourceType !== ImageSourceType.BASE64 ||
      !("source" in drawing) || typeof drawing.source !== "string") return [];
    images.push({ start: startIndex, source: drawing.source });
  }
  const passages: SourcePassage[] = [];
  for (const { start, source } of images) {
    const header = /^data:(image\/(?:png|jpeg|bmp));base64,/i.exec(source);
    if (!header) continue;
    const text = (await recognize(Buffer.from(source.slice(header[0].length), "base64"), header[1].toLowerCase())).trim();
    if (text) passages.push({ key: "ocr:paragraph:" + start, text, language: "und", anchor: { kind: "paragraph", start } });
  }
  return passages;
}

/** Local, read-only conversion. Uploaded originals have no collaboration unit or live comment threads. */
export const officeUploadPassages: OfficeUploadPassages = {
  format(name, mediaType) {
    const format = officeFormatFor(name, mediaType);
    if (format !== "csv" && format !== "tsv") return format;
  },
  async read(bytes, format, file, recognize) {
    const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    try {
      // Some exporters write OOXML under a legacy suffix. Require the matching main part before conversion.
      if (data.length >= 4 && data.readUInt32LE(0) === 0x04034b50) {
        if (format === "doc") format = "docx";
        if (format === "xls") format = "xlsx";
        if (format === "ppt") format = "pptx";
      }
      if (format === "xlsx" || format === "docx" || format === "pptx") {
        const part = { xlsx: "xl/workbook.xml", docx: "word/document.xml", pptx: "ppt/presentation.xml" }[format];
        if (!readArchiveSafely(data).some(entry => entry.path === part)) return [];
      } else if (data.subarray(0, 8).toString("hex") !== "d0cf11e0a1b11ae1") return [];
      const source = { fileName: "original." + format, unitId: file };
      switch (format) {
        case "xlsx":
          return officePassages("sheet", await importBuffer(data, { ...source, type: UniverInstanceType.UNIVER_SHEET,
            format: ExchangeFormat.XLSX, formulaCalculation: FormulaCalculationMode.NO }), false);
        case "xls":
          return officePassages("sheet", await importBuffer(data, { ...source, type: UniverInstanceType.UNIVER_SHEET, format: ExchangeFormat.XLS }), false);
        case "doc": case "docx": {
          const doc = await importBuffer(data, { ...source, type: UniverInstanceType.UNIVER_DOC,
            format: format === "doc" ? ExchangeFormat.DOC : ExchangeFormat.DOCX });
          const text = officePassages("doc", doc, false);
          return text.length || !recognize ? text : scannedDocument(doc, recognize);
        }
        case "ppt": case "pptx":
          return officePassages("slide", await importBuffer(data, { ...source, type: UniverInstanceType.UNIVER_SLIDE,
            format: format === "ppt" ? ExchangeFormat.PPT : ExchangeFormat.PPTX }), false);
      }
    } catch {
      // Encrypted, oversized and unreadable originals remain searchable by name.
      return [];
    }
  },
};
