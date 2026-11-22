import type { IExchangeCollabService } from "@univerjs-pro/collaboration-exchange-service";
import type { IUnitSnapshotMaterializer } from "@univerjs-pro/collaboration-service";
import { PageElementTypeEnum, resolveSlideElementTextDocument, slideDocumentDataToPlainText, type ISlideData, type ISlidePage, type SlidePlaceholderTextLevel } from "@univerjs-pro/slides";
import { UniverType, type ISnapshot } from "@univerjs/protocol";

/** Exchange 1.5 reads PowerPoint text from a shape's document, including on placeholders.
 * Prepare the converter's copy after the latest edits have been applied. The live presentation
 * keeps its native placeholders, with their layout bindings and editable text. */
function presentationForPowerPoint(snapshot: ISnapshot): ISnapshot {
  const meta = snapshot.slide;
  if (!meta?.originalMeta.length) return snapshot;
  // The protocol stores the presentation as JSON and carries its resources separately.
  const deck = JSON.parse(new TextDecoder().decode(meta.originalMeta)) as ISlideData;
  const levels: [SlidePlaceholderTextLevel, Record<string, Pick<ISlidePage, "elements">> | undefined][] = [
    ["slide", deck.slides], ["layout", deck.layoutPages], ["master", deck.masterPages],
  ];
  let changed = false;
  for (const [level, pages] of levels) {
    for (const page of Object.values(pages ?? {})) {
      for (const element of Object.values(page.elements ?? {})) {
        if (element.type !== PageElementTypeEnum.Placeholder && element.type !== PageElementTypeEnum.Text) continue;
        const doc = resolveSlideElementTextDocument(element, { themeData: deck.theme, placeholderLevel: level });
        if (!doc) continue;
        const text = slideDocumentDataToPlainText(doc);
        if (element.type === PageElementTypeEnum.Placeholder && !text) continue;
        // Keep the element's ID, geometry, order and placeholder role. Independent SDK text boxes
        // export as text-bearing shapes, the same representation Exchange imports from PowerPoint.
        Object.assign(element, {
          type: element.type === PageElementTypeEnum.Text ? PageElementTypeEnum.Shape : element.type,
          shapeData: { shapeType: "rect", shapeText: { text, isRichText: true, dataModel: { doc } } },
        });
        changed = true;
      }
    }
  }
  return changed ? { ...snapshot, slide: { ...meta, originalMeta: new TextEncoder().encode(JSON.stringify(deck)) } } : snapshot;
}

/** The Exchange service reads through the same authorized collaboration service as the editors. */
export function presentationExportSource(service: IExchangeCollabService, materializer: IUnitSnapshotMaterializer): IExchangeCollabService {
  return {
    createUnitFromSnapshot: (input, caller) => service.createUnitFromSnapshot(input, caller),
    async getUnitLoadDataWithBlocks(input, caller) {
      const loaded = await service.getUnitLoadDataWithBlocks(input, caller);
      if (input.type !== UniverType.UNIVER_SLIDE) return loaded;
      const current = loaded.changesets.length ? await materializer.materializeSnapshot(loaded) : loaded;
      return { ...loaded, snapshot: presentationForPowerPoint(current.snapshot), sheetBlocks: current.sheetBlocks, changesets: [] };
    },
  };
}
