import { kinds, type OfficeKind } from "./define.ts";
import { newDocument, newSmartDocument, previewOf as docPreview } from "./docs.ts";
import { withUniver } from "./headless.ts";
import { openWorkbook, previewOf as sheetPreview, writeRows } from "./sheets.ts";

/** Build native content on the headless worker before opening Drive's publication transaction. */
export function initialContent(license: string, file: { id: string; name: string; kind: OfficeKind }, input: { rows?: unknown[][]; text?: string }) {
  return withUniver(license, { id: file.id, type: kinds[file.kind] }, async api => {
    if (file.kind === "sheet") {
      const workbook = openWorkbook(api, file.id, file.name, undefined);
      await writeRows(api, workbook, undefined, "A1", input.rows);
      return { snapshot: workbook.save(), preview: sheetPreview(workbook) };
    }
    const text = String(input.text);
    const snapshot = (file.kind === "smartdoc" ? await newSmartDocument(api, file.id, file.name, text) : newDocument(api, file.id, file.name, text)).save();
    return { snapshot, preview: docPreview(snapshot) };
  });
}
