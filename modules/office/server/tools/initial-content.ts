import { kinds, type OfficeKind } from "./define.ts";
import { newDocument, newSmartDocument, previewOf as docPreview } from "./docs.ts";
import { initializeChecklist } from "./checklist-sheet.ts";
import { withUniver } from "./headless.ts";
import { addSlides, openPresentation, previewOf as slidePreview, type NewSlide } from "./slides.ts";
import { openWorkbook, previewOf as sheetPreview, writeRows } from "./sheets.ts";

/** Build native content on the headless worker before opening Drive's publication transaction. */
export function initialContent(license: string, file: { id: string; name: string; kind: OfficeKind }, input: { rows?: unknown[][]; text?: string; slides?: NewSlide[]; firstDayChecklist?: false } | { firstDayChecklist: true; rows: string[][]; text?: never }) {
  return withUniver(license, { id: file.id, type: kinds[file.kind] }, async api => {
    if (file.kind === "sheet") {
      const workbook = openWorkbook(api, file.id, file.name, undefined);
      if (input.firstDayChecklist) await initializeChecklist(api, workbook, input.rows);
      else await writeRows(api, workbook, undefined, "A1", input.rows);
      return { snapshot: workbook.save(), preview: sheetPreview(workbook) };
    }
    if (file.kind === "slide" && !input.firstDayChecklist && input.slides) {
      const presentation = openPresentation(api, file.id, file.name, undefined);
      await addSlides(api, presentation, input.slides);
      return { snapshot: presentation.save(), preview: slidePreview(presentation) };
    }
    const text = String(input.text);
    const snapshot = (file.kind === "smartdoc" ? await newSmartDocument(api, file.id, file.name, text) : newDocument(api, file.id, file.name, text)).save();
    return { snapshot, preview: docPreview(snapshot) };
  });
}
