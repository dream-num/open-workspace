import assert from "node:assert/strict";
import { test } from "node:test";
import { isWorkspaceError, type WorkspaceError } from "@open-workspace/core/errors";
import { CURSOR_EXPIRED, decodeCursor, encodeCursor, pageOf, sortContext, type CursorValue } from "./paging.ts";
import { byCodeUnit, createTextService, intlTextProvider, text } from "./text.ts";

/*
 * Pages bound to their order (G5; GLB-047, GLB-012; GAT-25): names in several languages sorted across pages, the
 * order the same on every request, and a cursor refused once the sorting locale or the data's release changes.
 */

interface Entry { id: string; name: string }
const entries: Entry[] = [
  "张伟", "王芳", "李娜", "赵敏", "阿强", "田中", "鈴木", "김민준", "이서연", "محمد", "فاطمة", "Zoë", "apple", "Äpfel", "zebra", "File 10", "File 2", "File 2",
].map((name, index) => ({ id: `id-${String(index).padStart(2, "0")}`, name }));

const refusal = (run: () => unknown): WorkspaceError => {
  try { run(); } catch (error) { if (isWorkspaceError(error)) return error; throw error; }
  throw new Error("Nothing was refused.");
};

/** Every page of the entries in one language's order, as a caller pages through them. */
function pages(locale: string, limit: number, service = text) {
  const order = service.collation(locale, { numeric: true });
  const context = sortContext({ by: "name", order: "asc", collation: order.id });
  const compare = (a: Entry, b: Entry) => order.compare(a.name, b.name) || byCodeUnit(a.id, b.id);
  const sorted = [...entries].sort(compare);
  const options = {
    context, limit, position: (entry: Entry): CursorValue[] => [entry.name, entry.id],
    compare: (entry: Entry, [name, id]: CursorValue[]) => order.compare(entry.name, String(name)) || byCodeUnit(entry.id, String(id)),
  };
  const all: Entry[][] = [];
  const cursors: string[] = [];
  for (let cursor: string | undefined, guard = 0; guard < 50; guard++) {
    const page = pageOf(sorted, { ...options, cursor });
    all.push(page.items);
    if (!page.nextCursor) break;
    cursors.push(cursor = page.nextCursor);
  }
  return { all, cursors, sorted, options, context };
}

test("GAT-25: names in several languages keep one order across pages, with ids breaking ties", () => {
  for (const locale of ["zh-CN", "ja-JP", "ko-KR", "ar-SA", "en-US", "de-DE"]) {
    for (const limit of [1, 4, 5, 18, 100]) {
      const { all, sorted } = pages(locale, limit);
      // The pages together are the whole order, each entry once.
      assert.deepEqual(all.flat(), sorted, `${locale} by ${limit}`);
      assert.ok(all.slice(0, -1).every((page) => page.length === limit));
    }
  }
  const chinese = pages("zh-CN", 100).sorted.map(({ name }) => name);
  // Chinese puts its own script first, by pinyin, then Latin with 2 before 10, then the other scripts.
  assert.deepEqual(chinese, ["阿强", "李娜", "鈴木", "田中", "王芳", "张伟", "赵敏", "Äpfel", "apple", "File 2", "File 2", "File 10", "zebra", "Zoë", "فاطمة", "محمد", "김민준", "이서연"]);
  // Two files of one name stand in the order of their ids, on every request.
  const twins = pages("zh-CN", 100).sorted.filter(({ name }) => name === "File 2").map(({ id }) => id);
  assert.deepEqual(twins, ["id-16", "id-17"]);
  assert.notDeepEqual(chinese, pages("en-US", 100).sorted.map(({ name }) => name));
});

test("GAT-25: a place is found by value, so a change before it neither repeats nor skips", () => {
  const { sorted, options, cursors } = pages("zh-CN", 5);
  const second = pageOf(sorted, { ...options, cursor: cursors[0] }).items;
  // The first entry is deleted and another added before the place: the second page is still what followed.
  const changed = [{ id: "id-99", name: "File 1" }, ...sorted.slice(1)];
  assert.deepEqual(pageOf(changed, { ...options, cursor: cursors[0] }).items, second);
  // The entry the cursor was made from is deleted: the page starts with what came after it.
  const without = sorted.filter((_, index) => index !== 4);
  assert.deepEqual(pageOf(without, { ...options, cursor: cursors[0] }).items.slice(0, 4), second.slice(0, 4));
  // The last page has no cursor, and an empty list none either.
  assert.equal(pageOf(sorted, { ...options, cursor: cursors.at(-1) }).nextCursor, undefined);
  assert.deepEqual(pageOf([], options), { items: [] });
});

test("GAT-25: a cursor is refused once the sorting locale, the direction, the question or the data's release changes", () => {
  const chinese = pages("zh-CN", 5);
  const cursor = chinese.cursors[0];
  assert.deepEqual(decodeCursor(chinese.context, cursor), ["王芳", "id-01"]);

  const expired = (context: string) => {
    const error = refusal(() => decodeCursor(context, cursor));
    assert.equal(error.code, "precondition_failed");
    assert.deepEqual(error.toBody().detail, { reason: CURSOR_EXPIRED });
    assert.equal(error.toBody().retryable, false);
  };
  // The sorting locale is switched.
  expired(pages("en-US", 5).context);
  expired(pages("zh-TW", 5).context);
  expired(sortContext({ by: "name", order: "asc", collation: text.collation("zh-CN-u-co-stroke", { numeric: true }).id }));
  // The same locale without numeric order, the other direction, another field, a question.
  expired(sortContext({ by: "name", order: "asc", collation: text.collation("zh-CN").id }));
  expired(sortContext({ by: "name", order: "desc", collation: text.collation("zh-CN", { numeric: true }).id }));
  expired(sortContext({ by: "modifiedAt", order: "asc", collation: text.collation("zh-CN", { numeric: true }).id }));
  expired(sortContext({ by: "name", order: "asc", collation: text.collation("zh-CN", { numeric: true }).id, query: "plan" }));
  // The server moved to another release of the collation data.
  expired(pages("zh-CN", 5, createTextService({ ...intlTextProvider, version: "icu-70.1/cldr-40.0/unicode-14.0" })).context);
  // The old cursor is never read as a place in the new order: paging with it is the same refusal.
  const english = pages("en-US", 5);
  assert.equal(refusal(() => pageOf(english.sorted, { ...english.options, cursor })).code, "precondition_failed");
  // In its own order it still works, however the parts of the context were written down.
  assert.equal(sortContext({ collation: "x", by: "name", order: "asc", query: undefined }), sortContext({ order: "asc", by: "name", collation: "x" }));
  assert.deepEqual(pageOf(chinese.sorted, { ...chinese.options, cursor }).items, chinese.all[1]);
});

test("GAT-25: what is not a cursor is refused as input, never guessed at", () => {
  const context = sortContext({ by: "name" });
  for (const wrong of ["", "not a cursor", "e30", btoa(JSON.stringify([2, "x", "a"])), btoa(JSON.stringify([1, "x", { a: 1 }])), btoa("ÿþ")]) {
    assert.equal(refusal(() => decodeCursor(context, wrong)).code, "invalid_input", wrong);
  }
  // Names of any script, numbers, booleans and null come back as they went in.
  const position: CursorValue[] = ["👨\u200D👩\u200D👧\u200D👦 مُحَمَّد 張偉", 1732406400000, true, null, "id-1"];
  const cursor = encodeCursor(context, position);
  assert.match(cursor, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(decodeCursor(context, cursor), position);
});
