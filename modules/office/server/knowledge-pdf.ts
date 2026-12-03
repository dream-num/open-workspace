import { createPdfEditorEditedDocumentJsonExport, createPdfEditorSession, createPdfNativeTextHitTargets, createPdfNativeImageHitTargets, PdfObjectType, type IPdfUnitData, type IPdfTextRun } from "@univerjs-pro/pdfs";
import type { AddPassage } from "./knowledge.ts";

/** Use the same edited document and selectable native text targets as the editor. Images carry no text here. */
export function indexPdf(unit: IPdfUnitData, add: AddPassage) {
  const pageCount = unit.documentShell?.pageDirectory.length ?? unit.document?.pages?.length ?? 0;
  const ocrPages: number[] = [];
  if (!unit.document?.pages?.length || !unit.editState) return { pageCount, ocrPages };
  const session = createPdfEditorSession({ id: unit.id, documentId: unit.id, baseDocumentRevision: unit.rev });
  const { document } = createPdfEditorEditedDocumentJsonExport({ document: unit.document, session: { ...session, editState: unit.editState } });
  const runsText = (runs: (IPdfTextRun | undefined)[] = []) => runs.filter(run => run && !run.visualOnly).map(run => run!.text).join("");
  function storyText(id: string | undefined) {
    const story = id && document.textStories[id];
    return story ? story.blocks.map(block => runsText(block.runIds.map(key => story.runs[key]))).join("\n") : "";
  }
  const isRedaction = (object: (typeof document.objects)[string]) => object.type === PdfObjectType.REDACTION ||
    (object.type === PdfObjectType.ANNOTATION && (String(object.annotationType).toLowerCase() === "redact" || object.metadata?.pdfSubtype === "/Redact"));
  // Even a hidden redaction in the original artifact makes that entire artifact ineligible for external OCR.
  const redacted = Object.values(unit.document.objects).some(isRedaction) || Object.values(document.objects).some(isRedaction);
  for (const [index, page] of document.pages.entries()) {
    const visible = page.layers.filter(layer => layer.visible !== false && layer.opacity !== 0)
      .flatMap(layer => layer.objectIds.map(id => document.objects[id])).filter(object => object && object.visible !== false && !object.deleted);
    // An applied or pending redaction can cover only part of a native operator. Its underlying words are never searchable.
    if (page.layers.some(layer => layer.objectIds.some(id => document.objects[id] && isRedaction(document.objects[id])))) continue;
    const lines: string[] = [];
    for (const object of visible) {
      if (object.type === PdfObjectType.TEXT_BOX) lines.push(storyText(object.textStoryId) || runsText(object.runs));
      if (object.type === PdfObjectType.TEXT_RUN) lines.push(runsText([object.run]));
      if (object.type === PdfObjectType.TABLE) for (const cell of object.cells) lines.push(storyText(cell.contentStoryId));
    }
    // The importer keeps ordinary PDF operators in display lists; their page text is exposed by hit testing.
    if (page.layers.every(layer => layer.visible !== false && layer.opacity !== 0)) {
      const known = new Set(lines);
      for (const target of createPdfNativeTextHitTargets(document, page.id)) {
        if (target.text && !known.has(target.text)) lines.push(target.text);
      }
    }
    const text = lines.filter(Boolean).join("\n").trim();
    add({ kind: "page", page: index + 1 }, text);
    if (!redacted && !text && page.layers.every(layer => layer.visible !== false && layer.opacity !== 0) &&
        (visible.some(object => object.type === PdfObjectType.IMAGE) || createPdfNativeImageHitTargets(document, page.id).length)) {
      ocrPages.push(index + 1);
    }
  }
  return { pageCount: document.pages.length, ocrPages, ...(redacted && { redacted: true }) };
}
