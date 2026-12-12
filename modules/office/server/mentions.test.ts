import assert from "node:assert/strict";
import { test } from "node:test";
import { TextX, type IDocumentBody, type IDocumentData, type IWorkbookData } from "@univerjs/core";
import type { MentionCreated } from "@open-workspace/core/mention";
import { officeMentionInstruction } from "@open-workspace/core/office-mention";
import type { ISlideData } from "@univerjs-pro/slides";
import { bringsVersionBack, cellAddress, changeMaker, compareMentions, documentMentions, firstNamed, formulaMentionProblem, HISTORY_READ, mayChangeMentions, mentionKeyOf, mentionsOf, partialTextProblem, presentationMentions, publishMentionChanges, withCurrentNames, workbookMentions, writesMention, type MentionTelling, type PastChange } from "./mentions.ts";
import { mentionEdit } from "./tools/mention-place.ts";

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
  assert.equal(formulaMentionProblem([{ id: "sheet.mutation.insert-sheet", data: "{}", params: { f: "=\u001f" } }]), undefined);
  assert.equal(formulaMentionProblem([{ id: "doc.mutation.rich-text-editing", params: { f: "\u001f" } }]), undefined);
});

test("a program reads each mention with the person's name now, and the paragraphs still split where they did", () => {
  const body = mentioning("Ask ", "bob", "Bob", "r1", " today");
  const renamed = withCurrentNames(body, new Map([["bob", "Robert Smith"]]))!;
  assert.equal(renamed.dataStream, "Ask \u001f@Robert Smith\u001e today\r\n");
  assert.equal(renamed.paragraphs![0].startIndex, renamed.dataStream.length - 2);
  assert.equal(withCurrentNames(body, new Map()), body);
});

test("the text of shapes is read in documents, sheets and slides with each mention's location", () => {
  const shape = (id: string, body: IDocumentBody) => ({ id, shapeType: "rect", shapeData: { shapeText: { isHorizontal: true, dataModel: { doc: { id: "d", body } } } } });
  const doc = { id: "f1", body: { dataStream: "\r\n" }, resources: [{ name: "DOC_SHAPE_PLUGIN", data: JSON.stringify([shape("sh1", mentioning("Ask ", "bob", "Bob", "r1"))]) }] } as unknown as IDocumentData;
  const where = ({ person, anchor, sheetId, pageId, elementId }: ReturnType<typeof documentMentions>[number]) => [person, anchor.place, anchor.mentionId, sheetId, pageId, elementId];
  assert.deepEqual(documentMentions("f1", doc).map(where), [["bob", "shape", "r1", undefined, undefined, "sh1"]]);

  // Sheets keeps a shape in two resources; it is one mention, and one of a sheet that is gone is none.
  const book = { id: "w1", sheets: { s1: { id: "s1" } }, resources: [
    { name: "SHEET_DRAWING_PLUGIN", data: JSON.stringify({ s1: { data: { sh1: shape("sh1", mentioning("", "bob", "Bob", "r1")) } } }) },
    { name: "SHEET_SHAPE_PLUGIN", data: JSON.stringify({ s1: [shape("sh1", mentioning("", "bob", "Bob", "r1"))], gone: [shape("sh2", mentioning("", "ada", "Ada", "r2"))] }) },
  ] } as unknown as IWorkbookData;
  assert.deepEqual(workbookMentions("w1", book).map(where), [["bob", "shape", "r1", "s1", undefined, "sh1"]]);

  const deck = { id: "p1", slideOrder: ["a"], slides: { a: { id: "a", elements: {
    box: { id: "box", type: "text", textData: { id: "d", body: mentioning("", "ada", "Ada", "r1") } },
    body: { id: "body", type: "placeholder", placeholder: { id: "ph", type: "body", textConfig: { textData: { id: "d", body: mentioning("", "bob", "Bob", "r2") } } } },
    star: { id: "star", type: "shape", shapeData: shape("star", mentioning("", "cy", "Cy", "r3")).shapeData },
    grid: { id: "grid", type: "table", tableId: "t1" },
  } } }, resources: [{ name: "SLIDE_TABLE_PLUGIN", data: JSON.stringify({ tables: { t1: { id: "t1", rows: [{ cells: [{ textData: { id: "d", body: mentioning("", "di", "Di", "r4") } }] }] } }, themes: {} }) }] } as unknown as ISlideData;
  assert.deepEqual(presentationMentions("p1", deck).map(where), [
    ["ada", "shape", "r1", undefined, "a", "box"], ["bob", "shape", "r2", undefined, "a", "body"], ["cy", "shape", "r3", undefined, "a", "star"], ["di", "shape", "r4", undefined, "a", "grid"],
  ]);
});

test("a board keeps picked fields in its visible shapes and text boxes, including silent picks, until the text or shape is removed", () => {
  const shape = { type: "shape", shapeData: { shapeText: { dataModel: { doc: { body: picked() } } } } };
  const page = { elementOrder: ["note", "box", "plain", "hidden"], elements: {
    note: shape,
    box: { type: "text", textData: { body: picked({ mentionId: "pick-two", withoutNotifying: true }) } },
    plain: { type: "text", textData: { body: { dataStream: "@Bob\r\n" } }, custom: { body: picked() } },
    hidden: { ...shape, visible: false },
  } };
  const found = mentionsOf("board", "f1", { pageOrder: ["p"], pages: { p: page, removed: page } });
  assert.deepEqual(found.map(({ person, anchor, pageId, elementId, pickedIn, withoutNotifying }) =>
    [person, anchor.place, anchor.mentionId, pageId, elementId, pickedIn, withoutNotifying]), [
    ["bob", "shape", "pick-one", "p", "note", "f1", undefined],
    ["bob", "shape", "pick-two", "p", "box", "f1", true],
  ]);
  const legacy = mentionsOf("board", "f1", { slideOrder: ["p"], slides: { p: page } });
  assert.deepEqual(compareMentions(found, legacy), { created: [], removed: [] });
  const cleared = mentionsOf("board", "f1", { pageOrder: ["p"], pages: { p: { elementOrder: ["note"], elements: { note: { type: "shape" } } } } });
  assert.deepEqual(compareMentions(found, cleared), { created: [], removed: found });
  for (const id of ["board.mutation.update-element", "board.mutation.remove-element", "board.mutation.remove-element-only"]) {
    assert.equal(mayChangeMentions("board", [{ id, params: { elementId: "note" } }]), true);
  }
  assert.equal(mayChangeMentions("board", [{ id: "board.mutation.set-page-background", params: {} }]), false);
});

test("a shape taken out, its text changed or a version brought back is compared; an element that only moves is not", () => {
  const change = (op: unknown[]) => ({ id: "slide.mutation.set-drawing-apply", params: { unitId: "p1", op } });
  assert.deepEqual([
    mayChangeMentions("slide", [change(["p1", "a", "data", "box", "element", "transform", { r: 1, i: 2 }])]),
    mayChangeMentions("slide", [{ id: "slide.mutation.move-slide-page", params: {} }]),
    mayChangeMentions("slide", [change(["p1", "a", "data", "box", "element", "textData", "body", { et: "text-x", e: [{ t: "d", len: 6 }] }])]),
    mayChangeMentions("slide", [{ id: "slide.mutation.remove-slide-element", params: {} }]),
    mayChangeMentions("slide", [{ id: "slide.mutation.remove-slide-page", params: {} }]),
    mayChangeMentions("doc", [{ id: "doc.mutation.remove-shape", params: {} }]),
    mayChangeMentions("sheet", [{ id: "sheet.mutation.remove-shape", params: {} }]),
  ], [false, false, true, true, true, true, true]);
  const revert = { id: "univer.mutation.revert-version", params: { unitId: "f1", revision: 3 } };
  for (const kind of ["doc", "sheet", "slide", "board"] as const) assert.equal(mayChangeMentions(kind, [revert]), true, kind);
  assert.deepEqual([writesMention([revert]), bringsVersionBack([revert])], [false, true]);
});

test("a mention's author is whoever first named its id in the document's history, as anything at all, read once for all the mentions of a commit", async () => {
  const insert = (body: object) => JSON.stringify({ unitId: "f1", actions: ["body", { et: "text-x", e: [{ t: "i", body, len: 5 }] }] });
  const history: PastChange[] = [
    { revision: 2, userID: "ada", mutations: [{ data: insert(mentioning("", "bob", "Bob", "pick-one")) }] },
    { revision: 3, userID: "cy", mutations: [{ data: insert({ dataStream: "pick-two" }) }] },
    // However JSON writes it, and in a resource, which is JSON within JSON.
    { revision: 4, userID: "di", mutations: [{ data: insert({ dataStream: "a" }).replace('"a"', '"pick\\u002dthree"') }] },
    { revision: 5, userID: "eve", mutations: [{ data: JSON.stringify({ resources: [{ name: "DOC_SHAPE_PLUGIN", data: '{"id":"pick\\u002dfour"}' }] }) }] },
    ...Array.from({ length: 400 }, (_, at): PastChange => ({ revision: 6 + at, userID: "flo", mutations: [{ data: insert(mentioning("", "bob", "Bob", "pick-one")) }] })),
  ];
  const asked: [number, number][] = [];
  const changes = async (from: number, to: number) => { asked.push([from, to]); return history.filter((change) => change.revision > from && change.revision <= to); };
  const found = await firstNamed(["pick-one", "pick-two", "pick-three", "pick-four", "pick-five"], 1, 405, changes);
  assert.deepEqual([...found].map(([id, change]) => [id, change.userID]), [["pick-one", "ada"], ["pick-two", "cy"], ["pick-three", "di"], ["pick-four", "eve"]]);
  assert.deepEqual(asked, [[1, 201], [201, 401], [401, 405]]);
  // Nothing more is read once all are found.
  asked.length = 0;
  await firstNamed(["pick-one"], 1, 405, changes);
  assert.deepEqual(asked, [[1, 201]]);
});

/** Publishes one mention of Bob that Carol's commit put in, over the history and the contents given: the author and how long ago. */
async function committed(revision: number, history: PastChange[], contentAt: (at: number) => IDocumentBody | undefined, mine = picked()) {
  const content = (body: IDocumentBody | undefined) => ({ id: "f1", body }) as unknown as IDocumentData;
  const published: MentionCreated[] = [], read: number[] = [];
  const telling = { events: { publish: async (_context: unknown, _type: string, data: MentionCreated) => { published.push(data); } }, memberships: { people: async (_workspace: string, ids: string[]) => ids.map((id) => ({ id, name: id })) } } as unknown as MentionTelling;
  const actor = { workspace: "default", actor: { id: "carol", name: "Carol", kind: "person" as const }, channel: "page" as const, requestId: "r" };
  const own: PastChange = { revision, userID: "carol", createTime: 103, mutations: [{ data: JSON.stringify({ mine }) }] };
  await publishMentionChanges(telling, actor, "f1", { revision, createTime: 103, kind: "doc",
    changes: async (from, to) => [...history, own].filter((change) => change.revision > from && change.revision <= to),
    contentAt: async (at) => { read.push(at); return content(contentAt(at)); } }, { created: documentMentions("f1", content(mine)), removed: [] }, (...key) => key.join("/"));
  return { told: published.map(({ author, putBackAfter }) => [author, putBackAfter]), read };
}
/** A mention of Bob as the panel writes it in the document f1. */
function picked(properties: object = {}) {
  const body = mentioning("", "bob", "Bob", "pick-one");
  Object.assign(body.customRanges![0].properties!, { pickedIn: "f1", mentionId: "pick-one", ...properties });
  return body;
}
const wrote = (body: IDocumentBody, createTime = 100, metadata?: Record<string, unknown>): PastChange => ({ revision: 5, userID: "ada", createTime, mutations: [{ data: JSON.stringify({ body }) }], ...(metadata ? { metadata } : {}) });
const carol = { id: "carol", kind: "person" }, ada = { id: "ada", kind: "person" };

test("a mention put back is published as its author's, or as their agent's for them, and only as its author first wrote it", async () => {
  assert.deepEqual(await committed(9, [], () => undefined), { told: [[carol, undefined]], read: [1] });
  const back = (change: PastChange, after: IDocumentBody | undefined, mine?: IDocumentBody) => committed(9, [change], (at) => at === 5 ? after : undefined, mine);
  assert.deepEqual(await back(wrote(picked()), picked()), { told: [[ada, 3000]], read: [1, 5] });
  const agent = { id: "mochi", name: "Mochi" };
  assert.deepEqual((await back(wrote(picked(), 100, changeMaker({ actor: { id: "ada", name: "Ada", kind: "person", agent }, channel: "mcp" })), picked())).told, [[{ id: "mochi", kind: "agent", for: "ada" }, 3000]]);
  // The change that first names the id left the document without the mention, or with one that tells nobody.
  for (const after of [undefined, picked({ withoutNotifying: true }), picked({ pickedIn: "f2" })]) assert.deepEqual((await back(wrote(picked()), after)).told, []);
  // It tells nobody as it stands now.
  assert.deepEqual((await back(wrote(picked()), picked(), picked({ withoutNotifying: true }))).told, []);
  // Longer ago than the longest delay there is nothing to hold, and nothing is read for it.
  assert.deepEqual(await back(wrote(picked(), 72), picked()), { told: [], read: [] });
  // A field without an id of its own does not say where it was picked: a paste gives it another.
  assert.deepEqual((await committed(9, [], () => undefined, picked({ mentionId: undefined }))).told, []);
});

test("an id the document began with, or held before the part of its history that is read, is no pick; what cannot be read is tried again", async () => {
  assert.deepEqual((await committed(9, [], (at) => at === 1 ? picked({ pickedIn: "f2" }) : undefined)).told, []);
  assert.deepEqual((await committed(9, [], (at) => at === 1 ? { dataStream: "pick-one\r\n" } : undefined)).told, []);
  const late = HISTORY_READ + 501;
  assert.deepEqual(await committed(late, [], (at) => at === 500 ? picked() : undefined), { told: [], read: [500] });
  assert.deepEqual((await committed(late, [], () => undefined)).told, [[carol, undefined]]);
  await assert.rejects(committed(late, [], () => { throw new Error("The revision is unavailable."); }), /unavailable/);
});

test("an edit of some letters of a text in a document's data is refused; texts written whole and the edits of the text itself are not", () => {
  const change = (component: object) => ({ actions: ["body", ["customRanges", 0, "properties", component], { et: "text-x", e: [{ t: "i", body: { dataStream: "es" }, len: 2 }] }] });
  for (const component of [{ es: [2, "x"] }, { et: "text-unicode", e: [2, "x"] }]) {
    assert.match(partialTextProblem([{ data: JSON.stringify(change(component)) }])!, /written whole/);
    assert.match(partialTextProblem([{ params: change(component) }])!, /written whole/);
    assert.equal(partialTextProblem([{ data: "{}", params: change(component) }]), undefined);
  }
  assert.match(partialTextProblem([{ data: JSON.stringify(change({ es: [2, "x"] })).replace('"es"', '"\\u0065s"') }])!, /written whole/);
  assert.equal(partialTextProblem([{ data: JSON.stringify(change({ r: "a", i: "ab" })) }, { params: { cellValue: { 1: { 0: { v: "es" } } } } }, { data: "{" }]), undefined);
});

test("a field whose id or person is not well formed is no mention, and every other mention of the document is read all the same", () => {
  const body = mentioning("Ask ", "bob", "Bob", "r1", " today");
  const [good] = body.customRanges!;
  const other = (rangeId: unknown, properties: object = {}) => ({ ...good, rangeId, properties: { ...good.properties, ...properties } });
  const ranges: unknown[] = [null, 3, { rangeType: 1 }, { ...good, properties: null }, other(""), other(7), other("r\ud800"), other("a\nb"), other("x".repeat(129)),
    other("r2", { mentionId: "m\udc00" }), other("r3", { mentionId: 5 }), other("r4", { instruction: "APP_MENTION \"b\ud800\"" }), other("r5", { instruction: 4 }), good];
  const found = documentMentions("f1", { id: "f1", body: { ...body, customRanges: ranges } } as unknown as IDocumentData);
  assert.deepEqual(found.map((mention) => [mention.person, mention.anchor.mentionId]), [["bob", "r1"]]);
  assert.deepEqual(compareMentions([], found).created.map(mentionKeyOf), [mentionKeyOf(found[0])]);
  // A field that says it was picked somewhere no document can be was not picked here.
  const elsewhere = documentMentions("f1", { id: "f1", body: { ...body, customRanges: [other("r6", { mentionId: "r6", pickedIn: 5 }), other("r7", { mentionId: "r7", pickedIn: "\ud800" }), other("r8", { pickedIn: "f1" })] } } as unknown as IDocumentData);
  assert.deepEqual(elsewhere.map((mention) => mention.pickedIn), ["", "", ""]);
  // Its text is read with the names as they are now, whatever the other ranges are.
  assert.equal(withCurrentNames({ ...body, customRanges: ranges } as IDocumentBody, new Map([["bob", "Robert"]]))?.dataStream, "Ask \u001f@Robert\u001e today\r\n");
  assert.equal(documentMentions("f1", { id: "f1", body: { dataStream: 4, customRanges: {} } } as unknown as IDocumentData).length, 0);
});

test("a program's mention takes the place of the words named, or goes at the end after words of its own, and keeps the text's letters", () => {
  const writing = { unit: "f1", mentionId: "m1" }, person = { id: "bob", name: "Bob" };
  const text = (dataStream: string): IDocumentBody => ({ dataStream, paragraphs: [{ startIndex: dataStream.length - 2, paragraphId: "p" }], textRuns: [{ st: 0, ed: dataStream.length - 2, ts: { fs: 18 } }] });
  const after = (body: IDocumentBody, mention: Parameters<typeof mentionEdit>[1]) => TextX.apply(structuredClone(body), mentionEdit(body, mention));
  const replaced = after(text("Ask @Bob today\r\n"), { person, writing, replace: "@Bob" });
  assert.equal(replaced.dataStream, "Ask \u001f@Bob\u001e today\r\n");
  assert.deepEqual(documentMentions("f1", { id: "f1", body: replaced } as unknown as IDocumentData).map((mention) => [mention.person, mention.pickedIn, mention.anchor.mentionId]), [["bob", "f1", "m1"]]);
  assert.equal(replaced.textRuns!.find((run) => run.st === 4)?.ts?.fs, 18);
  // The same words inside a mention already there are not replaced.
  assert.throws(() => mentionEdit(replaced, { person, writing, replace: "@Bob" }), /not there/);
  assert.equal(after(text("Plan\r\n"), { person, writing, text: "cc" }).dataStream, "Plan cc \u001f@Bob\u001e\r\n");
  assert.equal(after(text("Plan\r\n"), { person, writing }).dataStream, "Plan \u001f@Bob\u001e\r\n");
  assert.equal(after(text("\r\n"), { person, writing }).dataStream, "\u001f@Bob\u001e\r\n");
});
