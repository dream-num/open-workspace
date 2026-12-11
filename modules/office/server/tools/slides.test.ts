import assert from "node:assert/strict";
import { test } from "node:test";
import { UniverInstanceType } from "@univerjs/core";
import { PageElementTypeEnum, resolveSlideElementTextDocument, type ISlideData } from "@univerjs-pro/slides";
import { readConfig } from "@open-workspace/server-core/config";
import { withUniver } from "./headless.ts";
import { initialContent } from "./initial-content.ts";
import { addSlides, changeSlide, openPresentation, readPresentation, reviewSlideTitle } from "./slides.ts";

const license = readConfig({ WORKSPACE_DATA: "/tmp/workspace-unused" }).browserLicense;

test("a generated cover keeps its editable title, body contrast and notes through a second edit", async () => {
  const file = { id: "report", name: "Report", kind: "slide" as const };
  const { snapshot } = await initialContent(license, file, { brief: true, slides: [
    { title: "Store launch", body: "Six stores", notes: "Awaiting approval" },
  ] });
  await withUniver(license, { id: file.id, type: UniverInstanceType.UNIVER_SLIDE }, async api => {
    const deck = openPresentation(api, file.id, file.name, snapshot);
    const [page] = readPresentation(deck).slides;
    assert.ok(page.elements.some(item => item.type === PageElementTypeEnum.Shape));
    assert.equal(reviewSlideTitle(deck, page.id), "Store launch");
    reviewSlideTitle(deck, page.id, "December launch");
    changeSlide(deck, "set_body", { slide: 1, text: "Eight stores" });
    const [edited] = readPresentation(deck).slides;
    assert.deepEqual(edited.elements.flatMap(item => item.text ? [item.text] : []), ["December launch", "Eight stores"]);
    assert.equal(edited.notes, "Awaiting approval");
    for (const item of edited.elements.filter(item => item.text)) {
      const doc = resolveSlideElementTextDocument(deck.save().slides[page.id].elements[item.id]);
      assert.ok(doc?.body?.textRuns?.[0]?.ts?.cl?.rgb);
    }
  });
});

test("creating a multi-slide presentation leaves slide 1 active, and adding slides keeps the active slide", async () => {
  const { snapshot } = await initialContent(license, { id: "deck-1", name: "Council briefing", kind: "slide" }, {
    slides: [
      { title: "Agenda", body: "Bridge\nBudget" },
      { title: "The bridge", body: "Closed in March" },
    ],
  });
  const data = snapshot as ISlideData;
  assert.equal(data.slideOrder.length, 2);
  assert.equal(data.activeSlideId, data.slideOrder[0], "a new multi-slide presentation opens on slide 1");

  const updated = await withUniver(license, { id: "deck-1", type: UniverInstanceType.UNIVER_SLIDE }, async (api) => {
    const presentation = openPresentation(api, "deck-1", "Council briefing", structuredClone(data));
    assert.equal(presentation.getActiveSlide()?.getId(), data.slideOrder[0]);
    await addSlides(api, presentation, [{ title: "Next steps", body: "Approve budget" }]);
    assert.equal(presentation.getActiveSlide()?.getId(), data.slideOrder[0], "adding slides keeps the previously active slide");
    return presentation.save();
  });
  assert.equal(updated.slideOrder.length, 3);
  assert.equal(updated.activeSlideId, data.slideOrder[0]);
});
