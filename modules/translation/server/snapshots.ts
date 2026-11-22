import type { ICellData, IDocumentData, IWorkbookData } from "@univerjs/core";
import type { ISlideData, ISlidePageBase } from "@univerjs-pro/slides";
import { WorkspaceError } from "@open-workspace/core/errors";
import { collectDocument, TranslationText } from "./text.ts";

/** The SDK sometimes keeps the plain form of a rich text alongside its document model. */
function richText(plan: TranslationText, rich: IDocumentData | null | undefined, plain: unknown, writePlain: (value: string) => void) {
  if (rich) collectDocument(plan, rich);
  if (typeof plain !== "string") return;
  const body = rich?.body;
  if (body && plain === body.dataStream.replace(/\r\n$/u, "")) {
    plan.update(() => writePlain(body.dataStream.replace(/\r\n$/u, "")));
  } else {
    plan.replace(plain, writePlain);
  }
}

function cells(plan: TranslationText, workbook: IWorkbookData) {
  for (const sheet of Object.values(workbook.sheets)) {
    if (!sheet) continue;
    for (const row of Object.values(sheet.cellData ?? {})) {
      for (const cell of Object.values(row as Record<number, ICellData>)) {
        // A formula's cached display, including shared, array and dynamic formulas, also belongs to the formula.
        if (!cell || cell.f != null || cell.si != null || cell.ft != null || cell.fd || cell.ref != null || cell.xf != null) continue;
        // STRING (1) and FORCE_STRING (4) are the SDK's text cell types. Old snapshots can omit the type.
        if (cell.t != null && cell.t !== 1 && cell.t !== 4) continue;
        richText(plan, cell.p ?? undefined, cell.v, value => { cell.v = value; });
      }
    }
  }
}

function slideElements(plan: TranslationText, page: ISlidePageBase) {
  for (const item of Object.values(page.elements)) {
    if (item.type === "text") {
      richText(plan, item.textData, item.text, value => { item.text = value; });
    } else if (item.type === "placeholder") {
      richText(plan, item.placeholder.textConfig?.textData, item.text, value => { item.text = value; });
    } else if (item.type === "shape" || item.type === "connector") {
      const shape = item.type === "shape" ? item.shapeData : item.connectorData;
      const label = (shape as { shapeText?: { text?: string; dataModel?: { doc?: IDocumentData } } }).shapeText;
      if (label && !("formulaBinding" in shape && shape.formulaBinding)) {
        richText(plan, label.dataModel?.doc, label.text, value => { label.text = value; });
      }
    }
  }
  for (const slot of [page.headerFooter?.header, page.headerFooter?.footer]) {
    if (slot && typeof slot.text === "string") plan.replace(slot.text, value => { slot.text = value; });
  }
}

/** Slide table cells are rich documents held in the SDK's named resource, rather than in the page element. */
function slideTables(plan: TranslationText, slides: ISlideData) {
  for (const resource of slides.resources ?? []) {
    if (resource.name !== "SLIDE_TABLE_PLUGIN") continue;
    const before = plan.parts.length;
    try {
      const data = JSON.parse(resource.data) as { tables: Record<string, { rows: Array<{ cells: Array<{ textData?: IDocumentData }> }> }> };
      for (const table of Object.values(data.tables)) {
        for (const row of table.rows) {
          for (const cell of row.cells) if (cell.textData) collectDocument(plan, cell.textData);
        }
      }
      if (plan.parts.length > before) plan.update(() => { resource.data = JSON.stringify(data); });
    } catch {
      throw new WorkspaceError("invalid_input", "The presentation's saved table data could not be read.");
    }
  }
}

/** Collect only authored text. Themes, file links, formulas, identifiers, templates and drawing geometry keep their original values. */
export async function translateSnapshot<T extends object>(kind: string, source: T, translate: (texts: string[]) => Promise<string[]>): Promise<T> {
  const copy = structuredClone(source);
  const plan = new TranslationText();
  if (kind === "doc" || kind === "smartdoc") {
    collectDocument(plan, copy as Partial<IDocumentData>);
  } else if (kind === "sheet" && "sheets" in copy && copy.sheets && typeof copy.sheets === "object") {
    cells(plan, copy as unknown as IWorkbookData);
  } else if (kind === "slide" && "slides" in copy && copy.slides && typeof copy.slides === "object") {
    const slides = copy as unknown as ISlideData;
    slideTables(plan, slides);
    for (const page of Object.values(slides.slides)) {
      slideElements(plan, page);
      if (typeof page.speakerNotes === "string") plan.replace(page.speakerNotes, value => { page.speakerNotes = value; });
    }
  } else {
    throw new WorkspaceError("invalid_input", "Translate a saved document, spreadsheet or presentation.");
  }
  plan.apply(plan.parts.length ? await translate([...plan.parts]) : []);
  return copy;
}
