import assert from "node:assert/strict";
import { test } from "node:test";
import { parseFileQuery } from "@open-workspace/core/file-query";
import { highlighted, presetOf, presetRange, relevance, searchHref, searchOf, typedOver, wordsText } from "./search.ts";

test("searchHref and searchOf keep words, filters and quoted literals in the address", () => {
  const query = parseFileQuery("quarterly \"type:pdf\" type:spreadsheet owner:me is:starred");
  const href = searchHref(query);
  assert.ok(href.startsWith("#/search?q="));
  assert.deepEqual(searchOf(href.slice(1)), query);
  assert.equal(searchOf("/files"), undefined);
  assert.equal(wordsText(query), "quarterly \"type:pdf\"");
});

test("typedOver replaces words and named filters while keeping active chips", () => {
  const active = parseFileQuery("old type:spreadsheet owner:me");
  assert.deepEqual(typedOver("budget", active), parseFileQuery("budget type:spreadsheet owner:me"));
  assert.deepEqual(typedOver("budget type:pdf -owner:me", active), parseFileQuery("budget type:pdf -owner:me"));
  assert.deepEqual(typedOver("budget owner:ada", parseFileQuery("old -owner:me")), parseFileQuery("budget owner:ada"));
});

test("presetRange and presetOf map Drive's date presets and custom ranges", () => {
  const now = new Date(2026, 5, 15);
  assert.deepEqual(presetRange("today", now), { after: "2026-06-15" });
  assert.deepEqual(presetRange("week", now), { after: "2026-06-08" });
  assert.deepEqual(presetRange("month", now), { after: "2026-05-16" });
  assert.deepEqual(presetRange("year", now), { after: "2026-01-01" });
  assert.deepEqual(presetRange("lastYear", now), { after: "2025-01-01", before: "2026-01-01" });
  for (const preset of ["today", "week", "month", "year", "lastYear"] as const) {
    assert.equal(presetOf({ words: [], title: [], ...presetRange(preset, now) }, now), preset);
  }
  assert.equal(presetOf({ words: [], title: [], after: "2026-02-01", before: "2026-03-01" }, now), "custom");
  assert.equal(presetOf({ words: [], title: [] }, now), undefined);
});

test("relevance ranks exact name, prefix, other name match, then content-only match", () => {
  assert.equal(relevance("Budget.xlsx", "budget", true, "en-US"), 3);
  assert.equal(relevance("Budget plan", "budget", true, "en-US"), 2);
  assert.equal(relevance("Q3 Budget", "budget", true, "en-US"), 1);
  assert.equal(relevance("Notes", "budget", false, "en-US"), 0);
});

test("highlighted marks matched words without breaking surrogate pairs or expanding case folds", () => {
  assert.deepEqual(highlighted("Quarterly plan", "quart", "en-US"), [["Quart", true], ["erly plan", false]]);
  // Turkish dotted capital I (\u0130) folds to two UTF-16 code units in en-US; indices must stay aligned.
  assert.deepEqual(highlighted("\u0130stanbul plan", "plan", "en-US"), [["\u0130stanbul ", false], ["plan", true]]);
  assert.deepEqual(highlighted("\u{1F4C4} Report", "report", "en-US"), [["\u{1F4C4} ", false], ["Report", true]]);
  assert.deepEqual(highlighted("Report", "", "en-US"), [["Report", false]]);
});
