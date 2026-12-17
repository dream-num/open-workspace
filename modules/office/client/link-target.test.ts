import assert from "node:assert/strict";
import { test } from "node:test";
import { passageAnchorHref } from "@open-workspace/core/anchors";
import {
  commentLinkQuery,
  findHeadingOffset,
  normalizeOfficeLinkHash,
  parseSheetRangeTarget,
  readCommentId,
  readCommentTarget,
  readOfficeLinkTarget,
  watchOfficeLinkTarget,
} from "./link-target.ts";

test("a comment link preserves opaque subunit and thread IDs without introducing other targets", () => {
  const subUnitId = "slide / + #", threadId = "x&range=A1&slide=2";
  const query = commentLinkQuery(subUnitId, threadId);
  assert.deepEqual(readCommentTarget(new URLSearchParams(query)), { subUnitId, threadId });
  assert.equal(readOfficeLinkTarget(`#/file/deck?${query}`, "deck"), undefined);
  for (const invalid of ["range=A1", "commentThread=t", "subUnit=s&commentThread=", query + "&subUnit=s", query + "&commentThread=t"]) {
    assert.equal(readCommentTarget(new URLSearchParams(invalid)), undefined);
  }
});

test("a direct comment citation preserves the reply and cannot bypass passage resolution", () => {
  const anchor = { kind: "comment" as const, subUnitId: "sheet", threadId: "t&1", commentId: "r/2" };
  const href = passageAnchorHref({ workspace: "default", type: "drive.file", id: "book" }, anchor)!;
  const query = new URLSearchParams(href.split("?")[1]);
  assert.deepEqual(readCommentTarget(query), { subUnitId: "sheet", threadId: "t&1", commentId: "r/2" });
  for (const extra of ["&comment=r", "&commentThread=t", "&passage=p", "&thread=t"]) {
    assert.equal(readCommentTarget(new URLSearchParams(query.toString() + extra)), undefined);
  }
});

test("notification targets name one comment and cannot override a copied thread link", () => {
  assert.equal(readCommentId(new URLSearchParams("commentId=a%26b%2Fc")), "a&b/c");
  for (const query of ["commentId=", "commentId=a&commentId=b", "commentId=a&subUnit=s&commentThread=t"]) {
    assert.equal(readCommentId(new URLSearchParams(query)), undefined);
    assert.equal(readCommentTarget(new URLSearchParams(query)), undefined);
  }
});

test("normalizeOfficeLinkHash rewrites sheets/slides/docs alias routes to #/file/:id while preserving target queries", () => {
  const replaced: string[] = [];
  const history = { replaceState: (_state: unknown, _title: string, url?: string | URL | null) => { replaced.push(String(url)); } };

  assert.equal(normalizeOfficeLinkHash({ pathname: "/", search: "", hash: "#/sheets/s-1?range=Sheet2!A1:B5" }, history), true);
  assert.equal(normalizeOfficeLinkHash({ pathname: "/", search: "", hash: "#/slides/d-2?slide=3" }, history), true);
  assert.equal(normalizeOfficeLinkHash({ pathname: "/", search: "", hash: "#/docs/doc-3?heading=Budget" }, history), true);
  assert.equal(normalizeOfficeLinkHash({ pathname: "/", search: "", hash: "#/sheets/s-1" }, history), true);
  assert.equal(normalizeOfficeLinkHash({ pathname: "/", search: "", hash: "#/file/s-1?range=A1:B2" }, history), false);

  assert.deepEqual(replaced, [
    "/#/file/s-1?range=Sheet2!A1:B5",
    "/#/file/d-2?slide=3",
    "/#/file/doc-3?heading=Budget",
    "/#/file/s-1",
  ]);
});

test("readOfficeLinkTarget parses range, slide, and heading targets only for the matching file", () => {
  assert.deepEqual(readOfficeLinkTarget("#/file/sheet-1?range=Sheet2!A1:B5", "sheet-1"), { range: "Sheet2!A1:B5" });
  assert.deepEqual(readOfficeLinkTarget("#/slides/deck-1?slide=3", "deck-1"), { slide: "3" });
  assert.deepEqual(readOfficeLinkTarget("#/docs/doc%201?heading=Q1%20Plan", "doc 1"), { heading: "Q1 Plan" });
  assert.equal(readOfficeLinkTarget("#/file/other?range=A1", "sheet-1"), undefined);
  assert.equal(readOfficeLinkTarget("#/file/sheet-1", "sheet-1"), undefined);
});

test("parseSheetRangeTarget handles sheet-qualified, quoted, and local A1 ranges", () => {
  assert.deepEqual(parseSheetRangeTarget("Sheet2!A1:B5"), { sheetName: "Sheet2", range: "A1:B5" });
  assert.deepEqual(parseSheetRangeTarget("'Q1 ''Budget'''!C2:D8"), { sheetName: "Q1 'Budget'", range: "C2:D8" });
  assert.deepEqual(parseSheetRangeTarget("A1:B5"), { range: "A1:B5" });
  assert.equal(parseSheetRangeTarget("   "), undefined);
});

test("findHeadingOffset matches heading paragraphs by exact text, slug, and paragraphId", () => {
  // "Overview\rFirst paragraph\rQ1 Budget Review\rDetails\r"
  const stream = "Overview\rFirst paragraph\rQ1 Budget Review\rDetails\r";
  const body = {
    dataStream: stream,
    paragraphs: [
      { startIndex: 8, paragraphId: "h-overview", paragraphStyle: { namedStyleType: 1 } },
      { startIndex: 24, paragraphId: "p-1", paragraphStyle: { namedStyleType: 0 } },
      { startIndex: 41, paragraphId: "h-budget", paragraphStyle: { namedStyleType: 2 } },
      { startIndex: 49, paragraphId: "p-2", paragraphStyle: { namedStyleType: 0 } },
    ],
  };
  assert.deepEqual(findHeadingOffset(body, "Q1 Budget Review"), { start: 25, end: 41 });
  assert.deepEqual(findHeadingOffset(body, "q1-budget-review"), { start: 25, end: 41 });
  assert.deepEqual(findHeadingOffset(body, "h-overview"), { start: 0, end: 8 });
  assert.equal(findHeadingOffset(body, "Nonexistent"), undefined);
});

test("watchOfficeLinkTarget focuses on mount and on hashchange and stops after disposal", () => {
  const seen: unknown[] = [];
  const listeners = new Set<() => void>();
  const fakeWindow = {
    location: { hash: "#/file/sheet-1?range=Sheet2!A1:B5" } as Location,
    addEventListener: (_type: string, fn: () => void) => { listeners.add(fn); },
    removeEventListener: (_type: string, fn: () => void) => { listeners.delete(fn); },
  };
  const stop = watchOfficeLinkTarget(
    { focusLinkTarget(target) { seen.push(target); return true; } },
    "sheet-1",
    fakeWindow as unknown as Pick<Window, "location" | "addEventListener" | "removeEventListener">,
  );
  assert.deepEqual(seen, [{ range: "Sheet2!A1:B5" }]);

  fakeWindow.location.hash = "#/file/sheet-1?range=Sheet3!C1:D4";
  for (const fn of listeners) fn();
  assert.deepEqual(seen, [{ range: "Sheet2!A1:B5" }, { range: "Sheet3!C1:D4" }]);

  stop();
  fakeWindow.location.hash = "#/file/sheet-1?range=A1";
  for (const fn of listeners) fn();
  assert.equal(seen.length, 2);
});
