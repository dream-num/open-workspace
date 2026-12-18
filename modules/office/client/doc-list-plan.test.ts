import assert from "node:assert/strict";
import { test } from "node:test";
import type { IBullet, IParagraph } from "@univerjs/core";
import { isEmptyDocParagraph, pickFormatParagraph, planListOperation, type ParagraphSpan } from "./doc-list-plan.ts";

function buildParagraphs(lines: { text: string; bullet?: IBullet; borderBottom?: boolean }[]): { dataStream: string; paragraphs: ParagraphSpan[] } {
  let stream = "";
  const paragraphs: ParagraphSpan[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const paragraphStart = stream.length;
    stream += line.text;
    const paragraphEnd = stream.length;
    stream += "\r";
    paragraphs.push({
      paragraphId: `p${index}`,
      startIndex: paragraphEnd,
      paragraphStart,
      paragraphEnd,
      ...(line.bullet ? { bullet: line.bullet } : {}),
      ...(line.borderBottom ? { paragraphStyle: { borderBottom: { padding: 5, width: 1, color: { rgb: "#cdd0d8" }, dashStyle: 0 } } } : {}),
    });
  }
  stream += "\n";
  return { dataStream: stream, paragraphs };
}

const bulletOf = (paragraph: IParagraph) => paragraph.bullet;

test("treats blank, whitespace-only and horizontal-rule paragraphs as empty, while keeping inline custom blocks", () => {
  const { dataStream, paragraphs } = buildParagraphs([
    { text: "" },
    { text: "   \t\u00a0\u3000" },
    { text: "", borderBottom: true },
    { text: "\u0008" },
    { text: "Item text" },
  ]);
  assert.equal(isEmptyDocParagraph(paragraphs[0], dataStream), true);
  assert.equal(isEmptyDocParagraph(paragraphs[1], dataStream), true);
  assert.equal(isEmptyDocParagraph(paragraphs[2], dataStream), true);
  assert.equal(isEmptyDocParagraph(paragraphs[3], dataStream), false);
  assert.equal(isEmptyDocParagraph(paragraphs[4], dataStream), false);
});

test("clicking a list button on a single blank line starts a list item and toggles off cleanly", () => {
  const { dataStream, paragraphs } = buildParagraphs([{ text: "" }]);
  assert.deepEqual(
    planListOperation(paragraphs, dataStream, bulletOf, "BULLET_LIST", "toggle"),
    { apply: [paragraphs[0]], clear: [] },
  );

  const bulleted = buildParagraphs([{ text: "", bullet: { listId: "l1", listType: "BULLET_LIST", nestingLevel: 0 } }]);
  assert.deepEqual(
    planListOperation(bulleted.paragraphs, bulleted.dataStream, bulletOf, "BULLET_LIST", "toggle"),
    { apply: [], clear: [bulleted.paragraphs[0]] },
  );
});

test("applying a list across paragraphs with empty lines skips the empty lines", () => {
  const { dataStream, paragraphs } = buildParagraphs([
    { text: "File size: unlimited" },
    { text: "Submission limit: 3 per day" },
    { text: "" },
    { text: "Encoding: UTF-8" },
    { text: "   " },
    { text: "Finalist requirements:" },
  ]);

  const bulletPlan = planListOperation(paragraphs, dataStream, bulletOf, "BULLET_LIST", "toggle");
  assert.deepEqual(bulletPlan.apply.map((p) => p.startIndex), [paragraphs[0].startIndex, paragraphs[1].startIndex, paragraphs[3].startIndex, paragraphs[5].startIndex]);
  assert.deepEqual(bulletPlan.clear, []);

  const orderedPresetPlan = planListOperation(paragraphs, dataStream, bulletOf, "ORDER_LIST_2", "set");
  assert.deepEqual(orderedPresetPlan.apply.map((p) => p.startIndex), [paragraphs[0].startIndex, paragraphs[1].startIndex, paragraphs[3].startIndex, paragraphs[5].startIndex]);
  assert.deepEqual(orderedPresetPlan.clear, []);
});

test("toggling off removes bullets from non-empty items and any stray bullets on empty lines", () => {
  const bullet: IBullet = { listId: "l1", listType: "BULLET_LIST", nestingLevel: 0 };
  const { dataStream, paragraphs } = buildParagraphs([
    { text: "First", bullet },
    { text: "" },
    { text: "Second", bullet },
    { text: "", bullet },
  ]);
  const plan = planListOperation(paragraphs, dataStream, bulletOf, "BULLET_LIST", "toggle");
  assert.deepEqual(plan.apply, []);
  assert.deepEqual(plan.clear.map((p) => p.startIndex), [paragraphs[0].startIndex, paragraphs[2].startIndex, paragraphs[3].startIndex]);
});

test("switching presets cleans up stray bullets on empty lines while keeping non-empty items", () => {
  const bullet: IBullet = { listId: "l1", listType: "BULLET_LIST", nestingLevel: 0 };
  const { dataStream, paragraphs } = buildParagraphs([
    { text: "First", bullet },
    { text: "", bullet },
    { text: "Second", bullet },
  ]);
  const plan = planListOperation(paragraphs, dataStream, bulletOf, "ORDER_LIST_1", "set");
  assert.deepEqual(plan.apply.map((p) => p.startIndex), [paragraphs[0].startIndex, paragraphs[2].startIndex]);
  assert.deepEqual(plan.clear.map((p) => p.startIndex), [paragraphs[1].startIndex]);
});

test("selecting only empty lines still applies and toggles lists", () => {
  const { dataStream, paragraphs } = buildParagraphs([{ text: "" }, { text: "" }]);
  const on = planListOperation(paragraphs, dataStream, bulletOf, "CHECK_LIST", "toggle");
  assert.deepEqual(on.apply.map((p) => p.startIndex), [paragraphs[0].startIndex, paragraphs[1].startIndex]);
  assert.deepEqual(on.clear, []);
});

test("pickFormatParagraph skips leading blank lines in a multi-paragraph selection", () => {
  const bullet: IBullet = { listId: "l1", listType: "ORDER_LIST", nestingLevel: 0 };
  const { dataStream, paragraphs } = buildParagraphs([
    { text: "" },
    { text: "First item", bullet },
    { text: "" },
  ]);
  assert.equal(pickFormatParagraph(paragraphs, dataStream)?.startIndex, paragraphs[1].startIndex);
});
