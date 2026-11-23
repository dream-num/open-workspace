import assert from "node:assert/strict";
import { test } from "node:test";
import { LocaleType, UniverInstanceType } from "@univerjs/core";
import { UniverType, type ISnapshot } from "@univerjs/protocol";
import { ExchangeFormat, exportSnapshotToBuffer, importBuffer } from "@univerjs-pro/exchange-node";
import { ShapeTypeEnum } from "@univerjs-pro/engine-shape";
import {
  applySlideElementPlainText, getSlidesEmptySnapshot, PageElementTypeEnum, resolveSlideElementTextDocument,
  slideDocumentDataToPlainText, SlidePageLayoutTypeEnum, type ISlideData,
} from "@univerjs-pro/slides";
import { presentationExportSource } from "./presentation-export.ts";

test("PowerPoint reopens each slide's ordered placeholders, paragraphs and other shapes after export", async () => {
  const deck = getSlidesEmptySnapshot("deck", LocaleType.EN_US, "Quarterly plan");
  const page = deck.slides[deck.slideOrder[0]];
  const layout = Object.values(deck.layoutPages!).find((item) => item.layoutType === SlidePageLayoutTypeEnum.TitleAndBody)!;
  page.layoutPageId = layout.id;
  const [title, body] = layout.elementOrder.map((id) => layout.elements[id]);
  const box = { id: "caption", type: PageElementTypeEnum.Text as const, text: "Free text", transform: { left: 12, top: 15, width: 150, height: 40 } };
  const shape = { id: "rectangle", type: PageElementTypeEnum.Shape as const, transform: { left: 20, top: 30, width: 90, height: 50 },
    shapeData: { shapeType: ShapeTypeEnum.Rect as const, shapeText: { text: "Shape label", isHorizontal: true } } };
  const ordered = [{ ...title, text: "Quarterly plan" }, shape, applySlideElementPlainText(body, "First line\nSecond line")!, box];
  page.elements = Object.fromEntries(ordered.map((item) => [item.id, item]));
  page.elementOrder = ordered.map((item) => item.id);
  const snapshot: ISnapshot = { unitID: deck.id, type: UniverType.UNIVER_SLIDE, rev: 1, workbook: undefined, doc: undefined, board: undefined,
    slide: { unitID: deck.id, rev: 1, creator: "author", name: deck.name, resources: [], originalMeta: new TextEncoder().encode(JSON.stringify(deck)) } };
  const loaded = { snapshot, targetRevision: 1, changesets: [], sheetBlocks: [] };
  const caller = { userID: "reader", customData: { workspace: "home" } };
  const source = presentationExportSource({
    async getUnitLoadDataWithBlocks(_input, identity) { assert.equal(identity, caller); return loaded; },
    async createUnitFromSnapshot() { throw new Error("Reading an export must not write the Unit"); },
  }, { async dispose() {}, async materializeSnapshot() { throw new Error("The snapshot is current"); } });
  const result = await source.getUnitLoadDataWithBlocks({ unitID: deck.id, type: UniverType.UNIVER_SLIDE, revision: 0 }, caller);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(snapshot.slide!.originalMeta)), JSON.parse(JSON.stringify(deck)));
  const bytes = await exportSnapshotToBuffer({ snapshot: result.snapshot, sheetBlocks: [] }, { type: UniverInstanceType.UNIVER_SLIDE, format: ExchangeFormat.PPTX });
  const reopened: ISlideData = await importBuffer(bytes, { type: UniverInstanceType.UNIVER_SLIDE, fileName: "Quarterly plan.pptx" });
  const slide = reopened.slides[reopened.slideOrder[0]];
  const reopenedElements = slide.elementOrder.map((id) => slide.elements[id]);
  const elements = reopenedElements.slice(0, ordered.length);
  // The SDK may append its own notice when Exchange runs on the free tier.
  const notices = reopenedElements.slice(ordered.length).map((element) => slideDocumentDataToPlainText(resolveSlideElementTextDocument(element)!));
  assert.deepEqual(notices, notices.length ? ["Univer Office License Required\nContact Us: sales@univer.ai"] : []);
  assert.deepEqual(elements.map((e) => slideDocumentDataToPlainText(resolveSlideElementTextDocument(e)!)), ["Quarterly plan", "Shape label", "First line\nSecond line", "Free text"]);
  assert.deepEqual(elements.map((e) => "placeholder" in e ? e.placeholder?.type : undefined), ["title", undefined, "body", undefined]);
  assert.equal(elements[1].transform.left, shape.transform.left);
});
