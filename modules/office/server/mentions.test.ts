import assert from "node:assert/strict";
import { test } from "node:test";
import type { IDocumentBody, IDocumentData, IWorkbookData } from "@univerjs/core";
import { officeMentionInstruction } from "@open-workspace/core/office-mention";
import { cellAddress, compareMentions, documentMentions, formulaMentionProblem, mayChangeMentions, withCurrentNames, workbookMentions } from "./mentions.ts";

/** A text with one mention of `person` after `before`, as the page writes it (the owner's integration note). */
function mentioning(before: string, person: string, name: string, rangeId: string, after = ""): IDocumentBody {
  const field = `\u001f@${name}\u001e`;
  const dataStream = `${before}${field}${after}\r\n`;
  return {
    dataStream,
    paragraphs: [{ startIndex: dataStream.length - 2, paragraphId: "p1" }],
    customRanges: [{
      rangeType: 1, rangeId, startIndex: before.length, endIndex: before.length + field.length - 1, wholeEntity: false,
      properties: { fieldType: "APP_MENTION", instruction: officeMentionInstruction(person), sourceKind: "complex" },
    }],
  };
}

test("a document's mentions are its APP_MENTION fields, in the body, headers and footers, each with an anchor of its own", () => {
  const body = mentioning("Ask ", "bob", "Bob", "r1", " today");
  // A hyperlink and another kind of field are no mention.
  body.customRanges!.push({ rangeType: 0, rangeId: "link", startIndex: 0, endIndex: 2, properties: { url: "https://example.com" } });
  body.customRanges!.push({ rangeType: 1, rangeId: "page", startIndex: 0, endIndex: 2, properties: { fieldType: "PAGE", instruction: "PAGE" } });
  const data = { id: "f1", body, headers: { h1: { headerId: "h1", body: mentioning("", "ada", "Ada", "r2") } } } as unknown as IDocumentData;
  const found = documentMentions("f1", data);
  assert.deepEqual(found.map((mention) => [mention.person, mention.anchor, mention.label, mention.segment]), [
    ["bob", { place: "text", unit: "f1", mentionId: "r1" }, "@Bob", "body"],
    ["ada", { place: "text", unit: "f1", mentionId: "r2" }, "@Ada", "h1"],
  ]);
});

test("a cell's mentions are in its rich text, never in a formula", () => {
  const data = {
    id: "w1", sheets: {
      s1: { id: "s1", cellData: {
        1: { 2: { p: { id: "d", body: mentioning("Ask ", "bob", "Bob", "r1") } } },
        3: { 0: { f: "=1+\u001f@Bob\u001e", p: { id: "d", body: mentioning("=1+", "bob", "Bob", "r9") } } },
      } },
    },
  } as unknown as IWorkbookData;
  const found = workbookMentions("w1", data);
  assert.deepEqual(found.map((mention) => [mention.person, mention.sheetId, mention.anchor.mentionId, cellAddress(mention.row!, mention.column!)]), [["bob", "s1", "r1", "C2"]]);
  assert.equal(cellAddress(0, 27), "AB1");
});

test("a commit's mentions are compared by person and anchor: a copy keeps its anchor, a new range is a new mention", () => {
  const one = documentMentions("f1", { id: "f1", body: mentioning("", "bob", "Bob", "r1") } as unknown as IDocumentData);
  const two = documentMentions("f1", { id: "f1", body: mentioning("", "bob", "Bob", "r2") } as unknown as IDocumentData);
  assert.deepEqual(compareMentions(one, one), { created: [], removed: [] });
  const change = compareMentions(one, two);
  assert.deepEqual([change.created.map((mention) => mention.anchor.mentionId), change.removed.map((mention) => mention.anchor.mentionId)], [["r2"], ["r1"]]);
  // The same mention twice, as a copied cell carries it, is one mention; so is one moved to another segment or sheet.
  assert.deepEqual(compareMentions([], [...one, ...one]).created.length, 1);
  // Pasted, the SDK gives the field a range id of its own and keeps its properties: the same mention.
  const pasted = mentioning("", "bob", "Bob", "r9");
  (pasted.customRanges![0].properties as Record<string, unknown>).mentionId = "r1";
  assert.deepEqual(compareMentions(one, documentMentions("f1", { id: "f1", body: pasted } as unknown as IDocumentData)), { created: [], removed: [] });
  const header = documentMentions("f1", { id: "f1", body: { dataStream: "\r\n" }, headers: { h1: { headerId: "h1", body: mentioning("", "bob", "Bob", "r1") } } } as unknown as IDocumentData);
  assert.deepEqual(compareMentions(one, header), { created: [], removed: [] });
});

test("only a commit that writes a field or can take one out is compared; a field in a formula is refused", () => {
  const typing = { id: "doc.mutation.rich-text-editing", params: { actions: ["body", { et: "text-x", e: [{ t: "r", len: 3 }, { t: "i", body: { dataStream: "a" }, len: 1 }] }] } };
  const deleting = { id: "doc.mutation.rich-text-editing", params: { actions: ["body", { et: "text-x", e: [{ t: "r", len: 3 }, { t: "d", len: 1 }] }] } };
  const field = { id: "doc.mutation.rich-text-editing", params: { actions: ["body", { et: "text-x", e: [{ t: "i", body: mentioning("", "bob", "Bob", "r1"), len: 7 }] }] } };
  assert.deepEqual([mayChangeMentions("doc", [typing]), mayChangeMentions("doc", [deleting]), mayChangeMentions("doc", [field])], [false, true, true]);
  assert.equal(mayChangeMentions("sheet", [{ id: "sheet.mutation.set-range-values", params: {} }]), true);
  assert.equal(mayChangeMentions("sheet", [{ id: "sheet.mutation.set-selections", params: {} }]), false);

  const forced = { id: "sheet.mutation.set-range-values", params: { cellValue: { 3: { 0: { f: "=1+\u001f@Bob\u001e" } } } } };
  assert.match(formulaMentionProblem([forced]) ?? "", /cannot be put in a formula/);
  // As the collaboration service receives it: parameters as JSON.
  assert.match(formulaMentionProblem([{ id: forced.id, data: JSON.stringify(forced.params) }]) ?? "", /formula/);
  assert.equal(formulaMentionProblem([{ id: forced.id, params: { cellValue: { 0: { 0: { f: "=1+2" }, 1: { p: { body: mentioning("", "bob", "Bob", "r1") } } } } } }]), undefined);
  // Every sheet mutation that carries cells: a copied sheet, as the collaboration service receives it, too.
  assert.match(formulaMentionProblem([{ id: "sheet.mutation.insert-sheet", data: JSON.stringify({ sheet: { cellData: { 0: { 0: { f: "=\u001f@Bob\u001e" } } } } }) }]) ?? "", /formula/);
  assert.equal(formulaMentionProblem([{ id: "doc.mutation.rich-text-editing", params: { f: "\u001f" } }]), undefined);
});

test("a program reads each mention with the person's name now, and the paragraphs still split where they did", () => {
  const body = mentioning("Ask ", "bob", "Bob", "r1", " today");
  const renamed = withCurrentNames(body, new Map([["bob", "Robert Smith"]]))!;
  assert.equal(renamed.dataStream, "Ask \u001f@Robert Smith\u001e today\r\n");
  assert.equal(renamed.paragraphs![0].startIndex, renamed.dataStream.length - 2);
  assert.equal(withCurrentNames(body, new Map()), body);
});
