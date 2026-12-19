import { generateRandomId, ImageSourceType } from "@univerjs/core";
import {
  createPdfPage, PdfAssetType, PdfObjectType, PdfPathCommandType, PdfEditability, PdfObjectOrigin, ptToEmu,
  type IPdfUnitData, type PdfObject, type PdfRect,
} from "@univerjs-pro/pdfs";
import { printedPhoto, type Photograph } from "./starter-photos";

export const dark = "#192434";
export const white = "#ffffff";
export const serif = "Times New Roman";
export type Publication = ReturnType<typeof publication>;

export function publication(data: IPdfUnitData) {
  const { document: doc, editState } = data;
  const context = document.createElement("canvas").getContext("2d")!;
  doc.pages = [];
  const pending: Promise<void>[] = [];

  function page(landscape = false) {
    const width = landscape ? 842 : 595, height = landscape ? 595 : 842;
    const current = createPdfPage({
      id: generateRandomId(12), index: doc.pages.length, size: { width: ptToEmu(width), height: ptToEmu(height) },
    });
    doc.pages.push(current);
    let zIndex = 0;
    function bounds(x: number, y: number, w: number, h: number) {
      const bbox: PdfRect = [ptToEmu(x), ptToEmu(y), ptToEmu(x + w), ptToEmu(y + h)];
      return { id: generateRandomId(12), bbox, origin: PdfObjectOrigin.USER_CREATED, editability: PdfEditability.SEMANTIC, visible: true };
    }

    // Editable overlays are common to the editor, print and Exchange export paths.
    function put(object: PdfObject) {
      editState.overlayObjects[object.id] = { object, pageId: current.id, zIndex: zIndex++ };
    }

    // Keep each ink color on a full-page decorative layer. PDF export uses page coordinates
    // for path commands while the canvas draws paths relative to their frame.
    const fills = new Map<string, Extract<PdfObject, { type: PdfObjectType.PATH }>>();
    function rect(x: number, y: number, w: number, h: number, color: string) {
      let layer = fills.get(color);
      if (!layer) {
        layer = { ...bounds(0, 0, width, height), type: PdfObjectType.PATH, fill: { color }, locked: true, commands: [] };
        fills.set(color, layer);
        put(layer);
      }
      const x1 = ptToEmu(x), y1 = ptToEmu(y), x2 = ptToEmu(x + w), y2 = ptToEmu(y + h);
      layer.commands.push(
        { type: PdfPathCommandType.MOVE_TO, point: [x1, y1] },
        { type: PdfPathCommandType.LINE_TO, point: [x2, y1] },
        { type: PdfPathCommandType.LINE_TO, point: [x2, y2] },
        { type: PdfPathCommandType.LINE_TO, point: [x1, y2] },
        { type: PdfPathCommandType.CLOSE },
      );
    }

    function photo(key: Photograph, x: number, y: number, w: number, h: number) {
      const assetId = generateRandomId(12);
      put({ ...bounds(x, y, w, h), type: PdfObjectType.IMAGE, assetId, transform: [1, 0, 0, 1, 0, 0] });
      pending.push(printedPhoto(key, w, h).then(source => {
        editState.managedResources[assetId] = {
          asset: { id: assetId, type: PdfAssetType.IMAGE, width: w, height: h },
          source, imageSourceType: ImageSourceType.BASE64,
        };
      }));
    }

    function text(content: string, x: number, y: number, w: number, size: number, fill = dark, bold = false, fontFamily = "Arial") {
      context.font = `${bold ? "bold " : ""}${size}px "${fontFamily}"`;
      const targetWidth = context.measureText(content).width;
      context.font = `${bold ? "bold " : ""}${size}px Arial`;
      const measured = Math.max(targetWidth, context.measureText(content).width);
      const fontSize = Math.min(size, Math.floor(size * (w - 2) / measured * 10) / 10);
      put({
        ...bounds(x, y, w, Math.ceil(fontSize * 1.3)), type: PdfObjectType.TEXT_BOX,
        runs: [{ text: content, fill, bold, fontFamily, fontSize }],
      });
    }

    function paragraph(content: string, x: number, y: number, w: number, size = 13, fill = dark) {
      context.font = `${size}px Arial`;
      const lines: string[] = [];
      let line = "";
      for (const word of content.split(" ")) {
        const candidate = line ? line + " " + word : word;
        if (line && context.measureText(candidate).width > w - 5) {
          lines.push(line);
          line = word;
        } else line = candidate;
      }
      lines.push(line);
      lines.forEach((value, i) => text(value, x, y + i * size * 1.45, w, size, fill));
    }

    return { width, height, rect, photo, text, paragraph };
  }

  return { page, ready: () => Promise.all(pending) };
}
