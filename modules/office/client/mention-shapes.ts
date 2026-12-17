import type { IDrawingManagerService } from "@univerjs/drawing";
import { createInternalEditorID, type IDocumentData, type RichTextValue } from "@univerjs/core";

/*
 * The text of shapes as mentions read it (MN2). The SDK edits a shape's text in a document of its own, laid over the
 * canvas, and puts the result in the shape; the three editors share that editor and name its document differently.
 */

/**
 * The documents the SDK edits a shape's text in (1.6.0): shapes of Docs and Sheets; shapes, text boxes and
 * placeholders of Slides. Slides edits a table's cell in one it makes for the cell, whose id begins as `TABLE_CELLS`.
 * The packages do not export these ids; their own `const.d.ts` declares the first (`DOCS_SHAPE_EDITOR_UNIT_ID_KEY`).
 */
const SHAPE_EDITORS = new Set([createInternalEditorID("SHAPE_TEXT"), createInternalEditorID("SLIDE_SHAPE_TEXT")]);
const TABLE_CELLS = createInternalEditorID("EDITOR_UI_");
export const isShapeEditor = (unitId: string) => SHAPE_EDITORS.has(unitId) || unitId.startsWith(TABLE_CELLS);

/** The text editor has closed by the time the recipient opens the document. Select the owning drawing. */
export function focusMentionShape(drawings: IDrawingManagerService, unitId: string, drawingId: string, sheetId?: string) {
  const subUnits = sheetId ? [sheetId] : Object.keys(drawings.getDrawingDataForUnit(unitId));
  for (const subUnitId of subUnits) {
    const target = { unitId, subUnitId, drawingId };
    if (!drawings.getDrawingByParam(target)) continue;
    drawings.focusDrawing([target]);
    return drawings.getFocusDrawings().some(item => item.unitId === unitId && item.subUnitId === subUnitId && item.drawingId === drawingId);
  }
  return false;
}

/** One text a shape holds. */
export interface ShapeText { data(): IDocumentData | undefined; write(data: IDocumentData): void }

interface HoldsText { getRichText(): RichTextValue | null; setRichText(text: RichTextValue): unknown }

/** The texts of shapes and other elements the Facade gives: each element's own, or the one its `getText` answers. */
export function shapeTexts(api: { newRichTextFromDocumentData(data: IDocumentData): RichTextValue }, elements: readonly object[]): ShapeText[] {
  return elements.flatMap((element) => {
    const holder = ("getText" in element && !("getRichText" in element) ? (element as { getText(): unknown }).getText() : element) as Partial<HoldsText> | null;
    if (!holder || typeof holder.getRichText !== "function" || typeof holder.setRichText !== "function") return [];
    const text = holder as HoldsText;
    return [{ data: () => text.getRichText()?.getData(), write: (data: IDocumentData) => { text.setRichText(api.newRichTextFromDocumentData(data)); } }];
  });
}
