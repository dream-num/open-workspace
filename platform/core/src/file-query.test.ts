import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyFileQuery, fileTypeOf, formatFileQuery, hasFileFilters, isEmptyFileQuery, isPlainDate, matchesFileQuery, nameWordsOf, parseFileQuery, splitSearchWords, type FileFacts } from "./file-query.ts";

// Days begin at UTC midnight in these tests; the page and the server pass the reader's own zone.
const startOfDay = (date: string) => Date.parse(`${date}T00:00:00Z`);
const live = { trashed: false, startOfDay };

test("reads Drive's operators and writes them back as the same query", () => {
  const query = parseFileQuery("budget \"quarter one\" type:spreadsheet owner:me after:2026-01-01 before:2026-07-01 is:starred title:Q3 in:my-files label:lbl-1");
  assert.deepEqual(query, {
    words: ["budget", "quarter one"], title: ["Q3"], type: "sheet", owner: "me", after: "2026-01-01", before: "2026-07-01", starred: true, location: "my-files", label: "lbl-1",
  });
  assert.equal(formatFileQuery(query), "budget \"quarter one\" title:Q3 type:spreadsheet owner:me after:2026-01-01 before:2026-07-01 in:my-files is:starred label:lbl-1");
  assert.deepEqual(parseFileQuery(formatFileQuery(query)), query);
  for (const line of ["", "report", "-owner:me", "owner:user-42 type:folder", "title:\"two words\" is:trashed", "type:pdf in:shared-drives", "type:document", "type:presentation", "\"type:pdf\" \"is:starred\" \"-owner:me\""]) {
    assert.deepEqual(parseFileQuery(formatFileQuery(parseFileQuery(line))), parseFileQuery(line), line);
  }
  const literal = parseFileQuery("\"type:pdf\" \"is:starred\" \"after:2026-01-01\"");
  assert.deepEqual(literal, { words: ["type:pdf", "is:starred", "after:2026-01-01"], title: [] });
  assert.equal(formatFileQuery(literal), "\"type:pdf\" \"is:starred\" \"after:2026-01-01\"");
  assert.deepEqual(parseFileQuery(formatFileQuery(literal)), literal);
  assert.deepEqual(splitSearchWords("quarterly \"Q3 report\" type:pdf is:starred -owner:me"), ["quarterly", "Q3 report", "type:pdf", "is:starred", "-owner:me"]);
});

test("Google's words for the editors' types are the workspace's kinds, and other kinds pass as they are", () => {
  assert.equal(parseFileQuery("type:document").type, "doc");
  assert.equal(parseFileQuery("type:Presentation").type, "slide");
  assert.equal(parseFileQuery("type:smartdoc").type, "smartdoc");
  assert.equal(formatFileQuery({ ...emptyFileQuery(), type: "doc" }), "type:document");
  assert.equal(formatFileQuery({ ...emptyFileQuery(), type: "board" }), "type:board");
});

test("a filter that is not understood stays a word, so nothing typed is dropped", () => {
  assert.deepEqual(parseFileQuery("after:yesterday 10:30 type: http://example.com in:nowhere").words, ["after:yesterday", "10:30", "type:", "http://example.com", "in:nowhere"]);
  assert.deepEqual(parseFileQuery("before:2026-02-30").words, ["before:2026-02-30"]);
  assert.equal(parseFileQuery("-owner:me").notOwner, true);
  assert.equal(parseFileQuery("owner:me").notOwner, undefined);
  assert.equal(isPlainDate("2028-02-29"), true);
  assert.equal(isPlainDate("2027-02-29"), false);
});

test("names are searched for the free words and the title words together", () => {
  const query = parseFileQuery("plan title:roadmap type:doc");
  assert.equal(nameWordsOf(query), "plan roadmap");
  assert.equal(hasFileFilters(query), true);
  assert.equal(hasFileFilters(parseFileQuery("plan")), false);
  assert.equal(isEmptyFileQuery(parseFileQuery("  ")), true);
  assert.equal(isEmptyFileQuery(parseFileQuery("is:starred")), false);
});

test("an upload counts as the type of the editor that opens it", () => {
  const upload = (name: string, mediaType?: string) => fileTypeOf({ kind: "upload", name, mediaType });
  assert.equal(upload("Report.DOCX"), "doc");
  assert.equal(upload("prices.xlsx"), "sheet");
  assert.equal(upload("table.csv"), "sheet");
  assert.equal(upload("deck.pptx"), "slide");
  assert.equal(upload("scan.pdf"), "pdf");
  assert.equal(upload("scan", "application/pdf"), "pdf");
  assert.equal(upload("photo.jpeg"), "image");
  assert.equal(upload("clip", "video/mp4"), "video");
  assert.equal(upload("song.flac"), "audio");
  assert.equal(upload("backup.zip"), "archive");
  assert.equal(upload("notes.odt"), "file");
  assert.equal(fileTypeOf({ kind: "folder", name: "Plans" }), "folder");
  assert.equal(fileTypeOf({ kind: "project", name: "Team" }), "folder");
  assert.equal(fileTypeOf({ kind: "sheet", name: "Budget" }), "sheet");
});

test("the filters decide on type, owner, place, star, Trash, dates and labels", () => {
  const at = Date.parse("2026-06-15T12:00:00Z");
  const mine: FileFacts = { kind: "doc", name: "Plan", modifiedAt: at, owner: { id: "me-1", me: true } };
  const theirs: FileFacts = { kind: "upload", name: "prices.xlsx", modifiedAt: at, owner: { id: "ada", me: false }, starred: true, labels: [{ labelId: "secret" }] };
  const team: FileFacts = { kind: "sheet", name: "Budget", modifiedAt: at, owner: { id: "ada", me: false }, driveId: "drive-1" };
  const pick = (line: string, context = live) => [mine, theirs, team].filter((file) => matchesFileQuery(file, parseFileQuery(line), context)).map((file) => file.name);
  assert.deepEqual(pick(""), ["Plan", "prices.xlsx", "Budget"]);
  assert.deepEqual(pick("type:spreadsheet"), ["prices.xlsx", "Budget"]);
  assert.deepEqual(pick("owner:me"), ["Plan"]);
  assert.deepEqual(pick("-owner:me"), ["prices.xlsx", "Budget"]);
  assert.deepEqual(pick("owner:ada"), ["prices.xlsx", "Budget"]);
  assert.deepEqual(pick("in:my-files"), ["Plan"]);
  assert.deepEqual(pick("in:shared-with-me"), ["prices.xlsx"]);
  assert.deepEqual(pick("in:shared-drives"), ["Budget"]);
  assert.deepEqual(pick("is:starred"), ["prices.xlsx"]);
  assert.deepEqual(pick("label:secret"), ["prices.xlsx"]);
  // after: holds the day it names; before: ends as that day begins.
  assert.deepEqual(pick("after:2026-06-15"), ["Plan", "prices.xlsx", "Budget"]);
  assert.deepEqual(pick("after:2026-06-16"), []);
  assert.deepEqual(pick("before:2026-06-16"), ["Plan", "prices.xlsx", "Budget"]);
  assert.deepEqual(pick("before:2026-06-15"), []);
  // Trash is found only when asked for, and then only Trash.
  assert.deepEqual(pick("", { ...live, trashed: true }), []);
  assert.deepEqual(pick("is:trashed", { ...live, trashed: true }), ["Plan", "prices.xlsx", "Budget"]);
  assert.deepEqual(pick("is:trashed"), []);
  // A file kept in the browser alone is the person's own.
  assert.equal(matchesFileQuery({ kind: "doc", name: "Local", modifiedAt: at }, parseFileQuery("owner:me in:my-files"), live), true);
});

test("the source filter round trips and matches only a visible sending", () => {
  const query = parseFileQuery("source:chat");
  assert.equal(formatFileQuery(query), "source:chat");
  const file = { kind: "doc", name: "Notes", modifiedAt: 1 };
  const context = { trashed: false, startOfDay: () => 0 };
  assert.equal(matchesFileQuery(file, query, context), false);
  assert.equal(matchesFileQuery(file, query, { ...context, source: "chat" }), true);
});
