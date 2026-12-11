import assert from "node:assert/strict";
import { test } from "node:test";
import { TextX, type IDocumentBody, type IDocumentData, type IWorkbookData } from "@univerjs/core";
import type { MentionCreated } from "@open-workspace/core/mention";
import { officeMentionInstruction } from "@open-workspace/core/office-mention";
import type { ISlideData } from "@univerjs-pro/slides";
import { bringsVersionBack, cellAddress, changeMaker, compareMentions, documentMentions, firstWritten, formulaMentionProblem, HISTORY_READ, mayChangeMentions, mentionKeyOf, OLDER, presentationMentions, publishMentionChanges, withCurrentNames, workbookMentions, writesMention, type FoundMention, type MentionTelling, type PastChange } from "./mentions.ts";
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
  assert.equal(formulaMentionProblem([{ id: "doc.mutation.rich-text-editing", params: { f: "\u001f" } }]), undefined);
});

test("a program reads each mention with the person's name now, and the paragraphs still split where they did", () => {
  const body = mentioning("Ask ", "bob", "Bob", "r1", " today");
  const renamed = withCurrentNames(body, new Map([["bob", "Robert Smith"]]))!;
  assert.equal(renamed.dataStream, "Ask \u001f@Robert Smith\u001e today\r\n");
  assert.equal(renamed.paragraphs![0].startIndex, renamed.dataStream.length - 2);
  assert.equal(withCurrentNames(body, new Map()), body);
});

test("the text of shapes is read in all three editors: each mention with its shape, and the sheet or the slide it is on", () => {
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
  for (const kind of ["doc", "sheet", "slide"] as const) assert.equal(mayChangeMentions(kind, [revert]), true, kind);
  assert.deepEqual([writesMention([revert]), bringsVersionBack([revert])], [false, true]);
});

test("the document's history says whether a mention is back or new: the first change after which the document holds it and before which it did not, read once for all the mentions of a commit", async () => {
  const data = (body: IDocumentBody) => JSON.stringify({ unitId: "f1", actions: ["body", { et: "text-x", e: [{ t: "i", body, len: 5 }] }] });
  const written = mentioning("", "bob", "Bob", "r1");
  const [mention] = documentMentions("f1", { id: "f1", body: written } as unknown as IDocumentData);
  const named = (mentionId: string, person = "bob") => ({ ...mention, person, anchor: { ...mention.anchor, mentionId } });
  const history: PastChange[] = [
    // Words that name the same id and person, and words that are a field's JSON: the document holds no mention by them.
    { revision: 3, userID: "di", createTime: 80, mutations: [{ data: data({ dataStream: "r1 APP_MENTION \"bob\"" }) }] },
    { revision: 4, userID: "di", createTime: 90, mutations: [{ data: data({ dataStream: JSON.stringify(written.customRanges) }) }] },
    // A field that is in no text of the document after the change.
    { revision: 5, userID: "eve", createTime: 95, mutations: [{ data: JSON.stringify({ custom: written.customRanges }) }] },
    { revision: 6, userID: "ada", createTime: 100, mutations: [{ data: data(written) }] },
    ...Array.from({ length: 400 }, (_, at): PastChange => ({ revision: 7 + at, userID: "cy", createTime: 101 + at, mutations: [{ data: data({ dataStream: "a" }) }] })),
  ];
  const asked: [number, number][] = [], read: number[] = [];
  const changes = async (from: number, to: number) => { asked.push([from, to]); return history.filter((change) => change.revision > from && change.revision <= to); };
  const mentionsAt = async (at: number) => { read.push(at); return at >= 6 ? [mention] : []; };
  const found = await firstWritten([mention, named("r2"), named("r1", "cy")], 407, { changes, mentionsAt });
  assert.deepEqual([...found].map(([key, first]) => [key, first !== OLDER && [first.change.userID, first.placed]]), [[mentionKeyOf(mention), ["ada", true]]]);
  // One reading for the three of them, and each document once.
  assert.deepEqual([asked, read], [[[0, 200], [200, 400], [400, 406]], [4, 5, 6]]);
  // Nothing is looked for in a history whose mentions are all found.
  asked.length = 0;
  await firstWritten([mention], 407, { changes, mentionsAt });
  assert.deepEqual(asked, [[0, 200]]);
  // Kept in a resource of a plugin, whose data is JSON, it is found all the same.
  const nested: PastChange = { revision: 2, userID: "di", mutations: [{ data: JSON.stringify({ resources: [{ name: "DOC_SHAPE_PLUGIN", data: JSON.stringify({ sh1: written }) }] }) }] };
  const inResource = (await firstWritten([mention], 9, { changes: async () => [nested], mentionsAt: async (at) => at >= 2 ? [mention] : [] })).get(mentionKeyOf(mention));
  assert.equal(inResource !== OLDER && inResource?.change.userID, "di");
});

test("of a long history the newest part is read, and a mention the document held before it, or may have held, is older and tells nobody", async () => {
  const body = mentioning("", "bob", "Bob", "r1");
  body.customRanges![0].properties!.pickedIn = "f1";
  const [mention] = documentMentions("f1", { id: "f1", body } as unknown as IDocumentData);
  const revision = HISTORY_READ + 501, start = 500;
  const published: MentionCreated[] = [];
  const telling = { events: { publish: async (_context: unknown, _type: string, data: MentionCreated) => { published.push(data); } }, memberships: { people: async (_workspace: string, ids: string[]) => ids.map((id) => ({ id, name: id })) } } as unknown as MentionTelling;
  const actor = { workspace: "default", actor: { id: "carol", name: "Carol", kind: "person" as const }, channel: "page" as const, requestId: "r" };
  const told = async (held: (at: number) => FoundMention[], history: PastChange[] = []) => {
    published.length = 0;
    await publishMentionChanges(telling, actor, "f1", { revision, createTime: 103, writes: true, mentionsAt: async (at) => held(at),
      changes: async (from, to) => { assert.ok(from >= start); return history.filter((change) => change.revision > from && change.revision <= to); } }, { created: [mention], removed: [] }, (...key) => key.join("/"));
    return published.map(({ author, putBackAfter }) => [author.id, putBackAfter]);
  };
  assert.deepEqual(await told((at) => at === start ? [mention] : []), []);
  assert.deepEqual(await told(() => { throw new Error("The revision is unavailable."); }), []);
  // Not held there, it is new; put in by a change that was read, it is that person's.
  assert.deepEqual(await told(() => []), [["carol", undefined]]);
  assert.deepEqual(await told((at) => at === 700 ? [mention] : [], [{ revision: 700, userID: "ada", createTime: 100, mutations: [{ data: JSON.stringify({ body }) }] }]), [["ada", 3000]]);
});

test("a mention put back is published as its author's, or as their agent's for them, where they put it in; otherwise as the committer's", async () => {
  const body = mentioning("", "bob", "Bob", "r1");
  body.customRanges![0].properties!.pickedIn = "f1";
  const [mention] = documentMentions("f1", { id: "f1", body } as unknown as IDocumentData);
  const published: MentionCreated[] = [];
  const telling = { events: { publish: async (_context: unknown, _type: string, data: MentionCreated) => { published.push(data); } }, memberships: { people: async (_workspace: string, ids: string[]) => ids.map((id) => ({ id, name: id })) } } as unknown as MentionTelling;
  const actor = { workspace: "default", actor: { id: "carol", name: "Carol", kind: "person" as const }, channel: "page" as const, requestId: "r" };
  const back = async (metadata: Record<string, unknown> | undefined, before: FoundMention[] | Error, read = [4]) => {
    published.length = 0;
    const change: PastChange = { revision: 5, userID: "ada", createTime: 100, mutations: [{ data: JSON.stringify({ body }) }], ...(metadata ? { metadata } : {}) };
    const asked: number[] = [];
    await publishMentionChanges(telling, actor, "f1", { revision: 9, createTime: 103, writes: true, changes: async () => [change],
      mentionsAt: async (at) => { asked.push(at); if (before instanceof Error) throw before; return at === 5 ? [mention] : before; } }, { created: [mention], removed: [] }, (...key) => key.join("/"));
    assert.deepEqual(asked, read, "the document before the change that carries it, and after it where it was not there before, is read once");
    return published.map(({ author, putBackAfter }) => ({ author, putBackAfter }));
  };
  assert.deepEqual(await back(undefined, [], [4, 5]), [{ author: { id: "ada", kind: "person" }, putBackAfter: 3000 }]);
  const agent = { id: "mochi", name: "Mochi" };
  assert.deepEqual(await back(changeMaker({ actor: { id: "ada", name: "Ada", kind: "person", agent }, channel: "mcp" }), [], [4, 5]), [{ author: { id: "mochi", kind: "agent", for: "ada" }, putBackAfter: 3000 }]);
  // The document held it before that change, or what it held cannot be read: not known to be Ada's.
  for (const before of [[mention], new Error("The revision is unavailable.")]) assert.deepEqual(await back(undefined, before), [{ author: { id: "carol", kind: "person" }, putBackAfter: 3000 }]);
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
  const elsewhere = documentMentions("f1", { id: "f1", body: { ...body, customRanges: [other("r6", { pickedIn: 5 }), other("r7", { pickedIn: "\ud800" })] } } as unknown as IDocumentData);
  assert.deepEqual(elsewhere.map((mention) => mention.pickedIn), ["", ""]);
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
