import assert from "node:assert/strict";
import { test } from "node:test";
import { isWorkspaceError, type WorkspaceError } from "@open-workspace/core/errors";
import { capabilityOf } from "@open-workspace/core/access";
import type { FileView } from "@open-workspace/core/files";
import { createTextService, intlTextProvider } from "@open-workspace/intl/text";
import { fileSearchDefinition, searchFiles, type FileSearchInput, type FileSearchOptions } from "./search.ts";

/*
 * Finding and ordering files (G5; GLB-047, GLB-048, GLB-012; GAT-25, GAT-26), on a caller's view of the catalog as
 * `access.visible` gives it. That the view holds only what the caller may see is access.ts's, and is tested through
 * HTTP and MCP on both databases in apps/api/src/drive-search.test.ts.
 */

const everything = Object.fromEntries(Object.keys(capabilityOf).map((name) => [name, true])) as unknown as FileView["capabilities"];
const view = (id: string, name: string, more: Partial<FileView> = {}): FileView =>
  ({ id, name, kind: "doc", parentId: null, createdAt: 1, modifiedAt: 1000, owner: { id: "grace", me: true }, role: "manager", capabilities: everything, ...more });

const names = ["张伟的预算", "王芳的计划", "李娜的报告", "阿强的笔记", "田中さんのレポート", "鈴木さんの議事録", "김민준 보고서", "이서연 계획", "تقرير محمد", "ميزانية فاطمة", "Zoë's notes", "apple", "Äpfel", "File 10", "File 2", "zebra"];
const files = names.map((name, index) => view(`f${String(index).padStart(2, "0")}`, name, { modifiedAt: 1000 + index }));

const refusal = (run: () => unknown): WorkspaceError => {
  try { run(); } catch (error) { if (isWorkspaceError(error)) return error; throw error; }
  throw new Error("Nothing was refused.");
};
/** Every page a caller gets by following the cursors. */
function allPages(views: FileView[], input: FileSearchInput, options: FileSearchOptions = {}) {
  const pages: string[][] = [];
  const cursors: string[] = [];
  for (let cursor: string | undefined, guard = 0; guard < 100; guard++) {
    const page = searchFiles(views, { ...input, cursor }, options);
    pages.push(page.files.map((file) => file.name));
    if (!page.nextCursor) break;
    cursors.push(cursor = page.nextCursor);
  }
  return { pages, cursors };
}

test("GAT-25: names in several languages keep one stated order across pages", () => {
  const chinese = ["阿强的笔记", "李娜的报告", "鈴木さんの議事録", "田中さんのレポート", "王芳的计划", "张伟的预算", "Äpfel", "apple", "File 2", "File 10", "zebra", "Zoë's notes", "تقرير محمد", "ميزانية فاطمة", "김민준 보고서", "이서연 계획"];
  const whole = searchFiles(files, { collation: "zh-CN" });
  assert.deepEqual(whole.files.map((file) => file.name), chinese);
  assert.deepEqual(whole.sort, { by: "name", order: "asc", collation: { locale: "zh-CN", rules: "default", numeric: true, version: intlTextProvider.version } });
  assert.equal(whole.nextCursor, undefined);
  for (const limit of [1, 3, 5, 16]) {
    const { pages } = allPages(files, { collation: "zh-CN", limit });
    assert.deepEqual(pages.flat(), chinese, `by ${limit}`);
    assert.ok(pages.slice(0, -1).every((page) => page.length === limit));
  }
  // The order is the server's, whatever order the catalog came in: the same pages from the files reversed.
  assert.deepEqual(allPages([...files].reverse(), { collation: "zh-CN", limit: 3 }).pages.flat(), chinese);
  assert.deepEqual(allPages(files, { collation: "zh-CN", order: "desc", limit: 5 }).pages.flat(), [...chinese].reverse());
  // Without a collation named, the caller's interface language is the one, and the answer says so.
  // The locale named is the one applied: Japanese has one order whatever the region.
  assert.equal(searchFiles(files, {}, { locale: "ja-JP" }).sort.collation.locale, "ja");
  assert.equal(searchFiles(files, {}).sort.collation.locale, "en-US");
  assert.deepEqual(searchFiles(files, {}, { locale: "zh-CN" }).files.map((file) => file.name), chinese);
  // By date the latest comes first, and the names' collation decides nothing.
  assert.deepEqual(allPages(files, { sort: "modifiedAt", limit: 7 }).pages.flat(), [...names].reverse());
  assert.deepEqual(searchFiles(files, { sort: "modifiedAt", order: "asc", limit: 2 }).files.map((file) => file.name), names.slice(0, 2));
});

test("GAT-25: switching the sorting locale invalidates old cursors, by name", () => {
  const { cursors } = allPages(files, { collation: "zh-CN", limit: 5 });
  const cursor = cursors[0];
  assert.deepEqual(searchFiles(files, { collation: "zh-CN", limit: 5, cursor }).files.map((file) => file.name), ["张伟的预算", "Äpfel", "apple", "File 2", "File 10"]);

  const expired = (input: FileSearchInput, options: FileSearchOptions = {}) => {
    const error = refusal(() => searchFiles(files, { limit: 5, ...input, cursor }, options));
    assert.equal(error.code, "precondition_failed", JSON.stringify(input));
    assert.deepEqual(error.toBody().detail, { reason: "cursor_expired" });
    assert.match(error.message, /another order/);
  };
  expired({ collation: "en-US" });
  expired({ collation: "zh-TW" });
  expired({ collation: "zh-CN-u-co-stroke" });
  // The caller's own language changed and no collation is named: the default order is another one now.
  expired({}, { locale: "en-US" });
  expired({ collation: "zh-CN", order: "desc" });
  expired({ collation: "zh-CN", sort: "modifiedAt" });
  expired({ collation: "zh-CN", query: "报告" });
  expired({ collation: "zh-CN", folder: null });
  // The server moved to another release of the collation data.
  expired({ collation: "zh-CN" }, { text: createTextService({ ...intlTextProvider, version: "icu-70.1/cldr-40.0/unicode-14.0" }) });
  // The same order asked for through the caller's language instead of by name is the same order.
  assert.equal(searchFiles(files, { limit: 5, cursor }, { locale: "zh-CN" }).files.length, 5);
  // A page size is not part of the order: the next page may be asked for in another size.
  assert.deepEqual(searchFiles(files, { collation: "zh-CN", limit: 2, cursor }).files.map((file) => file.name), ["张伟的预算", "Äpfel"]);

  assert.equal(refusal(() => searchFiles(files, { cursor: "not a cursor" })).code, "invalid_input");
  // A cursor of the order by date is expired under the order by name, and never read as a name.
  const byDate = searchFiles(files, { sort: "modifiedAt", limit: 5 }).nextCursor!;
  assert.equal(refusal(() => searchFiles(files, { cursor: byDate })).code, "precondition_failed");
});

test("GAT-25: files added and removed between pages neither repeat nor skip what follows", () => {
  const first = searchFiles(files, { collation: "en-US", limit: 4 });
  assert.deepEqual(first.files.map((file) => file.name), ["Äpfel", "apple", "File 2", "File 10"]);
  const changed = [...files.filter((file) => file.name !== "apple"), view("new", "Aardvark"), view("later", "yak")];
  const rest = allPages(changed, { collation: "en-US", limit: 4, cursor: first.nextCursor }).pages;
  // "Aardvark" stands before the place and is not shown late; "yak" stands after it and is.
  assert.deepEqual(searchFiles(changed, { collation: "en-US", limit: 4, cursor: first.nextCursor }).files.map((file) => file.name), ["yak", "zebra", "Zoë's notes", "تقرير محمد"]);
  assert.ok(rest.length >= 1);
});

test("GAT-25: an id is never ordered, folded or found by a language's rules", () => {
  // Four files of one name whose ids differ only by case and by an accent no id can have: ids are plain ASCII.
  const twins = ["file-i", "FILE-I", "File-I", "file-I"].map((id) => view(id, "Same name"));
  for (const collation of ["tr-TR", "en-US", "lt-LT", "zh-CN"]) {
    const page = searchFiles(twins, { collation });
    // All four are there, each once, in the order of their bytes whatever the language thinks of I and i.
    assert.deepEqual(page.files.map((file) => file.id), ["FILE-I", "File-I", "file-I", "file-i"], collation);
  }
  const { pages } = allPages(twins, { collation: "tr-TR", limit: 1 });
  assert.equal(pages.length, 4);
  // The answer gives ids, kinds and roles as they are stored, and a number for the time.
  const [first] = searchFiles([view("ID-Straße", "Straße", { kind: "Sheet-I" })], { collation: "de-DE", query: "strasse", language: "de-DE" }).files;
  assert.deepEqual(first, { id: "ID-Straße", name: "Straße", kind: "Sheet-I", parentId: null, modifiedAt: 1000, mine: true, role: "manager", matched: { field: "name", language: "de-DE" } });
  // A question is put to names, never to ids or kinds.
  assert.deepEqual(searchFiles(twins, { query: "file" }).files, []);
  assert.deepEqual(searchFiles([view("report-1", "Budget")], { query: "doc" }).files, []);
});

test("GAT-26: names are found in their own language, and come back as they were written", () => {
  const found = (query: string, options: FileSearchOptions = {}, input: FileSearchInput = {}) => searchFiles(files, { query, ...input }, options).files.map((file) => file.name);
  assert.deepEqual(found("报告"), ["李娜的报告"]);
  assert.deepEqual(found("レポート"), ["田中さんのレポート"]);
  assert.deepEqual(found("れぽーと"), ["田中さんのレポート"]);
  assert.deepEqual(found("보고서"), ["김민준 보고서"]);
  assert.deepEqual(found("تقرير"), ["تقرير محمد"]);
  assert.deepEqual(found("ميزانيه"), []);
  assert.deepEqual(found("zoe"), ["Zoë's notes"]);
  assert.deepEqual(found("APFEL"), ["Äpfel"]);
  assert.deepEqual(found("file"), ["File 2", "File 10"]);
  // A character from inside a word begins none.
  assert.deepEqual(found("告"), []);
  assert.deepEqual(found("pple"), []);
  // Swedish holds a and ä apart; the question's language is the caller's unless it is named.
  assert.deepEqual(found("apfel", { locale: "sv-SE" }), []);
  assert.deepEqual(found("apfel", { locale: "sv-SE" }, { language: "en-US" }), ["Äpfel"]);
  const [hit] = searchFiles(files, { query: "报告 李娜" }).files;
  assert.deepEqual(hit.matched, { field: "name", language: "zh" });
  // Kyoto is not in Tokyo's metropolis.
  const places = [view("a", "東京都庁の地図"), view("b", "京都の地図")];
  assert.deepEqual(searchFiles(places, { query: "京都" }, { locale: "ja-JP" }).files.map((file) => file.name), ["京都の地図"]);
  assert.deepEqual(searchFiles(places, { query: "地図" }, { locale: "ja-JP" }).files.map((file) => file.name), ["京都の地図", "東京都庁の地図"]);
  // Nothing asked lists everything; a folder narrows it; Trash is left out with what is in it.
  assert.equal(searchFiles(files, { query: "  " }).files.length, files.length);
  const tree = [view("top", "Plans", { kind: "folder" }), view("in", "年度计划", { parentId: "top" }), view("gone", "旧计划", { trashedAt: 5 }), view("bin", "Old", { kind: "folder", trashedAt: 5 }), view("inside", "计划草稿", { parentId: "bin" })];
  assert.deepEqual(searchFiles(tree, { query: "计划" }).files.map((file) => file.id), ["in"]);
  assert.deepEqual(searchFiles(tree, { folder: "top" }).files.map((file) => file.id), ["in"]);
  assert.deepEqual(searchFiles(tree, { folder: null }).files.map((file) => file.id), ["top"]);
});

test("GAT-26: an alias finds a file and says it did, and the name stays the original", () => {
  // The name an Office file was imported under is an alias the catalog already has.
  const imported = view("i1", "季度报告", { importName: "Q3 forecast.xlsx" });
  const byImport = searchFiles([imported], { query: "forecast" }).files;
  assert.deepEqual(byImport.map(({ name, matched }) => ({ name, matched })), [{ name: "季度报告", matched: { field: "alias", language: "en-US", alias: "Q3 forecast.xlsx" } }]);
  assert.equal(searchFiles([imported], { query: "报告" }).files[0].matched?.field, "name");
  // A stand-in for a deployment's table of readings.
  const readings = (name: string) => ({ "季度报告": ["jidu baogao"], "张伟的预算": ["zhang wei de yusuan"] })[name] ?? [];
  const withReadings = searchFiles([imported, ...files], { query: "yusuan" }, { aliases: readings }).files;
  assert.deepEqual(withReadings.map(({ id, name, matched }) => ({ id, name, matched })), [{ id: "f00", name: "张伟的预算", matched: { field: "alias", language: "en-US", alias: "zhang wei de yusuan" } }]);
  // Without the table nothing is found by a reading, and no name was ever rewritten.
  assert.deepEqual(searchFiles([imported, ...files], { query: "yusuan" }).files, []);
  assert.equal(searchFiles(files, {}, { aliases: readings }).files.find((file) => file.id === "f00")?.name, "张伟的预算");
});

test("GAT-26: what the caller's view lacks shifts no page and lends nothing to an answer", () => {
  // The same catalog as two people see it: Grace's view lacks the three files that are only Hedy's.
  const hedys = [view("h1", "机密报告", { owner: { id: "hedy", me: false } }), view("h2", "Secret report", { owner: { id: "hedy", me: false } }), view("h3", "File 3", { owner: { id: "hedy", me: false } })];
  const graces = files;
  const all = [...files, ...hedys];
  assert.deepEqual(searchFiles(graces, { query: "报告" }).files.map((file) => file.name), ["李娜的报告"]);
  assert.deepEqual(searchFiles(all, { query: "报告" }).files.map((file) => file.name), ["机密报告", "李娜的报告"]);
  // Grace's pages are those of her own files alone: the same as if Hedy's did not exist.
  assert.deepEqual(allPages(graces, { limit: 4 }).pages, allPages(files.map((file) => ({ ...file })), { limit: 4 }).pages);
  assert.ok(!JSON.stringify(allPages(graces, { limit: 4 })).includes("File 3"));
  const text = JSON.stringify(searchFiles(graces, { query: "report" }));
  assert.ok(!text.includes("Secret") && !text.includes("h2"));
});

test("GLB-012: what is wrong in a request is refused with the field, and limits are the stated ones", () => {
  assert.deepEqual(refusal(() => searchFiles(files, { collation: "not a tag" })).toBody().detail, { field: "collation" });
  assert.deepEqual(refusal(() => searchFiles(files, { language: "x" })).toBody().detail, { field: "language" });
  for (const limit of [0, -1, 1.5, 1001]) assert.deepEqual(refusal(() => searchFiles(files, { limit })).toBody().detail, { field: "limit" }, String(limit));
  assert.equal(refusal(() => searchFiles(files, { query: "👨\u200D👩\u200D👧\u200D👦".repeat(201) })).code, "invalid_input");
  // Two hundred characters as a person counts them are allowed, however many units they take.
  assert.deepEqual(searchFiles(files, { query: "👨\u200D👩\u200D👧\u200D👦".repeat(200) }).files, []);
  // A page size given by whoever serves applies when the caller names none, and the caller's own wins.
  assert.equal(searchFiles(files, {}, { pageSize: 3 }).files.length, 3);
  assert.equal(searchFiles(files, { limit: 5 }, { pageSize: 3 }).files.length, 5);
  assert.equal(fileSearchDefinition.input.properties.limit.maximum, 1000);
});

test("DS1: Drive's search query filters by type, owner, place, star, Trash, days and title, as a line or as fields", () => {
  const day = (date: string, hour = 12) => Date.parse(`${date}T${String(hour).padStart(2, "0")}:00:00Z`);
  const catalog = [
    view("a", "Budget plan", { kind: "sheet", modifiedAt: day("2026-03-02") }),
    view("b", "Budget.xlsx", { kind: "upload", modifiedAt: day("2026-03-01"), owner: { id: "ada", me: false }, role: "viewer", starred: true }),
    view("c", "Budget deck", { kind: "slide", modifiedAt: day("2026-01-10"), driveId: "team", owner: { id: "ada", me: false }, role: "editor" }),
    view("d", "Old budget", { kind: "doc", modifiedAt: day("2025-06-01"), trashedAt: day("2026-02-01") }),
    view("e", "Plans", { kind: "folder", modifiedAt: day("2026-03-03") }),
  ];
  const names = (input: FileSearchInput, options: FileSearchOptions = {}) => searchFiles(catalog, { sort: "modifiedAt", ...input }, options).files.map((file) => file.name);
  assert.deepEqual(names({ q: "budget" }), ["Budget plan", "Budget.xlsx", "Budget deck"]);
  assert.deepEqual(names({ q: "budget type:spreadsheet" }), ["Budget plan", "Budget.xlsx"]);
  assert.deepEqual(names({ type: "sheet" }), ["Budget plan", "Budget.xlsx"]);
  assert.deepEqual(names({ q: "owner:me" }), ["Plans", "Budget plan"]);
  assert.deepEqual(names({ q: "-owner:me" }), ["Budget.xlsx", "Budget deck"]);
  assert.deepEqual(names({ owner: "ada" }), ["Budget.xlsx", "Budget deck"]);
  assert.deepEqual(names({ q: "in:shared-with-me" }), ["Budget.xlsx"]);
  assert.deepEqual(names({ location: "shared-drives" }), ["Budget deck"]);
  assert.deepEqual(names({ q: "is:starred" }), ["Budget.xlsx"]);
  assert.deepEqual(names({ q: "is:trashed" }), ["Old budget"]);
  assert.deepEqual(names({ trashed: true, query: "budget" }), ["Old budget"]);
  assert.deepEqual(names({ q: "type:folder" }), ["Plans"]);
  assert.deepEqual(names({ q: "title:deck" }), ["Budget deck"]);
  // Days: after: holds its day, before: ends as its day begins, both where the reader is.
  assert.deepEqual(names({ q: "after:2026-03-01 before:2026-03-03" }), ["Budget plan", "Budget.xlsx"]);
  assert.deepEqual(names({ modifiedAfter: "2026-03-02" }), ["Plans", "Budget plan"]);
  // Noon UTC on 2 March is already 3 March in Kiritimati (UTC+14), and 2 March in UTC.
  assert.deepEqual(names({ modifiedAfter: "2026-03-03", timeZone: "Pacific/Kiritimati" }), ["Plans", "Budget plan"]);
  assert.deepEqual(names({ modifiedAfter: "2026-03-03" }, { timeZone: "Pacific/Kiritimati" }), ["Plans", "Budget plan"]);
  assert.deepEqual(names({ modifiedAfter: "2026-03-03" }), ["Plans"]);
  // A field wins over the same filter in the line.
  assert.deepEqual(names({ q: "type:spreadsheet", type: "slide" }), ["Budget deck"]);
  assert.deepEqual(names({ q: "is:starred", starred: false }), ["Plans", "Budget plan", "Budget.xlsx", "Budget deck"]);
  // A filter written wrong is refused by name; a word that only looks like a filter is searched for.
  assert.deepEqual(refusal(() => names({ modifiedAfter: "2026-03-03", timeZone: "Mars/Olympus" })).toBody().detail, { field: "timeZone" });
  assert.deepEqual(refusal(() => names({ timeZone: "Mars/Olympus" })).toBody().detail, { field: "timeZone" });
  assert.deepEqual(refusal(() => names({ modifiedAfter: "2026-02-30" })).toBody().detail, { field: "modifiedAfter" });
  assert.equal(refusal(() => names({ location: "nowhere" as never })).code, "invalid_input");
  assert.deepEqual(names({ q: "after:yesterday" }), []);
  // A cursor is bound to the filters it was made under, regardless of operator order or field spelling.
  const first = searchFiles(catalog, { q: "budget", limit: 1 });
  assert.deepEqual(refusal(() => searchFiles(catalog, { q: "budget type:slide", limit: 1, cursor: first.nextCursor })).toBody().detail, { reason: "cursor_expired" });
  assert.deepEqual(searchFiles(catalog, { q: "budget", limit: 1, cursor: first.nextCursor }).files.map((file) => file.name), ["Budget plan"]);
  const ordered = searchFiles(catalog, { q: "type:spreadsheet after:2026-01-01", limit: 1 });
  assert.deepEqual(searchFiles(catalog, { q: "after:2026-01-01 type:spreadsheet", limit: 1, cursor: ordered.nextCursor }).files.map((file) => file.name), ["Budget.xlsx"]);
  assert.deepEqual(searchFiles(catalog, { type: "sheet", modifiedAfter: "2026-01-01", limit: 1, cursor: ordered.nextCursor }).files.map((file) => file.name), ["Budget.xlsx"]);
});
